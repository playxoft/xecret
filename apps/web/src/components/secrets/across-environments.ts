/**
 * One act, several environments: what the stacked view does when a create, a
 * rename or a delete names more than one environment.
 *
 * ── One request per environment, each through its own door ──
 * Nothing here talks to the network itself. Each write is handed in by the
 * caller as a function of its target, and that function is the same one a
 * single environment uses: `SecretIo.create`, `SecretIo.patchMetadata`, the
 * per-environment `DELETE`. So every value is encrypted in this browser under
 * *that* environment's key, every request is authorised by the server against
 * *that* environment's grants, and every audit record names *that*
 * environment. There is no batch endpoint and nothing here invents one.
 *
 * ── In order, and every outcome reported ──
 * The writes go one at a time, in the project's order, for the reason the
 * table's bulk delete gives: each is a separate audited mutation against the
 * rate limit, and firing them together turns one refusal into a partial result
 * nobody asked for. A failure in one environment does not stop the next,
 * because they are independent writes and the next one deserves its attempt;
 * a rate limit does, because every further attempt makes it worse, and what
 * was not attempted is said to be exactly that.
 *
 * The report is per environment and never rounded up: two of three written is
 * reported as two of three, with the third's reason, in the error tone. A
 * partial result that looked like success is how somebody walks away believing
 * production has a key it does not.
 *
 * Pure apart from the writes it is handed, so every rule here is tested with
 * stand-in functions.
 */

import { checkSecretName, checkSecretValue, toSecretValueType } from '@xecret/core/validation';
import type { SecretPolicy } from '@xecret/core/policy';
import { isApiError } from '@/lib/api';
import type { SecretIo } from '@/components/envkeys';
import { protectionCrossingWarning } from '@/components/environments/protection-crossing';
import { policyProblem, policyRefusal } from '@/components/policies/policy-checks';
import { CONFIRM_CROSSING_HINT, describeWriteFailure, lowerFirst } from './staged-changes';
import {
  crossesTemplateBoundary,
  TEMPLATE_RENAME_REFUSAL,
  TEMPLATE_RETYPE_NEEDS_VALUE,
} from './template-references';
import type { SecretSummary } from './types';

/** An environment an act is aimed at, named the way the report names it. */
export interface AcrossTarget {
  slug: string;
  name: string;
  isProduction: boolean;
}

/** What happened in one environment. */
export type AcrossOutcome =
  | { slug: string; name: string; ok: true }
  | {
      slug: string;
      name: string;
      ok: false;
      message: string;
      /** The server was refusing for volume by the time this one came up. */
      notAttempted?: true | undefined;
      /**
       * The server warned that this write would link production to an
       * environment that is not (`protection-crossing.ts`), and wrote nothing.
       * The message is that warning, and the next attempt may confirm it.
       */
      crossing?: true | undefined;
    };

/**
 * The sentence a refusal for crossing production's protection reads as, with
 * the way on, or `null` for any other failure. The single-environment table
 * shows the same: the server's warning, then "Save again to make the link
 * anyway.", and the next save confirms.
 */
export function crossingMessage(
  cause: unknown,
  hint: string = CONFIRM_CROSSING_HINT,
): string | null {
  const warning = protectionCrossingWarning(cause);
  return warning === null ? null : `${warning} ${hint}`;
}

/** What a create or a copy that crossed says: its button is not "Save". */
export const TRY_AGAIN_CROSSING_HINT = 'Try again to make the link anyway.';

/** What a not-attempted environment says about itself. */
export const NOT_ATTEMPTED_MESSAGE =
  'Not attempted: the server was refusing requests by the time this environment came up. Try again in a moment.';

/**
 * A failed write, as one sentence for the environment it belongs to.
 *
 * `describeWriteFailure` already turns every refusal the API can give into the
 * sentence the single-environment table shows, naming the environment where
 * the sentence needs one; anything that is not an `ApiError` is a fixed string,
 * because its message may have been built from a request body, and on these
 * paths a request body is a credential.
 */
export function describeFailure(cause: unknown, target: AcrossTarget): string {
  if (!isApiError(cause)) return 'Could not reach the server, or the request failed.';
  return describeWriteFailure(cause, target.name).message;
}

