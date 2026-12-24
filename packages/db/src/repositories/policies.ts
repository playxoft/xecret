import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { DEFAULT_SECRET_POLICY, DEFAULT_TOKEN_POLICY } from '@xecret/core/policy';
import type { SecretPolicy, TokenPolicy } from '@xecret/core/policy';
import { uuidv7 } from '@xecret/core/ids';
import { users } from '../schema/identity';
import {
  environmentReadSightings,
  orgPolicies,
  readAlertDigests,
  userNotificationPreferences,
} from '../schema/paid-features';
import type { SightingPrincipalKind } from '../schema/paid-features';
import { environments, projects } from '../schema/resources';
import { orgMembers } from '../schema/tenancy';
import { withinOrganization } from './environments';
import type { EnvironmentRecord } from './environments';
import { RepositoryError, rowsOf } from './shared';
import type { Executor } from './shared';

/**
 * Organisation and environment policies, and the read sightings behind the
 * new-location alerts (P19 §6–§9, migrations 0031, 0032 and 0038), and the
 * notification settings that decide who those alerts are mailed to.
 */

export interface OrgPolicies {
  tokens: TokenPolicy;
  secrets: SecretPolicy;
  updatedAt: Date | null;
}

/** The organisation's policies, or every default when it never set one. */
export async function loadOrgPolicies(exec: Executor, orgId: string): Promise<OrgPolicies> {
  const [row] = await exec
    .select({
      tokenRequireIpAllowlist: orgPolicies.tokenRequireIpAllowlist,
      tokenMaxLifetimeDays: orgPolicies.tokenMaxLifetimeDays,
      secretPolicy: orgPolicies.secretPolicy,
      updatedAt: orgPolicies.updatedAt,
    })
    .from(orgPolicies)
    .where(eq(orgPolicies.orgId, orgId))
    .limit(1);

  if (!row) {
    return { tokens: DEFAULT_TOKEN_POLICY, secrets: DEFAULT_SECRET_POLICY, updatedAt: null };
  }
  return {
    tokens: {
      requireIpAllowlist: row.tokenRequireIpAllowlist,
      maxLifetimeDays: row.tokenMaxLifetimeDays,
    },
    // A stored policy written by an older build may lack a field this one added;
    // the default fills it rather than an `undefined` reaching an evaluator.
    secrets: { ...DEFAULT_SECRET_POLICY, ...(row.secretPolicy ?? {}) },
    updatedAt: row.updatedAt,
  };
}

/** Writes the token policy, creating the row if the organisation has none. */
export async function saveTokenPolicy(
  exec: Executor,
  params: { orgId: string; policy: TokenPolicy; updatedBy: string | null },
): Promise<void> {
  await exec
    .insert(orgPolicies)
    .values({
      orgId: params.orgId,
      tokenRequireIpAllowlist: params.policy.requireIpAllowlist,
      tokenMaxLifetimeDays: params.policy.maxLifetimeDays,
      updatedBy: params.updatedBy,
    })
    .onConflictDoUpdate({
      target: orgPolicies.orgId,
      set: {
        tokenRequireIpAllowlist: params.policy.requireIpAllowlist,
        tokenMaxLifetimeDays: params.policy.maxLifetimeDays,
        updatedBy: params.updatedBy,
        updatedAt: sql`now()`,
      },
    });
}

/** Writes the secret policy, already validated by `validateSecretPolicy`. */
export async function saveSecretPolicy(
  exec: Executor,
  params: { orgId: string; policy: SecretPolicy; updatedBy: string | null },
): Promise<void> {
  await exec
    .insert(orgPolicies)
    .values({ orgId: params.orgId, secretPolicy: params.policy, updatedBy: params.updatedBy })
    .onConflictDoUpdate({
      target: orgPolicies.orgId,
      set: { secretPolicy: params.policy, updatedBy: params.updatedBy, updatedAt: sql`now()` },
    });
}

/** The two per-environment switches. Absent means "leave it". */
export interface EnvironmentPolicyPatch {
  plaintextExportDisabled?: boolean | undefined;
  /** `null` restores the default — on for production, off elsewhere. */
  readAlerts?: boolean | null | undefined;
}

