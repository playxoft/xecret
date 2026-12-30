import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Database } from '../client';
import { detachFromProvider } from '../repositories/billing';
import { rowsOf } from '../repositories/shared';
import type { Transaction } from '../repositories/shared';
import type { PruneOptions } from './guards';

/**
 * Trims a copy of the production database down to the owner's own
 * organisations and accounts, for the Neon `dev` branch that serves localhost
 * and staging (`scripts/dev-db-prune.ts`, `docs/operations/dev-branch.md`).
 *
 * Everything happens in the caller's one transaction: the checks before any
 * write, the deletes in an order that never leans on an unverified cascade,
 * the checks after, and the counts. A dry run is the same transaction rolled
 * back ({@link runDevPrune}).
 *
 * ── The rules, table by table ──
 * {@link TABLE_PLAN} says what happens to every table migrations 0000 to 0038
 * create. The run refuses a database whose tables are not exactly those: a
 * table this file has never heard of may hold a credential, and a destructive
 * script that skips it silently is worse than one that stops.
 *
 * ── Attribution that cannot be null ──
 * Some rows a kept organisation still needs name their author with a column
 * that refuses NULL (`projects.created_by`, `env_data_keys.created_by`,
 * `access_grants.granted_by`) or with a CHECK that refuses it
 * (`secrets`/`secret_versions`: exactly one of `created_by` and
 * `created_by_service_token_id`). When the author is a removed account, or a
 * service token (every one goes), the row is reattributed to the
 * organisation's creator, who must be a kept account (checked first). None of
 * these columns is bound into any ciphertext's AAD (e2ee spec §4), so nothing
 * stops decrypting.
 *
 * Signatures are different. `env_key_grants.signed_by_user_id` and
 * `retained_vault_grants.signed_by_user_id` name the key that verifies the
 * grant (e2ee spec: "against `user_keys.signPublicKey` for
 * `signedByUserId`"). A grant signed by a removed account cannot be verified
 * once that account's keys are gone, and reattributing it would only make the
 * signature wrong, so those grants are deleted. A kept account loses access to
 * an environment only when a removed account was the one who shared it.
 *
 * ── Triggers ──
 * Migration 0020's `*_no_early_delete` triggers refuse to delete a retained
 * vault, or any part of one, inside its seven-day window. Those three, and only
 * those, are disabled by name, and only on a table that has a row inside its
 * window to delete; they are re-enabled before the checks run, inside the same
 * transaction, so a failure anywhere rolls the `ALTER TABLE` back too. No other
 * trigger in the schema refuses a delete, and the append-only tables
 * (`audit_logs`, `platform_admin_changes`, `promo_codes`, …) are append-only by
 * grant to the application role: the owner role this runs as may delete.
 */

/** Every table in `public` at migration 0038, and what the prune does to it. */
export const TABLE_PLAN = {
  // ── Credentials: every row, kept accounts' included ──
  sessions: 'delete all: a copied session token hash must never authenticate here',
  reauthentications: 'delete all: each hangs off a session',
  cli_auth_codes: 'delete all: pending CLI sign-ins carry a token hash',
  cli_tokens: 'delete all: a copied CLI token hash must never authenticate here',
  service_tokens: 'delete all, after reattributing what they wrote; their key grants go first',
  invitations: 'delete all: each carries a token hash and somebody else’s address',

  // ── Webhooks: every row, kept organisations’ included ──
  webhooks: 'delete all: dev and staging must never deliver to a real endpoint',
  webhook_deliveries: 'delete all, before their webhooks',

  // ── Organisations ──
  organizations: 'delete removed; kept stay as they are (their creator must be kept)',
  org_members: 'delete removed orgs’ and removed accounts’; null invited_by of a removed account',
  org_member_removals: 'delete removed orgs’ and removed accounts’; null removed_by',
  custom_roles: 'delete removed orgs’ (after their members); null created_by of a removed account',
  org_policies: 'delete removed orgs’; null updated_by of a removed account',
  org_keys: 'delete removed orgs’ (after env_keys)',
  read_alert_digests: 'delete removed orgs’',
  environment_read_sightings:
    'delete removed orgs’ and envs’, every token principal’s, and every removed account’s',
  audit_logs:
    'delete every row whose org is not kept (no FK); kept orgs keep their whole history by design',

  // ── Projects, environments, secrets, keys ──
  projects: 'delete removed orgs’; reattribute created_by of a removed account to the org creator',
  environments: 'delete removed orgs’ (one statement, so the parent self-FK is satisfied)',
  secrets:
    'delete removed orgs’; reattribute created_by of a removed account or a service token to the org creator',
  secret_versions:
    'delete removed orgs’; reattribute created_by of a removed account or a service token to the org creator',
  env_keys: 'delete removed orgs’ (after secret_versions, before org_keys)',
  env_data_keys:
    'delete removed orgs’ (after secret_versions and grants); reattribute created_by to the org creator',
  env_hmac_keys: 'delete removed orgs’; reattribute created_by to the org creator',
  env_key_grants:
    'delete removed orgs’, every service token’s and invitation’s, removed accounts’, and any signed by a removed account',
  pending_key_grants: 'delete removed orgs’, and any naming a removed account',
  access_grants:
    'delete removed orgs’ and removed members’; reattribute granted_by of a removed account to the org creator',
  personal_overrides: 'delete removed orgs’ and removed accounts’',

  // ── Billing ──
  org_subscriptions:
    'delete removed orgs’; kept: detachFromProvider clears every dodo_* id, the plan stays as data',
  org_usage_counters: 'delete removed orgs’; kept stay',
  billing_reminders: 'delete removed orgs’; kept stay (no provider ids)',
  billing_checkouts: 'delete all: Dodo checkout and subscription ids',
  billing_requests: 'delete all: idempotency records whose results name Dodo checkouts',
  billing_seat_syncs: 'delete all: a queued seat push is a call to Dodo',
  billing_trials: 'delete all: keyed by a Dodo subscription id',
  billing_webhook_events: 'delete all: Dodo event ids, no use outside production',
  billing_license_keys: 'delete all: Dodo customer, subscription and payment ids, no organisation',
  promo_codes: 'keep (global); null created_by and revoked_by of a removed account',
  promo_code_redemptions: 'delete removed orgs’; null user_id of a removed account',

  // ── Accounts ──
  users: 'delete removed; unlink (workos_user_id = NULL) each --unlink-email',
  user_keys: 'delete removed accounts’; kept stay untouched',
  user_key_wraps: 'delete removed accounts’; kept stay untouched',
  user_passkeys: 'delete removed accounts’; kept stay untouched',
  vault_pin_peppers: 'delete removed accounts’',
  user_notification_preferences: 'delete removed accounts’',
  sign_in_confirmations: 'delete removed accounts’',
  sign_in_failures: 'delete all: HMACs of pool names, which no row ties to an account',
  retained_vaults: 'delete removed accounts’ [early-delete trigger disabled when needed]',
  retained_vault_wraps: 'delete removed accounts’ [early-delete trigger disabled when needed]',
  retained_vault_grants:
    'delete removed accounts’, removed orgs’ keys’, and any signed by a removed account [trigger disabled when needed]',
  platform_admins: 'delete removed accounts’; null added_by of a removed account',
  platform_admin_changes:
    'delete rows about an account that is not kept; null by_user_id of a removed account, or delete the row when by_label is empty too',
  workos_home: 'keep: an operator records the environment (docs/operations/workos-environments.md)',

  // ── Secret Notes (migration 0039) ──
  // The files, history and links point at objects in the production R2 bucket,
  // which dev and staging never reach: the rows go, every one. The pages and
  // notebooks are ciphertext under keys only their owners hold, like secrets,
  // and stay for the kept accounts and organisations.
  note_notebooks: 'delete removed accounts’; kept stay untouched',
  note_org_settings: 'delete removed orgs’; null updated_by of a removed account',
  note_pages:
    'delete removed orgs’ and removed accounts’; null created_by and deleted_by of a removed account',
  note_page_grants: 'delete removed accounts’ (removed orgs’ go with their pages); null granted_by',
  note_files: 'delete all: their objects are in the production bucket',
  note_versions: 'delete all: their objects are in the production bucket',
  note_share_links: 'delete all: their payloads are in the production bucket',
  note_object_deletions:
    'delete all, last: production object keys, and the keys the deletes above queued',
} as const satisfies Record<string, string>;

