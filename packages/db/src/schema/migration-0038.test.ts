import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  foldWholeIpv4Sightings,
  listReadAlertRecipients,
  recordReadSighting,
} from '../repositories/policies';
import { createTestDatabase, TEST_DATABASE_TIMEOUT_MS } from '../testing/pglite';
import type { TestDatabase } from '../testing/pglite';

/**
 * Migration 0038: the notification preferences table and the sightings'
 * `emailed` column, and nothing that could change how the build before it
 * behaves while both are live.
 *
 * ── Why the rewrite is not here ──
 * That build matches a sighting by its exact address. A migration rewriting the
 * whole IPv4 addresses already stored to their /24 would, under it, make every
 * device it had seen new again and alert every owner and admin on the next
 * read; under live writes it could also meet a row on the unique constraint and
 * roll back. So 0038 leaves every sighting as it was, and the build after it
 * matches a whole row as its /24 and folds it on the scheduled prune. Both are
 * pinned below, against rows written the way the build before 0038 writes them.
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

/**
 * One sighting written the way the build before 0038 writes it: the address
 * whole, by name of the columns that build knows, dated in days before now.
 */
async function seedOldSighting(
  world: World,
  ip: string,
  days: { first: number; last: number; notified: number | null },
): Promise<void> {
  await t.pg.query(
    `insert into environment_read_sightings
       (id, org_id, environment_id, principal_kind, principal_id, principal_label, ip_address,
        first_seen_at, last_seen_at, notified_at)
     values ($1, $2, $3, 'cli_token', $4, 'laptop', $5::inet,
             now() - make_interval(days => $6), now() - make_interval(days => $7),
             case when $8::int is null then null else now() - make_interval(days => $8::int) end)`,
    [
      randomUUID(),
      world.orgId,
      world.environmentId,
      world.ownerId,
      ip,
      days.first,
      days.last,
      days.notified,
    ],
  );
}

async function addressesOf(world: World): Promise<string[]> {
  const rows = await t.pg.query<{ ip_address: string }>(
    `select abbrev(ip_address) as ip_address from environment_read_sightings
      where environment_id = $1 order by ip_address`,
    [world.environmentId],
  );
  return rows.rows.map((row) => row.ip_address);
}

/** 203.0.113.9, as the build after 0038 normalises it. */
const readFrom = (world: World, network: string) =>
  recordReadSighting(t.db, {
    orgId: world.orgId,
    environmentId: world.environmentId,
    principalKind: 'cli_token',
    principalId: world.ownerId,
    principalLabel: 'laptop',
    ipAddress: network,
  });

describe('migration 0038', () => {
  it('only adds: a table, its foreign key and grant, and one nullable column', () => {
    const all = statements();
    // Nothing that changes a row the build before it reads or writes.
    expect(all.filter((statement) => /^(UPDATE|DELETE|INSERT)\b/i.test(statement))).toEqual([]);
    expect(
      all.some((statement) => statement.startsWith('CREATE TABLE "user_notification_preferences"')),
    ).toBe(true);
    expect(all).toContain('ALTER TABLE "environment_read_sightings" ADD COLUMN "emailed" boolean;');
    // A nullable column with no default: no table rewrite, and an insert by the
    // old build, which does not name it, simply leaves it null.
    expect(all.join('\n')).not.toMatch(/"emailed" boolean (NOT NULL|DEFAULT)/i);
  });

  it('starts every account with read-alert emails on, with no row written for it', async () => {
    const world = await seedWorld();
    const rows = await t.pg.query(
      `select 1 from user_notification_preferences where user_id = $1`,
      [world.ownerId],
    );
    expect(rows.rows).toEqual([]);
    expect(await listReadAlertRecipients(t.db, world.orgId, 10)).toHaveLength(1);
  });

  it('defaults a new row to on, and the row goes with its account', async () => {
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

  it('leaves the old build’s sightings as it wrote them, with nothing said about an email', async () => {
    const world = await seedWorld();
    await seedOldSighting(world, '203.0.113.5', { first: 3, last: 3, notified: 3 });
    const rows = await t.pg.query<{ ip_address: string; emailed: boolean | null }>(
      `select abbrev(ip_address) as ip_address, emailed from environment_read_sightings
        where environment_id = $1`,
      [world.environmentId],
    );
    expect(rows.rows).toEqual([{ ip_address: '203.0.113.5', emailed: null }]);
  });
});

describe('a whole address the build before 0038 stored, under the build after it', () => {
  it('matches its /24: a device seen at 203.0.113.5 reads from 203.0.113.9 and nothing is new', async () => {
    const world = await seedWorld();
    await seedOldSighting(world, '203.0.113.5', { first: 3, last: 3, notified: 3 });

    expect(await readFrom(world, '203.0.113.0/24')).toEqual({ isNew: false });
    expect(await addressesOf(world)).toEqual(['203.0.113.5']);
  });

  it('is folded into its /24 by the scheduled prune, and still matches after', async () => {
    const world = await seedWorld();
    await seedOldSighting(world, '203.0.113.5', { first: 9, last: 8, notified: 9 });
    await seedOldSighting(world, '203.0.113.77', { first: 5, last: 1, notified: null });
    await seedOldSighting(world, '198.51.100.7', { first: 4, last: 4, notified: null });

    expect(await foldWholeIpv4Sightings(t.db)).toBeGreaterThanOrEqual(3);
    expect(await addressesOf(world)).toEqual(['198.51.100.0/24', '203.0.113.0/24']);
    const folded = await t.pg.query<{ notified: boolean }>(
      `select notified_at is not null as notified from environment_read_sightings
        where environment_id = $1 and ip_address = '203.0.113.0/24'::inet`,
      [world.environmentId],
    );
    // Told about nine days ago, so nothing in that network is owed any more.
    expect(folded.rows).toEqual([{ notified: true }]);

    expect(await readFrom(world, '203.0.113.0/24')).toEqual({ isNew: false });
    expect(await foldWholeIpv4Sightings(t.db)).toBe(0);
  });
});
