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
import type { Bytes, KeyPair } from '@xecret/core/crypto/client';
import { generateToken, hashToken } from '@xecret/core/auth';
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
 * organisation sharing and the re-key it forces, files, and one-time links —
 * and the review's findings: a page beneath another stays its manager's, a
 * re-key is a manager's unless the page is due one, an escrow copy is an
 * editor's to give and never replaced, a link id cannot be taken over, and a
 * link is used up by wrong passcodes only, never by a wrong link.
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
  orgEscrow: (await import('@/app/api/orgs/[orgSlug]/notes/pages/[pageId]/escrow/route')) as Module,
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

/**
 * What `POST /api/auth/reauth/verify` leaves behind once this session has
 * signed in again and entered the emailed code: a live, unspent proof.
 */
async function reauthProofFor(principal: Principal | null): Promise<string> {
  if (principal?.kind !== 'user') throw new Error('only a person signs in again');
  const { token, hash } = await generateToken('reauthProof');
  await t.pg.query(
    `insert into sessions (id, user_id, token_hash, expires_at)
     values ($1, $2, $3, now() + interval '1 day')`,
    [principal.sessionId, principal.user.id, await hashToken(uuidv7())],
  );
  await t.pg.query(
    `insert into reauthentications
       (id, user_id, session_id, signed_in_at, code_sent_at, proof_hash, proof_expires_at)
     values ($1, $2, $3, now(), now(), $4, now() + interval '5 minutes')`,
    [uuidv7(), principal.user.id, principal.sessionId, hash],
  );
  return token;
}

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

async function createPersonalPage(
  notebookKey: Uint8Array,
  notebookKeyVersion = 1,
  text = 'Bank',
  place: { kind?: 'page' | 'folder'; parentId?: string | null } = {},
) {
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
        ...(place.kind ? { kind: place.kind } : {}),
        parentId: place.parentId ?? null,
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
    const save = async (expectedRevision: number, keyVersion = 1) =>
      call(
        modules.page,
        'PATCH',
        { pageId },
        {
          body: {
            expectedRevision,
            keyVersion,
            encBody: await encryptNoteField({ pageKey, page, field: 'body', text: bodyOf('new') }),
            fileIds: [],
          },
        },
      );

    expect((await save(1)).json).toMatchObject({ revision: 2 });
    const stale = await save(1);
    expect(stale.status).toBe(409);
    expect(stale.json.error?.message).toMatch(/changed somewhere else/);

    // A body under a key generation the page does not have is one nobody can
    // open: refused before the revision is even looked at.
    const wrongKey = await save(2, 2);
    expect(wrongKey.status).toBe(409);
    expect(wrongKey.json.error?.message).toMatch(/^key_changed:/);
  });

  it('keeps pages in folders, and folders out of the page count', async () => {
    const { notebookKey } = await personWithNotebook('private');
    const folder = await createPersonalPage(notebookKey, 1, 'Banking', { kind: 'folder' });
    expect(folder.answer.status).toBe(201);
    const inside = await createPersonalPage(notebookKey, 1, 'HDFC', { parentId: folder.pageId });
    expect(inside.answer.status).toBe(201);

    // A page holds no pages.
    const underPage = await createPersonalPage(notebookKey, 1, 'Card', {
      parentId: inside.pageId,
    });
    expect(underPage.answer.status).toBe(409);
    expect(underPage.answer.json.error?.message).toMatch(/inside folders/);

    // Only the page counts towards the plan.
    const listing = await call(modules.list, 'GET', {});
    expect(listing.json['usage']).toMatchObject({ pages: { used: 1 } });
    const kinds = (listing.json['pages'] as { id: string; kind: string }[]).map(
      (page) => `${page.id === folder.pageId ? 'folder' : 'page'}:${page.kind}`,
    );
    expect(kinds.sort()).toEqual(['folder:folder', 'page:page']);

    // A folder is neither pinned nor given files.
    expect(
      (await call(modules.page, 'PATCH', { pageId: folder.pageId }, { body: { pinned: true } }))
        .status,
    ).toBe(400);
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

    const usedBefore = (
      (await call(modules.list, 'GET', {})).json['usage'] as { storage: { usedBytes: number } }
    ).storage.usedBytes;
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
    // The page's own encrypted text counts too; the file adds exactly its size.
    expect(usedBefore).toBeGreaterThan(0);
    expect(usage.storage.usedBytes - usedBefore).toBe(object.length);
  });

  it('refuses a body for a folder, an empty change, and a malformed address', async () => {
    const { notebookKey } = await personWithNotebook('private');
    const folder = await createPersonalPage(notebookKey, 1, 'Banking', { kind: 'folder' });
    const page = { pageId: folder.pageId, keyVersion: 1 };
    const withBody = await call(
      modules.page,
      'PATCH',
      { pageId: folder.pageId },
      {
        body: {
          expectedRevision: 1,
          keyVersion: 1,
          encBody: await encryptNoteField({
            pageKey: folder.pageKey,
            page,
            field: 'body',
            text: bodyOf('a page’s worth of writing'),
          }),
          fileIds: [],
        },
      },
    );
    expect(withBody.status).toBe(400);
    // Its name, though, is saved.
    const renamed = await call(
      modules.page,
      'PATCH',
      { pageId: folder.pageId },
      {
        body: {
          expectedRevision: 1,
          keyVersion: 1,
          encTitle: await encryptNoteField({
            pageKey: folder.pageKey,
            page,
            field: 'title',
            text: titleOf('Bank'),
          }),
        },
      },
    );
    expect(renamed.json).toMatchObject({ revision: 2 });

    const { pageId } = await createPersonalPage(notebookKey);
    expect((await call(modules.page, 'PATCH', { pageId }, { body: {} })).status).toBe(400);
    expect((await call(modules.page, 'GET', { pageId: '%E0%A4%A' })).status).toBe(404);
  });
});