export async function updateEnvironmentPolicy(
  exec: Executor,
  orgId: string,
  environmentId: string,
  patch: EnvironmentPolicyPatch,
): Promise<EnvironmentRecord> {
  const set: Record<string, unknown> = { updatedAt: sql`now()` };
  if (patch.plaintextExportDisabled !== undefined) {
    set['plaintextExportDisabled'] = patch.plaintextExportDisabled;
  }
  if (patch.readAlerts !== undefined) set['readAlerts'] = patch.readAlerts;

  const [row] = await exec
    .update(environments)
    .set(set)
    .where(
      and(
        eq(environments.id, environmentId),
        isNull(environments.deletedAt),
        withinOrganization(orgId),
      ),
    )
    .returning();
  if (!row) throw new RepositoryError('notFound', `Environment ${environmentId} not found`);
  return row;
}

/* ── read sightings ───────────────────────────────────────────────────────── */

export interface SightingParams {
  orgId: string;
  environmentId: string;
  principalKind: SightingPrincipalKind;
  principalId: string;
  principalLabel: string | null;
  /**
   * Already normalised to the network it is recorded as: a v4 address as its
   * /24 (`203.0.113.0/24`), a v6 address as its /64 (`2001:db8:1:2::/64`).
   */
  ipAddress: string;
}

/**
 * Records that a principal read an environment from a network. Answers whether
 * that triple had never been seen, the only case that owes an alert.
 *
 * ── A stored address inside the network is the same sighting ──
 * Before this build a v4 address was stored whole, and migration 0038 leaves
 * those rows as they are (the build before this one, live while it is
 * applied, matches by exact address); the scheduled prune folds them into
 * their /24 once this build is deployed. Folded or not, a row whose address
 * lies inside the network (`<<=`, which also matches the network itself) is
 * this sighting: it is touched, and nothing is new. Only when no such row
 * exists is one inserted. A device seen at 203.0.113.5 before the deploy reads
 * from 203.0.113.9 after it without anybody being told.
 *
 * A repeat read is one statement, the touch. A new one is two: the touch that
 * found nothing, then the insert, whose `ON CONFLICT` arm settles two first
 * reads arriving together (`xmax = 0` is true exactly when the row was
 * inserted rather than updated by that arm).
 */
export async function recordReadSighting(
  exec: Executor,
  params: SightingParams,
): Promise<{ isNew: boolean }> {
  const touched = await exec
    .update(environmentReadSightings)
    .set({ lastSeenAt: sql`now()`, principalLabel: params.principalLabel })
    .where(
      and(
        eq(environmentReadSightings.environmentId, params.environmentId),
        eq(environmentReadSightings.principalKind, params.principalKind),
        eq(environmentReadSightings.principalId, params.principalId),
        sql`${environmentReadSightings.ipAddress} <<= ${params.ipAddress}::inet`,
      ),
    )
    .returning({ id: environmentReadSightings.id });
  if (touched.length > 0) return { isNew: false };

  const [row] = await exec
    .insert(environmentReadSightings)
    .values({ id: uuidv7(), ...params })
    .onConflictDoUpdate({
      target: [
        environmentReadSightings.environmentId,
        environmentReadSightings.principalKind,
        environmentReadSightings.principalId,
        environmentReadSightings.ipAddress,
      ],
      set: { lastSeenAt: sql`now()`, principalLabel: params.principalLabel },
    })
    .returning({ inserted: sql<boolean>`(xmax = 0)` });
  return { isNew: row?.inserted === true };
}

/**
 * Claims the right to mail an organisation now: succeeds when it has never been
 * mailed, or not since `notSince`. The claim and the timestamp are one
 * statement, so two reads arriving together send one email between them.
 */
export async function claimReadAlertDigest(
  exec: Executor,
  orgId: string,
  notSince: Date,
): Promise<boolean> {
  const rows = await exec
    .insert(readAlertDigests)
    .values({ orgId, lastSentAt: sql`now()` })
    .onConflictDoUpdate({
      target: readAlertDigests.orgId,
      set: { lastSentAt: sql`now()` },
      setWhere: lt(readAlertDigests.lastSentAt, notSince),
    })
    .returning({ orgId: readAlertDigests.orgId });
  return rows.length > 0;
}

