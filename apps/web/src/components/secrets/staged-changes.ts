'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  checkSecretName,
  checkSecretValue,
  DEFAULT_SECRET_VALUE_TYPE,
  toSecretValueType,
} from '@xecret/core/validation';
import type { SecretValueType } from '@xecret/core/validation';
import type { SecretPolicy } from '@xecret/core/policy';
import { isApiError } from '@/lib/api';
import type { SecretIo } from '@/components/envkeys';
import { protectionCrossingWarning } from '@/components/environments/protection-crossing';
import { withoutReasonPrefix } from '@/components/plans/plan-copy';
import {
  policyProblem,
  policyViolations,
  violationField,
} from '@/components/policies/policy-checks';
import {
  crossesTemplateBoundary,
  TEMPLATE_RENAME_REFUSAL,
  TEMPLATE_RETYPE_NEEDS_VALUE,
} from './template-references';
import type { SecretSummary } from './types';
import type { WrittenNote } from './use-opened-notes';

/**
 * The editor's unsaved work.
 *
 * The table stages changes and writes them in one action rather than opening a
 * dialog per secret. That is the whole point of editing in place: adding six
 * keys to a new environment is one task, and six modal round-trips make it feel
 * like six.
 *
 * ── What is held here, and for how long ──
 * Two kinds of plaintext live in this state: values typed into a new row, and
 * values typed as a replacement for a stored secret. Both are the *user's own*
 * input — the same thing a form field held before — and both are dropped the
 * instant they are no longer needed: a successful write removes its row from
 * state, and `discardAll` clears everything at once. Nothing here is written to
 * `localStorage` or `sessionStorage` (a draft-restore feature would persist a
 * credential to disk), put in a URL, or passed to `console`.
 *
 * **A stored value reaches this state only through the audited reveal.**
 * Opening the editor on an existing secret fetches the current value from
 * `GET .../secrets/{name}` and seeds it here, so amending one character does not
 * mean retyping a credential out of a password manager. That fetch is a reveal
 * like any other and writes the same `secret.revealed` record: opening an editor
 * *is* reading the secret, and the audit log says so. What was seeded is
 * remembered as `baseline`, which is what keeps "opened it and changed nothing"
 * from counting as unsaved work or costing a write.
 */

/**
 * How long a seeded plaintext may sit in this state.
 *
 * The same window `SecretValue`, `ValueField` and `useRevealAll` keep, and it
 * lives here as well as in the row because this is where the plaintext actually
 * is: a row unmounts the moment the filter stops listing it, taking its timer
 * with it, and the credential it was seeded with would otherwise stay in this
 * map for the rest of the page's life.
 *
 * Only an editor still holding exactly what was loaded is dropped. Once the user
 * has typed, the box holds their own work — quite possibly pasted from somewhere
 * they cannot get it again — and no timer may take that.
 */
const SEED_DURATION_MS = 180_000;

/** How often the sweep looks. Coarse: the window is three minutes, not three. */
const SWEEP_INTERVAL_MS = 15_000;

/** Which input an inline error belongs under. */
export type DraftField = 'name' | 'value';

export interface DraftError {
  field: DraftField;
  message: string;
  /**
   * Which environment's value box the message belongs under, when the row has
   * more than one and the failure is about a specific one of them.
   *
   * `undefined` means the box for the environment the page is about. A row in
   * the multi-environment view carries a box per environment, and a message
   * about production's value printed under dev's was not a smaller version of
   * the right message — it named a value the reader could see was fine.
   */
  slug?: string | undefined;
}

/**
 * Where a new row goes.
 *
 * The button above the table puts one at the top and the one under the last row
 * puts one at the bottom, because in both cases the row should appear where the
 * user was already looking. A single list with a single end would send half of
 * those clicks to the other end of sixty rows.
 */
export type DraftPlacement = 'start' | 'end';

/** A secret being composed in the table. Nothing here has reached the server. */
export interface Draft {
  id: string;
  /** Which end of the table this row was added at. */
  placement: DraftPlacement;
  name: string;
  value: string;
  note: string;
  /** One of `SECRET_VALUE_TYPES`. New rows start as `string`, which accepts anything. */
  valueType: SecretValueType;
  /**
   * Values for the *other* environments on screen, slug → value.
   *
   * Empty for every draft outside the multi-environment view, which is the
   * normal case. A new key usually belongs in more than one environment, and
   * adding it three times from three pages is both tedious and the way
   * environments drift apart — so one row writes to as many of them as it has
   * values for, in one save.
   *
   * The key's name, note and declared type are the same in every environment it
   * lands in: those describe the key, not the value. Only the values differ,
   * which is the entire reason for having environments.
   */
  extraValues: Readonly<Record<string, string>>;
  /**
   * Environments this row failed to write to on the last save: slug → why.
   *
   * Keyed by slug rather than listed by name because the row renders a box per
   * environment and each failure belongs under its own box — "Not written to
   * Production — a secret with this name already exists in Production" under
   * production's box, while dev's box, which saved, says nothing. The old
   * array of names had no box to find and was never rendered at all; the whole
   * batch reported one sentence built from the *first* reason, under the value
   * field for this environment, which was usually the one that worked.
   *
   * Cleared when the row is edited again.
   */
  failedIn?: Readonly<Record<string, string>> | undefined;
  /**
   * The last save was refused because this row's template would make a
   * production environment read from one that is not, and the row now shows
   * the server's warning (`protection-crossing.ts`). Saving again sends the
   * confirmation, for this environment's write only — the one the warning was
   * about. Dropped the moment the row is edited, because the warning described
   * the row as it was.
   */
  confirmCrossing?: true | undefined;
  /**
   * The same for the other environments a row writes to, by slug: where the
   * server warned that this row's template would make production read from an
   * environment that is not, and the row shows that warning under the box,
   * saving again confirms the link there, and only there. Dropped the moment
   * the row is edited.
   */
  confirmCrossingIn?: Readonly<Record<string, true>> | undefined;
  /** From the last save attempt; cleared as soon as the row is edited again. */
  error: DraftError | null;
}

/** A new value staged against a secret that already exists. */
export interface PendingEdit {
  value: string;
  /**
   * The stored value the editor was seeded with, when it was seeded at all.
   *
   * Present so a typed value can be compared against the stored one without
   * asking the server: an editor opened, read and closed again has
   * `value === baseline` and is not a change. It must not light the save bar,
   * and it must not produce a write the server would only answer `unchanged`.
   */
  baseline?: string | undefined;
  /**
   * Whether an editor was deliberately opened on this row.
   *
   * An entry exists for two different reasons: somebody opened the value editor,
   * or somebody staged a name or a note without opening anything. Only the
   * second kind is rubbish once the metadata is put back, and `setEditMeta` used
   * to delete both — so typing a character into the name of a row whose editor
   * was still loading, and deleting it again, closed that editor and threw away
   * the audited reveal on its way back.
   */
  opened?: boolean | undefined;
  /**
   * When the baseline was fetched, as `Date.now()`. Present exactly when
   * `baseline` is, and read only by the sweep that enforces the window above —
   * counted from the decryption, so an editor left open cannot extend how long
   * the plaintext lives by being looked at.
   */
  seededAt?: number | undefined;
  /**
   * A type change staged alongside the value, or `undefined` to keep the stored
   * one.
   *
   * Carried here rather than written immediately, so "declare it an integer and
   * give it a new value" saves as one action. Applying the type on the dropdown's
   * change event would make the intermediate state — a value that does not match
   * its own declared type — reachable through the product's happy path.
   */
  valueType?: SecretValueType | undefined;
  /**
   * A staged rename, or `undefined` to keep the stored name. The row stages it
   * only when the input differs from the stored name, so its presence *is* the
   * change. Saved through the metadata route: a rename appends no version.
   */
  name?: string | undefined;
  /** A staged note, on the same terms. An empty string clears the stored note. */
  note?: string | undefined;
  /**
   * As on a `Draft`: the server warned that this template would make production
   * read from an environment that is not, and the next save confirms it. Every
   * edit rebuilds the entry field by field, which drops this with the warning.
   */
  confirmCrossing?: true | undefined;
  /** From the last save attempt. */
  error: string | null;
}

