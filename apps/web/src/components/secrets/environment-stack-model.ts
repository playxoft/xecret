/**
 * The rules of the stacked view, apart from React: which rows it draws, what
 * an environment's line says about a key it does not hold, why an environment
 * is locked, and what the viewer may do in it.
 *
 * Several environments are shown in the single table's own layout: a row per
 * key, and inside the row's value cell a line per environment, stacked under
 * each other as the Compare view stacked them. Each environment is still a
 * "column" here, as `use-environment-columns.ts` reads it: one listing, one
 * key state and one snapshot per environment, however the screen lays them
 * out.
 *
 * Pure, so every rule is tested directly.
 */

import type { Action } from '@xecret/core/authz';
import { inheritanceChain } from '@/components/environments/inheritance';
import type { PlanBlock } from '@/components/plans/plan-gate';
import type { Environment } from '@/components/projects/types';
import { copyAllowed } from './across-environments';
import type { SecretSummary } from './types';
import type { ColumnLock, ColumnStatus } from './use-environment-columns';

/** A column as these rules read it. */
export interface ModelColumn {
  slug: string;
  name: string;
  status: ColumnStatus;
  byName: ReadonlyMap<string, SecretSummary>;
  truncated: boolean;
}

/**
 * The rows: every key any column holds, once, A to Z.
 *
 * The union rather than one environment's list, because "which environment is
 * missing what" is the question several environments are put on screen to
 * answer, and a key absent from one of them is a row whose line for that
 * environment says "Not set", rather than a row that is not drawn.
 *
 * Filtered on the name only: values are never searched, because searching them
 * would mean decrypting them. By code unit rather than `localeCompare`, as the
 * single table sorts, so `API_KEY` and `api_key` order the same in every
 * browser. `keep` names rows the filter may not take away: one holding typed,
 * unsaved work, which unmounting would destroy.
 */
