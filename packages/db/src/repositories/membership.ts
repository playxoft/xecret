import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { GetColumnData, InferColumnsDataTypes } from 'drizzle-orm';
import type { AccessLevel, CustomRole, OrgRole } from '@xecret/core/authz';
import { uuidv7 } from '@xecret/core/ids';
import { accessGrants } from '../schema/access';
import { customRoles } from '../schema/roles';
import { users } from '../schema/identity';
import { environments, projects } from '../schema/resources';
import { invitations, orgMemberRemovals, orgMembers, organizations } from '../schema/tenancy';
import { queueBilledSeatSync } from './billing';
import { deleteOverridesForMember } from './overrides';
import { removeMemberNoteGrants } from './notes';
import { RepositoryError, clampPageSize } from './shared';
import type { Executor } from './shared';

/**
 * Membership and access grants — what the authorization engine reads, and the
 * writes that change it. See docs/architecture/database-schema.md §2 and §6.
 *
 * Two rules apply to everything in this file.
 *
 * **Cross-tenant (threat T2).** Every function that takes an `orgId` and a child
 * id filters on both, so a caller presenting a valid id from another tenant gets
 * `null` or `notFound` rather than a row. The route layer checks authorization
 * first; this layer never assumes it did. Defence in depth at the query is what
 * makes an authorization bug non-exploitable rather than merely unlikely.
 *
 * **The last-owner invariant.** An organisation always retains at least one
 * active owner. It is enforced here, inside the transaction that performs the
 * write, because getting it wrong locks an organisation out of its own account
 * with no self-service repair. It counts stored `role = 'owner'` rows, which is
 * right only because an owner can never hold a custom role
 * (`org_members_owner_custom_role_check`): every stored owner is an effective
 * one.
 */

export type MemberStatus = (typeof orgMembers.$inferSelect)['status'];

export interface MemberRecord {
  id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  status: MemberStatus;
  /**
   * The organisation's narrowing of `role`, resolved from the joined row, or
   * `undefined` when the member holds none.
   *
   * Carried here rather than left as six loose columns so that one function —
   * `toCustomRole`, which every joined read reaches through `toMemberRecord` —
   * is all that knows how the join maps onto the shape `can()` reads, and
   * every caller gets the same answer.
   *
   * ── Required, even though it may be `undefined` ──
   * Only a joined read can say "none", so only a joined read returns this
   * type. A write's result is a `WrittenMemberRecord`, which lacks the key
   * because `RETURNING` cannot load it. Were the key optional, that record
   * would pass for this one wherever it was assigned, widened or spread, and
   * its "never loaded" would read as "holds none" — a narrowed member handed
   * on unnarrowed. Required, a record without it is not a `MemberRecord` by
   * any route, and whoever builds one by hand has to write down what the
   * member holds, even when the answer is `undefined`.
   */
  customRole: CustomRole | undefined;
}

/**
 * A member as a write returns it: `org_members` alone, with no `customRole`.
 *
 * Not a `MemberRecord`, on purpose: its missing `customRole` means "not
 * loaded", where a `MemberRecord`'s `undefined` means "holds none". A write's
 * `RETURNING` cannot name `custom_roles`, so this is all a write can know.
 * Nothing that takes a `MemberRecord` — `toAuthorizationContext` included —
 * accepts it; read `findMembership` or `findMemberWithUser` when the narrowing
 * matters.
 */
export type WrittenMemberRecord = Omit<MemberRecord, 'customRole'>;

/** A row of `access_grants`, as the authorization engine consumes it. */
export interface MemberGrant {
  id: string;
  projectId: string;
  /** `null` means the grant covers every environment in the project. */
  environmentId: string | null;
  accessLevel: AccessLevel;
}

/**
 * Everything a permission decision depends on, loaded in one go.
 *
 * The shape mirrors what `can()` needs rather than what the tables look like.
 * The route layer adapts this to the `GrantContext` / `ResolvedGrant` types in
 * `@xecret/core/authz`; this module deliberately declares its own types instead
 * of importing them, so the storage layer and the policy layer can be reviewed —
 * and changed — independently.
 */
export interface AuthorizationContext {
  orgId: string;
  userId: string;
  memberId: string;
  role: OrgRole;
  status: MemberStatus;
  /**
   * The organisation's own narrowing of `role`, or `undefined` when the member
   * holds none — which is almost everybody. `role` stays authoritative either
   * way: this only ever subtracts from it.
   *
   * Required for the reason `MemberRecord.customRole` is. A context assembled
   * by hand has to say which, and a `Pick` of this type — what a role-authority
   * check takes — refuses a `WrittenMemberRecord`, which would otherwise pass
   * as a member who holds none.
   */
  customRole: CustomRole | undefined;
  grants: MemberGrant[];
}

export interface AuthorizationContextParams {
  orgId: string;
  userId: string;
  /** Narrows the grants to one project. Omit when the decision is org-wide. */
  projectId?: string | undefined;
}

export interface MemberListEntry extends MemberRecord {
  seatAssigned: boolean;
  createdAt: Date;
  user: {
    id: string;
    email: string;
    displayName: string | null;
    avatarUrl: string | null;
  };
}

export interface PageRequest {
  /** 1-based. */
  page?: number | undefined;
  pageSize?: number | undefined;
}

