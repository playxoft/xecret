/**
 * The side-by-side editor's rules, apart from React: which rows it draws, what
 * each cell says about a key it does not hold, why a column is locked, and
 * what the viewer may do in it.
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
 * answer, and a key absent from one of them is a row with an empty cell there
 * rather than a row that is not drawn.
 *
 * Filtered on the name only: values are never searched, because searching them
 * would mean decrypting them. By code unit rather than `localeCompare`, as the
 * single table sorts, so `API_KEY` and `api_key` order the same in every
 * browser. `keep` names rows the filter may not take away: one holding typed,
 * unsaved work, which unmounting would destroy.
 */
export function gridRows(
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
 * What an empty cell says, in the words of the column it is in.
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

/** The short form, for a chip in the column's heading. */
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

/** The chip a server-encrypted column's heading wears. */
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
 * grant this browser cannot see is reported on the cell or environment it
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
 */
export function rowActTargets<T extends ModelColumn>(
  columns: readonly T[],
  name: string,
): { holders: T[]; uncertain: T[] } {
  const ready = columns.filter((column) => column.status === 'ready');
  return {
    holders: ready.filter((column) => column.byName.has(name)),
    uncertain: ready.filter((column) => !column.byName.has(name) && column.truncated),
  };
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
    return cellCreatable(other, permissions, planLockFor(other));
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
 * Whether an empty cell offers to create the key: everything `createBlock`
 * asks, and a listing read to the end. Past the first page "not set" is a
 * horizon, and creating over it would race a key that may already exist.
 */
export function cellCreatable(
  column: CreateColumn,
  permissions: SecretPermissions,
  planLock: PlanBlock | null,
): boolean {
  return !column.truncated && createBlock(column, permissions, planLock) === null;
}
