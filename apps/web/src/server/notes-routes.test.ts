import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EnvelopeService,
  generateKeyBytes,
  InMemoryKeyProvider,
  parseRootKeyMaterial,
  toBase64Url,
} from '@xecret/core/crypto';
import {
  decryptNoteField,
  deriveShareSecrets,
  encryptNoteField,
  encryptNoteFile,
  encryptSharePayload,
  generateEncryptionKeyPair,
  generateNoteKey,
  openNotebookKey,
  openPageGrant,
  sealNotebookKey,
  sealPageGrant,
  unwrapPageKey,
  wrapPageKey,
} from '@xecret/core/crypto/client';
import type { KeyPair } from '@xecret/core/crypto/client';
import { uuidv7 } from '@xecret/core/ids';
import { createTestDatabase, TEST_DATABASE_TIMEOUT_MS } from '@xecret/db/testing';
import type { TestDatabase } from '@xecret/db/testing';
import type { Principal } from './actor';
import { errors } from './errors';
import { createLogger } from './logging';
import type { RequestLog } from './logging';
import { ORIGIN, routeFixtures } from './testing/route-fixtures';
import type { Org, User } from './testing/route-fixtures';

/**
 * Secret Notes, end to end through the route handlers, against PGlite, with the
 * client's real cryptography on both sides of every request and an in-memory
 * R2 bucket. What is pinned: who may reach which page, the plan's ceilings, the
 * revision check, recoverable against private (and the switch between them),
 * organisation sharing and the re-key it forces, files, and one-time links.
 */

const context = vi.hoisted(() => ({ workerContext: vi.fn(), createServiceContext: vi.fn() }));
const actor = vi.hoisted(() => ({
  authenticate: vi.fn(),
  assertCsrf: vi.fn(),
  isUnlocked: vi.fn(() => true),
}));
const auditSink = vi.hoisted(() => ({ write: vi.fn() }));
const logging = vi.hoisted(() => ({ createRequestLog: vi.fn() }));

vi.mock('./context', () => context);
vi.mock('./actor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./actor')>()),
  ...actor,
}));
vi.mock('./audit-sink', () => ({
  DatabaseAuditSink: class {
    write = auditSink.write;
  },
}));
vi.mock('./logging', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./logging')>()),
  createRequestLog: logging.createRequestLog,
}));

type Handler = (
  request: Request,
  args: { params: Promise<Record<string, string>> },
) => Promise<Response>;
type Module = Partial<Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', Handler>>;

const modules = {
  list: (await import('@/app/api/notes/route')) as Module,
  notebook: (await import('@/app/api/notes/notebook/route')) as Module,
  finish: (await import('@/app/api/notes/notebook/finish-rekey/route')) as Module,
  recover: (await import('@/app/api/notes/notebook/recover/route')) as Module,
  pages: (await import('@/app/api/notes/pages/route')) as Module,
  page: (await import('@/app/api/notes/pages/[pageId]/route')) as Module,
  restore: (await import('@/app/api/notes/pages/[pageId]/restore/route')) as Module,
  rekey: (await import('@/app/api/notes/pages/[pageId]/rekey/route')) as Module,
  file: (await import('@/app/api/notes/pages/[pageId]/files/[fileId]/route')) as Module,
  share: (await import('@/app/api/notes/shares/[shareId]/route')) as Module,
  publicShare: (await import('@/app/api/share/[shareId]/route')) as Module,
  publicOpen: (await import('@/app/api/share/[shareId]/open/route')) as Module,
  orgList: (await import('@/app/api/orgs/[orgSlug]/notes/route')) as Module,
  orgSettings: (await import('@/app/api/orgs/[orgSlug]/notes/settings/route')) as Module,
  orgRecover: (await import('@/app/api/orgs/[orgSlug]/notes/recover/route')) as Module,
  orgPages: (await import('@/app/api/orgs/[orgSlug]/notes/pages/route')) as Module,
  orgPage: (await import('@/app/api/orgs/[orgSlug]/notes/pages/[pageId]/route')) as Module,
  orgRekey: (await import('@/app/api/orgs/[orgSlug]/notes/pages/[pageId]/rekey/route')) as Module,
  orgGrants: (await import('@/app/api/orgs/[orgSlug]/notes/pages/[pageId]/grants/route')) as Module,
  orgGrant:
    (await import('@/app/api/orgs/[orgSlug]/notes/pages/[pageId]/grants/[userId]/route')) as Module,
};