export interface MemberPage {
  members: MemberListEntry[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * The columns of `org_members` a member is written and returned as.
 *
 * `org_members` alone, on purpose. This is the set every `RETURNING` uses, and a
 * `RETURNING` list can name only the table being written — a `custom_roles`
 * column in it fails the statement, which is every membership write at once. It
 * is also what the last-owner guard reads, and a role and a status are enough
 * for it *because* `org_members_owner_custom_role_check` keeps custom roles off
 * owners: whether a member is an active owner cannot depend on a narrowing an
 * owner is never allowed to hold.
 */
const MEMBER_COLUMNS = {
  id: orgMembers.id,
  orgId: orgMembers.orgId,
  userId: orgMembers.userId,
  role: orgMembers.role,
  status: orgMembers.status,
} as const;

/**
 * A member's custom role, as columns beside the member: its id from
 * `org_members`, the rest from the joined `custom_roles` row.
 *
 * @internal Exported for `organizations.ts`, whose membership listing carries
 * the narrowing too — through this set, `customRoleJoin()` and
 * `toCustomRole`, so there is one reading of the join rather than two.
 */
export const CUSTOM_ROLE_COLUMNS = {
  customRoleId: orgMembers.customRoleId,
  customRoleName: customRoles.name,
  customRoleBase: customRoles.baseRole,
  customRoleActions: customRoles.allowedActions,
  customRoleCeilingNonProduction: customRoles.ceilingNonProduction,
  customRoleCeilingProduction: customRoles.ceilingProduction,
} as const;

/**
 * The narrowing, carried on the same row that carries the role it narrows.
 *
 * Joined rather than fetched separately because it is read on every
 * authorization decision, and a second query per request to answer a question
 * that is NULL for almost everybody would be paid by everybody.
 *
 * Never selected without `customRoleJoin()` in the same statement: every column
 * after `customRoleId` belongs to `custom_roles`, and PostgreSQL refuses a
 * column whose table is not in the `FROM` clause.
 */
const JOINED_MEMBER_COLUMNS = {
  ...MEMBER_COLUMNS,
  ...CUSTOM_ROLE_COLUMNS,
} as const;

/** What the roster and the single-member page read: the joined member and the person. */
const MEMBER_LIST_COLUMNS = {
  ...JOINED_MEMBER_COLUMNS,
  seatAssigned: orgMembers.seatAssigned,
  createdAt: orgMembers.createdAt,
  user: {
    id: users.id,
    email: users.email,
    displayName: users.displayName,
    avatarUrl: users.avatarUrl,
  },
} as const;

type CustomRoleColumns = typeof CUSTOM_ROLE_COLUMNS;

/**
 * The custom-role half of a joined row. Nullable whatever the table says: the
 * join is LEFT, so it is all nulls for a member who holds no role.
 */
export type CustomRoleColumnsRow = {
  [K in keyof CustomRoleColumns]: GetColumnData<CustomRoleColumns[K]> | null;
};

/**
 * One joined row, derived from the column sets so that adding a column is one
 * edit.
 */
type JoinedMemberRow = InferColumnsDataTypes<typeof MEMBER_COLUMNS> & CustomRoleColumnsRow;

/**
 * The one join condition onto `custom_roles`, used by every query that selects
 * `CUSTOM_ROLE_COLUMNS` — here, in `organizations.ts` and in
 * `custom-roles.ts`.
 *
 * LEFT, because almost every member has no custom role and an inner join would
 * make them all disappear — which would read as "not a member" and deny them
 * everything.
 *
 * Both columns, not the id alone. The role must belong to the organisation the
 * membership does, so a row pointing at another tenant's role — a bug, or a
 * write by somebody who reached the database — can never be what shapes this
 * organisation's authorization. The composite foreign key says the same thing
 * at the schema; this is the read refusing to depend on it.
 */
export function customRoleJoin() {
  return and(eq(customRoles.id, orgMembers.customRoleId), eq(customRoles.orgId, orgMembers.orgId));
}

/**
 * The name an unresolved reference carries.
 *
 * A custom role's name leaves this module in the roster payload (`toMember` in
 * apps/web), the `/api/auth/me` summary, and the audit records of a change that
 * dropped or replaced it (`RoleChangeResult.clearedCustomRole`,
 * `member.custom_role_changed`). A reference the join could not resolve reaches
 * each of them as exactly this, rather than as a blank or as a role the member
 * does not hold.
 */
const UNRESOLVED_CUSTOM_ROLE_NAME = 'Unresolved custom role';

/**
 * Rebuilds the `CustomRole` the engine consumes from the joined columns.
 *
 * Returns `undefined` — not a permissive default — when the member holds no
 * custom role, so the common path hands `can()` exactly what it handed before
 * this column existed.
 *
 * ── A reference the join did not resolve ──
 * `custom_role_id` set with nothing joined should be impossible — the composite
 * foreign key admits neither a dangling reference nor one into another
 * organisation — so seeing it means that guarantee was lost somewhere. Reading
 * it as "no custom role" would hand the member their full built-in role: the
 * silent widening the foreign key's `ON DELETE NO ACTION` exists to prevent,
 * arrived at by another route. So it resolves to a role based on `viewer`, the
 * lowest there is, with no actions and a `none` ceiling: it permits nothing a
 * custom role can withhold and reaches nothing, and the member stays shut out
 * until somebody repairs the row on purpose.
 *
 * `viewer` rather than the member's stored `role`, because `effectiveRole` is
 * read for more than the capability table — the access defaults too, and
 * `roleWithinAuthority`'s measure of which roles the member may hand out.
 * Every one of those should see the minimum for a row nobody can vouch for,
 * not whatever the member was before.
 *
 * Nothing is logged here. This package has no logger at the repository layer
 * and does not invent one for a state the schema forbids; the member finding
 * themselves shut out is what surfaces it.
 *
 * ── A half-set ceiling ──
 * Cannot exist either: `custom_roles_ceiling_check` forbids it. Should one
 * arrive anyway, the missing half reads as `none` — failing closed, like the
 * unresolved reference — rather than the whole ceiling being dropped, which
 * would hand the member their unnarrowed level in both kinds of environment.
 */
export function toCustomRole(row: CustomRoleColumnsRow): CustomRole | undefined {
  if (row.customRoleId === null) return undefined;

  if (
    row.customRoleName === null ||
    row.customRoleBase === null ||
    row.customRoleActions === null
  ) {
    return {
      id: row.customRoleId,
      name: UNRESOLVED_CUSTOM_ROLE_NAME,
      baseRole: 'viewer',
      allowedActions: [],
      accessCeiling: { nonProduction: 'none', production: 'none' },
    };
  }

  const ceiling =
    row.customRoleCeilingNonProduction === null && row.customRoleCeilingProduction === null
      ? undefined
      : {
          nonProduction: row.customRoleCeilingNonProduction ?? 'none',
          production: row.customRoleCeilingProduction ?? 'none',
        };

  return {
    id: row.customRoleId,
    name: row.customRoleName,
    baseRole: row.customRoleBase,
    allowedActions: row.customRoleActions,
    ...(ceiling ? { accessCeiling: ceiling } : {}),
  };
}

/**
 * One joined row, as the rest of this module wants it.
 *
 * The only place the loose `customRole*` columns are read. What leaves this
 * module carries the resolved `customRole` — or, from `updateMemberRole`, the
 * id and name of the one it cleared, taken from the same — so the columns
 * cannot reach a caller, or a response body built from one.
 */
function toMemberRecord(row: JoinedMemberRow): MemberRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    userId: row.userId,
    role: row.role,
    status: row.status,
    customRole: toCustomRole(row),
  };
}

/** Likewise for the roster's rows, which add the person to the member. */
function toMemberListEntry(
  row: JoinedMemberRow & Omit<MemberListEntry, keyof MemberRecord>,
): MemberListEntry {
  return {
    ...toMemberRecord(row),
    seatAssigned: row.seatAssigned,
    createdAt: row.createdAt,
    user: row.user,
  };
}