/** What a refused save says beneath the server's warning, so the next save is a choice. */
export const CONFIRM_CROSSING_HINT = 'Save again to make the link anyway.';

/** What one row of a draft is seeded with — by the add button, or by a paste. */
export interface DraftSeed {
  name?: string;
  value?: string;
  note?: string;
  valueType?: SecretValueType;
}

/**
 * Another environment a draft row may be written to.
 *
 * Kept deliberately small, so this module stays unaware of how those
 * environments were put on screen. The single-environment table passes none.
 */
export interface SaveTarget {
  slug: string;
  name: string;
  io: SecretIo | null;
  /**
   * What that environment already holds, keyed by name.
   *
   * Read for one question: does this row's name already exist *there*. Two new
   * rows both giving production a `STRIPE_KEY`, or one row naming a key
   * production already has, used to be found out by the unique index — a 409
   * per row, arriving after the write had been attempted, reading like a server
   * fault rather than the typo it is. The environment on screen already has its
   * listing; this is it.
   */
  byName: ReadonlyMap<string, SecretSummary>;
  /**
   * Whether that environment is production, for a secret policy scoped to
   * production (P19 §8). Absent is
   * read as not production — the reading that applies *fewer* rules, which is
   * the safe direction for a client check the server's name rule backs up.
   */
  isProduction?: boolean | undefined;
}

/**
 * The organisation's secret policy, as one save is held to it (P19 §8).
 *
 * Passed per call, like `extras`: the policy is read once per screen and can
 * change while rows are being composed, and the rule that matters is the one
 * in force when Save is pressed.
 */
export interface SavePolicy {
  policy: SecretPolicy | null;
  /** Whether the environment the page is about is production. */
  isProduction: boolean;
}

export interface SaveOutcome {
  created: number;
  updated: number;
  /** Submitted a value the server already held, so no version was appended. */
  unchanged: number;
  failed: number;
  /**
   * Rows and writes the batch gave up on after the server began refusing.
   *
   * A subset of `failed`: they are not saved, so they count as failures, but
   * nothing about them was wrong and nothing about them was attempted. Counted
   * separately so the report can say "rate limited — four rows not attempted"
   * rather than "four rows could not be saved", which reads like four mistakes.
   */
  notAttempted: number;
  /** Whether the batch stopped early because the server was rate limiting. */
  rateLimited: boolean;
  /**
   * Whether anything at all reached the server, including from a row that then
   * failed halfway.
   *
   * A row writes its value and its metadata as two requests, so a rename that
   * is rejected after the value has already been PATCHed leaves the environment
   * changed while the row counts only as `failed`. Callers holding a decrypted
   * snapshot of the environment have to drop it on that outcome too — asking
   * `created > 0 || updated > 0` would keep a snapshot of values that no longer
   * exist, and the next edit would seed itself from it.
   */
  wrote: boolean;
  /**
   * The sealed notes this save wrote to existing rows, each with the blob it
   * replaced and the blob it stored — so the screen can show the new note the
   * moment the save lands rather than the old one until the listing is re-read.
   * Empty in `server` mode, where the re-read listing carries the note itself.
   */
  notesWritten: WrittenNote[];
}

export interface StagedChanges {
  drafts: readonly Draft[];
  /** Keyed by secret name. Presence means that row's editor is open. */
  edits: ReadonlyMap<string, PendingEdit>;
  /** Rows a save would actually write. Blank rows are not changes. */
  pendingCount: number;
  saving: boolean;

  addDraft: (seed?: DraftSeed, placement?: DraftPlacement) => void;
  addDrafts: (seeds: readonly DraftSeed[], placement?: DraftPlacement) => void;
  patchDraft: (id: string, patch: DraftSeed) => void;
  /**
   * Sets this row's value for another environment on screen.
   *
   * Separate from `patchDraft` because it is keyed: one row holds a box per
   * environment, and a patch shaped like `{ value }` has nowhere to say which.
   */
  setDraftValueIn: (id: string, slug: string, value: string) => void;
  /** Replaces one draft with several — how a pasted `.env` block expands. */
  expandDraft: (id: string, seeds: readonly DraftSeed[]) => void;
  removeDraft: (id: string) => void;
  /**
   * Moves every new row's first box from the environment `from` to `to`, for a
   * view of several whose first environment was taken off the page. See
   * `rehomedDraft`. The single-environment table never calls it.
   */
  rehomeDrafts: (from: string, to: string) => void;

  openEdit: (name: string) => void;
  /**
   * Opens the editor on the value the secret already holds: the caller passes
   * the plaintext it has just revealed. Kept as the baseline, so an editor
   * opened and closed again leaves nothing staged.
   */
  seedEdit: (name: string, value: string) => void;
  setEdit: (name: string, value: string) => void;
  /**
   * Drops the staged value and its baseline, keeping a staged rename, note or
   * type. The row calls it when the value editor is cancelled: closing that box
   * must not throw away a rename typed into the field beside it.
   */
  resetEditValue: (name: string) => void;
  /** Stages a type change, opening the editor if it is not already open. */
  setEditType: (name: string, valueType: SecretValueType) => void;
  /**
   * Un-stages a type change. The row calls it when the type picked is the one
   * already stored: Radix fires `onValueChange` for the item that is already
   * checked, so re-picking a secret's own type would otherwise stage a change
   * to nothing and save it as a real write.
   */
  clearEditType: (name: string) => void;
  /**
   * Stages a rename or a note change. `null` un-stages that field — the row
   * passes it when the input is back to the stored value, so typing a name and
   * then restoring it leaves nothing pending.
   */
  setEditMeta: (name: string, patch: { name?: string | null; note?: string | null }) => void;
  closeEdit: (name: string) => void;

  discardAll: () => void;
  /**
   * Writes every staged row. Rows that succeed are dropped; rows that fail stay
   * staged carrying the reason, so a batch that half-succeeds leaves the user
   * with exactly the work that is still outstanding.
   */
  /**
   * `storedTypes` names the type each secret already carries, so a row that
   * stages only a value is still checked against it. Without it the check ran
   * only where a type was staged too, and the batch happily sent `abc` for a
   * secret declared `integer` — under a field already showing that in red.
   */
  /**
   * `stored` is the environment's listing, keyed by name.
   *
   * It replaces the two lookup maps this used to take, because an `e2ee` write
   * needs more than a type: it needs the row's **id** and its current
   * **version**, both of which are AAD components of the ciphertext it is about
   * to produce. Passing the summaries themselves means there is one source for
   * all four facts rather than four parallel maps that can disagree about which
   * row they describe.
   */
  /**
   * Writes the batch.
   *
   * `extras` names the other environments on screen, so a draft row carrying a
   * value for one of them is written there in the same save. Passed per call
   * rather than held by the hook: which environments are on screen changes while
   * rows are being composed, and the list that matters is the one at the moment
   * Save is pressed — a row must never be written to an environment the user has
   * since taken off the page.
   */
  save: (
    stored: ReadonlyMap<string, SecretSummary>,
    extras?: readonly SaveTarget[],
    policy?: SavePolicy,
  ) => Promise<SaveOutcome>;
  /**
   * Drops every seeded plaintext, keeping whatever the user typed over it.
   *
   * For a write this table did not make — an import, a restore from another
   * surface. Every `baseline` here describes the environment as it stood before
   * that write, so an editor still holding one is offering a superseded
   * credential as the basis of the next edit, and a save would write it straight
   * back over what has just landed.
   */
  forgetSeeds: () => void;
}