let t: TestDatabase;
let envelope: EnvelopeService;
let deferred: Promise<unknown>[] = [];
let caller: Principal | null = null;
const bucket = new Map<string, Uint8Array>();
const f = routeFixtures({ t: () => t, envelope: () => envelope, deferred: () => deferred });

/** An R2 bucket in memory: the three calls the notes service makes. */
const NOTES_BUCKET = {
  put: async (key: string, value: Uint8Array) => {
    bucket.set(key, new Uint8Array(value));
    return null;
  },
  get: async (key: string) => {
    const value = bucket.get(key);
    return value ? { arrayBuffer: async () => value.slice().buffer } : null;
  },
  delete: async (keys: string | string[]) => {
    for (const key of Array.isArray(keys) ? keys : [keys]) bucket.delete(key);
  },
};

beforeAll(async () => {
  t = await createTestDatabase();
  const rootKeys = JSON.stringify({ '1': toBase64Url(generateKeyBytes()) });
  envelope = new EnvelopeService(new InMemoryKeyProvider(parseRootKeyMaterial(rootKeys, 1)));
}, TEST_DATABASE_TIMEOUT_MS);

afterAll(async () => {
  await t.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  deferred = [];
  caller = null;
  const env = { XECRET_PUBLIC_URL: ORIGIN, XECRET_ENV: 'test', NOTES_BUCKET };
  logging.createRequestLog.mockImplementation((_env: unknown, base: Record<string, unknown>) =>
    createLogger({
      sink: { write: () => {}, flush: () => Promise.resolve() },
      minimum: 'error',
      base,
    }),
  );
  context.workerContext.mockImplementation(async () => ({ env, ctx: { waitUntil: () => {} } }));
  context.createServiceContext.mockImplementation(
    async (
      request: Request,
      _w: unknown,
      requestId: string,
      log: RequestLog,
      startedAt: number,
    ) => ({
      env,
      db: t.db,
      envelope,
      meta: {
        requestId,
        rayId: null,
        ipAddress: '203.0.113.5',
        userAgent: 'vitest',
        method: request.method,
        path: new URL(request.url).pathname,
        startedAt,
      },
      log: log.logger,
      bindLog: log.bind,
      waitUntil: (promise: Promise<unknown>) => void deferred.push(promise),
      settled: () => Promise.allSettled(deferred),
      dispose: () => {},
    }),
  );
  actor.authenticate.mockImplementation(async () => {
    if (caller === null) throw errors.unauthenticated('no credential');
    return { principal: caller, source: caller.kind === 'user' ? 'cookie' : 'bearer' };
  });
  auditSink.write.mockImplementation(async () => {});
});

/* ── calling a route ──────────────────────────────────────────────────────── */

interface Answer {
  status: number;
  json: Record<string, unknown> & { error?: { code: string; message: string } };
  bytes: Uint8Array;
}