/** The columns a grant is read and returned as, kept in one place. */
const GRANT_COLUMNS = {
  id: accessGrants.id,
  projectId: accessGrants.projectId,
  environmentId: accessGrants.environmentId,
  accessLevel: accessGrants.accessLevel,
} as const;

export async function findMembership(
  exec: Executor,
  orgId: string,
  userId: string,
): Promise<MemberRecord | null> {
  const [row] = await membershipQuery(exec, orgId, userId);
  return row ? toMemberRecord(row) : null;
}

/**
 * Loads the member and every grant a decision could depend on.
 *
 * Two queries, and the second is skipped entirely when there is no membership —
 * which is the path a cross-tenant probe takes, so the cheapest case is also the
 * hostile one. What this must never become is a query per project or per
 * environment: authorization runs on every request, and an N+1 there is a
 * latency floor the product cannot recover from later.
 */
export async function loadAuthorizationContext(
  exec: Executor,
  params: AuthorizationContextParams,
): Promise<AuthorizationContext | null> {
  const member = await findMembership(exec, params.orgId, params.userId);
  if (!member) return null;

  const grants = await memberGrantsQuery(exec, {
    orgId: params.orgId,
    memberId: member.id,
    projectId: params.projectId,
  });

  return toAuthorizationContext(member, grants);
}

/**
 * Every active member's authorization context, in **two statements** whatever
 * the size of the roster.
 *
 * ── Why this exists rather than a loop over `loadAuthorizationContext` ──
 * Some questions are about the whole organisation at once — "who may read this
 * environment?" is the one that matters, because it is what decides an
 * environment key's grant set. Asked member by member it costs two round trips
 * per person, and — far worse — it has to be *paginated*, which means the answer
 * silently stops being a set and becomes a page. A grant set computed from a page
 * is a silent revocation of everybody past it, which is precisely the failure the
 * completeness check exists to prevent.
 *
 * So the roster is read whole and the grants are read whole, and the pairing
 * happens in memory. There is no `LIMIT` anywhere here **on purpose**: an
 * organisation's membership is bounded by its seat count, both result sets are
 * narrow rows of ids, and a truncated answer would be worse than a slow one by a
 * margin that is not close.
 *
 * Narrow it with `projectId` when the question is about one project.
 * `resolveAccessLevel` only ever consults grants whose `projectId` matches the
 * resource, so dropping the rest changes no decision and is what keeps the second
 * statement proportional to the project rather than to the organisation.
 *
 * **Only active members are returned.** A suspended member resolves to `none`
 * everywhere through `resolveAccessLevel`, and a removed one has no row — so
 * absence here means the same thing `loadAuthorizationContext` returning `null`
 * means, and callers need no second rule.
 */
export async function loadOrganizationAuthorizationContexts(
  exec: Executor,
  params: { orgId: string; projectId?: string | undefined },
): Promise<AuthorizationContext[]> {
  const members = await exec
    .select(JOINED_MEMBER_COLUMNS)
    .from(orgMembers)
    .innerJoin(users, and(eq(users.id, orgMembers.userId), isNull(users.deletedAt)))
    .innerJoin(
      organizations,
      and(eq(organizations.id, orgMembers.orgId), isNull(organizations.deletedAt)),
    )
    .leftJoin(customRoles, customRoleJoin())
    .where(and(eq(orgMembers.orgId, params.orgId), eq(orgMembers.status, 'active')))
    .orderBy(asc(orgMembers.createdAt), asc(orgMembers.id));

  if (members.length === 0) return [];

  const grants = await exec
    .select({ ...GRANT_COLUMNS, memberId: accessGrants.orgMemberId })
    .from(accessGrants)
    .innerJoin(
      projects,
      and(
        eq(projects.id, accessGrants.projectId),
        eq(projects.orgId, params.orgId),
        isNull(projects.deletedAt),
      ),
    )
    .where(
      params.projectId === undefined ? undefined : eq(accessGrants.projectId, params.projectId),
    );

  const byMember = new Map<string, MemberGrant[]>();
  for (const { memberId, ...grant } of grants) {
    const bucket = byMember.get(memberId);
    if (bucket) bucket.push(grant);
    else byMember.set(memberId, [grant]);
  }

  // Through `toMemberRecord`, like every other joined read. Handing the raw row
  // on dropped the custom role on exactly this path — the one that decides who
  // an environment key is sealed to — so a production ceiling never applied and
  // a key went to somebody the role exists to keep out of production.
  return members.map((row) =>
    toAuthorizationContext(toMemberRecord(row), byMember.get(row.id) ?? []),
  );
}

/**
 * Takes the organisation's write lock, and confirms it exists.
 *
 * ── One lock, one ordering ──
 * The organisation row is the serialisation point for every write whose
 * correctness depends on a *set* rather than on a row: the last-owner invariant
 * counts members, and an environment key rotation's completeness check counts who
 * may read an environment. Both read a set, decide, and then write — and both are
 * wrong if the set changes in between.
 *
 * Every such transaction takes this lock **first**, so they queue behind each
 * other in one order and cannot deadlock against one another. It is the cheapest
 * serialisation that works: one row, on writes that are rare by nature, with no
 * advisory-lock bookkeeping and no `SERIALIZABLE` retry loop for callers to get
 * wrong.
 */
export async function lockOrganization(tx: Executor, orgId: string): Promise<void> {
  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
    .limit(1)
    .for('update');

  if (!organization) throw new RepositoryError('notFound', 'Organisation not found.');
}

/**
 * Pure row-to-context mapping, so the shape can be tested without a database.
 *
 * Takes a `MemberRecord`, which only a joined read produces. A
 * `WrittenMemberRecord` does not compile here — `MemberRecord.customRole` is
 * required — because its missing field means "not loaded", and read by this
 * function it would mean "none": a narrowed member's context, built unnarrowed.
 */
export function toAuthorizationContext(
  member: MemberRecord,
  grants: MemberGrant[],
): AuthorizationContext {
  return {
    orgId: member.orgId,
    userId: member.userId,
    memberId: member.id,
    role: member.role,
    status: member.status,
    customRole: member.customRole,
    grants,
  };
}

/**
 * One member with the person behind them, or `null`.
 *
 * The route layer reaches for this whenever a member is the *target* of a
 * change: the audit record needs their address, and the member page needs
 * their identity. The soft-deleted-user join matches `membersPageQuery` — a
 * member whose account is gone is not a row anyone may act on.
 */