/* ── recoverable and private ──────────────────────────────────────────────── */

describe('recoverable against private', () => {
  it('is deleted whole only after signing in again and the emailed code, once', async () => {
    const { notebookKey } = await personWithNotebook('private');
    await createPersonalPage(notebookKey);
    const remove = (body: unknown) => call(modules.notebook, 'DELETE', {}, { body });

    // The old typed phrase is no longer enough, and nor is a proof never issued.
    expect((await remove({ confirm: 'delete my notes' })).status).toBe(422);
    const forged = await remove({ reauthProof: (await generateToken('reauthProof')).token });
    expect(forged.status).toBe(403);
    expect(forged.json.error?.message).toContain('before deleting all your notes');
    expect((await call(modules.list, 'GET', {})).json['notebook']).not.toBeNull();

    const proof = await reauthProofFor(caller);
    expect((await remove({ reauthProof: proof })).json).toEqual({ deleted: 1 });
    expect((await call(modules.list, 'GET', {})).json['notebook']).toBeNull();
    // Spent: the same proof deletes nothing a second time.
    expect((await remove({ reauthProof: proof })).status).toBe(403);
  });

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
          expectedRevision: 1,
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

async function orgPage(org: Org, owner: KeyPair, escrow: boolean, kind?: 'folder') {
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
        ...(kind ? { kind } : {}),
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

/** Shares an organisation page with a member, sealed to their real vault key. */
async function shareWith(
  org: Org,
  pageId: string,
  pageKey: Uint8Array,
  member: User,
  memberPair: KeyPair,
  role: 'viewer' | 'editor' | 'manager',
) {
  return call(
    modules.orgGrants,
    'PUT',
    { orgSlug: org.orgId, pageId },
    {
      body: {
        grants: [
          {
            userId: member.id,
            role,
            keyVersion: 1,
            sealedKey: await sealPageGrant({
              recipientPublicKey: memberPair.publicKey,
              recipientUserId: member.id,
              page: { pageId, keyVersion: 1 },
              pageKey: pageKey as Uint8Array<ArrayBuffer>,
            }),
            sealedTo: toBase64Url(memberPair.publicKey),
          },
        ],
      },
    },
  );
}

/** An organisation kept private, its owner and one member, each with a vault. */
async function privateOrgWithMember() {
  const org = await f.seedOrg('free');
  const ownerPair = await vaultFor(org.owner);
  const member = await f.seedMember(org, 'developer');
  const memberPair = await vaultFor(member);
  caller = f.sessionOf(org.owner);
  await call(
    modules.orgSettings,
    'PUT',
    { orgSlug: org.orgId },
    { body: { recoveryMode: 'private', allowShareLinks: true } },
  );
  return { org, ownerPair, member, memberPair };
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
          keyVersion: 1,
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
          keyVersion: 1,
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
    expect(blocked.json.error?.message).toMatch(/^rekey_due:/);

    const freshKey = generateNoteKey();
    const next = { pageId, keyVersion: 2 };
    const rekeyed = await call(
      modules.orgRekey,
      'POST',
      { orgSlug: org.orgId, pageId },
      {
        body: {
          fromKeyVersion: 1,
          expectedRevision: 1,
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

  it('keeps a page beneath another its own manager’s: deleting the parent does not reach it', async () => {
    const { org, ownerPair, member, memberPair } = await privateOrgWithMember();
    // The owner's page X, shared with the member to edit.
    const { pageId: x, pageKey: xKey } = await orgPage(org, ownerPair, false);
    expect((await shareWith(org, x, xKey, member, memberPair, 'editor')).status).toBe(200);

    // The member makes a page P of their own and moves X under it — an editor
    // of both may — then deletes P.
    caller = f.sessionOf(member);
    const { pageId: p, answer } = await orgPage(
      { ...org, owner: member },
      memberPair,
      false,
      'folder',
    );
    expect(answer.status).toBe(201);
    expect(
      (
        await call(
          modules.orgPage,
          'PATCH',
          { orgSlug: org.orgId, pageId: x },
          { body: { parentId: p, position: 1 } },
        )
      ).status,
    ).toBe(200);
    expect(
      (await call(modules.orgPage, 'DELETE', { orgSlug: org.orgId, pageId: p })).json,
    ).toMatchObject({ trashed: 1 });
    expect(
      (
        await call(
          modules.orgPage,
          'DELETE',
          { orgSlug: org.orgId, pageId: p },
          { query: { permanent: '1' } },
        )
      ).status,
    ).toBe(200);

    // X is the owner's to delete, not theirs: it lives on, at the top level.
    caller = f.sessionOf(org.owner);
    const seen = await call(modules.orgPage, 'GET', { orgSlug: org.orgId, pageId: x });
    expect(seen.status).toBe(200);
    expect(seen.json['page']).toMatchObject({ parentId: null, deletedAt: null });
  });

  it('puts a page under another only for somebody who can edit that other', async () => {
    const { org, ownerPair, member, memberPair } = await privateOrgWithMember();
    const { pageId: viewed, pageKey } = await orgPage(org, ownerPair, false);
    await shareWith(org, viewed, pageKey, member, memberPair, 'viewer');

    caller = f.sessionOf(member);
    const { pageId: mine, answer } = await orgPage({ ...org, owner: member }, memberPair, false);
    expect(answer.status).toBe(201);
    const moved = await call(
      modules.orgPage,
      'PATCH',
      { orgSlug: org.orgId, pageId: mine },
      { body: { parentId: viewed, position: 1 } },
    );
    expect(moved.status).toBe(404);
  });

  it('is re-keyed by a manager, or by an editor only when it is due one, and only to real vault keys', async () => {
    const { org, ownerPair, member, memberPair } = await privateOrgWithMember();
    const { pageId, pageKey } = await orgPage(org, ownerPair, false);
    await shareWith(org, pageId, pageKey, member, memberPair, 'editor');

    const rekeyBody = async (grants: { userId: string; pair: KeyPair; sealedTo: Bytes }[]) => {
      const freshKey = generateNoteKey();
      const next = { pageId, keyVersion: 2 };
      return {
        fromKeyVersion: 1,
        expectedRevision: 1,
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
        grants: await Promise.all(
          grants.map(async (grant) => ({
            userId: grant.userId,
            sealedKey: await sealPageGrant({
              recipientPublicKey: grant.pair.publicKey,
              recipientUserId: grant.userId,
              page: next,
              pageKey: freshKey,
            }),
            sealedTo: toBase64Url(grant.sealedTo),
          })),
        ),
      };
    };

    // An editor cannot re-key a page nobody lost access to: that would lock
    // the managers out on a whim.
    caller = f.sessionOf(member);
    const byEditor = await call(
      modules.orgRekey,
      'POST',
      { orgSlug: org.orgId, pageId },
      {
        body: await rekeyBody([
          { userId: member.id, pair: memberPair, sealedTo: memberPair.publicKey },
        ]),
      },
    );
    expect(byEditor.status).toBe(403);

    // A manager's re-key must seal to each member's real vault key: a box
    // claimed "current" over a key the member does not hold is refused.
    caller = f.sessionOf(org.owner);
    const impostor = generateEncryptionKeyPair();
    const forged = await call(
      modules.orgRekey,
      'POST',
      { orgSlug: org.orgId, pageId },
      {
        body: await rekeyBody([
          { userId: org.owner.id, pair: ownerPair, sealedTo: ownerPair.publicKey },
          { userId: member.id, pair: impostor, sealedTo: impostor.publicKey },
        ]),
      },
    );
    expect(forged.status).toBe(409);
    expect(forged.json.error?.message).toMatch(/^vault_changed:/);

    const real = await call(
      modules.orgRekey,
      'POST',
      { orgSlug: org.orgId, pageId },
      {
        body: await rekeyBody([
          { userId: org.owner.id, pair: ownerPair, sealedTo: ownerPair.publicKey },
          { userId: member.id, pair: memberPair, sealedTo: memberPair.publicKey },
        ]),
      },
    );
    expect(real.json).toMatchObject({ keyVersion: 2 });
  });

  it('takes an escrow copy from an editor alone, and never replaces one', async () => {
    const org = await f.seedOrg('free');
    const orgKey = await envelope.createOrgKey(org.orgId);
    await t.pg.query(
      `insert into org_keys (id, org_id, version, wrapped_key, wrap_iv, root_key_version) values ($1, $2, 1, $3, $4, $5)`,
      [crypto.randomUUID(), org.orgId, orgKey.ciphertext, orgKey.iv, orgKey.rootKeyVersion],
    );
    const ownerPair = await vaultFor(org.owner);
    const member = await f.seedMember(org, 'developer');
    const memberPair = await vaultFor(member);
    caller = f.sessionOf(org.owner);
    await call(
      modules.orgSettings,
      'PUT',
      { orgSlug: org.orgId },
      { body: { recoveryMode: 'recoverable', allowShareLinks: true } },
    );
    const { pageId, pageKey } = await orgPage(org, ownerPair, true);
    await shareWith(org, pageId, pageKey, member, memberPair, 'viewer');
    const stored = async () =>
      (
        await t.pg.query<{ escrow_ciphertext: Uint8Array }>(
          `select escrow_ciphertext from note_pages where id = $1`,
          [pageId],
        )
      ).rows[0]?.escrow_ciphertext;
    const before = await stored();
    expect(before).toBeTruthy();

    // A viewer cannot plant a key of their own for a later recovery to hand out.
    caller = f.sessionOf(member);
    const planted = await call(
      modules.orgEscrow,
      'POST',
      { orgSlug: org.orgId, pageId },
      { body: { keyVersion: 1, pageKey: toBase64Url(generateNoteKey()) } },
    );
    expect(planted.status).toBe(403);

    // And the manager offering a different key changes nothing: a copy stays.
    caller = f.sessionOf(org.owner);
    const again = await call(
      modules.orgEscrow,
      'POST',
      { orgSlug: org.orgId, pageId },
      { body: { keyVersion: 1, pageKey: toBase64Url(generateNoteKey()) } },
    );
    expect(again.json).toMatchObject({ escrowed: false });
    expect(await stored()).toEqual(before);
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

/** Makes a one-time link on a fresh page, with or without a passcode. */
async function makeLink(options: { passcode?: boolean; shareId?: string } = {}) {
  const { notebookKey } = await personWithNotebook('private');
  const { pageId } = await createPersonalPage(notebookKey);
  const shareId = options.shareId ?? uuidv7();
  const secret = generateNoteKey();
  // The Argon2id output a passcode stretches to; any 32 bytes stand in here.
  const passcodeKey = options.passcode ? generateNoteKey() : null;
  const secrets = await deriveShareSecrets({ secret, passcodeKey });
  const object = await encryptSharePayload({
    shareKey: secrets.key,
    shareId,
    bytes: new TextEncoder().encode('{"v":1}'),
  });
  const digest = async (bytes: Uint8Array) =>
    toBase64Url(
      new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)),
    );
  const made = await call(
    modules.share,
    'PUT',
    { shareId },
    {
      bytes: object,
      query: {
        expiresInHours: '24',
        maxViews: '1',
        verifierHash: await digest(secrets.verifier),
        pageId,
        ...(secrets.passcodeVerifier
          ? {
              passcodeSalt: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
              passcodeVerifierHash: await digest(secrets.passcodeVerifier),
            }
          : {}),
      },
    },
  );
  return { shareId, secrets, object, made, pageId };
}

const openWith = (shareId: string, verifier: Bytes, passcodeVerifier?: Bytes) =>
  call(
    modules.publicOpen,
    'POST',
    { shareId },
    {
      body: {
        verifier: toBase64Url(verifier),
        ...(passcodeVerifier ? { passcodeVerifier: toBase64Url(passcodeVerifier) } : {}),
      },
    },
  );

describe('a one-time link', () => {
  it('opens once, for the fragment-holder alone, and its payload goes with it', async () => {
    const { shareId, secrets, object, made } = await makeLink();
    expect(made.status).toBe(201);

    caller = null;
    expect((await call(modules.publicShare, 'GET', { shareId })).json).toMatchObject({
      available: true,
      viewsLeft: 1,
    });

    // A wrong link verifier — the id without its fragment — is refused, and
    // costs the link nothing however often it is tried.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const wrong = await openWith(shareId, generateNoteKey());
      expect(wrong.status).toBe(403);
      expect(wrong.json.error).toMatchObject({ reason: 'incomplete' });
      expect(wrong.json.error).not.toHaveProperty('attemptsLeft');
    }
    expect((await call(modules.publicShare, 'GET', { shareId })).json).toMatchObject({
      available: true,
    });

    const opened = await openWith(shareId, secrets.verifier);
    expect(opened.status).toBe(200);
    expect(opened.bytes).toEqual(object);
    expect(bucket.has(`shares/${shareId}`)).toBe(false);

    expect((await openWith(shareId, secrets.verifier)).status).toBe(404);
    expect((await call(modules.publicShare, 'GET', { shareId })).json).toEqual({
      available: false,
    });
  });

  it('counts wrong passcodes, from somebody holding the whole link, and the fifth ends it', async () => {
    const { shareId, secrets, made } = await makeLink({ passcode: true });
    expect(made.status).toBe(201);
    caller = null;

    // The right link with no passcode at all is a wrong passcode.
    const none = await openWith(shareId, secrets.verifier);
    expect(none.status).toBe(403);
    expect(none.json.error).toMatchObject({ reason: 'passcode', attemptsLeft: 4 });

    for (const left of [3, 2, 1]) {
      const wrong = await openWith(shareId, secrets.verifier, generateNoteKey());
      expect(wrong.json.error).toMatchObject({ reason: 'passcode', attemptsLeft: left });
    }
    const last = await openWith(shareId, secrets.verifier, generateNoteKey());
    expect(last.json.error).toMatchObject({ attemptsLeft: 0 });
    expect(bucket.has(`shares/${shareId}`)).toBe(false);

    // Ended: even the right passcode opens nothing now.
    expect((await openWith(shareId, secrets.verifier, secrets.passcodeVerifier!)).status).toBe(404);
  });

  it('opens with the right passcode', async () => {
    const { shareId, secrets, object } = await makeLink({ passcode: true });
    caller = null;
    const opened = await openWith(shareId, secrets.verifier, secrets.passcodeVerifier!);
    expect(opened.status).toBe(200);
    expect(opened.bytes).toEqual(object);
  });

  it('from an organisation, stops opening when the organisation switches links off', async () => {
    const org = await f.seedOrg('free');
    const ownerPair = await vaultFor(org.owner);
    caller = f.sessionOf(org.owner);
    await call(
      modules.orgSettings,
      'PUT',
      { orgSlug: org.orgId },
      { body: { recoveryMode: 'private', allowShareLinks: true } },
    );
    const { pageId } = await orgPage(org, ownerPair, false);
    const shareId = uuidv7();
    const secret = generateNoteKey();
    const secrets = await deriveShareSecrets({ secret });
    const object = await encryptSharePayload({
      shareKey: secrets.key,
      shareId,
      bytes: new TextEncoder().encode('{"v":1}'),
    });
    const verifierHash = toBase64Url(
      new Uint8Array(await crypto.subtle.digest('SHA-256', secrets.verifier)),
    );
    const made = await call(
      modules.share,
      'PUT',
      { shareId },
      {
        bytes: object,
        query: { expiresInHours: '24', maxViews: '1', verifierHash, pageId, orgId: org.orgId },
      },
    );
    expect(made.status).toBe(201);

    await call(
      modules.orgSettings,
      'PUT',
      { orgSlug: org.orgId },
      { body: { recoveryMode: 'private', allowShareLinks: false } },
    );
    caller = null;
    expect((await openWith(shareId, secrets.verifier)).status).toBe(404);
  });

  it('cannot be taken over by somebody else naming the same id', async () => {
    const first = await makeLink();
    expect(first.made.status).toBe(201);

    // Another person picks the same id: refused before anything is stored,
    // so the first link's payload is neither replaced nor deleted.
    const second = await makeLink({ shareId: first.shareId });
    expect(second.made.status).toBe(409);
    expect(bucket.get(`shares/${first.shareId}`)).toEqual(first.object);

    caller = null;
    const opened = await openWith(first.shareId, first.secrets.verifier);
    expect(opened.status).toBe(200);
    expect(opened.bytes).toEqual(first.object);
  });
});