async function call(
  module: Module,
  method: keyof Module,
  params: Record<string, string>,
  options: { body?: unknown; bytes?: Uint8Array; query?: Record<string, string> } = {},
): Promise<Answer> {
  const url = new URL('/api/notes', ORIGIN);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
  const handler = module[method];
  if (!handler) throw new Error(`no ${method} handler`);
  const response = await handler(
    new Request(url, {
      method,
      headers: {
        origin: ORIGIN,
        'content-type': options.bytes ? 'application/octet-stream' : 'application/json',
      },
      ...(options.bytes
        ? { body: options.bytes as Uint8Array<ArrayBuffer> }
        : options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
    }),
    { params: Promise.resolve(params) },
  );
  await Promise.allSettled(deferred);
  const raw = new Uint8Array(await response.arrayBuffer());
  let json: Answer['json'] = {};
  try {
    json = JSON.parse(new TextDecoder().decode(raw)) as Answer['json'];
  } catch {
    // A binary answer.
  }
  return { status: response.status, json, bytes: raw };
}

/* ── fixtures ─────────────────────────────────────────────────────────────── */

/** A vault with a real X25519 keypair, so what is sealed to it really opens. */
async function vaultFor(user: User): Promise<KeyPair> {
  const pair = generateEncryptionKeyPair();
  await t.pg.query(`delete from user_keys where user_id = $1`, [user.id]);
  await t.pg.query(
    `insert into user_keys
       (user_id, enc_public_key, enc_private_key_enc, sign_public_key, sign_private_key_enc,
        kdf_salt, kdf_params, unlock_verifier_hash, uk_unlock_verifier_hash)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      user.id,
      pair.publicKey,
      new TextEncoder().encode(`xk2.gcm.${'A'.repeat(80)}`),
      new Uint8Array(32),
      new TextEncoder().encode(`xk2.gcm.${'A'.repeat(80)}`),
      new Uint8Array(16),
      JSON.stringify({ alg: 'argon2id', v: 19, m: 19456, t: 1, p: 1, len: 32 }),
      new Uint8Array(32),
      new Uint8Array(32),
    ],
  );
  return pair;
}

const titleOf = (text: string) => JSON.stringify({ title: text, icon: null });
const bodyOf = (text: string) =>
  JSON.stringify({
    v: 1,
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  });

/** A person with a vault and a notebook in the given mode. */
async function personWithNotebook(mode: 'recoverable' | 'private') {
  const org = await f.seedOrg('free');
  const user = org.owner;
  const pair = await vaultFor(user);
  caller = f.sessionOf(user);
  const notebookKey = generateNoteKey();
  const created = await call(
    modules.notebook,
    'POST',
    {},
    {
      body: {
        recoveryMode: mode,
        sealedKey: await sealNotebookKey({
          ownerPublicKey: pair.publicKey,
          userId: user.id,
          keyVersion: 1,
          notebookKey,
        }),
        sealedTo: toBase64Url(pair.publicKey),
        ...(mode === 'recoverable' ? { notebookKey: toBase64Url(notebookKey) } : {}),
      },
    },
  );
  expect(created.status).toBe(201);
  return { org, user, pair, notebookKey };
}

async function createPersonalPage(notebookKey: Uint8Array, notebookKeyVersion = 1, text = 'Bank') {
  const pageId = uuidv7();
  const pageKey = generateNoteKey();
  const page = { pageId, keyVersion: 1 };
  const answer = await call(
    modules.pages,
    'POST',
    {},
    {
      body: {
        id: pageId,
        parentId: null,
        position: 1,
        encTitle: await encryptNoteField({ pageKey, page, field: 'title', text: titleOf(text) }),
        encBody: await encryptNoteField({ pageKey, page, field: 'body', text: bodyOf('secret') }),
        wrappedKey: await wrapPageKey({
          notebookKey: notebookKey as Uint8Array<ArrayBuffer>,
          notebookKeyVersion,
          page,
          pageKey,
        }),
        notebookKeyVersion,
      },
    },
  );
  return { pageId, pageKey, answer };
}

/* ── the personal notebook ────────────────────────────────────────────────── */

describe('a personal notebook', () => {
  it('starts unchosen, on the plan of the organisations its owner owns', async () => {
    const org = await f.seedOrg('free');
    await vaultFor(org.owner);
    caller = f.sessionOf(org.owner);
    const listing = await call(modules.list, 'GET', {});
    expect(listing.status).toBe(200);
    expect(listing.json['notebook']).toBeNull();
    expect(listing.json['usage']).toMatchObject({ plan: 'free', pages: { used: 0, limit: 20 } });

    await f.setPlan(org.orgId, 'pro');
    const pro = await call(modules.list, 'GET', {});
    expect(pro.json['usage']).toMatchObject({ plan: 'pro', pages: { limit: 500 } });
  });

  it('holds pages only its owner can open, and the round trip decrypts', async () => {
    const { user, pair, notebookKey } = await personWithNotebook('private');
    const { pageId, answer } = await createPersonalPage(notebookKey, 1, 'Google backup codes');
    expect(answer.status).toBe(201);

    const listing = await call(modules.list, 'GET', {});
    const notebook = listing.json['notebook'] as { sealedKey: string; sealedToCurrent: boolean };
    expect(notebook.sealedToCurrent).toBe(true);
    const [summary] = listing.json['pages'] as {
      id: string;
      wrappedKey: string;
      encTitle: string;
    }[];
    expect(summary?.id).toBe(pageId);

    // Everything the server handed back opens with the owner's private key alone.
    const nk = await openNotebookKey({
      ownerPrivateKey: pair.privateKey,
      userId: user.id,
      keyVersion: 1,
      blob: notebook.sealedKey,
    });
    const pk = await unwrapPageKey({
      notebookKey: nk,
      notebookKeyVersion: 1,
      page: { pageId, keyVersion: 1 },
      blob: summary!.wrappedKey,
    });
    const title = await decryptNoteField({
      pageKey: pk,
      page: { pageId, keyVersion: 1 },
      field: 'title',
      blob: summary!.encTitle,
    });
    expect(JSON.parse(title)).toMatchObject({ title: 'Google backup codes' });

    // Somebody else asking for the page by id gets the same answer as no page.
    const stranger = await f.seedOrg('free');
    caller = f.sessionOf(stranger.owner);
    expect((await call(modules.page, 'GET', { pageId })).status).toBe(404);

    // And no machine credential reaches a notebook at all.
    caller = f.cliTokenOf(user, stranger.orgId);
    expect((await call(modules.list, 'GET', {})).status).toBe(403);
  });

  it('saves only from the revision it was opened at', async () => {
    const { notebookKey } = await personWithNotebook('private');
    const { pageId, pageKey } = await createPersonalPage(notebookKey);
    const page = { pageId, keyVersion: 1 };
    const save = async (expectedRevision: number) =>
      call(
        modules.page,
        'PATCH',
        { pageId },
        {
          body: {
            expectedRevision,
            encBody: await encryptNoteField({ pageKey, page, field: 'body', text: bodyOf('new') }),
            fileIds: [],
          },
        },
      );

    expect((await save(1)).json).toMatchObject({ revision: 2 });
    const stale = await save(1);
    expect(stale.status).toBe(409);
    expect(stale.json.error?.message).toMatch(/changed somewhere else/);
  });

  it('refuses the page past the plan’s ceiling, and not one sooner', async () => {
    const { user, notebookKey } = await personWithNotebook('private');
    // Nineteen seeded straight into the table, then the twentieth and the
    // twenty-first through the route.
    for (let index = 0; index < 19; index += 1) {
      await t.pg.query(
        `insert into note_pages (id, owner_user_id, created_by, enc_title, enc_body, wrapped_key, notebook_key_version)
         values ($1, $2, $2, $3, $3, $3, 1)`,
        [uuidv7(), user.id, new TextEncoder().encode('xk2.gcm.x')],
      );
    }
    expect((await createPersonalPage(notebookKey)).answer.status).toBe(201);
    const refused = (await createPersonalPage(notebookKey)).answer;
    expect(refused.status).toBe(403);
    expect(refused.json.error?.code).toBe('plan_limit');
  });

  it('moves pages to the Trash, out of the count, and back', async () => {
    const { notebookKey } = await personWithNotebook('private');
    const { pageId } = await createPersonalPage(notebookKey);

    expect((await call(modules.page, 'DELETE', { pageId })).json).toMatchObject({ trashed: 1 });
    expect((await call(modules.list, 'GET', {})).json['usage']).toMatchObject({
      pages: { used: 0 },
    });
    expect((await call(modules.restore, 'POST', { pageId })).json).toMatchObject({ restored: 1 });

    // Deleted for good only from the Trash.
    expect(
      (await call(modules.page, 'DELETE', { pageId }, { query: { permanent: '1' } })).status,
    ).toBe(409);
    await call(modules.page, 'DELETE', { pageId });
    expect(
      (await call(modules.page, 'DELETE', { pageId }, { query: { permanent: '1' } })).status,
    ).toBe(200);
  });

  it('stores files it cannot read, checks their shape, and counts them', async () => {
    const { notebookKey } = await personWithNotebook('private');
    const { pageId } = await createPersonalPage(notebookKey);
    const fileId = uuidv7();
    const object = await encryptNoteFile({
      fileKey: generateNoteKey(),
      fileId,
      bytes: new Uint8Array(4096),
    });

    const stored = await call(
      modules.file,
      'PUT',
      { pageId, fileId },
      { bytes: object, query: { kind: 'image' } },
    );
    expect(stored.status).toBe(201);
    expect(bucket.get(`files/${fileId}`)).toEqual(object);

    const fetched = await call(modules.file, 'GET', { pageId, fileId });
    expect(fetched.bytes).toEqual(object);

    const notOurs = await call(
      modules.file,
      'PUT',
      { pageId, fileId: uuidv7() },
      {
        bytes: new Uint8Array(100),
        query: { kind: 'image' },
      },
    );
    expect(notOurs.status).toBe(400);

    const usage = (await call(modules.list, 'GET', {})).json['usage'] as {
      storage: { usedBytes: number };
    };
    expect(usage.storage.usedBytes).toBe(object.length);
  });
});

/* ── recoverable and private ──────────────────────────────────────────────── */

describe('recoverable against private', () => {
  it('a recoverable notebook comes back after a vault reset; a private one does not', async () => {
    const recoverable = await personWithNotebook('recoverable');
    const fresh = await vaultFor(recoverable.user);
    const before = await call(modules.list, 'GET', {});
    expect(before.json['notebook']).toMatchObject({
      sealedToCurrent: false,
      recoveryMode: 'recoverable',
    });

    expect((await call(modules.recover, 'POST', {})).json).toMatchObject({ outcome: 'resealed' });
    const after = (await call(modules.list, 'GET', {})).json['notebook'] as {
      sealedKey: string;
      sealedToCurrent: boolean;
    };
    expect(after.sealedToCurrent).toBe(true);
    // The very same notebook key, now sealed to the new vault.
    const reopened = await openNotebookKey({
      ownerPrivateKey: fresh.privateKey,
      userId: recoverable.user.id,
      keyVersion: 1,
      blob: after.sealedKey,
    });
    expect(reopened).toEqual(recoverable.notebookKey);

    const priv = await personWithNotebook('private');
    await vaultFor(priv.user);
    const refused = await call(modules.recover, 'POST', {});
    expect(refused.status).toBe(409);
    expect(refused.json.error?.message).toMatch(/not_recoverable/);
  });

  it('switching to private drops the escrow at once and re-keys every page', async () => {
    const { user, pair, notebookKey } = await personWithNotebook('recoverable');
    const { pageId, pageKey } = await createPersonalPage(notebookKey);

    const newKey = generateNoteKey();
    const begun = await call(
      modules.notebook,
      'PATCH',
      {},
      {
        body: {
          recoveryMode: 'private',
          fromKeyVersion: 1,
          sealedKey: await sealNotebookKey({
            ownerPublicKey: pair.publicKey,
            userId: user.id,
            keyVersion: 2,
            notebookKey: newKey,
          }),
          sealedTo: toBase64Url(pair.publicKey),
        },
      },
    );
    expect(begun.json['notebook']).toMatchObject({
      recoveryMode: 'private',
      keyVersion: 2,
      previous: { keyVersion: 1 },
    });
    const escrow = await t.pg.query<{ escrow_ciphertext: unknown }>(
      `select escrow_ciphertext from note_notebooks where user_id = $1`,
      [user.id],
    );
    expect(escrow.rows[0]?.escrow_ciphertext).toBeNull();

    // Not finished while a page is still under the old generation.
    expect((await call(modules.finish, 'POST', {})).status).toBe(409);

    const freshPageKey = generateNoteKey();
    const next = { pageId, keyVersion: 2 };
    const rekeyed = await call(
      modules.rekey,
      'POST',
      { pageId },
      {
        body: {
          fromNotebookKeyVersion: 1,
          toNotebookKeyVersion: 2,
          wrappedKey: await wrapPageKey({
            notebookKey: newKey,
            notebookKeyVersion: 2,
            page: next,
            pageKey: freshPageKey,
          }),
          encTitle: await encryptNoteField({
            pageKey: freshPageKey,
            page: next,
            field: 'title',
            text: titleOf('Bank'),
          }),
          encBody: await encryptNoteField({
            pageKey: freshPageKey,
            page: next,
            field: 'body',
            text: bodyOf('secret'),
          }),
        },
      },
    );
    expect(rekeyed.status).toBe(200);
    expect(pageKey).not.toEqual(freshPageKey);
    expect((await call(modules.finish, 'POST', {})).json['notebook']).toMatchObject({
      previous: null,
    });

    // And it cannot be recovered from escrow any more: there is none.
    await vaultFor(user);
    expect((await call(modules.recover, 'POST', {})).status).toBe(409);
  });
});

/* ── an organisation's shared notes ───────────────────────────────────────── */

async function orgPage(org: Org, owner: KeyPair, escrow: boolean) {
  const pageId = uuidv7();
  const pageKey = generateNoteKey();
  const page = { pageId, keyVersion: 1 };
  const answer = await call(
    modules.orgPages,
    'POST',
    { orgSlug: org.orgId },
    {
      body: {
        id: pageId,
        parentId: null,
        position: 1,
        encTitle: await encryptNoteField({
          pageKey,
          page,
          field: 'title',
          text: titleOf('Root account'),
        }),
        encBody: await encryptNoteField({ pageKey, page, field: 'body', text: bodyOf('codes') }),
        sealedKey: await sealPageGrant({
          recipientPublicKey: owner.publicKey,
          recipientUserId: org.owner.id,
          page,
          pageKey,
        }),
        sealedTo: toBase64Url(owner.publicKey),
        ...(escrow ? { pageKey: toBase64Url(pageKey) } : {}),
      },
    },
  );
  return { pageId, pageKey, answer };
}

describe('an organisation’s shared notes', () => {
  it('are set up by an admin first, then shared page by page, and re-keyed when somebody loses access', async () => {
    const org = await f.seedOrg('free');
    const ownerPair = await vaultFor(org.owner);
    const member = await f.seedMember(org, 'developer');
    const memberPair = await vaultFor(member);

    caller = f.sessionOf(org.owner);
    expect((await orgPage(org, ownerPair, false)).answer.status).toBe(409);

    caller = f.sessionOf(member);
    expect(
      (
        await call(
          modules.orgSettings,
          'PUT',
          { orgSlug: org.orgId },
          { body: { recoveryMode: 'private', allowShareLinks: true } },
        )
      ).status,
    ).toBe(403);

    caller = f.sessionOf(org.owner);
    await call(
      modules.orgSettings,
      'PUT',
      { orgSlug: org.orgId },
      { body: { recoveryMode: 'private', allowShareLinks: true } },
    );
    const { pageId, pageKey } = await orgPage(org, ownerPair, false);

    // Not shared with the member yet: they cannot see it.
    caller = f.sessionOf(member);
    expect((await call(modules.orgPage, 'GET', { orgSlug: org.orgId, pageId })).status).toBe(404);

    caller = f.sessionOf(org.owner);
    const shared = await call(
      modules.orgGrants,
      'PUT',
      { orgSlug: org.orgId, pageId },
      {
        body: {
          grants: [
            {
              userId: member.id,
              role: 'viewer',
              keyVersion: 1,
              sealedKey: await sealPageGrant({
                recipientPublicKey: memberPair.publicKey,
                recipientUserId: member.id,
                page: { pageId, keyVersion: 1 },
                pageKey,
              }),
              sealedTo: toBase64Url(memberPair.publicKey),
            },
          ],
        },
      },
    );
    expect(shared.status).toBe(200);

    caller = f.sessionOf(member);
    const seen = await call(modules.orgPage, 'GET', { orgSlug: org.orgId, pageId });
    const grant = (seen.json['page'] as { grant: { sealedKey: string } }).grant;
    const opened = await openPageGrant({
      recipientPrivateKey: memberPair.privateKey,
      recipientUserId: member.id,
      page: { pageId, keyVersion: 1 },
      blob: grant.sealedKey,
    });
    expect(opened).toEqual(pageKey);

    // A viewer reads and does not write.
    const write = await call(
      modules.orgPage,
      'PATCH',
      { orgSlug: org.orgId, pageId },
      {
        body: {
          expectedRevision: 1,
          encBody: await encryptNoteField({
            pageKey,
            page: { pageId, keyVersion: 1 },
            field: 'body',
            text: bodyOf('x'),
          }),
          fileIds: [],
        },
      },
    );
    expect(write.status).toBe(403);

    // Withdrawn: the page takes no content until it has a new key.
    caller = f.sessionOf(org.owner);
    await call(modules.orgGrant, 'DELETE', { orgSlug: org.orgId, pageId, userId: member.id });
    const blocked = await call(
      modules.orgPage,
      'PATCH',
      { orgSlug: org.orgId, pageId },
      {
        body: {
          expectedRevision: 1,
          encBody: await encryptNoteField({
            pageKey,
            page: { pageId, keyVersion: 1 },
            field: 'body',
            text: bodyOf('x'),
          }),
          fileIds: [],
        },
      },
    );
    expect(blocked.status).toBe(409);

    const freshKey = generateNoteKey();
    const next = { pageId, keyVersion: 2 };
    const rekeyed = await call(
      modules.orgRekey,
      'POST',
      { orgSlug: org.orgId, pageId },
      {
        body: {
          fromKeyVersion: 1,
          encTitle: await encryptNoteField({
            pageKey: freshKey,
            page: next,
            field: 'title',
            text: titleOf('Root account'),
          }),
          encBody: await encryptNoteField({
            pageKey: freshKey,
            page: next,
            field: 'body',
            text: bodyOf('codes'),
          }),
          grants: [
            {
              userId: org.owner.id,
              sealedKey: await sealPageGrant({
                recipientPublicKey: ownerPair.publicKey,
                recipientUserId: org.owner.id,
                page: next,
                pageKey: freshKey,
              }),
              sealedTo: toBase64Url(ownerPair.publicKey),
            },
          ],
        },
      },
    );
    expect(rekeyed.json).toMatchObject({ keyVersion: 2 });
  });

  it('kept recoverable, gives a member whose vault was reset their pages back', async () => {
    const org = await f.seedOrg('free');
    // Every organisation has a master key from its creation; the escrow sits under it.
    const orgKey = await envelope.createOrgKey(org.orgId);
    await t.pg.query(
      `insert into org_keys (id, org_id, version, wrapped_key, wrap_iv, root_key_version) values ($1, $2, 1, $3, $4, $5)`,
      [crypto.randomUUID(), org.orgId, orgKey.ciphertext, orgKey.iv, orgKey.rootKeyVersion],
    );
    const ownerPair = await vaultFor(org.owner);
    caller = f.sessionOf(org.owner);
    await call(
      modules.orgSettings,
      'PUT',
      { orgSlug: org.orgId },
      { body: { recoveryMode: 'recoverable', allowShareLinks: true } },
    );

    // Recoverable means the page key must come with the page.
    expect((await orgPage(org, ownerPair, false)).answer.status).toBe(400);

    const { pageId, pageKey, answer } = await orgPage(org, ownerPair, true);
    expect(answer.status).toBe(201);
    const fresh = await vaultFor(org.owner);
    const recovered = await call(modules.orgRecover, 'POST', { orgSlug: org.orgId });
    expect(recovered.json).toMatchObject({ resealed: 1 });

    const seen = await call(modules.orgPage, 'GET', { orgSlug: org.orgId, pageId });
    const grant = (seen.json['page'] as { grant: { sealedKey: string } }).grant;
    expect(
      await openPageGrant({
        recipientPrivateKey: fresh.privateKey,
        recipientUserId: org.owner.id,
        page: { pageId, keyVersion: 1 },
        blob: grant.sealedKey,
      }),
    ).toEqual(pageKey);
  });
});

/* ── one-time links ───────────────────────────────────────────────────────── */

describe('a one-time link', () => {
  it('opens once, for the fragment-holder alone, and its payload goes with it', async () => {
    const { notebookKey } = await personWithNotebook('private');
    const { pageId } = await createPersonalPage(notebookKey);
    const shareId = uuidv7();
    const secret = generateNoteKey();
    const secrets = await deriveShareSecrets({ secret });
    const object = await encryptSharePayload({
      shareKey: secrets.key,
      shareId,
      bytes: new TextEncoder().encode('{"v":1}'),
    });
    const verifierHash = new Uint8Array(await crypto.subtle.digest('SHA-256', secrets.verifier));

    const made = await call(
      modules.share,
      'PUT',
      { shareId },
      {
        bytes: object,
        query: {
          expiresInHours: '24',
          maxViews: '1',
          verifierHash: toBase64Url(verifierHash),
          pageId,
        },
      },
    );
    expect(made.status).toBe(201);

    caller = null;
    expect((await call(modules.publicShare, 'GET', { shareId })).json).toMatchObject({
      available: true,
      viewsLeft: 1,
    });

    const wrong = await call(
      modules.publicOpen,
      'POST',
      { shareId },
      { body: { verifier: toBase64Url(generateNoteKey()) } },
    );
    expect(wrong.status).toBe(403);
    expect(wrong.json.error).toMatchObject({ attemptsLeft: 4 });

    const opened = await call(
      modules.publicOpen,
      'POST',
      { shareId },
      { body: { verifier: toBase64Url(secrets.verifier) } },
    );
    expect(opened.status).toBe(200);
    expect(opened.bytes).toEqual(object);
    expect(bucket.has(`shares/${shareId}`)).toBe(false);

    expect(
      (
        await call(
          modules.publicOpen,
          'POST',
          { shareId },
          { body: { verifier: toBase64Url(secrets.verifier) } },
        )
      ).status,
    ).toBe(404);
    expect((await call(modules.publicShare, 'GET', { shareId })).json).toEqual({
      available: false,
    });
  });
});