export async function findMemberWithUser(
  exec: Executor,
  orgId: string,
  memberId: string,
): Promise<MemberListEntry | null> {
  const [row] = await exec
    .select(MEMBER_LIST_COLUMNS)
    .from(orgMembers)
    .innerJoin(users, and(eq(users.id, orgMembers.userId), isNull(users.deletedAt)))
    .leftJoin(customRoles, customRoleJoin())
    .where(and(eq(orgMembers.id, memberId), eq(orgMembers.orgId, orgId)))
    .limit(1);

  return row ? toMemberListEntry(row) : null;
}

export async function listMembers(
  exec: Executor,
  orgId: string,
  page: PageRequest = {},
): Promise<MemberPage> {
  const pageSize = clampPageSize(page.pageSize);
  const pageNumber = clampPageNumber(page.page);
  const rows = await membersPageQuery(exec, orgId, pageNumber, pageSize);

  return {
    members: rows.slice(0, pageSize).map(toMemberListEntry),
    page: pageNumber,
    pageSize,
    hasMore: rows.length > pageSize,
  };
}

export interface AddMemberParams {
  orgId: string;
  userId: string;
  role: OrgRole;
  /** The user who issued the invitation; `null` when the member created the org. */
  invitedBy: string | null;
}

/**
 * Adds a member.
 *
 * `ON CONFLICT DO NOTHING` rather than an existence check: `org_members_org_user_unique`
 * is the arbiter either way, and an empty result is a complete answer. The case
 * this handles is ordinary — one invitation link opened in two tabs — and it must
 * read as a conflict, not as a 500 from an escaped driver error.
 *
 * Returns a `WrittenMemberRecord`, like every write here. A member is created
 * without a custom role, so for this one the absence happens to be true — but
 * the type says what `RETURNING` can know, not what this call happens to.
 */
export async function addMember(
  exec: Executor,
  params: AddMemberParams,
): Promise<WrittenMemberRecord> {
  const now = new Date();
  const [row] = await exec
    .insert(orgMembers)
    .values({
      id: uuidv7(),
      orgId: params.orgId,
      userId: params.userId,
      role: params.role,
      status: 'active',
      invitedBy: params.invitedBy,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [orgMembers.orgId, orgMembers.userId] })
    .returning(MEMBER_COLUMNS);

  if (!row) {
    throw new RepositoryError('conflict', 'That user is already a member of this organisation.');
  }

  // A seat was taken. On a subscription the payment provider bills, the new
  // count is owed to it — recorded here, in the caller's transaction, so the
  // debt commits with the membership whether or not the push after the commit
  // ever runs (P12 seat sync). Nothing is written for any other organisation.
  await queueBilledSeatSync(exec, params.orgId);

  return row;
}

/**
 * What a member write's guard is shown: the member as the write will find
 * them, and every grant row they hold.
 *
 * Read inside the write's transaction, after the organisation lock and with
 * the member's row locked (`lockMemberRecord`), so a decision made from it is
 * a decision about the member the write changes. Read before the transaction —
 * as the routes used to — it is a decision about whoever the member was a
 * moment ago: a role change measured against a custom role that a concurrent
 * unassignment has since removed, or against one a concurrent edit has since
 * widened, switches on grant rows nobody measured.
 */
export interface MemberChange {
  /** The member, custom role included. */
  member: MemberRecord;
  /** Every grant row they hold — what a widening change switches on. */
  grants: readonly MemberGrant[];
}

/**
 * Decides whether a member write may go ahead, from what `MemberChange` says
 * the member is when it lands. Throwing refuses the write and rolls the
 * transaction back with nothing written.
 *
 * Required on every member write, and `null` only where nobody's authority is
 * being measured — an account removing itself. A caller has to say which, so
 * a route cannot forget to check by leaving an argument out.
 */
export type MemberChangeGuard = ((change: MemberChange) => void) | null;

export interface UpdateMemberRoleParams {
  orgId: string;
  memberId: string;
  role: OrgRole;
}

/** What `updateMemberRole` wrote, and the narrowing the write dropped. */
export interface RoleChangeResult extends WrittenMemberRecord {
  /**
   * The custom role this change cleared, or `null` when it cleared none.
   *
   * Set only by a promotion to owner of a member who held one — the one role
   * change that drops a narrowing. Read inside the write's transaction, with
   * the member's row locked, so it names what the UPDATE removed rather than
   * what some earlier read last saw. A reference the join could not resolve
   * comes back under `UNRESOLVED_CUSTOM_ROLE_NAME`, as every joined read
   * reports it.
   */
  clearedCustomRole: { id: string; name: string } | null;
}

/**
 * Changes a member's role, refusing to demote the last active owner.
 *
 * ── A promotion to owner clears the custom role ──
 * An owner can never hold one (`org_members_owner_custom_role_check`), so the
 * UPDATE that makes somebody an owner sets `custom_role_id` to NULL in the same
 * statement — left in place, it would turn the promotion into a CHECK violation
 * and a 500. Dropping a narrowing without being asked is exactly what the
 * foreign key's `ON DELETE NO ACTION` refuses to do when a role is deleted, and
 * it is right here for three reasons. Promotion to owner is itself the widest
 * change there is, so the narrowing it drops is subsumed by the act rather than
 * lost to it. Only an owner can make it (`roleWithinAuthority`), and an owner
 * is never narrowed themselves. And it is already an audited
 * `member.role_changed` — a deliberate act by somebody entitled to it, not a
 * widening that happened as a side effect of tidying.
 *
 * That record should name what was dropped as well as the new role, so the
 * result says: `clearedCustomRole`. The rule for when a promotion clears one
 * is stated once, here, and the answer is the member read under the same lock
 * as the write.
 *
 * Any other role leaves `custom_role_id` exactly as it was.
 *
 * ── `guard` ──
 * Runs after the organisation lock, on the member and their grants as locked
 * (`MemberChange`), before the last-owner count and before anything is
 * written. The member route measures the change there — the member's role
 * and the new one against the caller, and, when the change gains the member
 * capabilities through the custom role they hold *now*, their grant rows.
 *
 * ── What the returned record leaves out ──
 * This and the other status writes below return the row as `RETURNING` sees it,
 * which is `org_members` alone — a `WrittenMemberRecord`, with no `customRole`
 * even when the member holds one. Treat it as "the write landed, with this role
 * and status", not as an authorization answer; read `findMembership` or
 * `findMemberWithUser` when the narrowing matters.
 */