export function stackedRows(
  columns: readonly ModelColumn[],
  query: string,
  keep: ReadonlySet<string> = new Set(),
): string[] {
  const needle = query.trim().toLowerCase();
  const names = new Set<string>();
  for (const column of columns) {
    for (const name of column.byName.keys()) {
      if (needle.length > 0 && !name.toLowerCase().includes(needle) && !keep.has(name)) continue;
      names.add(name);
    }
  }
  for (const name of keep) names.add(name);
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** How many distinct keys the columns hold between them. */
export function distinctKeyCount(columns: readonly ModelColumn[]): number {
  const names = new Set<string>();
  for (const column of columns) for (const name of column.byName.keys()) names.add(name);
  return names.size;
}

/**
 * When any environment shown last changed this key: the date a row sorts by
 * under "Recently updated", since a key held in several environments has no
 * one date of its own. The empty string where none holds it.
 */
export function latestUpdate(columns: readonly ModelColumn[], name: string): string {
  let latest = '';
  for (const column of columns) {
    const secret = column.byName.get(name);
    if (secret !== undefined && secret.updatedAt > latest) latest = secret.updatedAt;
  }
  return latest;
}

/**
 * The rows in the order the table shows them: by name, or by the last change
 * in any environment shown, either way round. By code unit, as the single
 * table sorts, so `API_KEY` and `api_key` order the same in every browser.
 */
export function sortStackedRows(
  rows: readonly string[],
  columns: readonly ModelColumn[],
  sortKey: 'name' | 'updatedAt',
  direction: 'asc' | 'desc',
): string[] {
  const at = new Map(rows.map((name) => [name, latestUpdate(columns, name)]));
  return [...rows].sort((a, b) => {
    const left = sortKey === 'name' ? a : (at.get(a) ?? '');
    const right = sortKey === 'name' ? b : (at.get(b) ?? '');
    const order = left < right ? -1 : left > right ? 1 : 0;
    return direction === 'asc' ? order : -order;
  });
}

/**
 * Where a key is and is not, among the environments shown, for the "Missing"
 * mark beside its name (the old Compare's absent row).
 *
 *  - `holders`: environments whose listing holds it.
 *  - `missing`: environments read to the end, and readable, that do not. A
 *    key that is missing for certain somewhere is marked.
 *
 * An environment still loading, refused, or read only as far as its first
 * page is in neither list: none of those can say the key is absent.
 */
export function presence(
  columns: readonly ModelColumn[],
  name: string,
): { holders: string[]; missing: string[] } {
  const holders: string[] = [];
  const missing: string[] = [];
  for (const column of columns) {
    if (column.byName.has(name)) holders.push(column.name);
    else if (column.status === 'ready' && !column.truncated) missing.push(column.name);
  }
  return { holders, missing };
}

/** What the "Missing" mark says on hover, in the words the old Compare used. */
export function missingHint(holders: readonly string[]): string {
  return holders.length === 0
    ? 'Not stored in any environment shown.'
    : `Stored in ${holders.join(', ')}. Not in every environment shown.`;
}

/**
 * What a column without the key would hand a process that reads it.
 *
 *  - `inherited`: an ancestor on screen holds it, and nothing between the two
 *    could hold it instead, so that is where the value comes from.
 *  - `inherited-via`: an ancestor on screen holds it, so it is certainly
 *    inherited, but a nearer ancestor that is not on screen may hold it too,
 *    and would win.
 *  - `maybe`: no ancestor on screen holds it, and one that is not on screen
 *    might. Said as a possibility, never as "missing".
 *  - `null`: nothing it inherits from holds it. Missing, for certain, as far as
 *    the listings read can say.
 */
export type Inheritance =
  | { kind: 'inherited'; from: string }
  | { kind: 'inherited-via'; via: string }
  | { kind: 'maybe'; via: string }
  | null;

export function inheritanceFor(
  name: string,
  slug: string,
  environments: readonly Pick<Environment, 'slug' | 'parent'>[],
  columns: ReadonlyMap<string, ModelColumn>,
): Inheritance {
  let unknown: string | null = null;
  for (const ancestor of inheritanceChain(environments, slug)) {
    const column = columns.get(ancestor);
    if (column === undefined || column.status !== 'ready') {
      unknown ??= ancestor;
      continue;
    }
    if (column.byName.has(name)) {
      return unknown === null
        ? { kind: 'inherited', from: ancestor }
        : { kind: 'inherited-via', via: unknown };
    }
    // Read only as far as its first page: "not there" is a horizon.
    if (column.truncated) unknown ??= ancestor;
  }
  return unknown === null ? null : { kind: 'maybe', via: unknown };
}

/**
 * What an environment's line says about a key it does not hold, in the words
 * the old Compare used.
 *
 * `nameOf` turns a slug into the environment's display name, so every sentence
 * uses the vocabulary the capsules use rather than the one the address does.
 */
export function missingLabel(
  column: ModelColumn,
  inheritance: Inheritance,
  nameOf: (slug: string) => string,
): string {
  if (column.truncated) return `Not in the first ${column.byName.size} keys of ${column.name}`;
  if (inheritance === null) return `Not set in ${column.name}`;
  if (inheritance.kind === 'inherited') return `Inherited from ${nameOf(inheritance.from)}`;
  if (inheritance.kind === 'inherited-via') {
    return `Inherited, through ${nameOf(inheritance.via)}`;
  }
  return `Not set here. May come from ${nameOf(inheritance.via)}`;
}

/**
 * Why a column's values cannot be read or written, as one sentence for the
 * reader who points at it. Each reason is a different situation with a
 * different way out, so each says which.
 */
export function lockReason(lock: ColumnLock, environmentName: string): string {
  switch (lock) {
    case 'locked':
      return `Your vault is locked. Unlock it to read and change values in ${environmentName}.`;
    case 'pending':
      return `You have access to ${environmentName}, but nobody has shared its key with you yet. Somebody who holds it sees a prompt to share it.`;
    case 'unkeyed':
      return `${environmentName} is marked end-to-end encrypted but has no data key, so nothing can be read or written in it.`;
    case 'downgraded':
      return `The server now says ${environmentName} is not end-to-end encrypted, which this browser has not seen before. Nothing is read or written there until that is resolved. Open it on its own for the details.`;
    case 'server-mode':
      return `${environmentName} uses server-side encryption.`;
    case 'error':
      return `Could not read ${environmentName}'s key state. Try again in a moment.`;
  }
}

/** The short form, for the mark beside the environment's name on its lines. */
export function lockLabel(lock: ColumnLock): string {
  switch (lock) {
    case 'locked':
      return 'Vault locked';
    case 'pending':
      return 'Waiting for key';
    case 'unkeyed':
      return 'No key';
    case 'downgraded':
      return 'Encryption changed';
    case 'server-mode':
      return 'Server encrypted';
    case 'error':
      return 'Key unavailable';
  }
}

/* ── Server-side encryption ──────────────────────────────────────────────── */

/**
 * Whether a column's environment is on server-side encryption, whose values
 * xecret's servers can read. The key state's own answer once it has been read
 * (it is the one checked against what this browser has seen before), and the
 * project listing's until then.
 */
export function isServerModeColumn(column: {
  io: { mode: string } | null;
  encryptionMode: string;
}): boolean {
  return column.io !== null ? column.io.mode === 'server' : column.encryptionMode !== 'e2ee';
}

/** The mark a server-encrypted environment wears beside its name on each of its lines. */
export const SERVER_MODE_LABEL = 'Server-side encryption';

/**
 * What the chip says on hover, in the words the environment's own page uses
 * in its banner.
 */
export function serverModeReason(environmentName: string): string {
  return `${environmentName} uses server-side encryption. It was created before end-to-end encryption, so its values are encrypted under a key xecret's servers can unwrap: we could read them.`;
}

/** What a disclosure is about: a secret's value, or the note beside it. */
export type WriteSubject = 'value' | 'note';

/**
 * What a write into server-encrypted environments says before it is sent. A
 * note is sent in clear there just as a value is, and is said as plainly.
 */
export function serverReadableNotice(
  names: readonly string[],
  subject: WriteSubject = 'value',
): string {
  const list =
    names.length <= 1
      ? (names[0] ?? '')
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const uses = names.length === 1 ? 'uses' : 'use';
  return `${list} ${uses} server-side encryption, so the ${subject} is sent to xecret's servers as it is and stored under a key they can unwrap: we could read it.`;
}

/**
 * What the viewer's role lets them do to secrets, as the session computed it.
 *
 * A courtesy and never an authority: the server decides every write against
 * the role and the per-environment grants, and production is deny-by-default
 * there. A role with no write at all sees no write controls; a refusal from a
 * grant this browser cannot see is reported on the line or environment it
 * stopped. `null` capabilities, before the session lands, offer everything and
 * let the server decide.
 */
export interface SecretPermissions {
  create: boolean;
  update: boolean;
  delete: boolean;
}

export function secretPermissions(capabilities: readonly Action[] | null): SecretPermissions {
  if (capabilities === null) return { create: true, update: true, delete: true };
  return {
    create: capabilities.includes('secret.create'),
    update: capabilities.includes('secret.update'),
    delete: capabilities.includes('secret.delete'),
  };
}

/**
 * The environments a row-wide act (rename, delete) reaches, and the ones it
 * cannot vouch for.
 *
 *  - `holders`: readable columns whose listing holds the key.
 *  - `uncertain`: readable columns read only as far as their first page, where
 *    the key is not among the keys read. They may hold it further down, and
 *    the act does not reach them; the dialog and the report say so, so a
 *    success never reads as covering every environment on screen.
 *  - `unread`: columns that could not be read here (still loading, a read
 *    that failed, or no access). The act does not reach them either, whatever
 *    a listing kept from an earlier read says, and the dialog and the report
 *    name them as not acted on. A rename is refused while one of them is
 *    known to hold the key (`unreadHolders`, `UNREAD_RENAME_BLOCK`), as it is
 *    for a locked holder.
 */
export function rowActTargets<T extends ModelColumn>(
  columns: readonly T[],
  name: string,
): { holders: T[]; uncertain: T[]; unread: T[] } {
  const ready = columns.filter((column) => column.status === 'ready');
  return {
    holders: ready.filter((column) => column.byName.has(name)),
    uncertain: ready.filter((column) => !column.byName.has(name) && column.truncated),
    unread: columns.filter((column) => column.status !== 'ready'),
  };
}

/**
 * The unread columns whose listing, kept from an earlier read that has since
 * failed, still holds the key: an environment that certainly had it and that
 * a rename would leave under the old name.
 */
export function unreadHolders<T extends ModelColumn>(unread: readonly T[], name: string): T[] {
  return unread.filter((column) => column.byName.has(name));
}

/**
 * Why a rename cannot go ahead while an environment holding the key could not
 * be read, said beside that environment's name.
 */
export const UNREAD_RENAME_BLOCK =
  'Could not be read just now, and it holds this key. Try again once it has been read, so the key is not left under its old name there.';

/**
 * A bulk delete, planned before anything is asked.
 *
 *  - `targets`: each environment chosen in the selection bar that can be read,
 *    with the ticked keys its listing holds. Only those are deleted there.
 *  - `uncertain`: chosen environments read only as far as their first page,
 *    where some ticked key is not among the keys read. They may hold it further
 *    down, and the delete does not reach it; the dialog and the report say so.
 *  - `unread`: chosen environments that could not be read here (still
 *    loading, a read that failed, or no access). Nothing is deleted there,
 *    whatever a listing kept from an earlier read says, and the dialog and the
 *    report name them as not deleted, so a ticked environment never drops out
 *    of the act unannounced.
 *
 * In the project's order, as the lines are.
 */
export function bulkDeletePlan<T extends ModelColumn>(
  columns: readonly T[],
  names: readonly string[],
  chosen: ReadonlySet<string>,
): { targets: { column: T; names: string[] }[]; uncertain: T[]; unread: T[] } {
  const targets: { column: T; names: string[] }[] = [];
  const uncertain: T[] = [];
  const unread: T[] = [];
  for (const column of columns) {
    if (!chosen.has(column.slug)) continue;
    if (column.status !== 'ready') {
      unread.push(column);
      continue;
    }
    const held = names.filter((name) => column.byName.has(name));
    if (held.length > 0) targets.push({ column, names: held });
    if (column.truncated && names.some((name) => !column.byName.has(name))) uncertain.push(column);
  }
  return { targets, uncertain, unread };
}

/**
 * What a production bulk delete asks to be typed: the production environment's
 * slug, as the single table's bulk delete in production asks for its own, or
 * every production environment's, joined, where the delete reaches several.
 * `null` where it reaches no production environment.
 */
export function bulkDeletePhrase(
  targets: readonly { slug: string; isProduction: boolean }[],
): string | null {
  const production = targets.filter((target) => target.isProduction).map((target) => target.slug);
  return production.length === 0 ? null : production.join(', ');
}

/**
 * What a key's own field says about a new name typed into it, as it is typed:
 * the name's own problem, or the first environment that would stop the
 * rename, by name. `null` when the rename can go ahead, and the confirmation
 * then lists every environment it reaches.
 */
export function inlineRenameProblem(
  problems: { name: string | null; bySlug: Readonly<Record<string, string>> },
  holders: readonly { slug: string; name: string }[],
): string | null {
  if (problems.name !== null) return problems.name;
  for (const holder of holders) {
    const problem = problems.bySlug[holder.slug];
    if (problem !== undefined) return `${holder.name}: ${problem}`;
  }
  return null;
}

/**
 * The keys of `names` that no environment on screen holds once `deleted` has
 * been taken out of each listing: what a delete removed from the page
 * entirely, as opposed to from some environments only. Asked straight after a
 * delete lands, against the listings it was planned from, before the reloads
 * arrive.
 */
export function namesNoLongerHeld(
  columns: readonly Pick<ModelColumn, 'slug' | 'byName'>[],
  names: readonly string[],
  deleted: readonly { slug: string; names: readonly string[] }[],
): string[] {
  return names.filter((name) =>
    columns.every(
      (column) =>
        !column.byName.has(name) ||
        deleted.some((entry) => entry.slug === column.slug && entry.names.includes(name)),
    ),
  );
}

/**
 * The new names typed into keys' fields, without the ones typed for `names`:
 * keys that have just been deleted, so their typed name has nothing left to
 * rename, and would otherwise keep a row on screen and the unsaved-changes
 * guard armed for good. The same map where none of them had one.
 */
export function withoutRenames(
  renames: ReadonlyMap<string, string>,
  names: Iterable<string>,
): ReadonlyMap<string, string> {
  let next: Map<string, string> | null = null;
  for (const name of names) {
    if (!renames.has(name)) continue;
    next ??= new Map(renames);
    next.delete(name);
  }
  return next ?? renames;
}

/** A column as the copy rules read it. */
export interface CopyColumn extends CreateColumn {
  slug: string;
  isProduction: boolean;
  byName: ReadonlyMap<string, unknown>;
  io: { mode: 'server' | 'e2ee' } | null;
}

/**
 * Where a stored value may be copied from `source`: every other readable
 * column this browser can write to, where the role allows the write (an
 * update where the key is held, a create where it is not, with room under the
 * plan), and never from an end-to-end encrypted environment into a
 * server-encrypted one, whose server could then read the value
 * (`copyAllowed`, as promotion refuses the same).
 */
export function copyTargets<T extends CopyColumn>(
  source: Pick<CopyColumn, 'slug' | 'io'>,
  name: string,
  columns: readonly T[],
  permissions: SecretPermissions,
  planLockFor: (column: T) => PlanBlock | null,
): T[] {
  return columns.filter((other) => {
    if (other.slug === source.slug || other.status !== 'ready' || other.io === null) return false;
    if (!copyAllowed(source.io, other.io)) return false;
    if (other.byName.has(name)) return permissions.update;
    return lineCreatable(other, permissions, planLockFor(other));
  });
}

/** A column as the create rules read it. */
export interface CreateColumn {
  name: string;
  status: ColumnStatus;
  /** Whether this browser can write here: the column's IO, or `null`. */
  io: unknown;
  lock: ColumnLock | null;
  truncated: boolean;
}

/**
 * Why a new key cannot be created in this column from here, or `null` when it
 * can: the column unread or refused, its key not open in this browser, a role
 * without create, or the plan's ceiling on secrets in an environment reached.
 * Each reason is said under the box it closes, in a new row, so nobody types a
 * value that could only be refused.
 */
export function createBlock(
  column: CreateColumn,
  permissions: SecretPermissions,
  planLock: PlanBlock | null,
): string | null {
  if (column.status === 'loading') return `Reading ${column.name}…`;
  if (column.status === 'denied') return `You do not have access to ${column.name}.`;
  if (column.status === 'failed') return `${column.name} could not be read.`;
  if (column.io === null) {
    return column.lock === null
      ? `${column.name} is locked.`
      : lockReason(column.lock, column.name);
  }
  if (!permissions.create) return 'Your role cannot add secrets.';
  if (planLock !== null) return planLock.reason;
  return null;
}

/**
 * Whether a line without the key offers to create it: everything
 * `createBlock` asks, and a listing read to the end. Past the first page "not
 * set" is a horizon, and creating over it would race a key that may already
 * exist.
 */
export function lineCreatable(
  column: CreateColumn,
  permissions: SecretPermissions,
  planLock: PlanBlock | null,
): boolean {
  return !column.truncated && createBlock(column, permissions, planLock) === null;
}