/**
 * Runs `write` against each target, one after another, and reports each.
 *
 * @param describe turns a failure into its sentence; the default suits a
 *   write, and a caller with a better one (a delete) passes its own.
 */
export async function runAcross<T extends AcrossTarget>(
  targets: readonly T[],
  write: (target: T) => Promise<unknown>,
  describe: (cause: unknown, target: T) => string = describeFailure,
): Promise<AcrossOutcome[]> {
  const outcomes: AcrossOutcome[] = [];
  let stopped = false;

  for (const target of targets) {
    if (stopped) {
      outcomes.push({
        slug: target.slug,
        name: target.name,
        ok: false,
        message: NOT_ATTEMPTED_MESSAGE,
        notAttempted: true,
      });
      continue;
    }
    try {
      await write(target);
      outcomes.push({ slug: target.slug, name: target.name, ok: true });
    } catch (cause) {
      if (isApiError(cause) && cause.code === 'rate_limited') stopped = true;
      const crossing = crossingMessage(cause, TRY_AGAIN_CROSSING_HINT);
      outcomes.push({
        slug: target.slug,
        name: target.name,
        ok: false,
        message: crossing ?? describe(cause, target),
        ...(crossing === null ? {} : { crossing: true as const }),
      });
    }
  }

  return outcomes;
}

/** Whether every environment did what was asked. Vacuously false for none. */
export function allSucceeded(outcomes: readonly AcrossOutcome[]): boolean {
  return outcomes.length > 0 && outcomes.every((outcome) => outcome.ok);
}