export interface OwedSighting {
  id: string;
  environmentId: string;
  environmentSlug: string;
  projectId: string;
  projectSlug: string;
  isProduction: boolean;
  principalKind: SightingPrincipalKind;
  principalLabel: string | null;
  ipAddress: string;
  firstSeenAt: Date;
}

/**
 * Takes up to `limit` sightings still owed an alert, marking them notified in
 * the same transaction — so a digest that fails to send has already marked
 * them, and the next one does not repeat them. Under-notifying on a mail
 * failure is the direction to err: the dashboard lists every sighting either
 * way.
 *
 * `emailed` is recorded with them (migration 0038): `true` when they are taken
 * for a digest that is about to be sent, `false` when they are cleared with
 * nobody emailed. A digest whose every send then fails is corrected with
 * {@link markSightingsNotEmailed}.
 */
export async function takeOwedSightings(
  exec: Executor,
  orgId: string,
  limit: number,
  emailed: boolean,
): Promise<OwedSighting[]> {
  return exec.transaction(async (tx) => {
    const owed = await tx
      .select({
        id: environmentReadSightings.id,
        environmentId: environmentReadSightings.environmentId,
        environmentSlug: environments.slug,
        projectId: projects.id,
        projectSlug: projects.slug,
        isProduction: environments.isProduction,
        principalKind: environmentReadSightings.principalKind,
        principalLabel: environmentReadSightings.principalLabel,
        ipAddress: environmentReadSightings.ipAddress,
        firstSeenAt: environmentReadSightings.firstSeenAt,
      })
      .from(environmentReadSightings)
      .innerJoin(environments, eq(environments.id, environmentReadSightings.environmentId))
      .innerJoin(projects, eq(projects.id, environments.projectId))
      .where(
        and(
          eq(environmentReadSightings.orgId, orgId),
          eq(projects.orgId, orgId),
          isNull(environmentReadSightings.notifiedAt),
        ),
      )
      .orderBy(asc(environmentReadSightings.firstSeenAt))
      .limit(limit)
      .for('update', { of: environmentReadSightings, skipLocked: true });

    if (owed.length > 0) {
      await tx
        .update(environmentReadSightings)
        .set({ notifiedAt: sql`now()`, emailed })
        .where(
          sql`${environmentReadSightings.id} in (${sql.join(
            owed.map((row) => sql`${row.id}`),
            sql`, `,
          )})`,
        );
    }
    return owed;
  });
}

/**
 * Records that the digest these sightings were taken for reached nobody: every
 * send failed. They stay notified, so the next digest does not repeat them;
 * the environment's settings say they were not emailed.
 */