export async function updateMemberRole(
  exec: Executor,
  params: UpdateMemberRoleParams,
  guard: MemberChangeGuard,
): Promise<RoleChangeResult> {
  return exec.transaction(async (tx) => {
    const member = await lockForChange(tx, params, guard);
    await assertOwnershipSurvives(tx, member, { role: params.role, status: member.status });

    const clearsCustomRole = params.role === 'owner';
    const cleared = clearsCustomRole ? member.customRole : undefined;

    const [row] = await tx
      .update(orgMembers)
      .set({
        role: params.role,
        ...(clearsCustomRole ? { customRoleId: null } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(orgMembers.id, params.memberId), eq(orgMembers.orgId, params.orgId)))
      .returning(MEMBER_COLUMNS);

    if (!row) throw new RepositoryError('notFound', 'Member not found in this organisation.');
    return {
      ...row,
      clearedCustomRole: cleared ? { id: cleared.id, name: cleared.name } : null,
    };
  });
}

export interface MemberRef {
  orgId: string;
  memberId: string;
}

/**
 * Removes a member, refusing to remove the last active owner.
 *
 * Their access grants go with them: `access_grants.org_member_id` is
 * `ON DELETE CASCADE`, so no grant can outlive the membership it qualified.
 *
 * And a removal record stays behind (`org_member_removals`, migration 0022),
 * in the same transaction: the just-in-time join reads it before admitting
 * anybody, so a person removed here who is still in the organisation's
 * identity provider is not silently re-admitted by their next single sign-on.
 * Only accepting an invitation sent after the removal clears it — and every
 * invitation still open for their address is withdrawn here, so none sent
 * before can (review round 2). `removedBy` names who removed them; `null` when
 * nobody else did (an account deleting itself).
 *
 * `guard` as `updateMemberRole` describes; `null` when an account is
 * removing itself.
 */
export async function removeMember(
  exec: Executor,
  params: MemberRef & { removedBy?: string | null | undefined },
  guard: MemberChangeGuard,
): Promise<void> {
  await exec.transaction(async (tx) => {
    const member = await lockForChange(tx, params, guard);
    await assertOwnershipSurvives(tx, member, null);

    await tx
      .delete(orgMembers)
      .where(and(eq(orgMembers.id, params.memberId), eq(orgMembers.orgId, params.orgId)));

    const removedAt = new Date();
    const removedBy = params.removedBy ?? null;
    await tx
      .insert(orgMemberRemovals)
      .values({ orgId: params.orgId, userId: member.userId, removedBy, removedAt })
      .onConflictDoUpdate({
        target: [orgMemberRemovals.orgId, orgMemberRemovals.userId],
        set: { removedBy, removedAt },
      });

    // Any invitation still open for them is from before this decision, and
    // accepting it would undo it (review round 2) — possibly at a higher role
    // than they held. Withdrawn here, under the organisation lock
    // `lockForChange` took; the way back is a fresh invitation.
    await revokeOpenInvitationsFor(tx, { orgId: params.orgId, userId: member.userId });

    // Their personal overrides here (P19 §2) go with their access. Nobody else
    // could ever read them, but rows a removed member can no longer reach are
    // not rows worth keeping, and a re-invited member starts from the shared
    // environment rather than from a local value they set a year ago.
    await deleteOverridesForMember(tx, params.orgId, member.userId);

    // And their grants on the organisation's shared notes pages: each page they
    // could open is marked due a new key, because they may still hold the old
    // one, and a page whose only manager they were passes to an editor.
    await removeMemberNoteGrants(tx, params.orgId, member.userId);

    // A seat was freed: the seat-sync debt commits with the removal, as
    // `addMember` explains.
    await queueBilledSeatSync(tx, params.orgId);
  });
}

/**
 * Withdraws every open invitation into `orgId` addressed to `userId`'s account,
 * answering how many. For a person who has just become a member some other way
 * (a just-in-time join) or has just stopped being one (a removal): either way,
 * an invitation sent before is not a decision about who they are now. Call it
 * inside the transaction that changed the membership, under the organisation
 * lock — the lock `createInvitation` takes, so no invitation is issued between
 * the change and this.
 *
 * By the account's address, compared as the `citext` column compares — the
 * rule acceptance itself applies.
 *
 * @internal Exported for `joinOrganizationJustInTime`.
 */
export async function revokeOpenInvitationsFor(
  tx: Executor,
  params: { orgId: string; userId: string },
): Promise<number> {
  const rows = await tx
    .update(invitations)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(invitations.orgId, params.orgId),
        isNull(invitations.acceptedAt),
        isNull(invitations.revokedAt),
        inArray(
          invitations.email,
          tx.select({ email: users.email }).from(users).where(eq(users.id, params.userId)),
        ),
      ),
    )
    .returning({ id: invitations.id });
  return rows.length;
}

/**
 * Whether `userId` was removed from `orgId` and has not been invited back
 * since — the question the just-in-time join asks before it admits anybody.
 */
