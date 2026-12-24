import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { listReadAlertRecipients, recordReadSighting } from '../repositories/policies';
import { createTestDatabase, TEST_DATABASE_TIMEOUT_MS } from '../testing/pglite';
import type { TestDatabase } from '../testing/pglite';

/**
 * Migration 0038: the notification preferences table, and the rewrite of the
 * IPv4 sightings stored whole into their /24.
 *
 * Every migration has already run on this database, on no rows. Each test
 * seeds the sightings it asserts on, as the build before 0038 wrote them, and
 * then runs the rewrite's own statements, read out of the migration file, so
 * what is tested is what ships. The rewrite reads the whole table, so each test
 * asserts only on its own environment's rows.
 */

const MIGRATION = fileURLToPath(
  new URL('../../migrations/0038_calmer_read_alerts.sql', import.meta.url),
);

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase();
}, TEST_DATABASE_TIMEOUT_MS);

afterAll(async () => {
  await t.close();
});

/** The migration's statements, as the migrator splits them, without comment lines. */
function statements(): string[] {
  return readFileSync(MIGRATION, 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) =>
      statement
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter((statement) => statement.length > 0);
}

/** The three statements that rewrite `environment_read_sightings`, in order. */
async function rewrite(): Promise<void> {
  const rewriting = statements().filter((statement) =>
    /^(UPDATE|DELETE FROM) "environment_read_sightings"/.test(statement),
  );
  expect(rewriting).toHaveLength(3);
  for (const statement of rewriting) await t.pg.exec(statement);
}

interface World {
  orgId: string;
  ownerId: string;
  environmentId: string;
}

async function seedUser(): Promise<string> {
  const id = randomUUID();
  await t.pg.query(
    `insert into users (id, workos_user_id, email, email_verified) values ($1, $2, $3, true)`,
    [id, `user_${id.slice(0, 8)}`, `m38-${id.slice(0, 8)}@example.com`],
  );
  return id;
}

async function seedWorld(): Promise<World> {
  const ownerId = await seedUser();
  const orgId = randomUUID();
  const projectId = randomUUID();
  const environmentId = randomUUID();
  await t.pg.query(
    `insert into organizations (id, name, slug, created_by) values ($1, 'Acme', $2, $3)`,
    [orgId, `m38-${orgId.slice(0, 8)}`, ownerId],
  );
  await t.pg.query(
    `insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, 'owner')`,
    [randomUUID(), orgId, ownerId],
  );
  await t.pg.query(
    `insert into projects (id, org_id, name, slug, created_by) values ($1, $2, 'API', 'api', $3)`,
    [projectId, orgId, ownerId],
  );
  await t.pg.query(
    `insert into environments (id, project_id, name, slug, encryption_mode, is_production)
     values ($1, $2, 'Production', 'production', 'e2ee', true)`,
    [environmentId, projectId],
  );
  return { orgId, ownerId, environmentId };
}

/** One sighting as the build before 0038 stored it, dated in days before now. */
async function seedSighting(
  world: World,
  principalId: string,
  ip: string,
  days: { first: number; last: number; notified: number | null },
  label: string | null = 'laptop',
): Promise<void> {
  await t.pg.query(
    `insert into environment_read_sightings
       (id, org_id, environment_id, principal_kind, principal_id, principal_label, ip_address,
        first_seen_at, last_seen_at, notified_at)
     values ($1, $2, $3, 'cli_token', $4, $5, $6::inet,
             now() - make_interval(days => $7), now() - make_interval(days => $8),
             case when $9::int is null then null else now() - make_interval(days => $9::int) end)`,
    [
      randomUUID(),
      world.orgId,
      world.environmentId,
      principalId,
      label,
      ip,
      days.first,
      days.last,
      days.notified,
    ],
  );
}

async function sightingsOf(world: World) {
  const rows = await t.pg.query<{
    principal_id: string;
    ip_address: string;
    principal_label: string | null;
    first_days: number;
    last_days: number;
    notified_days: number | null;
  }>(
    `select principal_id, ip_address::text as ip_address, principal_label,
            round(extract(epoch from now() - first_seen_at) / 86400)::int as first_days,
            round(extract(epoch from now() - last_seen_at) / 86400)::int as last_days,
            round(extract(epoch from now() - notified_at) / 86400)::int as notified_days
       from environment_read_sightings where environment_id = $1
      order by principal_id = $2 desc, ip_address`,
    [world.environmentId, world.ownerId],
  );
  return rows.rows;
}