export type KnownTable = keyof typeof TABLE_PLAN;
export const KNOWN_TABLES = Object.keys(TABLE_PLAN).sort() as KnownTable[];

/** Tables that must be empty when the prune is done. */
export const MUST_BE_EMPTY = [
  'sessions',
  'reauthentications',
  'cli_auth_codes',
  'cli_tokens',
  'service_tokens',
  'invitations',
  'webhooks',
  'webhook_deliveries',
  'billing_checkouts',
  'billing_requests',
  'billing_seat_syncs',
  'billing_trials',
  'billing_webhook_events',
  'billing_license_keys',
  'sign_in_failures',
  'note_files',
  'note_versions',
  'note_share_links',
  'note_object_deletions',
] as const satisfies readonly KnownTable[];

/** The 0020 triggers that refuse an early delete, by table. */
const EARLY_DELETE_TRIGGERS = {
  retained_vault_grants: 'retained_vault_grants_no_early_delete',
  retained_vault_wraps: 'retained_vault_wraps_no_early_delete',
  retained_vaults: 'retained_vaults_no_early_delete',
} as const;

export type PruneAction = 'delete' | 'null' | 'reattribute' | 'detach' | 'unlink';

export interface PruneStep {
  readonly table: KnownTable;
  readonly action: PruneAction;
  readonly rows: number;
  readonly note: string;
}

export interface PruneReport {
  readonly keptOrganizations: readonly { id: string; name: string; slug: string }[];
  readonly keptUsers: readonly { id: string; email: string; unlink: boolean }[];
  readonly steps: readonly PruneStep[];
  /** What `detachFromProvider` cleared, so the operator knows which Dodo ids the copy had. */
  readonly detached: readonly {
    orgId: string;
    dodoSubscriptionId: string | null;
    dodoCustomerId: string | null;
  }[];
  /** `table.trigger` for every trigger disabled (and re-enabled) during the run. */
  readonly triggersDisabled: readonly string[];
  readonly warnings: readonly string[];
  readonly before: Readonly<Record<KnownTable, number>>;
  readonly after: Readonly<Record<KnownTable, number>>;
}

/** Raised before any write: the database or the arguments are not what this run needs. */
export class PruneRefusal extends Error {
  override readonly name = 'PruneRefusal';
}

/** Raised after the writes, inside the transaction, so the caller's rollback undoes them. */
export class PruneIntegrityError extends Error {
  override readonly name = 'PruneIntegrityError';
  constructor(readonly failures: readonly string[]) {
    super(
      `The pruned database failed ${failures.length} check(s):\n  - ${failures.join('\n  - ')}`,
    );
  }
}

// ── The sets the statements work from, as temporary tables of this transaction ──
const KEEP_ORGS = sql`(select id from pg_temp.prune_keep_orgs)`;
const KEEP_USERS = sql`(select id from pg_temp.prune_keep_users)`;
const UNLINK_USERS = sql`(select id from pg_temp.prune_unlink_users)`;
const GONE_ORGS = sql`(select id from pg_temp.prune_gone_orgs)`;
const GONE_USERS = sql`(select id from pg_temp.prune_gone_users)`;
const GONE_PROJECTS = sql`(select id from pg_temp.prune_gone_projects)`;
const GONE_ENVS = sql`(select id from pg_temp.prune_gone_envs)`;
const GONE_EDKS = sql`(select id from pg_temp.prune_gone_edks)`;
const GONE_SECRETS = sql`(select id from pg_temp.prune_gone_secrets)`;
const GONE_VAULTS = sql`(select id from retained_vaults where user_id in ${GONE_USERS})`;

async function rows<T>(tx: Transaction, query: SQL): Promise<T[]> {
  return rowsOf<T>(await tx.execute(query));
}

/** Rows a DELETE or UPDATE touched, read the same way under postgres.js and PGlite. */
async function affected(tx: Transaction, statement: SQL): Promise<number> {
  const [row] = await rows<{ n: number | string }>(
    tx,
    sql`with changed as (${statement} returning 1) select count(*)::int as n from changed`,
  );
  return Number(row?.n ?? 0);
}