export async function wasRemovedFrom(
  exec: Executor,
  params: { orgId: string; userId: string },
): Promise<boolean> {
  const [row] = await exec
    .select({ userId: orgMemberRemovals.userId })
    .from(orgMemberRemovals)
    .where(
      and(eq(orgMemberRemovals.orgId, params.orgId), eq(orgMemberRemovals.userId, params.userId)),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Suspends a member without deleting their history.
 *
 * Runs the same last-owner guard as removal: a suspended owner is not an active
 * owner, so suspending the only one strands the organisation just as thoroughly
 * as deleting them.
 *
 * Returns a `WrittenMemberRecord`, and takes a `guard`, as `updateMemberRole`
 * explains.
 */
export async function suspendMember(
  exec: Executor,
  params: MemberRef,
  guard: MemberChangeGuard,
): Promise<WrittenMemberRecord> {
  return exec.transaction(async (tx) => {
    const member = await lockForChange(tx, params, guard);
    await assertOwnershipSurvives(tx, member, { role: member.role, status: 'suspended' });

    const [row] = await tx
      .update(orgMembers)
      .set({ status: 'suspended', updatedAt: new Date() })
      .where(and(eq(orgMembers.id, params.memberId), eq(orgMembers.orgId, params.orgId)))
      .returning(MEMBER_COLUMNS);

    if (!row) throw new RepositoryError('notFound', 'Member not found in this organisation.');
    return row;
  });
}

/**
 * Reverses a suspension.
 *
 * No last-owner guard: adding an active member back can only strengthen the
 * ownership invariant, never violate it. The transaction and lock are still
 * taken so the write serialises with the guards that do count owners — a
 * reinstatement racing a demotion must not slip between its count and commit.
 *
 * Returns a `WrittenMemberRecord`, and takes a `guard`, as `updateMemberRole`
 * explains. A reinstatement switches every grant row the member holds back
 * on, so the rows its guard is shown are the ones it is about to wake.
 */
export async function reinstateMember(
  exec: Executor,
  params: MemberRef,
  guard: MemberChangeGuard,
): Promise<WrittenMemberRecord> {
  return exec.transaction(async (tx) => {
    const member = await lockForChange(tx, params, guard);

    const [row] = await tx
      .update(orgMembers)
      .set({ status: 'active', updatedAt: new Date() })
      .where(and(eq(orgMembers.id, member.id), eq(orgMembers.orgId, params.orgId)))
      .returning(MEMBER_COLUMNS);

    if (!row) throw new RepositoryError('notFound', 'Member not found in this organisation.');
    return row;
  });
}

export interface AccessGrantParams {
  orgId: string;
  memberId: string;
  projectId: string;
  /** `null` or omitted grants the whole project. */
  environmentId?: string | null | undefined;
  accessLevel: AccessLevel;
  grantedBy: string;
}

/**
 * Creates or replaces one member's grant on a project or a single environment.
 *
 * Expressed as update-then-insert rather than `ON CONFLICT DO UPDATE` because
 * `access_grants_unique_idx` is an *expression* index — it keys on
 * `COALESCE(environment_id, …)` so that two project-wide grants collide, which a
 * plain unique constraint would not catch, since PostgreSQL treats NULLs as
 * distinct. Inferring that index requires a conflict target repeating the
 * expression verbatim, and Drizzle's `onConflictDoUpdate` can only name columns.
 *
 * The sequence is still safe under concurrency: `DO NOTHING` absorbs the insert
 * that loses a race, and the retry then updates the row the winner created. The
 * index remains the arbiter — nothing here assumes it won.
 *
 * ── `guard` ──
 * Required, and run as every member write runs its guard (`lockForChange`):
 * after the organisation lock, on the member row-locked with their custom
 * role and on every grant row they hold, before anything is written. Whether
 * the caller may write this grant depends on who the member is *when it
 * lands* — an admin may not touch an owner's grants, and a member promoted to
 * owner a moment after the route read them is an owner by then — so that is
 * what the route decides from. The rows it is shown are also the ones the
 * write replaces, which is what an audit record's "previous level" should
 * name.
 *
 * The organisation lock is also what a key rotation takes: a grant change
 * moves who may read an environment, and a rotation decides its grant set from
 * exactly that answer — so the two must not interleave, or a rotation seals
 * the brand-new key to somebody whose access was revoked a millisecond after
 * it looked. See `lockOrganization`.
 */
export async function upsertAccessGrant(
  exec: Executor,
  params: AccessGrantParams,
  guard: (change: MemberChange) => void,
): Promise<MemberGrant> {
  const environmentId = params.environmentId ?? null;

  return exec.transaction(async (tx) => {
    await requireProjectScope(tx, params.orgId, params.projectId, environmentId);
    await lockForChange(tx, params, guard);

    const now = new Date();
    const scope = grantScope(params.projectId, environmentId);

    const applyUpdate = async (): Promise<MemberGrant | null> => {
      const [row] = await tx
        .update(accessGrants)
        .set({ accessLevel: params.accessLevel, grantedBy: params.grantedBy, updatedAt: now })
        .where(and(eq(accessGrants.orgMemberId, params.memberId), scope))
        .returning(GRANT_COLUMNS);
      return row ?? null;
    };

    const updated = await applyUpdate();
    if (updated) return updated;

    const [inserted] = await tx
      .insert(accessGrants)
      .values({
        id: uuidv7(),
        orgMemberId: params.memberId,
        projectId: params.projectId,
        environmentId,
        accessLevel: params.accessLevel,
        grantedBy: params.grantedBy,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning(GRANT_COLUMNS);
    if (inserted) return inserted;

    const retried = await applyUpdate();
    if (!retried) throw new RepositoryError('conflict', 'The grant changed while being written.');
    return retried;
  });
}

export interface RemoveAccessGrantParams {
  orgId: string;
  memberId: string;
  projectId: string;
  environmentId?: string | null | undefined;
}

/**
 * Removes a grant, falling back to the member's role default.
 *
 * Returns whether a row was actually removed, so the caller can tell "revoked"
 * from "there was nothing to revoke" in the audit record.
 *
 * Takes a `guard` exactly as `upsertAccessGrant` does, and needs it more: a
 * removal can *raise* the member — they fall back to whatever the row was
 * overriding — so whether it may go ahead is a question about the member's
 * role, custom role and other grant rows, as the lock finds them. The same
 * lock, too, and for the same reason: narrowing access is the half of the
 * pair a rotation must not be able to miss.
 */
export async function removeAccessGrant(
  exec: Executor,
  params: RemoveAccessGrantParams,
  guard: (change: MemberChange) => void,
): Promise<boolean> {
  const environmentId = params.environmentId ?? null;

  return exec.transaction(async (tx) => {
    await lockForChange(tx, params, guard);

    const result = await tx
      .delete(accessGrants)
      .where(
        and(
          eq(accessGrants.orgMemberId, params.memberId),
          grantScope(params.projectId, environmentId),
        ),
      );

    return result.count > 0;
  });
}

export async function listGrantsForMember(
  exec: Executor,
  orgId: string,
  memberId: string,
): Promise<MemberGrant[]> {
  return memberGrantsQuery(exec, { orgId, memberId });
}

/**
 * The grant rows of several members at once, each naming its member — one
 * statement whatever the number of members.
 *
 * For a change that reaches every member holding a custom role: editing the
 * role asks, of each of them, whether the rows they already hold are ones the
 * caller could have written. The same tenancy join as `memberGrantsQuery`, so
 * a row pointing at another tenant's project, or at a deleted one, does not
 * come back. An empty list of members reads nothing.
 */
export async function listGrantsForMembers(
  exec: Executor,
  orgId: string,
  memberIds: readonly string[],
): Promise<(MemberGrant & { memberId: string })[]> {
  if (memberIds.length === 0) return [];

  return exec
    .select({ ...GRANT_COLUMNS, memberId: accessGrants.orgMemberId })
    .from(accessGrants)
    .innerJoin(
      projects,
      and(
        eq(projects.id, accessGrants.projectId),
        eq(projects.orgId, orgId),
        isNull(projects.deletedAt),
      ),
    )
    .where(inArray(accessGrants.orgMemberId, [...memberIds]));
}

/**
 * Every grant in the organisation, each row naming its member.
 *
 * One query instead of one per member, for the callers that answer a question
 * across the whole roster — "which projects can each member reach" on the
 * member list. The `projects` join carries the same tenancy assertion as
 * `memberGrantsQuery`: a grant row pointing at another tenant's project, or at
 * a soft-deleted one, does not come back.
 */
export async function listGrantsForOrganization(
  exec: Executor,
  orgId: string,
): Promise<(MemberGrant & { memberId: string })[]> {
  return exec
    .select({ ...GRANT_COLUMNS, memberId: accessGrants.orgMemberId })
    .from(accessGrants)
    .innerJoin(
      projects,
      and(
        eq(projects.id, accessGrants.projectId),
        eq(projects.orgId, orgId),
        isNull(projects.deletedAt),
      ),
    );
}

export interface OwnershipChange {
  /** Active owners in the organisation, counted with the member being changed. */
  activeOwnerCount: number;
  memberIsActiveOwner: boolean;
  /** Whether the member is still an active owner once the change is applied. */
  remainsActiveOwner: boolean;
}

/**
 * The decision behind the `lastOwner` guard, as a pure predicate.
 *
 * Separated from the SQL so every case can be tested exhaustively without a
 * database — including the ones that never occur in practice today, which are
 * exactly the ones a later refactor would get wrong.
 */
export function wouldStrandOrganization(change: OwnershipChange): boolean {
  if (!change.memberIsActiveOwner) return false;
  if (change.remainsActiveOwner) return false;
  return change.activeOwnerCount <= 1;
}

/**
 * @internal Exported so `identity.test.ts` can assert that the tenancy predicate
 * is present in the generated SQL rather than trusting that it is.
 *
 * The join to `organizations` means a soft-deleted organisation stops resolving
 * for every member at once, instead of each caller remembering to check.
 */
export function membershipQuery(exec: Executor, orgId: string, userId: string) {
  return exec
    .select(JOINED_MEMBER_COLUMNS)
    .from(orgMembers)
    .innerJoin(
      organizations,
      and(eq(organizations.id, orgMembers.orgId), isNull(organizations.deletedAt)),
    )
    .leftJoin(customRoles, customRoleJoin())
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
    .limit(1);
}

/**
 * @internal Exported for SQL-shape assertions.
 *
 * The join to `projects` is not decoration. It re-asserts that every grant
 * belongs to the organisation being asked about, so a grant row pointing at
 * another tenant's project — a bug, or a write by an attacker who reached the
 * database — cannot influence a permission decision. It also drops grants on
 * soft-deleted projects, which would otherwise keep granting access to a project
 * nobody can see.
 */
export function memberGrantsQuery(
  exec: Executor,
  params: { orgId: string; memberId: string; projectId?: string | undefined },
) {
  return exec
    .select(GRANT_COLUMNS)
    .from(accessGrants)
    .innerJoin(
      projects,
      and(
        eq(projects.id, accessGrants.projectId),
        eq(projects.orgId, params.orgId),
        isNull(projects.deletedAt),
      ),
    )
    .where(
      and(
        eq(accessGrants.orgMemberId, params.memberId),
        params.projectId === undefined ? undefined : eq(accessGrants.projectId, params.projectId),
      ),
    );
}

/**
 * @internal Exported for SQL-shape assertions.
 *
 * Reads one row more than the page needs, which answers "is there a next page?"
 * without a second `COUNT(*)` over every member of the organisation. Ordering by
 * `created_at` then `id` is stable: `id` is a UUIDv7, so ties within a
 * millisecond still break in creation order rather than arbitrarily, and a row
 * cannot be skipped or repeated between pages.
 *
 * Soft-deleted users are joined out. Their access is already dead everywhere
 * else — their sessions stop resolving the moment they are deleted — and listing
 * them invites an operator to act on a row that no longer represents anyone.
 */
export function membersPageQuery(exec: Executor, orgId: string, page: number, pageSize: number) {
  return (
    exec
      .select(MEMBER_LIST_COLUMNS)
      .from(orgMembers)
      .innerJoin(users, and(eq(users.id, orgMembers.userId), isNull(users.deletedAt)))
      // For the access preview computed from each row (`effectiveAccess`, on
      // the roster and the project members page), which has to apply the
      // narrowing or it shows a member levels the engine will refuse them —
      // and for the roster's own label, which names the role beside the
      // built-in one (`toMember` in apps/web).
      .leftJoin(customRoles, customRoleJoin())
      .where(eq(orgMembers.orgId, orgId))
      .orderBy(asc(orgMembers.createdAt), asc(orgMembers.id))
      .limit(pageSize + 1)
      .offset((page - 1) * pageSize)
  );
}

/**
 * Serialises membership changes for one organisation, reads the member the
 * change targets, and runs the caller's guard on them.
 *
 * The lock is taken on the *organisation* row, not on the member being changed,
 * and that is the entire point. "At least one active owner" is a property of the
 * set of members, so locking individual member rows does not prevent the race:
 * two transactions demoting two different owners lock two different rows, each
 * counts two active owners, each concludes it is safe, and both commit. The
 * organisation is then left with no owner — permanently, with no self-service
 * repair, because changing a role requires an owner or an admin.
 *
 * Locking the parent row forces the second transaction to wait and then count
 * again under the first one's committed effect, so it sees one owner and is
 * rejected. `SELECT … FOR UPDATE` is the cheapest serialisation that achieves
 * this: one row, on writes that are rare by nature, with no advisory-lock
 * bookkeeping and no `SERIALIZABLE` retry loop for callers to get wrong.
 *
 * The same lock orders these writes against everything else that changes whose
 * authority a member holds — a custom role being assigned, unassigned or
 * edited (`custom-roles.ts`), a grant written or removed — so the member read
 * here, custom role included, is the member the write will change. That is
 * what the guard decides from. The grant writes take it through here too.
 *
 * The grant rows are read only when there is a guard to show them to.
 */
async function lockForChange(
  tx: Executor,
  ref: MemberRef,
  guard: MemberChangeGuard,
): Promise<MemberRecord> {
  await lockOrganization(tx, ref.orgId);
  const member = await lockMemberRecord(tx, ref.orgId, ref.memberId);

  if (guard !== null) {
    const grants = await memberGrantsQuery(tx, { orgId: ref.orgId, memberId: ref.memberId });
    guard({ member, grants });
  }

  return member;
}

/**
 * One member with their custom role, read inside a write that is about to
 * change them, row-locked for it.
 *
 * Through the same join and the same mapper as every other joined read, so an
 * unresolved reference comes back as `toCustomRole` reports it. Must run after
 * `lockOrganization`, in the same transaction — every member write does
 * (`lockForChange` here, `setMemberCustomRole` in `custom-roles.ts`).
 *
 * `FOR NO KEY UPDATE OF org_members` is the lock the following UPDATE takes on
 * the row anyway, taken one statement earlier, so it adds no contention the
 * write did not already cause. The organisation lock serialises every write
 * that changes a member; the row lock keeps what this read says true against
 * a writer of the row that does not take it. `OF org_members`, because the
 * nullable side of a LEFT JOIN cannot be locked, and nothing in `custom_roles`
 * needs to be.
 *
 * @internal Exported for `custom-roles.ts`.
 */
export async function lockMemberRecord(
  tx: Executor,
  orgId: string,
  memberId: string,
): Promise<MemberRecord> {
  const [row] = await tx
    .select(JOINED_MEMBER_COLUMNS)
    .from(orgMembers)
    .leftJoin(customRoles, customRoleJoin())
    .where(and(eq(orgMembers.id, memberId), eq(orgMembers.orgId, orgId)))
    .limit(1)
    .for('no key update', { of: orgMembers });
  if (!row) throw new RepositoryError('notFound', 'Member not found in this organisation.');

  return toMemberRecord(row);
}

/**
 * Rejects a change that would leave the organisation with no active owner.
 *
 * `next` is the member's role and status after the change, or `null` when the
 * member is being removed. Must be called inside the transaction that performs
 * the write, after `lockForChange` — the count is only meaningful while
 * the organisation row is locked.
 *
 * Stored roles throughout, and that is sound only because an owner cannot hold
 * a custom role (`org_members_owner_custom_role_check`): authority follows the
 * effective role, and for an owner the two are always the same.
 */
async function assertOwnershipSurvives(
  tx: Executor,
  member: WrittenMemberRecord,
  next: { role: OrgRole; status: MemberStatus } | null,
): Promise<void> {
  const memberIsActiveOwner = member.role === 'owner' && member.status === 'active';
  // Changing anyone else cannot strand the organisation, so do not spend a count.
  if (!memberIsActiveOwner) return;

  const change: OwnershipChange = {
    activeOwnerCount: await countActiveOwners(tx, member.orgId),
    memberIsActiveOwner,
    remainsActiveOwner: next !== null && next.role === 'owner' && next.status === 'active',
  };

  if (wouldStrandOrganization(change)) {
    throw new RepositoryError('lastOwner', 'An organisation must keep at least one active owner.');
  }
}

/** Stored `owner` rows — every one an effective owner; see `assertOwnershipSurvives`. */
async function countActiveOwners(tx: Executor, orgId: string): Promise<number> {
  const [row] = await tx
    .select({ value: count() })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, orgId),
        eq(orgMembers.role, 'owner'),
        eq(orgMembers.status, 'active'),
      ),
    );

  return row?.value ?? 0;
}

/** Matches exactly one grant row, with `NULL` meaning "the whole project". */
function grantScope(projectId: string, environmentId: string | null) {
  return and(
    eq(accessGrants.projectId, projectId),
    environmentId === null
      ? isNull(accessGrants.environmentId)
      : eq(accessGrants.environmentId, environmentId),
  );
}

/**
 * Confirms the project — and the environment, when one is named — belongs to the
 * organisation.
 *
 * `access_grants` has foreign keys to `projects` and `environments` but none to
 * `organizations`, so nothing in the schema stops a grant that points across
 * tenants. Without this check, an admin of one organisation could grant one of
 * their own members access to another organisation's project by passing its id.
 */
async function requireProjectScope(
  exec: Executor,
  orgId: string,
  projectId: string,
  environmentId: string | null,
): Promise<void> {
  if (environmentId === null) {
    const [row] = await exec
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.orgId, orgId), isNull(projects.deletedAt)))
      .limit(1);

    if (!row) throw new RepositoryError('notFound', 'Project not found in this organisation.');
    return;
  }

  const [row] = await exec
    .select({ id: environments.id })
    .from(environments)
    .innerJoin(projects, and(eq(projects.id, environments.projectId), eq(projects.orgId, orgId)))
    .where(
      and(
        eq(environments.id, environmentId),
        eq(environments.projectId, projectId),
        isNull(environments.deletedAt),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);

  if (!row) throw new RepositoryError('notFound', 'Environment not found in this organisation.');
}