describe('migration 0038, the sightings rewrite', () => {
  it('folds each device’s addresses in one /24 into one row, and rewrites the rest as /24s', async () => {
    const world = await seedWorld();
    const ci = randomUUID();
    await seedSighting(world, world.ownerId, '203.0.113.5', { first: 9, last: 8, notified: 9 });
    await seedSighting(
      world,
      world.ownerId,
      '203.0.113.9',
      { first: 5, last: 1, notified: null },
      'laptop (renamed)',
    );
    await seedSighting(
      world,
      world.ownerId,
      '203.0.113.200',
      { first: 3, last: 2, notified: null },
      null,
    );
    await seedSighting(world, world.ownerId, '198.51.100.7', { first: 4, last: 4, notified: null });
    await seedSighting(world, world.ownerId, '2001:db8:1:2::/64', {
      first: 2,
      last: 2,
      notified: 2,
    });
    await seedSighting(world, ci, '203.0.113.7', { first: 6, last: 6, notified: null }, 'ci');

    await rewrite();

    expect(await sightingsOf(world)).toEqual([
      {
        principal_id: world.ownerId,
        ip_address: '198.51.100.0/24',
        principal_label: 'laptop',
        first_days: 4,
        last_days: 4,
        notified_days: null,
      },
      {
        // IPv6 is untouched.
        principal_id: world.ownerId,
        ip_address: '2001:db8:1:2::/64',
        principal_label: 'laptop',
        first_days: 2,
        last_days: 2,
        notified_days: 2,
      },
      {
        // The earliest first sighting, the latest last one, the label of the
        // most recently seen row that had one, and alerted when the first of
        // them was: nothing in this network is owed any more.
        principal_id: world.ownerId,
        ip_address: '203.0.113.0/24',
        principal_label: 'laptop (renamed)',
        first_days: 9,
        last_days: 1,
        notified_days: 9,
      },
      {
        // Another device in the same /24 is its own row, still owed its alert.
        principal_id: ci,
        ip_address: '203.0.113.0/24',
        principal_label: 'ci',
        first_days: 6,
        last_days: 6,
        notified_days: null,
      },
    ]);
  });

  it('keeps a group owed when none of it was alerted, as one row', async () => {
    const world = await seedWorld();
    await seedSighting(world, world.ownerId, '192.0.2.10', { first: 2, last: 2, notified: null });
    await seedSighting(world, world.ownerId, '192.0.2.11', { first: 1, last: 1, notified: null });

    await rewrite();

    expect(await sightingsOf(world)).toEqual([
      {
        principal_id: world.ownerId,
        ip_address: '192.0.2.0/24',
        principal_label: 'laptop',
        first_days: 2,
        last_days: 1,
        notified_days: null,
      },
    ]);
  });

  it('changes nothing when run again', async () => {
    const world = await seedWorld();
    await seedSighting(world, world.ownerId, '203.0.113.5', { first: 3, last: 2, notified: 3 });
    await seedSighting(world, world.ownerId, '203.0.113.6', { first: 2, last: 1, notified: null });
    await rewrite();
    const once = await sightingsOf(world);
    await rewrite();
    expect(await sightingsOf(world)).toEqual(once);
    expect(once).toHaveLength(1);
  });

  it('leaves a device seen at 203.0.113.5 unalerted when it reads from 203.0.113.9 after the deploy', async () => {
    const world = await seedWorld();
    await seedSighting(world, world.ownerId, '203.0.113.5', { first: 3, last: 3, notified: 3 });
    await rewrite();

    // 203.0.113.9 as the new build normalises it.
    expect(
      await recordReadSighting(t.db, {
        orgId: world.orgId,
        environmentId: world.environmentId,
        principalKind: 'cli_token',
        principalId: world.ownerId,
        principalLabel: 'laptop',
        ipAddress: '203.0.113.0/24',
      }),
    ).toEqual({ isNew: false });
    expect(await sightingsOf(world)).toHaveLength(1);
  });
});

describe('migration 0038, the notification preferences', () => {
  it('starts every account with read-alert emails on, with no row written for it', async () => {
    const world = await seedWorld();
    const rows = await t.pg.query(
      `select 1 from user_notification_preferences where user_id = $1`,
      [world.ownerId],
    );
    expect(rows.rows).toEqual([]);
    expect(await listReadAlertRecipients(t.db, world.orgId, 10)).toHaveLength(1);
  });

  it('defaults a new row to on, and goes with its account', async () => {
    const id = await seedUser();
    await t.pg.query(`insert into user_notification_preferences (user_id) values ($1)`, [id]);
    const row = await t.pg.query<{ read_alert_emails: boolean }>(
      `select read_alert_emails from user_notification_preferences where user_id = $1`,
      [id],
    );
    expect(row.rows).toEqual([{ read_alert_emails: true }]);

    await t.pg.query(`delete from users where id = $1`, [id]);
    const gone = await t.pg.query(
      `select 1 from user_notification_preferences where user_id = $1`,
      [id],
    );
    expect(gone.rows).toEqual([]);
  });
});