/** "Development", "Development and Staging", "Development, Staging and QA". */
function names(list: readonly string[]): string {
  if (list.length <= 1) return list[0] ?? '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/**
 * The environments an act left out because they could not be read here (still
 * loading, a read that failed, or no access), said as not acted on: " Production
 * could not be read, so nothing was deleted from it." Empty when there are none.
 */
function notReachedSentence(unread: readonly string[], verb: AcrossVerb): string {
  if (unread.length === 0) return '';
  const one = unread.length === 1;
  return ` ${names(unread)} could not be read, so nothing was ${verb.participle} ${
    verb.preposition
  } ${one ? 'it' : 'them'}.`;
}

/** The verb of an act, in the three forms its report needs. */
export interface AcrossVerb {
  /** "Created", "Renamed", "Deleted". */
  done: string;
  /** "create", "rename", "delete". */
  infinitive: string;
  /** "created", "renamed", "deleted": the participle after "Not". */
  participle: string;
  /** Where the environment sits in the sentence: "in", "from" or "to". */
  preposition: 'in' | 'from' | 'to';
}

export const CREATED: AcrossVerb = {
  done: 'Created',
  infinitive: 'create',
  participle: 'created',
  preposition: 'in',
};
export const RENAMED: AcrossVerb = {
  done: 'Renamed',
  infinitive: 'rename',
  participle: 'renamed',
  preposition: 'in',
};
export const DELETED: AcrossVerb = {
  done: 'Deleted',
  infinitive: 'delete',
  participle: 'deleted',
  preposition: 'from',
};
export const COPIED: AcrossVerb = {
  done: 'Copied',
  infinitive: 'copy',
  participle: 'copied',
  preposition: 'to',
};

/** A toast, as the report of one act. */
export interface AcrossSummary {
  variant: 'success' | 'error';
  title: string;
  description?: string;
}

/**
 * The report of one act across environments.
 *
 * Success only when every environment succeeded. Otherwise the error tone,
 * with the count in the title ("Created STRIPE_KEY in 2 of 3 environments")
 * and each failure, by environment, in the description.
 */
export function summarizeAcross(
  verb: AcrossVerb,
  secretName: string,
  outcomes: readonly AcrossOutcome[],
  unchecked: readonly string[] = [],
  unread: readonly string[] = [],
): AcrossSummary {
  const succeeded = outcomes.filter((outcome) => outcome.ok);
  const failed = outcomes.filter((outcome) => !outcome.ok);
  // Environments read only as far as their first page, where the key may be
  // held past what was read, and environments that could not be read at all.
  // Said every time, so a success never reads as covering every environment
  // on screen when it did not.
  const notChecked =
    (unchecked.length === 0
      ? ''
      : ` ${names(unchecked)} ${unchecked.length === 1 ? 'was' : 'were'} not checked: only ${
          unchecked.length === 1 ? 'its' : 'their'
        } first page of keys was read, and it may also hold ${secretName}.`) +
    notReachedSentence(unread, verb);

  if (failed.length === 0) {
    const title = `${verb.done} ${secretName} ${verb.preposition} ${names(succeeded.map((o) => o.name))}`;
    return notChecked === ''
      ? { variant: 'success', title }
      : { variant: 'success', title, description: notChecked.trim() };
  }

  const reasons = failed
    .map((outcome) => `${outcome.name}: ${lowerFirst(outcome.ok ? '' : outcome.message)}`)
    .join(' ');

  if (succeeded.length === 0) {
    return {
      variant: 'error',
      title: `Could not ${verb.infinitive} ${secretName}`,
      description: `${reasons}${notChecked}`,
    };
  }

  return {
    variant: 'error',
    title: `${verb.done} ${secretName} ${verb.preposition} ${succeeded.length} of ${outcomes.length} environments`,
    description: `Not ${verb.participle} ${verb.preposition} ${names(failed.map((o) => o.name))}. ${reasons}${notChecked}`,
  };
}

/* ───────────────────────────────────────────────────────────────────────────
   What is checked before anything is written.

   Each environment answers for itself: the organisation's policy can be scoped
   to production, the name can already exist in one environment and not
   another, and a template cannot be renamed in the environment where it is one.
   The checks run before the first write, and any problem stops the whole act,
   so a typo in production's box never leaves the key created in development
   and missing from production.
   ─────────────────────────────────────────────────────────────────────────── */

/** A column as these checks read it. */
export interface CheckedColumn extends AcrossTarget {
  byName: ReadonlyMap<string, SecretSummary>;
  /**
   * Why this environment cannot take part at all from here (its key is not
   * open in this browser, say), or absent when it can.
   */
  blocked?: string | null | undefined;
}

/** Problems found before writing: one for the name, and one per environment. */
export interface AcrossProblems {
  name: string | null;
  /** slug → why that environment's part of the act cannot go ahead. */
  bySlug: Readonly<Record<string, string>>;
}

export function hasProblems(problems: AcrossProblems): boolean {
  return problems.name !== null || Object.keys(problems.bySlug).length > 0;
}

/**
 * A new key, typed once, with a value for each environment it should land in.
 *
 * An empty value means "not here", so a row may give staging a key and leave
 * production for later. At least one value is required.
 */
export function createProblems(input: {
  name: string;
  valueType: string;
  /** slug → value, for the environments with one typed. */
  values: Readonly<Record<string, string>>;
  columns: readonly CheckedColumn[];
  policy: SecretPolicy | null;
}): AcrossProblems {
  const name = input.name.trim();
  const bySlug: Record<string, string> = {};
  const valueType = toSecretValueType(input.valueType);

  let nameProblem: string | null = null;
  if (name.length === 0) {
    nameProblem = 'Enter a name.';
  } else {
    const check = checkSecretName(name);
    if (!check.valid) nameProblem = check.message ?? 'That name cannot be used.';
  }

  const targets = input.columns.filter((column) => (input.values[column.slug] ?? '').length > 0);
  if (targets.length === 0 && nameProblem === null) {
    nameProblem = 'Enter a value for at least one environment.';
  }

  for (const column of targets) {
    const value = input.values[column.slug] ?? '';
    if (name.length > 0 && column.byName.has(name)) {
      bySlug[column.slug] = `${column.name} already has a secret called ${name}.`;
      continue;
    }
    const shape = checkSecretValue(value, valueType);
    if (!shape.valid) {
      bySlug[column.slug] = shape.message ?? 'That value does not match its type.';
      continue;
    }
    if (nameProblem !== null) continue;
    const problem = policyProblem(input.policy, {
      name,
      newName: true,
      value,
      valueType,
      isProduction: column.isProduction,
    });
    if (problem !== null) bySlug[column.slug] = problem;
  }

  return { name: nameProblem, bySlug };
}

/**
 * Renaming a key in each environment that holds it.
 *
 * A rename is metadata: the versions follow the secret's id and nothing is
 * re-encrypted, so the only rules are the name's own, the name being free in
 * that environment, the organisation's naming rule on that side of the
 * production line, and a template staying where its references resolve.
 */
export function renameProblems(input: {
  from: string;
  to: string;
  columns: readonly CheckedColumn[];
  policy: SecretPolicy | null;
}): AcrossProblems {
  const to = input.to.trim();
  const bySlug: Record<string, string> = {};

  let nameProblem: string | null = null;
  if (to.length === 0) nameProblem = 'Enter a name.';
  else if (to === input.from) nameProblem = 'That is already its name.';
  else {
    const check = checkSecretName(to);
    if (!check.valid) nameProblem = check.message ?? 'That name cannot be used.';
  }

  for (const column of input.columns) {
    const secret = column.byName.get(input.from);
    if (secret === undefined) continue;
    if (column.blocked !== undefined && column.blocked !== null) {
      bySlug[column.slug] = column.blocked;
      continue;
    }
    if (toSecretValueType(secret.valueType) === 'template') {
      bySlug[column.slug] = TEMPLATE_RENAME_REFUSAL;
      continue;
    }
    if (nameProblem !== null) continue;
    if (column.byName.has(to)) {
      bySlug[column.slug] = `${column.name} already has a secret called ${to}.`;
      continue;
    }
    const problem = policyProblem(input.policy, {
      name: to,
      newName: true,
      isProduction: column.isProduction,
    });
    if (problem !== null) bySlug[column.slug] = problem;
  }

  return { name: nameProblem, bySlug };
}

/* ───────────────────────────────────────────────────────────────────────────
   The writes themselves.

   Each goes through the environment's own `SecretIo`, which is the same object
   the single-environment table writes with: in an end-to-end encrypted
   environment it encrypts in this browser under that environment's key and
   binds the ciphertext to that secret's id and version; in a server-encrypted
   one it sends the request the dashboard always sent, with the value in it,
   which the server can read. Nothing here composes cryptography or a request
   body of its own.
   ─────────────────────────────────────────────────────────────────────────── */

/** A column as the writes need it: its listing, and how its values are written. */
export interface WritableColumn extends CheckedColumn {
  io: SecretIo | null;
}

/** Why a write was not attempted in an environment whose key is not open here. */
export const KEY_UNAVAILABLE = 'This environment’s key is not available in this browser.';

/**
 * A refusal made here, before any request, in the one shape the dashboard
 * trusts to carry a sentence to the person (see `policyRefusal`).
 */
export function refusal(message: string): Error {
  return policyRefusal([{ field: 'value', message }]);
}

/**
 * Whether values written through this IO reach the server as plaintext: a
 * server-encrypted environment, whose values xecret's servers can read.
 */
export function isServerReadable(io: Pick<SecretIo, 'mode'> | null): boolean {
  return io !== null && io.mode === 'server';
}

/** What a create across environments has to say before it writes. */
export interface CreateDisclosure {
  /** Production environments among the targets: the write is confirmed. */
  production: readonly string[];
  /**
   * Server-encrypted environments among the targets: the server can read the
   * value written there, and the person confirms that they know so.
   */
  serverReadable: readonly string[];
  /** Whether the create waits for a confirmation at all. */
  confirm: boolean;
}

export function createDisclosure(
  targets: readonly (AcrossTarget & { io: Pick<SecretIo, 'mode'> | null })[],
): CreateDisclosure {
  const production = targets.filter((target) => target.isProduction).map((target) => target.name);
  const serverReadable = targets
    .filter((target) => isServerReadable(target.io))
    .map((target) => target.name);
  return {
    production,
    serverReadable,
    confirm: production.length > 0 || serverReadable.length > 0,
  };
}

/**
 * Creates `name` in every column with a value, one request each, reporting
 * each. `confirmCrossingIn` names the environments whose last attempt was
 * refused for crossing production's protection and which the person has now
 * chosen to link anyway: only those writes carry the confirmation.
 */
export function createInEach(
  columns: readonly WritableColumn[],
  input: {
    name: string;
    valueType: string;
    values: Readonly<Record<string, string>>;
    confirmCrossingIn?: ReadonlySet<string> | undefined;
  },
): Promise<AcrossOutcome[]> {
  const name = input.name.trim();
  const targets = columns.filter((column) => (input.values[column.slug] ?? '').length > 0);
  return runAcross(targets, async (column) => {
    if (column.io === null) throw refusal(KEY_UNAVAILABLE);
    await column.io.create({
      name,
      value: input.values[column.slug] ?? '',
      valueType: input.valueType,
      ...(input.confirmCrossingIn?.has(column.slug) === true
        ? { confirmCrossesProtection: true }
        : {}),
    });
  });
}

/** Renames `from` to `to` in every column given, through each one's metadata route. */
export function renameInEach(
  columns: readonly WritableColumn[],
  from: string,
  to: string,
): Promise<AcrossOutcome[]> {
  const name = to.trim();
  return runAcross(columns, async (column) => {
    const secret = column.byName.get(from);
    if (column.io === null || secret === undefined) throw refusal(KEY_UNAVAILABLE);
    await column.io.patchMetadata(
      { id: secret.id, name: secret.name, version: secret.version },
      { name },
    );
  });
}

/**
 * Writes one cell's value: a new version of an existing key, or the key
 * created where it was missing.
 *
 * The organisation's policy is asked first, on this environment's side of the
 * production line, because the value rules live only in the clients and the
 * server never sees the value it would test. `confirmCrossesProtection` is
 * sent only once the server's warning about linking production has been shown
 * and the person saved again.
 *
 * `valueType` is the type the write declares: the one a new key is created
 * with, or a stored key's new one, picked on its line. Absent, a stored key
 * keeps its type and a new one starts as `string`, which accepts anything.
 */
export async function writeCellValue(input: {
  io: SecretIo | null;
  secret: SecretSummary | null;
  name: string;
  value: string;
  policy: SecretPolicy | null;
  isProduction: boolean;
  confirmCrossesProtection?: boolean | undefined;
  valueType?: string | undefined;
}): Promise<void> {
  const { io, secret, name, value } = input;
  if (io === null) throw refusal(KEY_UNAVAILABLE);

  const valueType = input.valueType ?? secret?.valueType ?? 'string';
  const problem = policyProblem(input.policy, {
    name,
    newName: secret === null,
    value,
    valueType,
    isProduction: input.isProduction,
  });
  if (problem !== null) throw refusal(problem);

  const confirm = input.confirmCrossesProtection === true ? { confirmCrossesProtection: true } : {};
  if (secret === null) {
    await io.create({ name, value, valueType, ...confirm });
    return;
  }
  // The stored type travels with the write, so a template written from here
  // still declares its references; a new type rides with the value, as the
  // single table saves a type and a value together.
  await io.update(
    { id: secret.id, name, version: secret.version, valueType: secret.valueType },
    { value, ...(valueType === secret.valueType ? {} : { valueType }), ...confirm },
  );
}

/**
 * Declares a stored key's type in one environment, without touching its
 * value: the metadata route, which appends no version, as the single table
 * saves a type-only change.
 *
 * Not for a change to or from a template, which rewrites what the stored text
 * means and so has to be a value write (`writeCellValue` with the value in
 * hand): refused here before any request, in the words the single table uses.
 */
export async function writeCellType(input: {
  io: SecretIo | null;
  secret: SecretSummary;
  valueType: string;
}): Promise<void> {
  const { io, secret, valueType } = input;
  if (io === null) throw refusal(KEY_UNAVAILABLE);
  if (crossesTemplateBoundary(toSecretValueType(secret.valueType), valueType)) {
    throw refusal(TEMPLATE_RETYPE_NEEDS_VALUE);
  }
  await io.patchMetadata(
    { id: secret.id, name: secret.name, version: secret.version },
    { valueType },
  );
}

/** Why an emptied editor is not saved over a stored value. */
export const EMPTY_VALUE_REFUSAL =
  'An empty value is not saved over a stored one. Type the new value, or press Cancel to keep the current one.';

/**
 * Why an environment's line must not write what its editor holds, or `null`
 * when it may. The two rules the single table's save holds a stored key to:
 *
 *  - A change to or from a template is a value write, and the value it writes
 *    back is the stored one the editor was seeded with. Where the seed never
 *    arrived (the reveal failed, so the box is empty because nothing was read,
 *    not because the value is empty) and nothing has been typed, there is no
 *    value to write: refused, in the single table's words, rather than
 *    writing an empty string over the credential.
 *  - An editor emptied by the person is not a new value. The single table
 *    never writes one; here, where the line saves on its own, it is refused
 *    with the reason. A stored value that is itself empty, read and written
 *    back with a new type, is not "emptied" and is allowed.
 *
 * A key that does not exist here yet is not held to either: its editor opens
 * empty, and a create with nothing typed is no write at all.
 */
export function lineWriteRefusal(input: {
  /** The stored secret, or `null` on a line with no such key. */
  stored: Pick<SecretSummary, 'valueType'> | null;
  /** Whether the editor holds the stored value, read through the audited reveal or a snapshot. */
  seeded: boolean;
  draft: string;
  baseline: string;
  /** A type picked on the line and not yet written, or `null`. */
  pendingType: string | null;
}): string | null {
  const { stored, draft } = input;
  if (stored === null) return null;
  const retypesTemplate =
    input.pendingType !== null &&
    crossesTemplateBoundary(toSecretValueType(stored.valueType), input.pendingType);
  if (retypesTemplate && !input.seeded && draft.length === 0) return TEMPLATE_RETYPE_NEEDS_VALUE;
  if (draft.length === 0 && draft !== input.baseline) return EMPTY_VALUE_REFUSAL;
  return null;
}

/** Why a copy into a server-encrypted environment from an end-to-end encrypted one is refused. */
export const COPY_TO_SERVER_REFUSAL =
  'A value from an end-to-end encrypted environment cannot be copied into one that uses server-side encryption: the server would be able to read it there.';

/**
 * Whether a value may be copied from one environment into another at all.
 *
 * Not from an end-to-end encrypted environment into a server-encrypted one,
 * as promotion refuses the same: the copy would hand the server a plaintext it
 * was never meant to see. Between two server-encrypted environments, and into
 * an end-to-end encrypted one, the value is no more readable than it was.
 */
export function copyAllowed(
  from: Pick<SecretIo, 'mode'> | null,
  to: Pick<SecretIo, 'mode'> | null,
): boolean {
  if (from === null || to === null) return false;
  return !(from.mode === 'e2ee' && to.mode === 'server');
}

/**
 * Copies one environment's value of a key into another's.
 *
 * The value is read from the source fresh, through the audited reveal, every
 * time: never from a "Reveal all" snapshot, which may describe a value since
 * rotated or a key since renamed. It is then checked against the target's
 * declared type for that key and the target's side of the policy, and written
 * through the target's own IO, exactly as a value typed into the target's
 * cell would be.
 *
 * @returns whether the target gained the key or a new version of it.
 */
export async function copyValueBetween(input: {
  from: Pick<WritableColumn, 'io'>;
  to: WritableColumn;
  secret: SecretSummary;
  policy: SecretPolicy | null;
  confirmCrossesProtection?: boolean | undefined;
}): Promise<'created' | 'updated'> {
  const { from, to, secret } = input;
  if (from.io === null || to.io === null) {
    throw refusal('The key of one of these environments is not available in this browser.');
  }
  if (!copyAllowed(from.io, to.io)) throw refusal(COPY_TO_SERVER_REFUSAL);

  const plaintext = await from.io.reveal({
    id: secret.id,
    name: secret.name,
    version: secret.version,
  });

  const existing = to.byName.get(secret.name) ?? null;
  const valueType = existing?.valueType ?? secret.valueType;
  const shape = checkSecretValue(plaintext, toSecretValueType(valueType));
  if (!shape.valid) {
    throw refusal(shape.message ?? `The value does not match ${to.name}'s type for this key.`);
  }
  const problem = policyProblem(input.policy, {
    name: secret.name,
    newName: existing === null,
    value: plaintext,
    valueType,
    isProduction: to.isProduction,
  });
  if (problem !== null) throw refusal(problem);

  const confirm = input.confirmCrossesProtection === true ? { confirmCrossesProtection: true } : {};
  if (existing === null) {
    await to.io.create({ name: secret.name, value: plaintext, valueType, ...confirm });
    return 'created';
  }
  await to.io.update(
    {
      id: existing.id,
      name: existing.name,
      version: existing.version,
      valueType: existing.valueType,
    },
    { value: plaintext, ...confirm },
  );
  return 'updated';
}

/* ───────────────────────────────────────────────────────────────────────────
   Several keys, several environments: the bulk delete of the stacked view.

   The keys ticked in the table, deleted from each environment chosen in the
   selection bar that holds them: one request per key per environment, through
   that environment's own door, one after another, and each outcome reported
   by environment. A rate limit stops the rest, which are said to be not
   attempted rather than failed.
   ─────────────────────────────────────────────────────────────────────────── */

/** One environment's part of a bulk delete: the ticked keys its listing holds. */
export interface BulkTarget extends AcrossTarget {
  names: readonly string[];
}

/** What a bulk delete did in one environment. */
export interface BulkOutcome {
  slug: string;
  name: string;
  deleted: string[];
  failed: { name: string; message: string }[];
  /** Keys left alone because the server had begun refusing for volume. */
  notAttempted: string[];
}

/** Deletes each target's keys, one request each, in order, and reports each environment. */
export async function deleteEachAcross<T extends BulkTarget>(
  targets: readonly T[],
  remove: (target: T, name: string) => Promise<unknown>,
): Promise<BulkOutcome[]> {
  const outcomes: BulkOutcome[] = [];
  let stopped = false;
  for (const target of targets) {
    const outcome: BulkOutcome = {
      slug: target.slug,
      name: target.name,
      deleted: [],
      failed: [],
      notAttempted: [],
    };
    for (const name of target.names) {
      if (stopped) {
        outcome.notAttempted.push(name);
        continue;
      }
      try {
        await remove(target, name);
        outcome.deleted.push(name);
      } catch (cause) {
        if (isApiError(cause) && cause.code === 'rate_limited') stopped = true;
        outcome.failed.push({ name, message: describeFailure(cause, target) });
      }
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

/** Whether every environment deleted every key it was asked to. */
export function bulkSucceeded(outcomes: readonly BulkOutcome[]): boolean {
  return outcomes.every(
    (outcome) => outcome.failed.length === 0 && outcome.notAttempted.length === 0,
  );
}

/**
 * The report of a bulk delete: success only when every environment deleted
 * every key it held; otherwise the error tone, with what was and was not
 * deleted in each environment. Environments read only as far as their first
 * page are named as not checked, every time.
 */
export function summarizeBulkDelete(
  outcomes: readonly BulkOutcome[],
  unchecked: readonly string[] = [],
  unread: readonly string[] = [],
): AcrossSummary {
  const deleted = outcomes.reduce((sum, outcome) => sum + outcome.deleted.length, 0);
  const asked = outcomes.reduce(
    (sum, outcome) =>
      sum + outcome.deleted.length + outcome.failed.length + outcome.notAttempted.length,
    0,
  );
  const notChecked =
    (unchecked.length === 0
      ? ''
      : ` ${names(unchecked)} ${unchecked.length === 1 ? 'was' : 'were'} not checked: only ${
          unchecked.length === 1 ? 'its' : 'their'
        } first page of keys was read, and ${unchecked.length === 1 ? 'it' : 'they'} may also hold some of these.`) +
    notReachedSentence(unread, DELETED);
  const reached = outcomes.filter((outcome) => outcome.deleted.length > 0).map((o) => o.name);

  if (bulkSucceeded(outcomes)) {
    const title = `Deleted ${deleted} ${deleted === 1 ? 'secret' : 'secrets'} from ${names(reached)}`;
    return notChecked === ''
      ? { variant: 'success', title }
      : { variant: 'success', title, description: notChecked.trim() };
  }

  const reasons = outcomes
    .filter((outcome) => outcome.failed.length > 0 || outcome.notAttempted.length > 0)
    .map((outcome) => {
      const failed = outcome.failed
        .map((entry) => `${entry.name} (${lowerFirst(entry.message).replace(/\.$/, '')})`)
        .join(', ');
      const skipped =
        outcome.notAttempted.length === 0
          ? ''
          : `${failed === '' ? '' : ' '}Not attempted: ${outcome.notAttempted.join(', ')}.`;
      return `${outcome.name}: ${failed === '' ? '' : `not deleted ${failed}.`}${skipped}`;
    })
    .join(' ');

  return {
    variant: 'error',
    title: `Deleted ${deleted} of ${asked} ${asked === 1 ? 'secret' : 'secrets'}`,
    description: `${reasons}${notChecked}`,
  };
}

/** Whether a rename across environments may run: holders to rename, and no problem in any of them. */
export function renameRunnable(problems: AcrossProblems, holders: number): boolean {
  return holders > 0 && !hasProblems(problems);
}
