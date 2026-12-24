import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AuditRecord } from '@xecret/core/audit';
import { listReadAlertRecipients } from '@xecret/db/repositories';
import { createTestDatabase, TEST_DATABASE_TIMEOUT_MS } from '@xecret/db/testing';
import type { TestDatabase } from '@xecret/db/testing';
import type { Principal } from '@/server/actor';
import { createLogger } from '@/server/logging';
import type { RequestLog } from '@/server/logging';

/**
 * `GET` and `PATCH /api/auth/account/notifications`: the per-person switch
 * "Email me about new read locations" (migration 0038), invoked for real
 * against a database with every migration applied.
 *
 * Pinned: the default is on; a change is stored and read back; it takes the
 * person off the read-alert digest's recipients and nobody else; a CLI or
 * service token and a locked session may do neither; the body is validated;
 * and the change is audited against the primary organisation.
 */

const ORIGIN = 'https://xecret.test';

const context = vi.hoisted(() => ({ workerContext: vi.fn(), createServiceContext: vi.fn() }));
const actor = vi.hoisted(() => ({
  authenticate: vi.fn(),
  assertCsrf: vi.fn(),
  isUnlocked: vi.fn(() => true),
}));
const auditSink = vi.hoisted(() => ({ write: vi.fn() }));
const logging = vi.hoisted(() => ({ createRequestLog: vi.fn() }));

vi.mock('@/server/context', () => context);
vi.mock('@/server/actor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/actor')>()),
  ...actor,
}));
vi.mock('@/server/audit-sink', () => ({
  DatabaseAuditSink: class {
    write = auditSink.write;
  },
}));
vi.mock('@/server/logging', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/logging')>()),
  createRequestLog: logging.createRequestLog,
}));

const route = await import('./route');

let t: TestDatabase;
let audit: AuditRecord[] = [];
let caller: Principal;

beforeAll(async () => {
  t = await createTestDatabase();
}, TEST_DATABASE_TIMEOUT_MS);

afterAll(async () => {
  await t.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  audit = [];
  const env = { XECRET_PUBLIC_URL: ORIGIN, XECRET_ENV: 'test' };
  logging.createRequestLog.mockImplementation((_env: unknown, base: Record<string, unknown>) =>
    createLogger({
      sink: { write: () => {}, flush: () => Promise.resolve() },
      minimum: 'error',
      base,
    }),
  );
  context.workerContext.mockImplementation(async () => ({ env, ctx: { waitUntil: () => {} } }));
  context.createServiceContext.mockImplementation(
    async (request: Request, _w: unknown, requestId: string, log: RequestLog) => {
      const deferred: Promise<unknown>[] = [];
      return {
        env,
        db: t.db,
        envelope: {},
        meta: {
          requestId,
          rayId: null,
          ipAddress: '203.0.113.5',
          userAgent: 'vitest',
          method: request.method,
          path: new URL(request.url).pathname,
          startedAt: Date.now(),
        },
        log: log.logger,
        bindLog: log.bind,
        waitUntil: (promise: Promise<unknown>) => void deferred.push(promise),
        settled: () => Promise.allSettled(deferred),
        dispose: () => {},
      };
    },
  );
  actor.authenticate.mockImplementation(async () => ({
    principal: caller,
    source: caller.kind === 'user' ? 'cookie' : 'bearer',
  }));
  actor.isUnlocked.mockReturnValue(true);
  auditSink.write.mockImplementation(async (events: AuditRecord[]) => {
    audit.push(...events);
  });
});

interface Person {
  id: string;
  email: string;
}

async function seedUser(): Promise<Person> {
  const id = randomUUID();
  const email = `notify-${id.slice(0, 8)}@example.com`;
  await t.pg.query(
    `insert into users (id, workos_user_id, email, email_verified) values ($1, $2, $3, true)`,
    [id, `user_${id.slice(0, 8)}`, email],
  );
  return { id, email };
}

/** An organisation the person owns, so their account-level acts have somewhere to be audited. */
async function seedOrgOwnedBy(owner: Person): Promise<string> {
  const orgId = randomUUID();
  await t.pg.query(
    `insert into organizations (id, name, slug, created_by) values ($1, 'Acme', $2, $3)`,
    [orgId, `notify-${orgId.slice(0, 8)}`, owner.id],
  );
  await t.pg.query(
    `insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, 'owner')`,
    [randomUUID(), orgId, owner.id],
  );
  return orgId;
}

function sessionOf(user: Person): Principal {
  return {
    kind: 'user',
    sessionId: randomUUID(),
    user: {
      id: user.id,
      email: user.email,
      emailVerified: true,
      displayName: null,
      avatarUrl: null,
    },
    vaultUnlockedAt: new Date(),
    lastSeenAt: new Date(),
    vaultAutoLockMinutes: null,
    signIn: { method: 'password', ssoWorkosOrgId: null },
  };
}

const PATH = `${ORIGIN}/api/auth/account/notifications`;