/**
 * Whether this editor holds a value that differs from the stored one.
 *
 * The one place that question is answered, because three callers ask it and
 * they have to agree: the save bar's count, the row's "would closing this lose
 * work?" check, and the save loop deciding whether to issue a write at all.
 */
export function hasNewValue(edit: PendingEdit): boolean {
  return edit.value.length > 0 && edit.value !== edit.baseline;
}

/**
 * Whether the user has typed in this editor at all.
 *
 * A wider question than `hasNewValue`, and a different one. Emptying a seeded
 * box is not something a save would write — an empty value is not a value — but
 * it is unmistakably the user at work, and the editor must not then behave as
 * though it were untouched: Escape, a click elsewhere and the reveal window
 * would all close the box while somebody was reaching for their password
 * manager to paste the replacement.
 */
export function isTouched(edit: PendingEdit): boolean {
  return edit.baseline === undefined ? edit.value.length > 0 : edit.value !== edit.baseline;
}

/**
 * Whether this editor's staged name is a real rename.
 *
 * Shared by the save bar's count and by the save loop, because they used to
 * disagree: the count asked "is a name staged at all", the loop asked "is it
 * different from the stored one". Typing a trailing space satisfied the first
 * and not the second, so the bar claimed an unsaved change that Save then
 * dropped without writing anything, reporting "Nothing to save".
 *
 * `storedName` is the key this editor is filed under, which *is* the stored
 * name — a rename is staged in the entry, never applied to the key.
 */
export function wantsRename(storedName: string, edit: PendingEdit): boolean {
  const next = edit.name?.trim();
  return next !== undefined && next !== storedName;
}

/**
 * The same entry with its value and baseline removed, or `null` where nothing
 * would be left to keep.
 *
 * Shared by cancel, by the type/name/note un-staging paths, and by the sweep,
 * because all four have to agree about what "no value" leaves behind — an entry
 * that keeps an empty husk stays in `edits` forever, and one that is deleted
 * while it still holds a rename throws that rename away.
 */
function withoutValue(edit: PendingEdit): PendingEdit | null {
  if (edit.valueType === undefined && edit.name === undefined && edit.note === undefined) {
    return null;
  }
  return {
    value: '',
    ...(edit.valueType === undefined ? {} : { valueType: edit.valueType }),
    ...(edit.name === undefined ? {} : { name: edit.name }),
    ...(edit.note === undefined ? {} : { note: edit.note }),
    error: null,
  };
}

/**
 * Drops the seeded plaintext from every entry `expired` selects, and returns the
 * new map — or `null` when nothing had to change.
 *
 * Shared by the reveal-window sweep and by `forgetSeeds`, because the two have
 * to treat an editor identically and disagreed when they were written apart. An
 * untouched editor goes entirely; a touched one keeps the user's own work and
 * loses only the credential it was seeded with.
 */
export function dropSeeds(
  current: ReadonlyMap<string, PendingEdit>,
  expired: (edit: PendingEdit & { seededAt: number }) => boolean,
): Map<string, PendingEdit> | null {
  let changed = false;
  const next = new Map(current);

  for (const [name, edit] of current) {
    if (edit.seededAt === undefined) continue;
    if (!expired({ ...edit, seededAt: edit.seededAt })) continue;

    // `isTouched`, not `hasNewValue`: emptying a seeded box is not a value a
    // save would write, but it is unmistakably the user at work, and closing the
    // editor out from under somebody who cleared it and went to their password
    // manager for the replacement is the exact case `isTouched` exists to name.
    if (isTouched(edit)) {
      // Their work stays; the credential the box was seeded with does not, or an
      // edit begun and left open would pin the old plaintext here for the rest
      // of the page's life. Only once the box holds something of its own:
      // `isTouched` falls back to "not empty" when there is no baseline, so
      // stripping it from an emptied editor would make that editor read as
      // untouched and every guard would close it.
      if (edit.value.length === 0) continue;

      changed = true;
      // Rebuilt rather than spread-minus-two, so the seed cannot come back by
      // someone adding a field to `PendingEdit`.
      next.set(name, {
        value: edit.value,
        ...(edit.valueType === undefined ? {} : { valueType: edit.valueType }),
        ...(edit.name === undefined ? {} : { name: edit.name }),
        ...(edit.note === undefined ? {} : { note: edit.note }),
        ...(edit.opened === true ? { opened: true } : {}),
        error: edit.error,
      });
      continue;
    }

    changed = true;
    const stripped = withoutValue(edit);
    if (stripped === null) next.delete(name);
    else next.set(name, stripped);
  }

  return changed ? next : null;
}

export function isBlankDraft(draft: Draft): boolean {
  return (
    draft.name.trim() === '' &&
    draft.value === '' &&
    draft.note.trim() === '' &&
    // A row with a value for staging and none for the environment the page is
    // about is not blank — it is a key being added to staging.
    !Object.values(draft.extraValues).some((value) => value.length > 0)
  );
}

/** The other environments this draft has a value for. */
export function draftTargets(draft: Draft): readonly { slug: string; value: string }[] {
  return Object.entries(draft.extraValues)
    .filter(([, value]) => value.length > 0)
    .map(([slug, value]) => ({ slug, value }));
}

/**
 * A new row whose first box moves from the environment `from` to `to`, in a
 * view of several where `from` was taken off the page.
 *
 * `draft.value` is always the first box's, written to whichever environment
 * that box belongs to, so nothing typed under one environment's name may be
 * left there when the box changes hands. What `to`'s own box held becomes the
 * first box's value; what was typed for `from` goes with `from`, kept as the
 * value of an environment no longer on screen, which a save reports as not
 * written and keeps ("no longer on this page"), exactly as for any other box
 * whose environment left. The last save's verdicts described the row as it
 * was, so they go.
 */
export function rehomedDraft(draft: Draft, from: string, to: string): Draft {
  if (from === to) return draft;
  const extraValues: Record<string, string> = { ...draft.extraValues };
  const value = extraValues[to] ?? '';
  delete extraValues[to];
  if (draft.value.length > 0) extraValues[from] = draft.value;
  return {
    ...draft,
    value,
    extraValues,
    error: null,
    failedIn: undefined,
    confirmCrossing: undefined,
    confirmCrossingIn: undefined,
  };
}

/**
 * What is wrong with a draft's name, live, as it is typed.
 *
 * Returns `null` for an empty name: a row the user has just added is not yet
 * wrong, and flagging it before they have typed anything is noise. Save treats
 * an empty name on a row that has a value as the error it is.
 */
export function draftNameProblem(
  draft: Draft,
  drafts: readonly Draft[],
  existingNames: ReadonlySet<string>,
): string | null {
  const name = draft.name.trim();
  if (name.length === 0) return null;

  const check = checkSecretName(name);
  if (!check.valid) return check.message ?? 'That name cannot be used.';

  if (existingNames.has(name)) {
    return 'This environment already has a secret with that name.';
  }
  const twin = drafts.some((other) => other.id !== draft.id && other.name.trim() === name);
  return twin ? 'Another new row already uses that name.' : null;
}