export async function markSightingsNotEmailed(
  exec: Executor,
  orgId: string,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  await exec
    .update(environmentReadSightings)
    .set({ emailed: false })
    .where(
      and(
        eq(environmentReadSightings.orgId, orgId),
        sql`${environmentReadSightings.id} in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      ),
    );
}

/** Organisations owed a digest whose throttle has passed — the scheduled sweep's work list. */
export async function listOrgsOwedReadAlerts(
  exec: Executor,
  notSince: Date,
  limit: number,
): Promise<string[]> {
  const rows = await exec
    .selectDistinct({ orgId: environmentReadSightings.orgId })
    .from(environmentReadSightings)
    .leftJoin(readAlertDigests, eq(readAlertDigests.orgId, environmentReadSightings.orgId))
    .where(
      and(
        isNull(environmentReadSightings.notifiedAt),
        or(isNull(readAlertDigests.lastSentAt), lt(readAlertDigests.lastSentAt, notSince)),
      ),
    )
    .limit(limit);
  return rows.map((row) => row.orgId);
}

export interface SightingRecord {
  id: string;
  principalKind: SightingPrincipalKind;
  principalLabel: string | null;
  ipAddress: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  notifiedAt: Date | null;
  /** `true` emailed, `false` cleared with nobody emailed, `null` owed or from before 0038. */
  emailed: boolean | null;
}

/** An environment's sightings, newest first — the in-app half of the alert. */
export async function listReadSightings(
  exec: Executor,
  orgId: string,
  environmentId: string,
  limit: number,
): Promise<SightingRecord[]> {
  return exec
    .select({
      id: environmentReadSightings.id,
      principalKind: environmentReadSightings.principalKind,
      principalLabel: environmentReadSightings.principalLabel,
      ipAddress: environmentReadSightings.ipAddress,
      firstSeenAt: environmentReadSightings.firstSeenAt,
      lastSeenAt: environmentReadSightings.lastSeenAt,
      notifiedAt: environmentReadSightings.notifiedAt,
      emailed: environmentReadSightings.emailed,
    })
    .from(environmentReadSightings)
    .where(
      and(
        eq(environmentReadSightings.orgId, orgId),
        eq(environmentReadSightings.environmentId, environmentId),
      ),
    )
    .orderBy(sql`${environmentReadSightings.firstSeenAt} desc`)
    .limit(Math.min(Math.max(limit, 1), 200));
}

/** Sightings not seen since `before`. A pruned address is "new" again the next time. */
export async function pruneReadSightings(exec: Executor, before: Date): Promise<number> {
  const rows = await exec
    .delete(environmentReadSightings)
    .where(lt(environmentReadSightings.lastSeenAt, before))
    .returning({ id: environmentReadSightings.id });
  return rows.length;
}

/** A v4 sighting not yet recorded as its /24: what {@link foldWholeIpv4Sightings} looks for. */
const WHOLE_IPV4 = sql`family(ip_address) = 4
  and ip_address <> network(set_masklen(ip_address, 24))::inet`;

/**
 * Folds every v4 sighting still holding a whole address into its /24. Answers
 * how many rows it changed or removed; nothing at all, after one cheap look,
 * once there are none. The scheduled prune runs it.
 *
 * ── Why here, and not in migration 0038 ──
 * Every v4 sighting stored before this build holds its whole address. A
 * migration rewriting them would run while the build before this one is still
 * live, and that build matches a sighting by exact address: every device it had
 * seen would be new again, and every owner and admin alerted on its next read.
 * So the rows are left whole until this build is deployed. `recordReadSighting`
 * treats a whole row as the /24 it lies in from the first request, so none of
 * them alerts; this makes them read and display as the network too, which is
 * what the privacy policy says is kept.
 *
 * In one transaction, so a reader never sees a group half folded:
 *
 *  1. Each (environment, principal, /24) group of more than one row is folded
 *     into its earliest row: first seen at the earliest, last seen at the
 *     latest, labelled as the most recently seen row with a label was,
 *     notified at the earliest time any row of the group was (the network had
 *     been told about by then), emailed if any of them was.
 *  2. The group's other rows are deleted.
 *  3. Every v4 address left is rewritten as its /24.
 *
 * A read racing the fold blocks on the rows it locks and then touches the row
 * it kept, which still lies in the network: never a new sighting.
 */
export async function foldWholeIpv4Sightings(exec: Executor): Promise<number> {
  const [pending] = rowsOf<unknown>(
    await exec.execute(sql`select 1 from environment_read_sightings where ${WHOLE_IPV4} limit 1`),
  );
  if (pending === undefined) return 0;

  return exec.transaction(async (tx) => {
    await tx.execute(sql`
      update environment_read_sightings as kept
         set first_seen_at = folded.first_seen_at,
             last_seen_at = folded.last_seen_at,
             notified_at = folded.notified_at,
             emailed = folded.emailed,
             principal_label = folded.principal_label
        from (
          select (array_agg(id order by first_seen_at, id))[1] as id,
                 min(first_seen_at) as first_seen_at,
                 max(last_seen_at) as last_seen_at,
                 min(notified_at) as notified_at,
                 bool_or(emailed) as emailed,
                 (array_agg(principal_label order by last_seen_at desc, id desc)
                   filter (where principal_label is not null))[1] as principal_label
            from environment_read_sightings
           where family(ip_address) = 4
           group by environment_id, principal_kind, principal_id,
                    network(set_masklen(ip_address, 24))
          having count(*) > 1
        ) as folded
       where kept.id = folded.id
    `);
    const merged = rowsOf<{ id: string }>(
      await tx.execute(sql`
        delete from environment_read_sightings as merged
         using (
           select id,
                  row_number() over (
                    partition by environment_id, principal_kind, principal_id,
                                 network(set_masklen(ip_address, 24))
                    order by first_seen_at, id
                  ) as rank
             from environment_read_sightings
            where family(ip_address) = 4
         ) as ranked
         where merged.id = ranked.id and ranked.rank > 1
        returning merged.id
      `),
    );
    const rewritten = rowsOf<{ id: string }>(
      await tx.execute(sql`
        update environment_read_sightings
           set ip_address = network(set_masklen(ip_address, 24))::inet
         where ${WHOLE_IPV4}
        returning id
      `),
    );
    return merged.length + rewritten.length;
  });
}

/**
 * The owners and admins of an organisation, active, by seniority: who a
 * security notification about it goes to. Shared by the two lists below.
 */
function administrators(orgId: string) {
  return and(
    eq(orgMembers.orgId, orgId),
    eq(orgMembers.status, 'active'),
    // By built-in role. A custom role narrows an admin, and one narrowed away
    // from member management is still told about a security event in their
    // organisation: the conservative reading of "the org admins".
    or(eq(orgMembers.role, 'owner'), eq(orgMembers.role, 'admin')),
  );
}

/**
 * The addresses of an organisation's active owners and admins — who a security
 * notification about it goes to. Bounded: an organisation with more than
 * `limit` administrators is mailed the first `limit` by seniority.
 */
export async function listAdministratorAddresses(
  exec: Executor,
  orgId: string,
  limit: number,
): Promise<{ email: string; displayName: string | null }[]> {
  return exec
    .select({ email: users.email, displayName: users.displayName })
    .from(orgMembers)
    .innerJoin(users, and(eq(users.id, orgMembers.userId), isNull(users.deletedAt)))
    .where(administrators(orgId))
    .orderBy(asc(orgMembers.createdAt))
    .limit(limit);
}

/**
 * Who an organisation's read-alert digest goes to: its active owners and
 * admins, less everybody who has switched "Email me about new read locations"
 * off (migration 0038). No preference row is the default, which is on.
 *
 * Filtered before the limit, so somebody who opted out never takes the place
 * of somebody who did not. Empty when every one of them has opted out, and
 * then nothing is mailed.
 */
export async function listReadAlertRecipients(
  exec: Executor,
  orgId: string,
  limit: number,
): Promise<{ email: string; displayName: string | null }[]> {
  return exec
    .select({ email: users.email, displayName: users.displayName })
    .from(orgMembers)
    .innerJoin(users, and(eq(users.id, orgMembers.userId), isNull(users.deletedAt)))
    .leftJoin(userNotificationPreferences, eq(userNotificationPreferences.userId, users.id))
    .where(
      and(
        administrators(orgId),
        sql`coalesce(${userNotificationPreferences.readAlertEmails}, true)`,
      ),
    )
    .orderBy(asc(orgMembers.createdAt))
    .limit(limit);
}

/* ── a person's notification settings ─────────────────────────────────────── */

/** What one person has chosen to be emailed. Every field defaults to on. */
export interface NotificationPreferences {
  /** "Email me about new read locations": the read-alert digest of every organisation they own or administer. */
  readAlertEmails: boolean;
}

const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = { readAlertEmails: true };

/** A person's notification settings, the defaults where they have no row. */
export async function loadNotificationPreferences(
  exec: Executor,
  userId: string,
): Promise<NotificationPreferences> {
  const [row] = await exec
    .select({ readAlertEmails: userNotificationPreferences.readAlertEmails })
    .from(userNotificationPreferences)
    .where(eq(userNotificationPreferences.userId, userId))
    .limit(1);
  return row ?? { ...DEFAULT_NOTIFICATION_PREFERENCES };
}

/**
 * Saves a person's notification settings, writing the row the first time one
 * changes. Answers the settings as stored.
 */
export async function saveNotificationPreferences(
  exec: Executor,
  userId: string,
  patch: NotificationPreferences,
): Promise<NotificationPreferences> {
  const [row] = await exec
    .insert(userNotificationPreferences)
    .values({ userId, readAlertEmails: patch.readAlertEmails })
    .onConflictDoUpdate({
      target: userNotificationPreferences.userId,
      set: { readAlertEmails: patch.readAlertEmails, updatedAt: sql`now()` },
    })
    .returning({ readAlertEmails: userNotificationPreferences.readAlertEmails });
  if (!row) throw new RepositoryError('notFound', 'No active account.');
  return row;
}