function idList(values: readonly string[], type: 'uuid' | 'text'): SQL {
  return sql.join(
    values.map((value) => (type === 'uuid' ? sql`${value}::uuid` : sql`${value}`)),
    sql`, `,
  );
}

async function countTables(tx: Transaction): Promise<Record<KnownTable, number>> {
  const counts = await rows<{ t: string; n: number | string }>(
    tx,
    sql.join(
      KNOWN_TABLES.map(
        (table) =>
          sql`select ${table}::text as t, count(*)::int as n from ${sql.identifier(table)}`,
      ),
      sql` union all `,
    ),
  );
  const result = {} as Record<KnownTable, number>;
  for (const { t, n } of counts) result[t as KnownTable] = Number(n);
  return result;
}

/** What a kept account holds that the prune promises not to touch. */
async function keptAccountSnapshot(tx: Transaction): Promise<string> {
  const [row] = await rows<Record<string, number>>(
    tx,
    sql`select
      (select count(*)::int from users where id in ${KEEP_USERS}) as users,
      (select count(*)::int from user_keys where user_id in ${KEEP_USERS}) as user_keys,
      (select count(*)::int from user_key_wraps where user_id in ${KEEP_USERS}) as user_key_wraps,
      (select count(*)::int from user_passkeys where user_id in ${KEEP_USERS}) as user_passkeys,
      (select count(*)::int from vault_pin_peppers where user_id in ${KEEP_USERS}) as vault_pin_peppers,
      (select count(*)::int from org_members
        where user_id in ${KEEP_USERS} and org_id in ${KEEP_ORGS}) as memberships`,
  );
  return JSON.stringify(row ?? {});
}

/**
 * The prune itself, in the caller's transaction. Returns what it did; throws
 * {@link PruneRefusal} before writing anything, or {@link PruneIntegrityError}
 * after, and either way the caller's transaction must roll back.
 */