/**
 * Turns a failed write into a message pinned to the right input.
 *
 * A non-`ApiError` is collapsed to a fixed string rather than having its
 * `message` read: an arbitrary exception's message may have been built from the
 * request payload, which on this path is a credential.
 */
/**
 * Joins a sentence onto the end of another one.
 *
 * The reasons come back capitalised because each is written to stand alone
 * under a field; appended after a colon, a capital reads as two messages
 * stuck together. Only the first character, and only when the second is not
 * also upper case — `API key not found` keeps its initialism.
 */
export function lowerFirst(message: string): string {
  const [first = '', second = ''] = message;
  if (first !== first.toUpperCase() || second === second.toUpperCase()) return message;
  return first.toLowerCase() + message.slice(1);
}

/**
 * @param environmentName Which environment refused, when it is not the one the
 *   page is about. A 409 from a compared write used to say "already exists in
 *   this environment" under a row on a page about a *different* environment —
 *   a sentence that is both wrong and, in a product where the answer decides
 *   whether somebody goes and overwrites production by hand, dangerous.
 */
export function describeWriteFailure(cause: unknown, environmentName?: string): DraftError {
  const where = environmentName ?? 'this environment';

  if (!isApiError(cause)) return { field: 'value', message: 'Could not save this secret.' };

  // ── Not every 409 is a taken name ──
  // It used to be: a conflict here could only come from the unique index, so
  // the sentence was written for that. P19 gave the same status several other
  // meanings — a template that would leave a reference dangling, a rename of a
  // template, a type change that has to be a value write, an environment that
  // is not end-to-end encrypted — and each of those read, under this mapping,
  // as "a secret with this name already exists", which sends somebody to look
  // for a duplicate that is not there. The duplicate's own message is the one
  // that says so; every other conflict is shown in the server's words, without
  // the machine-readable prefix some of them carry.
  if (cause.code === 'conflict') {
    return /already exists/i.test(cause.message)
      ? { field: 'name', message: `A secret with this name already exists in ${where}.` }
      : { field: 'value', message: withoutReasonPrefix(cause.message) };
  }

  const fields = cause.fieldErrors();
  const nameProblem = fields['name'];
  if (nameProblem !== undefined) return { field: 'name', message: nameProblem };
  const valueProblem = fields['value'] ?? fields['references'];
  if (valueProblem !== undefined) return { field: 'value', message: valueProblem };

  // A plan refusal (P19): the server's sentence names the feature and the plan
  // that would allow it, which is the whole of what the row can usefully say.
  return { field: 'value', message: withoutReasonPrefix(cause.message) };
}

/**
 * What the organisation's secret policy says about a draft, at save time.
 *
 * Separate from `draftProblem` because it asks a different authority — the
 * organisation's rulebook rather than the product's grammar — and because each
 * environment a row writes to answers it for itself: a production-scoped rule
 * applies to the production box and not to the dev one beside it. The name is
 * new everywhere a draft writes, so the name rule is asked of every
 * environment the row lands in; the value rules, of each value against the
 * environment it goes to. Reported against the box it is about, exactly as the
 * other environments' problems are.
 */
export function draftPolicyProblem(
  draft: Draft,
  name: string,
  policy: SavePolicy | undefined,
  extras: readonly SaveTarget[] = [],
): DraftError | null {
  if (policy === undefined || policy.policy === null) return null;
  const valueType = toSecretValueType(draft.valueType);

  if (draft.value.length > 0) {
    const violations = policyViolations(policy.policy, {
      name,
      newName: true,
      value: draft.value,
      valueType,
      isProduction: policy.isProduction,
    });
    if (violations.length > 0) {
      const nameViolation = violations.find((violation) => violationField(violation) === 'name');
      return nameViolation !== undefined
        ? { field: 'name', message: nameViolation.message }
        : { field: 'value', message: violations.map((violation) => violation.message).join(' ') };
    }
  }

  for (const target of draftTargets(draft)) {
    const environment = extras.find((entry) => entry.slug === target.slug);
    const problem = policyProblem(policy.policy, {
      name,
      newName: true,
      value: target.value,
      valueType,
      isProduction: environment?.isProduction ?? false,
    });
    if (problem !== null) return { field: 'value', slug: target.slug, message: problem };
  }

  return null;
}

/**
 * What one other environment on screen already holds, as the save loop needs it.
 *
 * The set grows as the batch proceeds, which is what stops two rows both
 * claiming the same name in the same environment: the first one writes it, and
 * the second is refused here rather than by the unique index.
 */
export interface TargetClaims {
  slug: string;
  name: string;
  claimed: Set<string>;
}

/**
 * What is wrong with a draft at save time.
 *
 * Extracted from the save loop because it grew a fourth clause and a nested
 * ternary chain that long stops being readable as a list of rules. The order is
 * the order a person would check in: is there a name, is there a value, is the
 * name free, is the name legal, is the value the shape it says it is.
 *
 * Every answer about one of the other environments carries that environment's
 * `slug`, so the row can print it under the box it is about. A row with four
 * boxes and one message at the bottom of the cell made the reader guess which
 * value the complaint was about — and the obvious guess, the one they had just
 * typed into, was usually wrong.
 */
export function draftProblem(
  draft: Draft,
  name: string,
  claimed: ReadonlySet<string>,
  targetClaims: readonly TargetClaims[] = [],
): DraftError | null {
  if (name.length === 0) return { field: 'name', message: 'Enter a name.' };

  const valueType = toSecretValueType(draft.valueType);
  const targets = draftTargets(draft);

  // A value *somewhere*. In the multi-environment view a row may deliberately
  // leave this environment's box empty — "staging needs this key, production
  // does not yet" — and refusing that would make the other boxes unusable.
  if (draft.value.length === 0 && targets.length === 0) {
    return { field: 'value', message: 'Enter a value.' };
  }

  // Only about this environment: `claimed` is built from its listing, and the
  // same name existing in staging is not a conflict, it is the normal case.
  if (draft.value.length > 0 && claimed.has(name)) {
    return { field: 'name', message: 'That name is already taken in this environment.' };
  }

  const nameCheck = checkSecretName(name);
  if (!nameCheck.valid) {
    return { field: 'name', message: nameCheck.message ?? 'That name cannot be used.' };
  }

  // And the same question, asked of each environment this row is also going to.
  // Two rows that both give production a `STRIPE_KEY` are a typo, and finding
  // that out from a 409 after the first one has already landed there is the
  // worst possible moment to find it out.
  for (const target of targets) {
    const claims = targetClaims.find((entry) => entry.slug === target.slug);
    if (claims !== undefined && claims.claimed.has(name)) {
      return {
        field: 'value',
        slug: target.slug,
        message: `${claims.name} already has a secret called ${name}.`,
      };
    }
  }

  // The declared type describes the key, so every value written under it has to
  // match — including the ones going to the other environments, each reported
  // against its own box.
  if (draft.value.length > 0) {
    const shape = checkSecretValue(draft.value, valueType);
    if (!shape.valid) {
      return { field: 'value', message: shape.message ?? 'That value does not match its type.' };
    }
  }

  for (const target of targets) {
    const shape = checkSecretValue(target.value, valueType);
    if (!shape.valid) {
      return {
        field: 'value',
        slug: target.slug,
        message: shape.message ?? 'That value does not match its type.',
      };
    }
  }

  return null;
}

/**
 * Whether the server has started refusing writes for volume rather than for
 * anything about the row.
 *
 * The distinction the batch turns on: every other failure is about one row and
 * the next row deserves its attempt, while this one is about the *batch* and
 * every further attempt makes it worse.
 */