async function get(): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await route.GET(new Request(PATH, { headers: { origin: ORIGIN } }), {
    params: Promise.resolve({}),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function patch(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await route.PATCH(
    new Request(PATH, {
      method: 'PATCH',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('the notification settings', () => {
  it('start with read-location emails on', async () => {
    caller = sessionOf(await seedUser());
    expect(await get()).toEqual({ status: 200, body: { preferences: { readAlertEmails: true } } });
  });

  it('switch the emails off for this person alone, and back on, auditing each change', async () => {
    const owner = await seedUser();
    const orgId = await seedOrgOwnedBy(owner);
    const admin = await seedUser();
    await t.pg.query(
      `insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, 'admin')`,
      [randomUUID(), orgId, admin.id],
    );
    caller = sessionOf(owner);

    expect(await patch({ readAlertEmails: false })).toEqual({
      status: 200,
      body: { preferences: { readAlertEmails: false } },
    });
    expect((await get()).body).toEqual({ preferences: { readAlertEmails: false } });
    // Off the digest's recipients; the admin still on them.
    expect((await listReadAlertRecipients(t.db, orgId, 10)).map((row) => row.email)).toEqual([
      admin.email,
    ]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      orgId,
      action: 'auth.profile_updated',
      outcome: 'success',
      resourceType: 'user',
      resourceId: owner.id,
      metadata: { reason: 'new read location emails switched off', source: 'dashboard' },
    });

    expect((await patch({ readAlertEmails: true })).body).toEqual({
      preferences: { readAlertEmails: true },
    });
    expect((await listReadAlertRecipients(t.db, orgId, 10)).map((row) => row.email).sort()).toEqual(
      [owner.email, admin.email].sort(),
    );
    expect(audit[1]).toMatchObject({
      metadata: { reason: 'new read location emails switched on' },
    });
  });

  it('audit the switch in every organisation where it changes who is told, and only those', async () => {
    const person = await seedUser();
    const owned = await seedOrgOwnedBy(person);
    const join = async (role: string, status = 'active') => {
      const orgId = await seedOrgOwnedBy(await seedUser());
      await t.pg.query(
        `insert into org_members (id, org_id, user_id, role, status) values ($1, $2, $3, $4, $5)`,
        [randomUUID(), orgId, person.id, role, status],
      );
      return orgId;
    };
    const administered = await join('admin');
    const developing = await join('developer');
    const suspended = await join('admin', 'suspended');
    caller = sessionOf(person);

    expect((await patch({ readAlertEmails: false })).status).toBe(200);

    const audited = audit.map((record) => record.orgId).sort();
    expect(audited).toEqual([owned, administered].sort());
    expect(audited).not.toContain(developing);
    expect(audited).not.toContain(suspended);
    for (const record of audit) {
      expect(record).toMatchObject({
        action: 'auth.profile_updated',
        resourceId: person.id,
        metadata: { reason: 'new read location emails switched off' },
      });
    }
  });

  it('audit against the primary organisation when the account administers none', async () => {
    const person = await seedUser();
    const orgId = await seedOrgOwnedBy(await seedUser());
    await t.pg.query(
      `insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, 'developer')`,
      [randomUUID(), orgId, person.id],
    );
    caller = sessionOf(person);

    expect((await patch({ readAlertEmails: false })).status).toBe(200);
    expect(audit.map((record) => record.orgId)).toEqual([orgId]);
  });

  it('refuse a body that does not say what to change, and anything else in it', async () => {
    caller = sessionOf(await seedUser());
    expect((await patch({})).status).toBe(422);
    expect((await patch({ readAlertEmails: 'no' })).status).toBe(422);
    expect((await patch({ readAlertEmails: false, everything: false })).status).toBe(422);
    expect((await get()).body).toEqual({ preferences: { readAlertEmails: true } });
  });

  it('are a browser session’s alone: a CLI token and a service token are refused', async () => {
    const person = await seedUser();
    caller = {
      kind: 'cliToken',
      tokenId: randomUUID(),
      tokenName: 'laptop',
      userId: person.id,
      orgId: randomUUID(),
      signIn: { method: 'password', ssoWorkosOrgId: null },
    };
    expect((await get()).status).toBe(403);
    expect((await patch({ readAlertEmails: false })).status).toBe(403);

    caller = {
      kind: 'serviceToken',
      tokenId: randomUUID(),
      tokenName: 'ci',
      orgId: randomUUID(),
      projectId: randomUUID(),
      environmentId: randomUUID(),
      accessLevel: 'read',
    };
    expect((await patch({ readAlertEmails: false })).status).toBe(403);

    caller = sessionOf(person);
    expect((await get()).body).toEqual({ preferences: { readAlertEmails: true } });
  });

  it('change nothing from a locked session', async () => {
    const person = await seedUser();
    caller = sessionOf(person);
    actor.isUnlocked.mockReturnValue(false);
    expect((await patch({ readAlertEmails: false })).status).toBe(403);
    actor.isUnlocked.mockReturnValue(true);
    expect((await get()).body).toEqual({ preferences: { readAlertEmails: true } });
  });
});