export async function pruneDevDatabase(
  tx: Transaction,
  options: PruneOptions,
): Promise<PruneReport> {
  const warnings: string[] = [];
  const steps: PruneStep[] = [];
  const step = async (table: KnownTable, action: PruneAction, note: string, statement: SQL) => {
    steps.push({ table, action, note, rows: await affected(tx, statement) });
  };

  // A dev app still connected to the branch may hold locks: wait a little, never for ever.
  await tx.execute(sql`set local lock_timeout = '15s'`);

  // ── 1. Is this the database this file was written for? ──
  const present = (
    await rows<{ name: string }>(
      tx,
      sql`select c.relname::text as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition`,
    )
  ).map((r) => r.name);
  const unknown = present.filter((name) => !(name in TABLE_PLAN)).sort();
  const missing = KNOWN_TABLES.filter((name) => !present.includes(name));
  if (unknown.length > 0 || missing.length > 0) {
    throw new PruneRefusal(
      'The schema is not the one this script was written for (migrations 0000 to 0038).' +
        (unknown.length > 0 ? `\n  Tables it does not know: ${unknown.join(', ')}` : '') +
        (missing.length > 0 ? `\n  Tables it expects and cannot find: ${missing.join(', ')}` : '') +
        '\nDecide what the prune does with each new table in TABLE_PLAN ' +
        '(packages/db/src/dev-prune/prune.ts) before running it.',
    );
  }

  const notOwned = (
    await rows<{ name: string }>(
      tx,
      sql`select c.relname::text as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
             and not pg_has_role(current_user, c.relowner, 'USAGE')
           order by 1`,
    )
  ).map((r) => r.name);
  if (notOwned.length > 0) {
    throw new PruneRefusal(
      `This connection's role does not own ${notOwned.length} table(s) (${notOwned.slice(0, 5).join(', ')}` +
        `${notOwned.length > 5 ? ', …' : ''}). The prune deletes from append-only tables and ` +
        'disables a trigger, which only the owner may do: connect with MIGRATION_DATABASE_URL.',
    );
  }

  // ── 2. Resolve what is kept, and refuse anything that does not resolve ──
  const lower = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const keepOrgIds = [...new Set(options.keepOrgIds.map(lower))];
  const keepEmails = [...new Set(options.keepUserEmails.map(lower))];
  const unlinkEmails = [...new Set(options.unlinkEmails.map(lower))];
  if (keepOrgIds.length === 0 || keepEmails.length === 0) {
    throw new PruneRefusal('Keep at least one organisation and one account.');
  }
  const keptOrganizations = await rows<{
    id: string;
    name: string;
    slug: string;
    created_by: string;
    deleted: boolean;
    workos_org_id: string | null;
    workos_client_id: string | null;
  }>(
    tx,
    sql`select id::text as id, name, slug::text as slug, created_by::text as created_by,
               deleted_at is not null as deleted, workos_org_id, workos_client_id
          from organizations where id in (${idList(keepOrgIds, 'uuid')}) order by name`,
  );
  const missingOrgs = keepOrgIds.filter((id) => !keptOrganizations.some((o) => o.id === id));
  if (missingOrgs.length > 0) {
    throw new PruneRefusal(
      `No organisation has the id ${missingOrgs.join(', ')}. Refusing: a mistyped --keep-org ` +
        'would delete the organisation it meant.',
    );
  }

  const keptUsers = await rows<{
    id: string;
    email: string;
    deleted: boolean;
    workos_user_id: string | null;
    has_firebase_uid: boolean;
  }>(
    tx,
    sql`select id::text as id, email::text as email, deleted_at is not null as deleted,
               workos_user_id, firebase_uid is not null as has_firebase_uid
          from users where lower(email::text) in (${idList(keepEmails, 'text')})
         order by email`,
  );
  const missingUsers = keepEmails.filter(
    (email) => !keptUsers.some((u) => lower(u.email) === email),
  );
  if (missingUsers.length > 0) {
    throw new PruneRefusal(
      `No account uses ${missingUsers.join(', ')}. Refusing: a mistyped --keep-user-email ` +
        'would delete the account it meant.',
    );
  }
  const strays = unlinkEmails.filter((email) => !keepEmails.includes(email));
  if (strays.length > 0) {
    throw new PruneRefusal(
      `Only a kept account can be unlinked: ${strays.join(', ')} is not kept.`,
    );
  }
  const keptUserIds = new Set(keptUsers.map((u) => u.id));
  const unlinkUsers = keptUsers.filter((u) => unlinkEmails.includes(lower(u.email)));

  for (const org of keptOrganizations) {
    if (!keptUserIds.has(org.created_by)) {
      const [creator] = await rows<{ email: string }>(
        tx,
        sql`select email::text as email from users where id = ${org.created_by}::uuid`,
      );
      throw new PruneRefusal(
        `Organisation "${org.name}" (${org.id}) was created by ${creator?.email ?? org.created_by}, ` +
          'who is not a --keep-user-email. A kept organisation keeps its creator: add that ' +
          'account, or leave the organisation out.',
      );
    }
    if (org.deleted)
      warnings.push(`Organisation "${org.name}" is soft-deleted; it is kept as it is.`);
    if (org.workos_org_id !== null) {
      warnings.push(
        `Organisation "${org.name}" keeps its single sign-on link (${org.workos_org_id}, made with ` +
          `WorkOS client ${org.workos_client_id ?? 'unknown'}). A deployment with another ` +
          'WORKOS_CLIENT_ID ignores it; clearing it is docs/operations/workos-environments.md §3.',
      );
    }
  }

  for (const user of unlinkUsers) {
    if (user.deleted) {
      throw new PruneRefusal(
        `${user.email} is soft-deleted. Sign-in refuses a deleted account whether or not it is ` +
          'linked, so unlinking it would not let anybody in.',
      );
    }
    if (user.workos_user_id !== null && !user.has_firebase_uid) {
      throw new PruneRefusal(
        `${user.email} has no firebase_uid, so clearing its workos_user_id would leave it with no ` +
          'identity at all, which users_identity_present_check (migration 0018) refuses.',
      );
    }
    if (user.workos_user_id === null) warnings.push(`${user.email} is already unlinked.`);
  }
  for (const user of keptUsers) {
    if (user.deleted && !unlinkUsers.includes(user)) {
      warnings.push(`${user.email} is soft-deleted; it is kept as it is and cannot sign in.`);
    }
  }

  // ── 3. The sets, as temporary tables that end with this transaction ──
  await tx.execute(sql`create temp table prune_keep_orgs (id uuid primary key) on commit drop`);
  await tx.execute(
    sql`insert into pg_temp.prune_keep_orgs (id) values ${sql.join(
      keptOrganizations.map((o) => sql`(${o.id}::uuid)`),
      sql`, `,
    )}`,
  );
  await tx.execute(sql`create temp table prune_keep_users (id uuid primary key) on commit drop`);
  await tx.execute(
    sql`insert into pg_temp.prune_keep_users (id) values ${sql.join(
      keptUsers.map((u) => sql`(${u.id}::uuid)`),
      sql`, `,
    )}`,
  );
  await tx.execute(sql`create temp table prune_unlink_users (id uuid primary key) on commit drop`);
  if (unlinkUsers.length > 0) {
    await tx.execute(
      sql`insert into pg_temp.prune_unlink_users (id) values ${sql.join(
        unlinkUsers.map((u) => sql`(${u.id}::uuid)`),
        sql`, `,
      )}`,
    );
  }
  await tx.execute(
    sql`create temp table prune_creator on commit drop as
          select id as org_id, created_by as user_id from organizations where id in ${KEEP_ORGS}`,
  );
  await tx.execute(
    sql`create temp table prune_gone_orgs on commit drop as
          select id from organizations where id not in ${KEEP_ORGS}`,
  );
  await tx.execute(
    sql`create temp table prune_gone_users on commit drop as
          select id from users where id not in ${KEEP_USERS}`,
  );
  await tx.execute(
    sql`create temp table prune_gone_projects on commit drop as
          select id from projects where org_id in ${GONE_ORGS}`,
  );
  await tx.execute(
    sql`create temp table prune_gone_envs on commit drop as
          select id from environments where project_id in ${GONE_PROJECTS}`,
  );
  await tx.execute(
    sql`create temp table prune_gone_edks on commit drop as
          select id from env_data_keys where environment_id in ${GONE_ENVS}`,
  );
  await tx.execute(
    sql`create temp table prune_gone_secrets on commit drop as
          select id from secrets where environment_id in ${GONE_ENVS}`,
  );

  // Every kept organisation must still have an owner once the removed accounts are gone.
  const ownerless = await rows<{ name: string }>(
    tx,
    sql`select o.name from organizations o
         where o.id in ${KEEP_ORGS}
           and not exists (select 1 from org_members m
                            where m.org_id = o.id and m.role = 'owner' and m.status = 'active'
                              and m.user_id in ${KEEP_USERS})
         order by 1`,
  );
  if (ownerless.length > 0) {
    throw new PruneRefusal(
      `No kept account is an active owner of ${ownerless.map((o) => `"${o.name}"`).join(', ')}. ` +
        'Keep an owner too, or leave the organisation out.',
    );
  }

  const before = await countTables(tx);
  const keptBefore = await keptAccountSnapshot(tx);

  // ── 4. The 0020 triggers, only where a row inside its window is about to go ──
  const [insideWindow] = await rows<Record<keyof typeof EARLY_DELETE_TRIGGERS, boolean>>(
    tx,
    sql`select
      exists (select 1 from retained_vault_grants g join retained_vaults v on v.id = g.retained_vault_id
               where v.purge_after > now()
                 and (v.user_id in ${GONE_USERS} or g.env_data_key_id in ${GONE_EDKS}
                      or g.signed_by_user_id in ${GONE_USERS})) as retained_vault_grants,
      exists (select 1 from retained_vault_wraps w join retained_vaults v on v.id = w.retained_vault_id
               where v.purge_after > now() and v.user_id in ${GONE_USERS}) as retained_vault_wraps,
      exists (select 1 from retained_vaults v
               where v.purge_after > now() and v.user_id in ${GONE_USERS}) as retained_vaults`,
  );
  const triggersDisabled: string[] = [];
  for (const [table, trigger] of Object.entries(EARLY_DELETE_TRIGGERS)) {
    if (insideWindow?.[table as keyof typeof EARLY_DELETE_TRIGGERS] !== true) continue;
    await tx.execute(
      sql`alter table ${sql.identifier(table)} disable trigger ${sql.identifier(trigger)}`,
    );
    triggersDisabled.push(`${table}.${trigger}`);
  }

  // ── 5. Credentials: every one, kept accounts' included ──
  await step(
    'reauthentications',
    'delete',
    'all (each hangs off a session)',
    sql`delete from reauthentications`,
  );
  await step('sessions', 'delete', 'all', sql`delete from sessions`);
  await step('cli_auth_codes', 'delete', 'all', sql`delete from cli_auth_codes`);
  await step('cli_tokens', 'delete', 'all', sql`delete from cli_tokens`);

  // ── 6. Webhooks: every one ──
  await step('webhook_deliveries', 'delete', 'all', sql`delete from webhook_deliveries`);
  await step('webhooks', 'delete', 'all', sql`delete from webhooks`);

  // ── 6b. Secret Notes' objects: every row that points into the production bucket ──
  await step('note_share_links', 'delete', 'all', sql`delete from note_share_links`);
  await step('note_versions', 'delete', 'all', sql`delete from note_versions`);
  await step('note_files', 'delete', 'all', sql`delete from note_files`);

  // ── 7. Removed organisations' secret material, bottom up ──
  await step(
    'env_key_grants',
    'delete',
    'grants of removed orgs’ environment keys',
    sql`delete from env_key_grants where env_data_key_id in ${GONE_EDKS}`,
  );
  await step(
    'retained_vault_grants',
    'delete',
    'grants of removed orgs’ environment keys',
    sql`delete from retained_vault_grants where env_data_key_id in ${GONE_EDKS}`,
  );
  await step(
    'secret_versions',
    'delete',
    'removed orgs’',
    sql`delete from secret_versions where secret_id in ${GONE_SECRETS}`,
  );
  await step(
    'secrets',
    'delete',
    'removed orgs’',
    sql`delete from secrets where id in ${GONE_SECRETS}`,
  );

  // ── 8. Service tokens: what they wrote is reattributed, then they go ──
  await step(
    'secrets',
    'reattribute',
    'written by a service token: to the org creator',
    sql`update secrets s set created_by = c.user_id, created_by_service_token_id = null
          from environments e
          join projects p on p.id = e.project_id
          join pg_temp.prune_creator c on c.org_id = p.org_id
         where e.id = s.environment_id and s.created_by_service_token_id is not null`,
  );
  await step(
    'secret_versions',
    'reattribute',
    'written by a service token: to the org creator',
    sql`update secret_versions v set created_by = c.user_id, created_by_service_token_id = null
          from secrets s
          join environments e on e.id = s.environment_id
          join projects p on p.id = e.project_id
          join pg_temp.prune_creator c on c.org_id = p.org_id
         where s.id = v.secret_id and v.created_by_service_token_id is not null`,
  );
  await step(
    'env_key_grants',
    'delete',
    'every service token’s',
    sql`delete from env_key_grants where service_token_id is not null`,
  );
  await step('service_tokens', 'delete', 'all', sql`delete from service_tokens`);
  await step(
    'environment_read_sightings',
    'delete',
    'every token principal’s (every token is gone)',
    sql`delete from environment_read_sightings where principal_kind in ('cli_token', 'service_token')`,
  );

  // ── 9. Invitations: every one ──
  await step(
    'env_key_grants',
    'delete',
    'every invitation’s',
    sql`delete from env_key_grants where invitation_id is not null`,
  );
  await step('invitations', 'delete', 'all', sql`delete from invitations`);

  // ── 10. Removed organisations: everything else, children before parents ──
  await step(
    'personal_overrides',
    'delete',
    'removed orgs’',
    sql`delete from personal_overrides where org_id in ${GONE_ORGS} or environment_id in ${GONE_ENVS}`,
  );
  await step(
    'environment_read_sightings',
    'delete',
    'removed orgs’',
    sql`delete from environment_read_sightings
         where org_id in ${GONE_ORGS} or environment_id in ${GONE_ENVS}`,
  );
  await step(
    'pending_key_grants',
    'delete',
    'removed orgs’',
    sql`delete from pending_key_grants where environment_id in ${GONE_ENVS}`,
  );
  await step(
    'access_grants',
    'delete',
    'removed orgs’',
    sql`delete from access_grants
         where project_id in ${GONE_PROJECTS} or environment_id in ${GONE_ENVS}
            or org_member_id in (select id from org_members where org_id in ${GONE_ORGS})`,
  );
  await step(
    'env_hmac_keys',
    'delete',
    'removed orgs’',
    sql`delete from env_hmac_keys where environment_id in ${GONE_ENVS}`,
  );
  await step(
    'env_data_keys',
    'delete',
    'removed orgs’',
    sql`delete from env_data_keys where id in ${GONE_EDKS}`,
  );
  await step(
    'env_keys',
    'delete',
    'removed orgs’',
    sql`delete from env_keys
         where environment_id in ${GONE_ENVS}
            or org_key_id in (select id from org_keys where org_id in ${GONE_ORGS})`,
  );
  await step(
    'environments',
    'delete',
    'removed orgs’',
    sql`delete from environments where id in ${GONE_ENVS}`,
  );
  await step(
    'projects',
    'delete',
    'removed orgs’',
    sql`delete from projects where id in ${GONE_PROJECTS}`,
  );
  await step(
    'org_member_removals',
    'delete',
    'removed orgs’',
    sql`delete from org_member_removals where org_id in ${GONE_ORGS}`,
  );
  await step(
    'org_members',
    'delete',
    'removed orgs’',
    sql`delete from org_members where org_id in ${GONE_ORGS}`,
  );
  await step(
    'custom_roles',
    'delete',
    'removed orgs’',
    sql`delete from custom_roles where org_id in ${GONE_ORGS}`,
  );
  await step(
    'org_policies',
    'delete',
    'removed orgs’',
    sql`delete from org_policies where org_id in ${GONE_ORGS}`,
  );
  await step(
    'org_keys',
    'delete',
    'removed orgs’',
    sql`delete from org_keys where org_id in ${GONE_ORGS}`,
  );
  await step(
    'read_alert_digests',
    'delete',
    'removed orgs’',
    sql`delete from read_alert_digests where org_id in ${GONE_ORGS}`,
  );
  await step(
    'promo_code_redemptions',
    'delete',
    'removed orgs’',
    sql`delete from promo_code_redemptions where org_id in ${GONE_ORGS}`,
  );
  await step(
    'billing_reminders',
    'delete',
    'removed orgs’',
    sql`delete from billing_reminders where org_id in ${GONE_ORGS}`,
  );
  await step(
    'org_usage_counters',
    'delete',
    'removed orgs’',
    sql`delete from org_usage_counters where org_id in ${GONE_ORGS}`,
  );
  await step(
    'org_subscriptions',
    'delete',
    'removed orgs’',
    sql`delete from org_subscriptions where org_id in ${GONE_ORGS}`,
  );
  await step(
    'audit_logs',
    'delete',
    'every org not kept (no FK: rows of orgs deleted long ago go too)',
    sql`delete from audit_logs where org_id not in ${KEEP_ORGS}`,
  );

  // ── 11. Payment-provider records, every organisation's ──
  await step('billing_checkouts', 'delete', 'all', sql`delete from billing_checkouts`);
  await step('billing_requests', 'delete', 'all', sql`delete from billing_requests`);
  await step('billing_seat_syncs', 'delete', 'all', sql`delete from billing_seat_syncs`);
  await step('billing_trials', 'delete', 'all', sql`delete from billing_trials`);
  await step('billing_webhook_events', 'delete', 'all', sql`delete from billing_webhook_events`);
  await step('billing_license_keys', 'delete', 'all', sql`delete from billing_license_keys`);

  const detached: {
    orgId: string;
    dodoSubscriptionId: string | null;
    dodoCustomerId: string | null;
  }[] = [];
  for (const org of keptOrganizations) {
    const ids = await detachFromProvider(tx, org.id);
    if (ids !== null) detached.push({ orgId: org.id, ...ids });
  }
  steps.push({
    table: 'org_subscriptions',
    action: 'detach',
    rows: detached.length,
    note: 'kept orgs: detachFromProvider (dodo_* ids, renewal, metering, hold); the plan stays',
  });
  // Whatever `dodo_*` column detachFromProvider does not clear (it skips a row with
  // nothing but a currency or country) is cleared here, so none survives.
  const dodoColumns = (
    await rows<{ name: string }>(
      tx,
      sql`select column_name::text as name from information_schema.columns
           where table_schema = 'public' and table_name = 'org_subscriptions'
             and left(column_name::text, 5) = 'dodo_'
           order by 1`,
    )
  ).map((r) => r.name);
  if (dodoColumns.length === 0) {
    throw new PruneRefusal('org_subscriptions has no dodo_* columns: this is not migration 0038.');
  }
  await step(
    'org_subscriptions',
    'detach',
    'kept orgs: any dodo_* column left',
    sql`update org_subscriptions
           set ${sql.join(
             dodoColumns.map((c) => sql`${sql.identifier(c)} = null`),
             sql`, `,
           )}, updated_at = now()
         where org_id in ${KEEP_ORGS}
           and (${sql.join(
             dodoColumns.map((c) => sql`${sql.identifier(c)} is not null`),
             sql` or `,
           )})`,
  );

  await step(
    'note_org_settings',
    'delete',
    'removed orgs’',
    sql`delete from note_org_settings where org_id in ${GONE_ORGS}`,
  );
  await step(
    'note_pages',
    'delete',
    'removed orgs’ (their grants go with them)',
    sql`delete from note_pages where org_id in ${GONE_ORGS}`,
  );
  await step(
    'organizations',
    'delete',
    'removed',
    sql`delete from organizations where id in ${GONE_ORGS}`,
  );

  // ── 12. Removed accounts: what they own first ──
  await step(
    'env_key_grants',
    'delete',
    'removed accounts’ own',
    sql`delete from env_key_grants where member_user_id in ${GONE_USERS}`,
  );
  await step(
    'env_key_grants',
    'delete',
    'signed by a removed account (unverifiable once its keys are gone)',
    sql`delete from env_key_grants where signed_by_user_id in ${GONE_USERS}`,
  );
  await step(
    'retained_vault_grants',
    'delete',
    'removed accounts’, or signed by one',
    sql`delete from retained_vault_grants
         where retained_vault_id in ${GONE_VAULTS} or signed_by_user_id in ${GONE_USERS}`,
  );
  await step(
    'retained_vault_wraps',
    'delete',
    'removed accounts’',
    sql`delete from retained_vault_wraps where retained_vault_id in ${GONE_VAULTS}`,
  );
  await step(
    'retained_vaults',
    'delete',
    'removed accounts’',
    sql`delete from retained_vaults where user_id in ${GONE_USERS}`,
  );
  await step(
    'pending_key_grants',
    'delete',
    'naming a removed account',
    sql`delete from pending_key_grants
         where target_user_id in ${GONE_USERS} or requested_by in ${GONE_USERS}`,
  );
  await step(
    'personal_overrides',
    'delete',
    'removed accounts’',
    sql`delete from personal_overrides where user_id in ${GONE_USERS}`,
  );
  await step(
    'environment_read_sightings',
    'delete',
    'of an account that is not kept',
    sql`delete from environment_read_sightings
         where principal_kind = 'user' and principal_id not in ${KEEP_USERS}`,
  );
  await step(
    'access_grants',
    'delete',
    'removed accounts’ memberships’',
    sql`delete from access_grants
         where org_member_id in (select id from org_members where user_id in ${GONE_USERS})`,
  );
  await step(
    'org_member_removals',
    'delete',
    'removed accounts’',
    sql`delete from org_member_removals where user_id in ${GONE_USERS}`,
  );
  await step(
    'org_members',
    'delete',
    'removed accounts’',
    sql`delete from org_members where user_id in ${GONE_USERS}`,
  );
  await step(
    'platform_admins',
    'delete',
    'removed accounts’',
    sql`delete from platform_admins where user_id in ${GONE_USERS}`,
  );
  await step(
    'platform_admin_changes',
    'delete',
    'about an account that is not kept, or made by a removed one with no label to fall back on',
    sql`delete from platform_admin_changes
         where user_id is null or user_id in ${GONE_USERS}
            or (by_user_id in ${GONE_USERS} and by_label is null)`,
  );
  await step(
    'user_key_wraps',
    'delete',
    'removed accounts’',
    sql`delete from user_key_wraps where user_id in ${GONE_USERS}`,
  );
  await step(
    'user_passkeys',
    'delete',
    'removed accounts’',
    sql`delete from user_passkeys where user_id in ${GONE_USERS}`,
  );
  await step(
    'user_keys',
    'delete',
    'removed accounts’',
    sql`delete from user_keys where user_id in ${GONE_USERS}`,
  );
  await step(
    'vault_pin_peppers',
    'delete',
    'removed accounts’',
    sql`delete from vault_pin_peppers where user_id in ${GONE_USERS}`,
  );
  await step(
    'user_notification_preferences',
    'delete',
    'removed accounts’',
    sql`delete from user_notification_preferences where user_id in ${GONE_USERS}`,
  );
  await step(
    'note_page_grants',
    'delete',
    'removed accounts’',
    sql`delete from note_page_grants where user_id in ${GONE_USERS}`,
  );
  await step(
    'note_pages',
    'delete',
    'removed accounts’ own',
    sql`delete from note_pages where owner_user_id in ${GONE_USERS}`,
  );
  await step(
    'note_notebooks',
    'delete',
    'removed accounts’',
    sql`delete from note_notebooks where user_id in ${GONE_USERS}`,
  );
  await step(
    'sign_in_confirmations',
    'delete',
    'removed accounts’',
    sql`delete from sign_in_confirmations where user_id in ${GONE_USERS}`,
  );
  await step(
    'sign_in_failures',
    'delete',
    'all (HMACs of pool names; no row says whose)',
    sql`delete from sign_in_failures`,
  );

  // ── 13. Removed accounts: what they are named on, which stays ──
  const creatorOfProject = sql`pg_temp.prune_creator c`;
  await step(
    'projects',
    'reattribute',
    'created by a removed account: to the org creator',
    sql`update projects p set created_by = c.user_id from ${creatorOfProject}
         where c.org_id = p.org_id and p.created_by in ${GONE_USERS}`,
  );
  await step(
    'env_data_keys',
    'reattribute',
    'created by a removed account: to the org creator',
    sql`update env_data_keys k set created_by = c.user_id
          from environments e join projects p on p.id = e.project_id
          join ${creatorOfProject} on c.org_id = p.org_id
         where e.id = k.environment_id and k.created_by in ${GONE_USERS}`,
  );
  await step(
    'env_hmac_keys',
    'reattribute',
    'created by a removed account: to the org creator',
    sql`update env_hmac_keys k set created_by = c.user_id
          from environments e join projects p on p.id = e.project_id
          join ${creatorOfProject} on c.org_id = p.org_id
         where e.id = k.environment_id and k.created_by in ${GONE_USERS}`,
  );
  await step(
    'access_grants',
    'reattribute',
    'granted by a removed account: to the org creator',
    sql`update access_grants g set granted_by = c.user_id
          from projects p join ${creatorOfProject} on c.org_id = p.org_id
         where p.id = g.project_id and g.granted_by in ${GONE_USERS}`,
  );
  await step(
    'secrets',
    'reattribute',
    'written by a removed account: to the org creator',
    sql`update secrets s set created_by = c.user_id
          from environments e join projects p on p.id = e.project_id
          join ${creatorOfProject} on c.org_id = p.org_id
         where e.id = s.environment_id and s.created_by in ${GONE_USERS}`,
  );
  await step(
    'secret_versions',
    'reattribute',
    'written by a removed account: to the org creator',
    sql`update secret_versions v set created_by = c.user_id
          from secrets s join environments e on e.id = s.environment_id
          join projects p on p.id = e.project_id
          join ${creatorOfProject} on c.org_id = p.org_id
         where s.id = v.secret_id and v.created_by in ${GONE_USERS}`,
  );
  const nullStep = (table: KnownTable, column: string) =>
    step(
      table,
      'null',
      `${column} of a removed account`,
      sql`update ${sql.identifier(table)} set ${sql.identifier(column)} = null
           where ${sql.identifier(column)} in ${GONE_USERS}`,
    );
  await nullStep('custom_roles', 'created_by');
  await nullStep('org_members', 'invited_by');
  await nullStep('org_policies', 'updated_by');
  await nullStep('org_member_removals', 'removed_by');
  await nullStep('promo_codes', 'created_by');
  await nullStep('promo_codes', 'revoked_by');
  await nullStep('promo_code_redemptions', 'user_id');
  await nullStep('platform_admins', 'added_by');
  await nullStep('platform_admin_changes', 'by_user_id');
  await nullStep('note_org_settings', 'updated_by');
  await nullStep('note_pages', 'created_by');
  await nullStep('note_pages', 'deleted_by');
  await nullStep('note_page_grants', 'granted_by');

  await step('users', 'delete', 'removed', sql`delete from users where id in ${GONE_USERS}`);

  // Last of the deletes: what production queued, and what every delete above
  // queued through the 0039 triggers, is a list of production bucket keys.
  await step('note_object_deletions', 'delete', 'all', sql`delete from note_object_deletions`);

  // ── 14. The triggers back on, before anything is checked ──
  for (const entry of triggersDisabled) {
    const [table, trigger] = entry.split('.') as [string, string];
    await tx.execute(
      sql`alter table ${sql.identifier(table)} enable trigger ${sql.identifier(trigger)}`,
    );
  }

  // ── 15. The unlink: the next WorkOS Staging sign-in adopts the account by address ──
  await step(
    'users',
    'unlink',
    'workos_user_id = NULL for each --unlink-email',
    sql`update users set workos_user_id = null, updated_at = now()
         where id in ${UNLINK_USERS} and workos_user_id is not null`,
  );

  // ── 16. Checks, inside the transaction ──
  await verify(tx, {
    keptOrgCount: keptOrganizations.length,
    keptUserCount: keptUsers.length,
    keptBefore,
  });

  return {
    keptOrganizations: keptOrganizations.map(({ id, name, slug }) => ({ id, name, slug })),
    keptUsers: keptUsers.map(({ id, email }) => ({
      id,
      email,
      unlink: unlinkUsers.some((u) => u.id === id),
    })),
    steps,
    detached,
    triggersDisabled,
    warnings,
    before,
    after: await countTables(tx),
  };
}