function isRateLimited(cause: unknown): boolean {
  return isApiError(cause) && cause.code === 'rate_limited';
}

/** What a row that was never tried says about itself. */
const NOT_ATTEMPTED =
  'Not attempted: the server was refusing writes by the time this row came up. Nothing here is lost. Save again in a moment.';

export function useStagedChanges(io: SecretIo | null): StagedChanges {
  const [drafts, setDrafts] = useState<readonly Draft[]>([]);
  const [edits, setEdits] = useState<ReadonlyMap<string, PendingEdit>>(new Map());
  const [saving, setSaving] = useState(false);

  // Monotonic and never reused, so React keys stay stable while rows are added
  // and removed around them. An index key would make removing the first of
  // three drafts re-key the other two and move their DOM — which, in a row
  // holding a half-typed credential, moves the text the user is looking at.
  //
  // A ref rather than state: two `addDraft` calls in one tick would both read
  // the same rendered value and mint the same id, and duplicate keys in a list
  // of credential fields is how React starts showing one row's value in another.
  const nextId = useRef(1);

  const mint = useCallback((seeds: readonly DraftSeed[], placement: DraftPlacement): Draft[] => {
    return seeds.map((seed) => {
      const id = `draft-${nextId.current}`;
      nextId.current += 1;
      return {
        id,
        placement,
        name: seed.name ?? '',
        value: seed.value ?? '',
        note: seed.note ?? '',
        valueType: seed.valueType ?? DEFAULT_SECRET_VALUE_TYPE,
        extraValues: {},
        error: null,
      };
    });
  }, []);

  const addDrafts = useCallback(
    (seeds: readonly DraftSeed[], placement: DraftPlacement = 'end') => {
      if (seeds.length === 0) return;
      const rows = mint(seeds, placement);
      // A row added at the top goes above the ones already there, so pressing
      // the button twice leaves the newest under the cursor rather than
      // three rows down.
      setDrafts((current) =>
        placement === 'start' ? [...rows, ...current] : [...current, ...rows],
      );
    },
    [mint],
  );

  const addDraft = useCallback(
    (seed?: DraftSeed, placement: DraftPlacement = 'end') => addDrafts([seed ?? {}], placement),
    [addDrafts],
  );

  const setDraftValueIn = useCallback((id: string, slug: string, value: string) => {
    setDrafts((current) =>
      current.map((draft) => {
        if (draft.id !== id) return draft;
        const extraValues = { ...draft.extraValues };
        // Deleted rather than stored empty, so `draftTargets` and
        // `isBlankDraft` can both ask the simple question and a box emptied
        // again leaves no trace that would write an empty secret.
        if (value.length === 0) delete extraValues[slug];
        else extraValues[slug] = value;
        // The last attempt's failure described the values as they were then.
        return {
          ...draft,
          extraValues,
          error: null,
          failedIn: undefined,
          confirmCrossing: undefined,
          confirmCrossingIn: undefined,
        };
      }),
    );
  }, []);

  const patchDraft = useCallback((id: string, patch: DraftSeed) => {
    setDrafts((current) =>
      current.map((draft) =>
        draft.id === id
          ? // The stale error is dropped on any edit: leaving "already exists"
            // under a name the user has since changed is worse than no message.
            {
              ...draft,
              ...patch,
              error: null,
              failedIn: undefined,
              confirmCrossing: undefined,
              confirmCrossingIn: undefined,
            }
          : draft,
      ),
    );
  }, []);

  const expandDraft = useCallback(
    (id: string, seeds: readonly DraftSeed[]) => {
      if (seeds.length === 0) return;
      // Minted outside the updater: `mint` advances the id counter, and a state
      // updater must be pure — React may call it twice.
      const rows = mint(seeds, 'end');
      setDrafts((current) => {
        const at = current.findIndex((draft) => draft.id === id);
        if (at === -1) return current;
        // The rows a paste expands into take the place, and the end, of the row
        // that was pasted into.
        const placement = current[at]?.placement ?? 'end';
        const replacements = rows.map((row) => ({ ...row, placement }));
        return [...current.slice(0, at), ...replacements, ...current.slice(at + 1)];
      });
    },
    [mint],
  );

  const removeDraft = useCallback((id: string) => {
    setDrafts((current) => current.filter((draft) => draft.id !== id));
  }, []);

  const rehomeDrafts = useCallback((from: string, to: string) => {
    setDrafts((current) => current.map((draft) => rehomedDraft(draft, from, to)));
  }, []);

  const openEdit = useCallback((name: string) => {
    setEdits((current) => {
      if (current.has(name)) return current;
      const next = new Map(current);
      // Empty, always. See the note at the top of this file about why a stored
      // value is never seeded into the editor.
      next.set(name, { value: '', error: null, opened: true });
      return next;
    });
  }, []);

  const seedEdit = useCallback((name: string, value: string) => {
    setEdits((current) => {
      const next = new Map(current);
      const existing = current.get(name);
      next.set(name, {
        value,
        baseline: value,
        seededAt: Date.now(),
        ...(existing?.valueType === undefined ? {} : { valueType: existing.valueType }),
        ...(existing?.name === undefined ? {} : { name: existing.name }),
        ...(existing?.note === undefined ? {} : { note: existing.note }),
        ...(existing?.opened === true ? { opened: true } : {}),
        error: null,
      });
      return next;
    });
  }, []);

  const setEdit = useCallback((name: string, value: string) => {
    setEdits((current) => {
      const next = new Map(current);
      const existing = current.get(name);
      next.set(name, {
        value,
        // The baseline survives every keystroke: it is what the editor was
        // seeded with, and typing the stored value back in has to stay
        // recognisable as the non-change it is.
        ...(existing?.baseline === undefined
          ? {}
          : { baseline: existing.baseline, seededAt: existing.seededAt }),
        ...(existing?.valueType === undefined ? {} : { valueType: existing.valueType }),
        ...(existing?.name === undefined ? {} : { name: existing.name }),
        ...(existing?.note === undefined ? {} : { note: existing.note }),
        ...(existing?.opened === true ? { opened: true } : {}),
        error: null,
      });
      return next;
    });
  }, []);

  const resetEditValue = useCallback((name: string) => {
    setEdits((current) => {
      const existing = current.get(name);
      if (existing === undefined) return current;

      const next = new Map(current);
      const stripped = withoutValue(existing);
      // Nothing else staged means there is no reason for the row to stay in the
      // map; an empty entry left behind would keep it marked as being edited for
      // the rest of the page's life.
      if (stripped === null) next.delete(name);
      else next.set(name, stripped);
      return next;
    });
  }, []);

  const setEditType = useCallback((name: string, valueType: SecretValueType) => {
    setEdits((current) => {
      const next = new Map(current);
      // Opens the editor when it was closed, so choosing a type from the row's
      // menu produces a visible pending change rather than a silent one. The
      // value stays empty, which the save path reads as "type only".
      const existing = current.get(name);
      next.set(name, {
        value: existing?.value ?? '',
        ...(existing?.baseline === undefined
          ? {}
          : { baseline: existing.baseline, seededAt: existing.seededAt }),
        valueType,
        ...(existing?.name === undefined ? {} : { name: existing.name }),
        ...(existing?.note === undefined ? {} : { note: existing.note }),
        ...(existing?.opened === true ? { opened: true } : {}),
        error: null,
      });
      return next;
    });
  }, []);

  const clearEditType = useCallback((name: string) => {
    setEdits((current) => {
      const existing = current.get(name);
      if (existing === undefined || existing.valueType === undefined) return current;

      const next = new Map(current);
      // `baseline` is checked as well as `value`: a seeded editor whose box has
      // been emptied still has one open, and deleting the entry here would slam
      // it shut mid-edit and cost a second audited read to get back.
      if (
        existing.value.length === 0 &&
        existing.baseline === undefined &&
        existing.name === undefined &&
        existing.note === undefined
      ) {
        next.delete(name);
        return next;
      }

      next.set(name, {
        value: existing.value,
        ...(existing.baseline === undefined
          ? {}
          : { baseline: existing.baseline, seededAt: existing.seededAt }),
        ...(existing.name === undefined ? {} : { name: existing.name }),
        ...(existing.note === undefined ? {} : { note: existing.note }),
        ...(existing?.opened === true ? { opened: true } : {}),
        error: null,
      });
      return next;
    });
  }, []);

  const setEditMeta = useCallback(
    (name: string, patch: { name?: string | null; note?: string | null }) => {
      setEdits((current) => {
        const next = new Map(current);
        const existing = current.get(name);
        // `undefined` in the patch means "not mentioned"; `null` means "back to
        // the stored value, drop it". Both collapse to omission below, which is
        // what keeps `pendingCount` honest about a field typed and then undone.
        const stagedName = patch.name === undefined ? (existing?.name ?? null) : patch.name;
        const stagedNote = patch.note === undefined ? (existing?.note ?? null) : patch.note;

        // A name typed and then restored, on a row holding nothing else, leaves
        // no reason for the entry to exist. Without this the row stays in the
        // map forever, which is what makes the "editor already open" no-op path
        // below reachable on a row nobody is editing.
        if (
          stagedName === null &&
          stagedNote === null &&
          (existing === undefined ||
            (existing.value.length === 0 &&
              existing.baseline === undefined &&
              existing.valueType === undefined &&
              // An editor open on this row owns the entry, even while it is
              // still empty and waiting for its seed. Deleting it here closed
              // that editor and abandoned the reveal in flight.
              existing.opened !== true))
        ) {
          next.delete(name);
          return next;
        }

        next.set(name, {
          value: existing?.value ?? '',
          ...(existing?.baseline === undefined
            ? {}
            : { baseline: existing.baseline, seededAt: existing.seededAt }),
          ...(existing?.valueType === undefined ? {} : { valueType: existing.valueType }),
          ...(stagedName === null ? {} : { name: stagedName }),
          ...(stagedNote === null ? {} : { note: stagedNote }),
          ...(existing?.opened === true ? { opened: true } : {}),
          error: null,
        });
        return next;
      });
    },
    [],
  );

  const closeEdit = useCallback((name: string) => {
    setEdits((current) => {
      if (!current.has(name)) return current;
      const next = new Map(current);
      next.delete(name);
      return next;
    });
  }, []);

  const discardAll = useCallback(() => {
    setDrafts([]);
    setEdits(new Map());
  }, []);

  const forgetSeeds = useCallback(() => {
    setEdits((current) => dropSeeds(current, () => true) ?? current);
  }, []);

  // The window, enforced where the plaintext actually lives. An interval rather
  // than a timer per entry: a timer keyed on `edits` would restart every time
  // anything anywhere in the table was typed, so one row's activity would extend
  // another row's window indefinitely — which is exactly what counting from the
  // decryption is supposed to prevent.
  useEffect(() => {
    const sweep = setInterval(() => {
      setEdits((current) => {
        const now = Date.now();
        return dropSeeds(current, (edit) => now - edit.seededAt >= SEED_DURATION_MS) ?? current;
      });
    }, SWEEP_INTERVAL_MS);

    return () => clearInterval(sweep);
  }, []);

  const pendingCount = useMemo(() => {
    // One row counts once however many environments it is going to, which is
    // what the save bar is counting: rows the user has composed, not requests.
    const rows = drafts.filter((draft) => !isBlankDraft(draft)).length;
    let values = 0;
    // A staged type, name or note change counts even with no new value: it is a
    // change the user made and the save bar has to admit to holding it, or
    // Discard would silently throw away something they cannot see.
    for (const [name, edit] of edits) {
      if (
        hasNewValue(edit) ||
        edit.valueType !== undefined ||
        wantsRename(name, edit) ||
        edit.note !== undefined
      ) {
        values += 1;
      }
    }
    return rows + values;
  }, [drafts, edits]);

  const save = useCallback(
    async (
      stored: ReadonlyMap<string, SecretSummary>,
      extras: readonly SaveTarget[] = [],
      policy?: SavePolicy,
    ): Promise<SaveOutcome> => {
      setSaving(true);

      const outcome: SaveOutcome = {
        created: 0,
        updated: 0,
        unchanged: 0,
        failed: 0,
        notAttempted: 0,
        rateLimited: false,
        wrote: false,
        notesWritten: [],
      };
      const survivingDrafts: Draft[] = [];
      const survivingEdits = new Map<string, PendingEdit>();

      // Grows as the batch proceeds, so two rows that both say `API_KEY` cannot
      // both be attempted. Without it the second would race the unique index and
      // come back as a 409 that reads like a server fault rather than a typo.
      const claimed = new Set(stored.keys());

      // The same accounting for each of the other environments on screen. One
      // set per target, because a name being taken in production says nothing
      // about dev — that is the whole reason environments exist.
      const targetClaims: TargetClaims[] = extras.map((target) => ({
        slug: target.slug,
        name: target.name,
        claimed: new Set(target.byName.keys()),
      }));

      /**
       * Whether the server has begun refusing writes for volume.
       *
       * Once set, nothing further is attempted. A rate limit is a statement
       * about the batch, not about the row that happened to hit it, and the
       * loop below used to answer it by carrying straight on — turning one 429
       * into one per remaining row, each of them extending the window that was
       * refusing them. The rows that were not tried keep everything they hold
       * and say so.
       */
      let rateLimited = false;

      // Wrapped so the two `set` calls and `setSaving(false)` happen on every
      // exit. Each write below already handles its own failure, so nothing is
      // *expected* to escape — but if anything ever does, the alternative is a
      // save button that spins forever over rows the user cannot get back.
      try {
        if (io === null) {
          // An `e2ee` environment this browser holds no key for. Nothing is
          // attempted rather than half-attempted: every row keeps its work and
          // the screen above is already explaining why.
          for (const draft of drafts) {
            if (isBlankDraft(draft)) continue;
            survivingDrafts.push({
              ...draft,
              error: { field: 'value', message: 'This environment’s key is not available.' },
            });
            outcome.failed += 1;
          }
          for (const [name, edit] of edits) {
            survivingEdits.set(name, {
              ...edit,
              error: 'This environment’s key is not available.',
            });
            outcome.failed += 1;
          }
          return outcome;
        }

        // Sequential, not `Promise.all`. Each write is a separate audited
        // mutation against the `RL_MUTATION` bucket, and firing thirty at once
        // would trip the rate limit at the very start and leave a partial save
        // nobody asked for. Going one at a time does not make a large batch
        // immune to that limit — a hundred rows can still reach it part way
        // through, which is what `rateLimited` above is for — but it does keep
        // the outcome describable: what was written, what was not, and where the
        // batch stopped.
        for (const draft of drafts) {
          if (isBlankDraft(draft)) continue;

          if (rateLimited) {
            survivingDrafts.push({
              ...draft,
              failedIn: undefined,
              error: { field: 'value', message: NOT_ATTEMPTED },
            });
            outcome.failed += 1;
            outcome.notAttempted += 1;
            continue;
          }

          const name = draft.name.trim();
          // The product's rules first, then the organisation's (P19 §8): a
          // value that is the wrong shape is refused for that before anybody is
          // told it is too weak. Both before anything is encrypted.
          const localProblem =
            draftProblem(draft, name, claimed, targetClaims) ??
            draftPolicyProblem(draft, name, policy, extras);

          if (localProblem !== null) {
            survivingDrafts.push({ ...draft, error: localProblem });
            outcome.failed += 1;
            continue;
          }

          const note = draft.note.trim();
          const shared = {
            name,
            valueType: draft.valueType,
            ...(note.length === 0 ? {} : { note }),
          };

          // ── This environment ──
          // Skipped when its box was left empty, which in the multi-environment
          // view is a deliberate "not here, yet".
          let herePending = draft.value.length > 0;
          let hereProblem: DraftError | null = null;
          /** The server's crossing warning was just shown here; the next save confirms. */
          let crossingWarned = false;

          if (herePending) {
            try {
              await io.create({
                ...shared,
                value: draft.value,
                ...(draft.confirmCrossing === true ? { confirmCrossesProtection: true } : {}),
              });
              claimed.add(name);
              outcome.created += 1;
              outcome.wrote = true;
              herePending = false;
            } catch (cause) {
              const warning = protectionCrossingWarning(cause);
              if (warning !== null && draft.confirmCrossing !== true) {
                hereProblem = { field: 'value', message: `${warning} ${CONFIRM_CROSSING_HINT}` };
                crossingWarned = true;
              } else {
                hereProblem = describeWriteFailure(cause);
              }
              if (isRateLimited(cause)) rateLimited = true;
            }
          }

          // ── The other environments on screen ──
          //
          // Sequential with the write above and with each other, for the reason
          // the whole batch is: each is an audited mutation against the same rate
          // limit bucket, and the outcome has to stay describable.
          //
          // Attempted even when this environment's write failed. They are
          // separate environments with separate keys and separate grants — a
          // rejection here says nothing about staging, and abandoning the rest of
          // the row would quietly drop values the user had typed.
          //
          // With one exception, and it is the one failure that *is* about the
          // whole batch rather than about this environment: a rate limit. Past
          // that point every further attempt only extends the window refusing
          // them, so the remaining boxes are kept and marked not attempted.
          const survivingValues: Record<string, string> = {};
          /**
           * Why each environment refused, slug by slug.
           *
           * One reason per environment rather than the first of them, because
           * the row has a box per environment and each box is where its own
           * reason belongs. The reasons come from `describeWriteFailure`, the
           * same mapping the write to this environment reports through, so
           * "already exists" reads the same wherever it happened — and now
           * names *where* it happened.
           */
          const failedIn: Record<string, string> = {};
          /**
           * Environments that were dropped from the page between typing and
           * saving.
           *
           * Kept apart from `failedIn`, because these have no box left to print
           * under: the row renders one per environment *on screen*, and this one
           * is not. It goes on the row's own message instead, which is the only
           * place left that the reader will see.
           */
          const offscreen: string[] = [];
          /** Whether any box on this row was given up on rather than refused. */
          let skipped = false;
          /** Where the server's crossing warning was just shown; the next save confirms there. */
          const crossingWarnedIn: Record<string, true> = {};

          for (const target of draftTargets(draft)) {
            if (rateLimited) {
              survivingValues[target.slug] = target.value;
              failedIn[target.slug] = NOT_ATTEMPTED;
              skipped = true;
              continue;
            }

            const environment = extras.find((entry) => entry.slug === target.slug);
            // Gone from the screen between typing and saving. The value is kept
            // rather than thrown away with a success message over it.
            if (environment === undefined) {
              survivingValues[target.slug] = target.value;
              offscreen.push(target.slug);
              continue;
            }

            // A key this browser cannot encrypt with. The box is still on
            // screen, disabled, and this is what it says.
            if (environment.io === null) {
              survivingValues[target.slug] = target.value;
              failedIn[target.slug] = `${environment.name}’s key is not available here.`;
              continue;
            }

            const confirmedThere = draft.confirmCrossingIn?.[target.slug] === true;
            try {
              await environment.io.create({
                ...shared,
                value: target.value,
                ...(confirmedThere ? { confirmCrossesProtection: true } : {}),
              });
              // Claimed there too, so a later row in this same batch cannot try
              // the same name against the same environment.
              targetClaims.find((entry) => entry.slug === target.slug)?.claimed.add(name);
              outcome.created += 1;
              outcome.wrote = true;
            } catch (cause) {
              survivingValues[target.slug] = target.value;
              // The server's warning about linking production, said under that
              // environment's box with the way on, as this environment's own
              // write says it: the next save confirms the link there.
              const warning = protectionCrossingWarning(cause);
              if (warning !== null && !confirmedThere) {
                failedIn[target.slug] = `${warning} ${CONFIRM_CROSSING_HINT}`;
                crossingWarnedIn[target.slug] = true;
              } else {
                // The message only — `describeWriteFailure` maps the API's error
                // to a sentence and never reads a response body. See the note at
                // the top of `lib/api.ts` about why that matters here.
                failedIn[target.slug] = describeWriteFailure(cause, environment.name).message;
              }
              if (isRateLimited(cause)) rateLimited = true;
            }
          }

          const failedCount = Object.keys(failedIn).length + offscreen.length;

          // Nothing left to do: the row is dropped, which is what drops the
          // plaintexts it was holding.
          if (!herePending && hereProblem === null && failedCount === 0) continue;

          // The environments with no box to report into. Appended to whatever
          // this environment's own failure was rather than replacing it — the
          // two are separate facts about one row, and the `??` this used to be
          // discarded the second whenever there was a first.
          const offscreenMessage =
            offscreen.length === 0
              ? null
              : `Not written to ${offscreen.join(', ')}: ${
                  offscreen.length === 1 ? 'it is' : 'they are'
                } no longer on this page. Those values are still here.`;

          survivingDrafts.push({
            ...draft,
            // Emptied where it landed, so a retry cannot write it twice.
            value: hereProblem === null && !herePending ? '' : draft.value,
            extraValues: survivingValues,
            ...(Object.keys(failedIn).length === 0 ? {} : { failedIn }),
            // Kept only when the warning was shown by this save: a confirmed
            // save that failed for some other reason starts the question over.
            confirmCrossing: crossingWarned ? true : undefined,
            confirmCrossingIn:
              Object.keys(crossingWarnedIn).length === 0 ? undefined : crossingWarnedIn,
            error:
              offscreenMessage === null
                ? hereProblem
                : hereProblem === null
                  ? { field: 'value', message: offscreenMessage }
                  : { ...hereProblem, message: `${hereProblem.message} ${offscreenMessage}` },
          });
          outcome.failed += 1;
          if (skipped) outcome.notAttempted += 1;
        }

        for (const [name, edit] of edits) {
          const rename = edit.name?.trim();
          const renaming = wantsRename(name, edit);
          const hasValue = hasNewValue(edit);
          const hasMeta = renaming || edit.note !== undefined;

          // An editor opened and left untouched is not a change. Closing it
          // silently is right: the user opened a row, thought better of it, and
          // does not need an error for having changed their mind.
          if (!hasValue && edit.valueType === undefined && !hasMeta) continue;

          // The batch has already been refused once. Everything this row holds
          // stays exactly where it is, including the value, so saving again
          // writes it — see `rateLimited`.
          if (rateLimited) {
            survivingEdits.set(name, { ...edit, error: NOT_ATTEMPTED });
            outcome.failed += 1;
            outcome.notAttempted += 1;
            continue;
          }

          const row = stored.get(name);
          // The type the row holds today, and the one it will hold after this
          // save — the staged one where one was staged.
          const storedType = toSecretValueType(row?.valueType ?? 'string');
          const effectiveType = edit.valueType ?? storedType;
          /**
           * Whether this save turns the value into a template or back (P19 §1).
           *
           * The server takes that only as a value write, because the meaning of
           * the stored text changes with it and a template's declaration lives
           * on a version — the metadata route refuses it. So such a change is
           * sent as a write of the value the editor holds: the new one if one
           * was typed, otherwise the stored one it was seeded with. The row
           * opens the editor on that value the moment such a type is picked.
           */
          const retypesTemplate =
            edit.valueType !== undefined && crossesTemplateBoundary(storedType, edit.valueType);
          /** The plaintext this save encrypts and writes, or `undefined` for none. */
          const written = hasValue ? edit.value : retypesTemplate ? edit.baseline : undefined;
          const savePolicy = policy?.policy ?? null;
          const isProduction = policy?.isProduction ?? false;

          // Checked here as well as on the server, so a bad new name or a value
          // of the wrong shape is reported against its own row instead of
          // costing a round trip and coming back as one failure in a batch of
          // thirty. A rename also meets the two P19 rules: a template cannot be
          // renamed, and a new name is held to the organisation's naming rule.
          if (renaming && rename !== undefined) {
            const check = checkSecretName(rename);
            const problem = !check.valid
              ? (check.message ?? 'That name cannot be used.')
              : claimed.has(rename)
                ? 'That name is already taken in this environment.'
                : effectiveType === 'template'
                  ? TEMPLATE_RENAME_REFUSAL
                  : policyProblem(savePolicy, { name: rename, newName: true, isProduction });
            if (problem !== null) {
              survivingEdits.set(name, { ...edit, error: problem });
              outcome.failed += 1;
              continue;
            }
          }

          if (retypesTemplate && written === undefined) {
            survivingEdits.set(name, { ...edit, error: TEMPLATE_RETYPE_NEEDS_VALUE });
            outcome.failed += 1;
            continue;
          }
          // The value this row will hold once the save lands: the new one where
          // one was typed, and otherwise the stored one the editor was seeded
          // with. Asking `hasValue` alone stopped checking the seeded case the
          // moment `hasNewValue` started excluding "opened and unchanged" — so
          // opening a value, leaving it alone and changing only the type wrote a
          // row declared `integer` holding `abc`, under a field that was already
          // showing that in red. Still skipped where nothing was seeded: there
          // is no value here to check, and the server tolerates the mismatch on
          // purpose.
          // The staged type where one was staged, and otherwise the type the
          // secret already has (`effectiveType`, above): a row that changes only
          // its value is declared just as firmly as one that changes both.
          const effectiveValue = hasValue ? edit.value : edit.baseline;
          if (effectiveValue !== undefined) {
            const shape = checkSecretValue(effectiveValue, effectiveType);
            if (!shape.valid) {
              survivingEdits.set(name, {
                ...edit,
                error: shape.message ?? 'That value does not match its type.',
              });
              outcome.failed += 1;
              continue;
            }
          }

          // P19 §8: the value rules, asked of the plaintext about to be
          // encrypted — and only of that. A row that changes its note, or its
          // type within plain text, writes no value, and the value it already
          // holds is a warning on screen rather than a refusal here.
          if (written !== undefined) {
            const problem = policyProblem(savePolicy, {
              name,
              newName: false,
              value: written,
              valueType: effectiveType,
              isProduction,
            });
            if (problem !== null) {
              survivingEdits.set(name, { ...edit, error: problem });
              outcome.failed += 1;
              continue;
            }
          }

          // The new value first, addressed by the *current* name, then the
          // metadata — so a rename never strands the value write against a name
          // that no longer exists. A type change with no new value rides with
          // the metadata: both take the route that appends no version, because
          // neither is a rotation and the version number must not claim one.
          let changed = false;
          try {
            // The row this editor is filed under. Absent means the listing moved
            // on underneath the editor — a delete, or a rename from another tab
            // — and an `e2ee` write has no id to seal against, so it fails here
            // rather than producing a ciphertext bound to a row that is gone.
            if (row === undefined) {
              survivingEdits.set(name, { ...edit, error: 'That secret no longer exists here.' });
              outcome.failed += 1;
              continue;
            }

            // The stored type travels with the row, so the IO can tell a
            // template it is rewriting from one it is not: the type after the
            // write — staged, else stored — decides whether it declares
            // references, exactly as the server decides it.
            const target = { id: row.id, name, version: row.version, valueType: row.valueType };

            if (written !== undefined) {
              const result = await io.update(target, {
                value: written,
                ...(edit.valueType === undefined ? {} : { valueType: edit.valueType }),
                ...(edit.confirmCrossing === true ? { confirmCrossesProtection: true } : {}),
              });
              changed = changed || result.secret.status !== 'unchanged';
            }

            const typeOnly = written === undefined && edit.valueType !== undefined;
            if (hasMeta || typeOnly) {
              const note = edit.note?.trim();
              const nextNote = note === undefined ? undefined : note.length === 0 ? null : note;
              const stored = await io.patchMetadata(target, {
                ...(renaming ? { name: rename } : {}),
                ...(nextNote === undefined ? {} : { note: nextNote }),
                ...(typeOnly ? { valueType: edit.valueType } : {}),
              });
              changed = true;
              if (nextNote !== undefined && stored.encNote !== undefined) {
                outcome.notesWritten.push({
                  id: row.id,
                  replaced: row.encNote ?? null,
                  sealed: stored.encNote,
                  note: nextNote,
                });
              }
            }

            if (changed) {
              outcome.updated += 1;
              outcome.wrote = true;
            } else outcome.unchanged += 1;

            if (renaming && rename !== undefined) {
              claimed.delete(name);
              claimed.add(rename);
            }
          } catch (cause) {
            // The whole edit survives, including a value the PATCH may already
            // have applied — retrying it is answered `unchanged`, which is
            // cheaper than a row silently losing half of what it staged.
            const warning = protectionCrossingWarning(cause);
            const warned = warning !== null && edit.confirmCrossing !== true;
            survivingEdits.set(name, {
              ...edit,
              error: warned
                ? `${warning} ${CONFIRM_CROSSING_HINT}`
                : describeWriteFailure(cause).message,
              confirmCrossing: warned ? true : undefined,
            });
            outcome.failed += 1;
            if (isRateLimited(cause)) rateLimited = true;
            // The value write goes first, so a metadata failure lands on a row
            // whose value is already stored. The row reports only `failed`, and
            // without this the caller would keep a decrypted snapshot of an
            // environment it no longer describes.
            if (changed) outcome.wrote = true;
          }
        }

        outcome.rateLimited = rateLimited;
        return outcome;
      } finally {
        setDrafts(survivingDrafts);
        setEdits(survivingEdits);
        setSaving(false);
      }
    },
    [drafts, edits, io],
  );

  return {
    drafts,
    edits,
    pendingCount,
    saving,
    addDraft,
    addDrafts,
    patchDraft,
    setDraftValueIn,
    expandDraft,
    removeDraft,
    rehomeDrafts,
    openEdit,
    seedEdit,
    setEdit,
    resetEditValue,
    setEditType,
    clearEditType,
    setEditMeta,
    closeEdit,
    discardAll,
    forgetSeeds,
    save,
  };
}