/** Mirrors `clampPageSize`: an out-of-range page number is a clamp, not an error. */
function clampPageNumber(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return 1;
  return Math.max(Math.trunc(requested), 1);
}

/** One organisation as account deletion sees it. */
export interface AccountMembership {
  orgId: string;
  orgName: string;
  /** The `org_members.id` of the leaver's row — what `removeMember` takes. */
  memberId: string;
  role: OrgRole;
  status: MemberStatus;
  /** Every membership row in the organisation, the leaver and any status included. */
  totalMembers: number;
  /**
   * Active owners including the leaver, when they are one. Counted from stored
   * `role`, which is every effective owner: an owner cannot hold a custom role
   * (`org_members_owner_custom_role_check`).
   */
  activeOwners: number;
}

/**
 * Every live organisation a user belongs to, with the counts that decide what
 * their departure means: alone → the organisation goes with them; the only
 * active owner among others → they cannot leave until ownership moves;
 * otherwise → plain removal.
 *
 * One statement, counts included, so the deletion transaction classifies from
 * a single consistent read rather than from N follow-up queries that can each
 * see a different moment. `totalMembers` counts every status on purpose: an
 * organisation whose only other members are suspended is still somebody
 * else's — suspension is reversible, so their presence keeps it alive, and
 * the leaver's departure must not erase it under them.
 *
 * Ordered with the same tiebreaker as `organizationsForUserQuery`, for the same
 * reason: `organizations.name` carries no unique constraint, and a deletion
 * preview that lists the same organisations in a different order each time it is
 * opened is a confirmation screen nobody can check.
 */
export async function accountMembershipSummary(
  exec: Executor,
  userId: string,
): Promise<AccountMembership[]> {
  return exec
    .select({
      orgId: organizations.id,
      orgName: organizations.name,
      memberId: orgMembers.id,
      role: orgMembers.role,
      status: orgMembers.status,
      totalMembers: sql<number>`(
        select count(*)::int from org_members counted
        where counted.org_id = ${organizations.id}
      )`,
      activeOwners: sql<number>`(
        select count(*)::int from org_members counted
        where counted.org_id = ${organizations.id}
          and counted.status = 'active' and counted.role = 'owner'
      )`,
    })
    .from(orgMembers)
    .innerJoin(
      organizations,
      and(eq(orgMembers.orgId, organizations.id), isNull(organizations.deletedAt)),
    )
    .where(eq(orgMembers.userId, userId))
    .orderBy(asc(organizations.name), asc(organizations.id));
}