/** Fails the run on any orphan, any survivor, or any promise not kept. */
async function verify(
  tx: Transaction,
  expected: { keptOrgCount: number; keptUserCount: number; keptBefore: string },
): Promise<void> {
  const failures: string[] = [];
  const zero = async (label: string, query: SQL) => {
    const [row] = await rows<{ n: number | string }>(tx, query);
    const n = Number(row?.n ?? 0);
    if (n !== 0) failures.push(`${label}: ${n}`);
  };

  // Every foreign key, from the catalogue, so a table added later is checked too.
  const foreignKeys = await rows<{
    name: string;
    child: string;
    parent: string;
    child_cols: string;
    parent_cols: string;
  }>(
    tx,
    sql`select con.conname::text as name, cl.relname::text as child, pr.relname::text as parent,
               (select string_agg(a.attname::text, ',' order by k.o)
                  from unnest(con.conkey) with ordinality as k(n, o)
                  join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n) as child_cols,
               (select string_agg(a.attname::text, ',' order by k.o)
                  from unnest(con.confkey) with ordinality as k(n, o)
                  join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n) as parent_cols
          from pg_constraint con
          join pg_class cl on cl.oid = con.conrelid
          join pg_namespace ns on ns.oid = cl.relnamespace
          join pg_class pr on pr.oid = con.confrelid
         where con.contype = 'f' and ns.nspname = 'public' and not cl.relispartition
         order by 2, 1`,
  );
  for (const fk of foreignKeys) {
    const childCols = fk.child_cols.split(',');
    const parentCols = fk.parent_cols.split(',');
    const present = sql.join(
      childCols.map((col) => sql`c.${sql.identifier(col)} is not null`),
      sql` and `,
    );
    const matches = sql.join(
      childCols.map(
        (col, i) => sql`p.${sql.identifier(parentCols[i]!)} = c.${sql.identifier(col)}`,
      ),
      sql` and `,
    );
    await zero(
      `orphaned ${fk.child} rows (${fk.name} -> ${fk.parent})`,
      sql`select count(*)::int as n from ${sql.identifier(fk.child)} as c
           where ${present}
             and not exists (select 1 from ${sql.identifier(fk.parent)} as p where ${matches})`,
    );
  }

  // References with no foreign key behind them.
  await zero(
    'audit rows of an organisation that is gone',
    sql`select count(*)::int as n from audit_logs where org_id not in (select id from organizations)`,
  );
  await zero(
    'read sightings whose principal is gone',
    sql`select count(*)::int as n from environment_read_sightings
         where principal_kind <> 'user' or principal_id not in (select id from users)`,
  );
  await zero(
    'admin changes about an account that is gone',
    sql`select count(*)::int as n from platform_admin_changes
         where user_id is null or user_id not in (select id from users)`,
  );

  // Only what was kept.
  await zero(
    'organisations not kept',
    sql`select count(*)::int as n from organizations where id not in ${KEEP_ORGS}`,
  );
  await zero(
    'accounts not kept',
    sql`select count(*)::int as n from users where id not in ${KEEP_USERS}`,
  );
  const [kept] = await rows<{ orgs: number | string; users: number | string }>(
    tx,
    sql`select (select count(*)::int from organizations) as orgs, (select count(*)::int from users) as users`,
  );
  if (Number(kept?.orgs) !== expected.keptOrgCount) {
    failures.push(`organisations left: ${kept?.orgs}, expected ${expected.keptOrgCount}`);
  }
  if (Number(kept?.users) !== expected.keptUserCount) {
    failures.push(`accounts left: ${kept?.users}, expected ${expected.keptUserCount}`);
  }
  await zero(
    'memberships of an organisation or account not kept',
    sql`select count(*)::int as n from org_members
         where org_id not in ${KEEP_ORGS} or user_id not in ${KEEP_USERS}`,
  );

  for (const table of MUST_BE_EMPTY) {
    await zero(`${table} rows left`, sql`select count(*)::int as n from ${sql.identifier(table)}`);
  }

  const dodoColumns = (
    await rows<{ name: string }>(
      tx,
      sql`select column_name::text as name from information_schema.columns
           where table_schema = 'public' and table_name = 'org_subscriptions'
             and left(column_name::text, 5) = 'dodo_'`,
    )
  ).map((r) => r.name);
  await zero(
    'subscriptions still carrying a dodo_* value',
    sql`select count(*)::int as n from org_subscriptions
         where ${sql.join(
           dodoColumns.map((c) => sql`${sql.identifier(c)} is not null`),
           sql` or `,
         )}`,
  );

  await zero(
    'kept organisations with no active owner',
    sql`select count(*)::int as n from organizations o
         where not exists (select 1 from org_members m
                            where m.org_id = o.id and m.role = 'owner' and m.status = 'active')`,
  );
  await zero(
    'accounts to unlink still linked',
    sql`select count(*)::int as n from users where id in ${UNLINK_USERS} and workos_user_id is not null`,
  );

  const keptAfter = await keptAccountSnapshot(tx);
  if (keptAfter !== expected.keptBefore) {
    failures.push(
      `kept accounts' vaults or memberships changed: ${expected.keptBefore} -> ${keptAfter}`,
    );
  }

  const disabled = await rows<{ name: string }>(
    tx,
    sql`select c.relname::text || '.' || t.tgname::text as name
          from pg_trigger t
          join pg_class c on c.oid = t.tgrelid
          join pg_namespace ns on ns.oid = c.relnamespace
         where ns.nspname = 'public' and not t.tgisinternal and t.tgenabled = 'D'`,
  );
  if (disabled.length > 0) {
    failures.push(`triggers still disabled: ${disabled.map((d) => d.name).join(', ')}`);
  }

  if (failures.length > 0) throw new PruneIntegrityError(failures);
}

/** Thrown inside the transaction to roll a dry run back, carrying what it found. */
class DryRunRollback extends Error {
  constructor(readonly report: PruneReport) {
    super('dry run: rolled back');
  }
}

/**
 * Opens the one transaction, runs {@link pruneDevDatabase} in it, and commits,
 * or, for a dry run, rolls it back after everything (checks included) has run.
 */
export async function runDevPrune(
  db: Database,
  options: PruneOptions,
  mode: { dryRun: boolean },
): Promise<{ report: PruneReport; committed: boolean }> {
  try {
    const report = await db.transaction(async (tx) => {
      const result = await pruneDevDatabase(tx, options);
      if (mode.dryRun) throw new DryRunRollback(result);
      return result;
    });
    return { report, committed: true };
  } catch (error) {
    if (error instanceof DryRunRollback) return { report: error.report, committed: false };
    throw error;
  }
}
