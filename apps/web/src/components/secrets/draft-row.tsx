'use client';

import { useRef, useState } from 'react';
import type { ClipboardEvent, KeyboardEvent } from 'react';

import {
  checkSecretName,
  checkSecretValue,
  SECRET_NAME_MAX_LENGTH,
  SECRET_VALUE_TYPE_DESCRIPTORS,
  toSecretValueType,
} from '@xecret/core/validation';
import type { SecretValueType } from '@xecret/core/validation';
import { cn } from '@/lib/cn';
import { pluralize } from '@/lib/format';
import {
  Button,
  CloseIcon,
  Input,
  NoteIcon,
  TableCell,
  TableRow,
  Textarea,
  Tooltip,
  useToast,
} from '@/components/ui';
import { policyProblem } from '@/components/policies/policy-checks';
import { useSecretPolicy } from '@/components/policies/secret-policy-context';
import { TemplateReferenceList } from './template-reference-list';
import { EnvironmentLabel, TypeSlot } from './value-field';
import { ValueTypeMenu } from './value-type-menu';
import { looksLikeAssignments, parsePastedSecrets } from './paste-secrets';
import { draftNameProblem, isBlankDraft, lowerFirst } from './staged-changes';
import type { Draft, DraftSeed } from './staged-changes';

const NOTE_MAX_LENGTH = 1024;

export interface DraftRowProps {
  draft: Draft;
  drafts: readonly Draft[];
  existingNames: ReadonlySet<string>;
  disabled: boolean;
  /**
   * The environments on screen beside this one, each with a box of its own.
   *
   * Empty in the ordinary single-environment table, where the row keeps exactly
   * the one value field it always had. A new key usually belongs in more than one
   * environment, and the alternative to this row is adding it three times from
   * three pages — which is how environments drift apart in the first place.
   */
  otherEnvironments?: readonly {
    slug: string;
    name: string;
    isProduction: boolean;
    /**
     * Whether this browser holds what it would need to encrypt for that
     * environment — false for an end-to-end encrypted one whose key it has not
     * opened. The box is still drawn, disabled: leaving it out would read as
     * "that environment does not exist", and the truth is that the key does not.
     *
     * Necessary, not sufficient. Whether this person may *write* there is the
     * server's answer and only the server's: a grant can be absent while the key
     * is perfectly openable, and such a box is offered and then refused with the
     * reason under it. Enabling on the key alone is the deliberate choice —
     * hiding every box a write might be refused for would mean asking the server
     * about every environment before the row could be typed into.
     */
    writable: boolean;
    /**
     * Why the box is closed, where it is: said in it in place of the value, so
     * a box closed for the plan's ceiling or a missing grant does not claim
     * the key is the reason.
     */
    blocked?: string | null | undefined;
  }[];
  /** This environment, for the label beside its own box once there is more than one. */
  environment?: { name: string; isProduction: boolean } | undefined;
  /**
   * Whether this environment is production, for a secret policy scoped to it
   * (P19 §8). From the page, because `environment` is undefined until the
   * project listing lands.
   */
  isProduction?: boolean | undefined;
  onPatch: (patch: DraftSeed) => void;
  /** Sets the value for one of `otherEnvironments`. */
  onPatchValueIn?: ((slug: string, value: string) => void) | undefined;
  onExpand: (seeds: readonly DraftSeed[]) => void;
  onRemove: () => void;
  /** Another empty row after this one — what Enter in the value asks for. */
  onAddNext: () => void;
  /** Ctrl/Cmd+Enter anywhere in the row commits the whole batch. */
  onCommit: () => void;
}

/**
 * A secret being written, in the table rather than in a dialog.
 *
 * ── Why the value is not masked here ──
 * The user is the source of this value: they are looking at it in their
 * password manager or their terminal as they paste it. Masking would only make
 * verifying a paste impossible, and the protection that matters — that a
 * *stored* value is never rendered without an explicit, audited reveal — is a
 * property of the rows above this one, not of an input the user is typing into.
 *
 * ── The note is behind its own button ──
 * Exactly as on a saved row: the note mark on the trailing edge of the name
 * field opens a description field under it, and nothing opens it otherwise. A draft
 * used to carry that input open at all times, which gave every new row two lines
 * and a hint to read before the first character of the key was typed — for a
 * field that most new secrets never use.
 *
 * ── Enter walks the row ──
 * Key, then value, then the next new key: the shape of adding six secrets at
 * once, done without the pointer. Enter in the name moves to the value (past
 * the note, which almost no new secret has — Shift+Enter is how you ask for
 * that, and Enter from there carries on to the value as though you never had);
 * Enter in the value opens a fresh row below and puts the cursor in its name.
 *
 * A row is never *saved* by Enter, unlike the stored rows above it. A draft is
 * one of a batch being composed, the batch is written by one button, and a key
 * that saved itself the moment its value was typed would make "add six secrets"
 * six separate writes in the audit log.
 *
 * ── Paste expands ──
 * Pasting `KEY=value` text into the name field replaces this row with one row
 * per assignment. That is the fast path for the thing people actually do, which
 * is copy a block out of somebody's `.env` and want it here. A name can never
 * legally contain `=` or a newline, so intercepting that paste cannot swallow a
 * paste that was meant literally.
 */
export function DraftRow({
  draft,
  drafts,
  existingNames,
  disabled,
  otherEnvironments = [],
  environment,
  isProduction = environment?.isProduction ?? false,
  onPatch,
  onPatchValueIn,
  onExpand,
  onRemove,
  onAddNext,
  onCommit,
}: DraftRowProps) {
  const { toast } = useToast();

  // Mount-time only. A row added by the "Add secret" button arrives empty and
  // should take focus; the twenty rows a paste expands into arrive named, and
  // stealing focus to the last of them would scroll the user away from the
  // block they just pasted.
  const [focusOnMount] = useState(() => draft.name === '' && draft.value === '');

  /** The value box, for the Enter that walks here from the name or the note. */
  const valueRef = useRef<HTMLTextAreaElement>(null);

  /** Whether the note field is open under the name. Closed until asked for. */
  const [describing, setDescribing] = useState(false);
  /**
   * Hover only — see the note on the same pair in `SecretRow`. Radix would open
   * this on focus too and then leave it hanging over the row for as long as the
   * user typed.
   */
  const [noteTip, setNoteTip] = useState(false);

  const hasNote = draft.note.length > 0;

  /** Whether this cell holds a box for more than one environment. */
  const multiple = otherEnvironments.length > 0;

  const policy = useSecretPolicy();

  // The name rule (P19 §8) is asked once the name is otherwise good. A new row
  // is always a new name; the environment it is asked against is this one,
  // because a production-scoped rule is about where a key lands — and a row
  // writing only to the other boxes is checked against each of those on save.
  const liveNameProblem =
    draftNameProblem(draft, drafts, existingNames) ??
    (draft.name.trim().length === 0
      ? null
      : policyProblem(policy, { name: draft.name.trim(), newName: true, isProduction }));
  const nameError = draft.error?.field === 'name' ? draft.error.message : liveNameProblem;

  // The live shape check takes precedence over the last save attempt's message,
  // which may already describe a value the user has since changed. It runs
  // against the same module the server checks against on write — this copy is
  // for the person, that one is the rule. Then the organisation's value rules,
  // which only a client holding the plaintext can ask.
  const valueType = toSecretValueType(draft.valueType);
  const shape = checkSecretValue(draft.value, valueType);
  const valuePolicyProblem =
    shape.valid && draft.value.length > 0
      ? policyProblem(policy, {
          name: draft.name.trim(),
          newName: false,
          value: draft.value,
          valueType,
          isProduction,
        })
      : null;
  const valueError = !shape.valid
    ? (shape.message ?? null)
    : (valuePolicyProblem ??
      // `slug === undefined` is "the box for the environment this page is
      // about". A message about production's value has its own box to sit
      // under and must not also appear here, where it would name a value the
      // reader can see is fine.
      (draft.error?.field === 'value' && draft.error.slug === undefined
        ? draft.error.message
        : null));

  /**
   * The same three questions, for one of the other environments' boxes.
   *
   * The live shape check first, because it describes what is in the box now;
   * then the last save's local refusal, if it was about this box; then what the
   * write to that environment actually said. Each box answers for itself —
   * "Not written to Production — a secret with this name already exists in
   * Production" belongs under production's value, not under the one that saved.
   */
  function extraValueError(
    slug: string,
    name: string,
    value: string,
    targetIsProduction: boolean,
  ): string | null {
    const extraShape = checkSecretValue(value, valueType);
    if (!extraShape.valid) return extraShape.message ?? 'That value does not match its type.';

    // That environment's side of the policy line, not this one's.
    if (value.length > 0) {
      const problem = policyProblem(policy, {
        name: draft.name.trim(),
        newName: true,
        value,
        valueType,
        isProduction: targetIsProduction,
      });
      if (problem !== null) return problem;
    }

    if (draft.error?.field === 'value' && draft.error.slug === slug) return draft.error.message;

    const reason = draft.failedIn?.[slug];
    if (reason === undefined) return null;
    return `Not written to ${name}: ${lowerFirst(reason)} This value is still here.`;
  }

  // Offered only when the validator can derive a legal name from an illegal
  // one (`my-api-key` → `MY_API_KEY`). Faster and less error-prone than
  // explaining the rule and hoping.
  const suggestion =
    draft.name.trim().length === 0 ? undefined : checkSecretName(draft.name.trim()).suggestion;

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData('text/plain');
    if (!looksLikeAssignments(text)) return;

    const { seeds, warnings, renamed } = parsePastedSecrets(text);
    if (seeds.length === 0) return;

    event.preventDefault();
    onExpand(seeds);

    // What the paste could not take, said out loud. A line the parser rejected
    // used to disappear between the clipboard and the table with nothing on
    // screen to say so — and a `.env` block is exactly the thing somebody pastes
    // once and assumes arrived whole. Neither the warnings nor the renames carry
    // a value; see the header of `paste-secrets.ts`.
    const parts: string[] = [];
    if (warnings.length > 0) parts.push(`${pluralize(warnings.length, 'line')} skipped`);
    if (renamed.length > 0) {
      parts.push(
        `${pluralize(renamed.length, 'key')} renamed (${renamed
          .slice(0, 3)
          .map((entry) => `${entry.from} → ${entry.to}`)
          .join(', ')}${renamed.length > 3 ? ', …' : ''})`,
      );
    }

    toast({
      variant: parts.length === 0 ? 'success' : 'info',
      title: `${pluralize(seeds.length, 'row')} added`,
      ...(parts.length === 0 ? {} : { description: `${parts.join('. ')}.` }),
    });
  }

  /** The name and the note. See the header for where Enter goes from each. */
  function handleKeyDown(event: KeyboardEvent) {
    // A note is prose, and Enter is how an IME accepts a candidate. Reading that
    // Enter as a command swallows the candidate and jumps the caret elsewhere.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) onCommit();
      else if (event.shiftKey && !describing) setDescribing(true);
      else valueRef.current?.focus();
      return;
    }
    // Escape removes a row the user has not committed to. Only while it is
    // still blank: discarding a half-typed credential on a stray keypress is a
    // retype, and Escape is pressed by accident constantly.
    // `isBlankDraft` rather than name-and-value: this handler is on the note
    // field too, and asking the narrower question removed the whole row — note
    // included — when Escape was pressed to close a note that had just been
    // typed into.
    if (event.key === 'Escape' && isBlankDraft(draft)) {
      event.preventDefault();
      onRemove();
    }
  }

  function handleValueKeyDown(event: KeyboardEvent) {
    // A note is prose, and Enter is how an IME accepts a candidate. Reading that
    // Enter as a command swallows the candidate and jumps the caret elsewhere.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      // Ctrl/Cmd+Enter writes the batch; Enter on its own asks for one more row
      // to put in it. Shift+Enter falls through to the browser and types the
      // newline a PEM block needs.
      if (event.metaKey || event.ctrlKey) onCommit();
      else onAddNext();
      return;
    }
    // `isBlankDraft`, the same question the name field asks. Checking this
    // environment's two boxes alone discarded a row whose only work was a value
    // typed for another environment on screen — "staging needs this key,
    // production does not yet" is a row with an empty box here, and Escape in
    // that empty box threw the staging value away.
    if (event.key === 'Escape' && isBlankDraft(draft)) {
      event.preventDefault();
      onRemove();
    }
  }

  return (
    <TableRow
      className={cn(
        // New rows read as new at a glance. Not by colour alone: the marker in
        // the first cell is an accent dot rather than a checkbox, the value is
        // unmasked because the user is its source, and the row carries a
        // discard button where the others carry a rail.
        'bg-accent-tint/30 hover:bg-accent-tint/40',
        'border-accent/60 [&>td:first-child]:border-l-accent [&>td:first-child]:border-l-2',
      )}
    >
      <TableCell className="pr-0 align-top">
        <span className="sr-only">New secret, not yet saved</span>
        {/* The same 36px box a saved row's checkbox sits in, so the two markers
            share an optical line down the left edge of the table. */}
        <span aria-hidden="true" className="flex h-9 items-center">
          <span className="bg-accent ml-1 block size-1.5 rounded-full" />
        </span>
      </TableCell>

      <TableCell className="align-top">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Input
              value={draft.name}
              onChange={(event) => onPatch({ name: event.target.value })}
              onPaste={handlePaste}
              onKeyDown={handleKeyDown}
              disabled={disabled}
              placeholder="DATABASE_URL"
              aria-label="Secret name"
              aria-invalid={nameError !== null ? true : undefined}
              maxLength={SECRET_NAME_MAX_LENGTH}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              // `pr-8` always, so the field does not resize the moment a note is
              // typed into it.
              className="h-9 pr-8 font-mono text-sm"
              autoFocus={focusOnMount}
            />

            {/* On the trailing edge of the field, where the saved row keeps it,
                so nothing moves sideways the moment this row becomes one. */}
            <span className="absolute right-1 flex items-center">
              <Tooltip content={hasNote ? draft.note : 'Add a note'} open={noteTip && !describing}>
                <button
                  type="button"
                  onClick={() => {
                    setNoteTip(false);
                    setDescribing((open) => !open);
                  }}
                  onPointerEnter={() => setNoteTip(true)}
                  onPointerLeave={() => setNoteTip(false)}
                  disabled={disabled}
                  aria-label={hasNote ? 'Show the note on this new secret' : 'Add a note'}
                  aria-expanded={describing}
                  className={cn(
                    'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded transition-colors',
                    'hover:bg-surface-hover disabled:pointer-events-none disabled:opacity-60',
                    hasNote || describing ? 'text-accent-text' : 'text-fg-subtle hover:text-fg',
                  )}
                >
                  <NoteIcon aria-hidden="true" className="size-4" />
                </button>
              </Tooltip>
            </span>
          </div>

          {/* Beside the name, exactly where the saved row keeps it, so nothing
              moves sideways the moment this row becomes one. */}
          <ValueTypeMenu
            value={draft.valueType}
            onChange={(next: SecretValueType) => onPatch({ valueType: next })}
            disabled={disabled}
            secretName={draft.name.trim() || 'this new secret'}
            // The width a saved row gives it, so the two columns of type labels
            // are one column. `w-32`, not `w-20`: see the note on the saved
            // row, which explains the width.
            className="w-32 shrink-0 justify-between"
          />
        </div>

        {nameError !== null ? (
          <p className="text-danger-text mt-1 text-sm leading-5">{nameError}</p>
        ) : null}

        {suggestion !== undefined ? (
          <Button
            variant="secondary"
            size="sm"
            className="mt-1.5 h-7 font-mono text-sm"
            disabled={disabled}
            onClick={() => onPatch({ name: suggestion })}
          >
            Use {suggestion}
          </Button>
        ) : null}

        {/* Beneath the name it annotates — the same place a saved row shows it,
            so the draft reads like the row it is about to become. */}
        {describing ? (
          <Input
            value={draft.note}
            onChange={(event) => onPatch({ note: event.target.value })}
            onKeyDown={handleKeyDown}
            disabled={disabled}
            placeholder="What this key is for, who owns it, when it rotates"
            aria-label="Note"
            maxLength={NOTE_MAX_LENGTH}
            autoComplete="off"
            className="mt-1.5 h-8 text-sm"
            // The click that opened it was a request to write a note.
            autoFocus
          />
        ) : null}
      </TableCell>

      <TableCell className="align-top">
        <div className="flex min-w-0 items-start gap-1.5">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-2">
              {/* The label only earns its place once there is more than one box
                  in this cell; on its own it would repeat the page heading. Same
                  rule, same component, as the stored rows above. */}
              {multiple && environment !== undefined ? (
                <>
                  <EnvironmentLabel environment={environment} />
                  <DraftTypeSlot valueType={valueType} />
                </>
              ) : null}

              {/* No live byte counter: measuring the value on every keystroke would
                  copy the plaintext into a fresh buffer each time, and the server's
                  64 KB refusal already says exactly what is wrong. */}
              <Textarea
                ref={valueRef}
                value={draft.value}
                onChange={(event) => onPatch({ value: event.target.value })}
                onKeyDown={handleValueKeyDown}
                disabled={disabled}
                rows={1}
                placeholder={
                  multiple && environment !== undefined
                    ? `Value for ${environment.name}, or leave it empty`
                    : 'Paste the value'
                }
                aria-label={
                  multiple && environment !== undefined
                    ? `Secret value for ${environment.name}`
                    : 'Secret value'
                }
                aria-invalid={valueError !== null ? true : undefined}
                // Every assistant that could copy this value somewhere else is turned
                // off: autocomplete would offer it back on another form, and a spell
                // checker on some platforms sends its input to a remote service.
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className={cn(
                  // `block` and `py-[7px]` for the reasons set out at length on the
                  // stored rows' editor: the baseline gap under an inline-block
                  // textarea, and the two pixels a 6px padding leaves at the bottom.
                  'block field-sizing-content max-h-64 min-h-9 min-w-0 flex-1 py-[7px] font-mono text-sm leading-5 break-all',
                  // On the border this box already has rather than on a ring outside
                  // it, for the reason given at length on the stored rows' editor:
                  // the app-wide outline reads as the field growing under the
                  // pointer. The two boxes are the same control at two ages and must
                  // behave the same way.
                  'focus-visible:border-accent focus-visible:outline-none',
                  // `aria-invalid` is what paints the border — see `INPUT_BASE`.
                  // A `focus:ring-*` colour here would tint a ring no utility in
                  // this file gives a width to, and render nothing at all.
                  valueError !== null && 'border-danger',
                )}
              />
            </div>

            {/* One box per other environment on screen. An empty one writes
                nothing: a key that belongs in staging and not yet in production
                is a row with production left blank, not a row to save twice. */}
            {otherEnvironments.map((other) => {
              const value = draft.extraValues[other.slug] ?? '';
              const problem = extraValueError(other.slug, other.name, value, other.isProduction);
              return (
                <div key={other.slug} className="flex min-w-0 flex-col gap-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <EnvironmentLabel environment={other} />
                    <DraftTypeSlot valueType={valueType} />
                    <Textarea
                      value={value}
                      onChange={(event) => onPatchValueIn?.(other.slug, event.target.value)}
                      onKeyDown={handleValueKeyDown}
                      disabled={disabled || !other.writable || onPatchValueIn === undefined}
                      rows={1}
                      placeholder={
                        other.writable
                          ? `Value for ${other.name}, or leave it empty`
                          : (other.blocked ?? `${other.name}'s key is not available here`)
                      }
                      aria-label={`Secret value for ${other.name}`}
                      aria-invalid={problem !== null ? true : undefined}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      className={cn(
                        'block field-sizing-content max-h-64 min-h-9 min-w-0 flex-1 py-[7px] font-mono text-sm leading-5 break-all',
                        'focus-visible:border-accent focus-visible:outline-none',
                        // `aria-invalid` paints the border everywhere else in
                        // this file; see the note on the box above.
                        problem !== null && 'border-danger',
                      )}
                    />
                  </div>

                  {/* Under the box it is about, indented past the label so it
                      lines up with the value rather than with the environment
                      name. A message at the bottom of the cell made the reader
                      guess which of four values it meant. */}
                  {problem !== null ? (
                    <p className="text-danger-text pl-2 text-sm leading-5">{problem}</p>
                  ) : null}
                </div>
              );
            })}
          </div>

          <span className="flex shrink-0">
            {/* Always visible, unlike the floating bar on a saved row: a draft is
                not yet anything, so there is no value to read and no hover state
                worth waiting for — and the way out of a row you just created has
                to be findable without hunting for it. */}
            <Button
              variant="ghost"
              size="icon"
              className="size-9"
              disabled={disabled}
              onClick={onRemove}
              aria-label={
                draft.name.trim().length === 0
                  ? 'Discard this new secret'
                  : `Discard ${draft.name.trim()}`
              }
            >
              <CloseIcon className="size-4" />
            </Button>
          </span>
        </div>

        {valueError !== null ? (
          <p className="text-danger-text mt-1 text-sm leading-5">{valueError}</p>
        ) : (
          // What the write will declare, for a template — see the component.
          <div className="mt-1">
            <TemplateReferenceList value={draft.value} valueType={valueType} />
          </div>
        )}
      </TableCell>
    </TableRow>
  );
}

/**
 * The type a new key is created with, in the slot a stacked line keeps for its
 * type, so the boxes of a new row start on the same vertical line as the
 * values of the rows beside it.
 *
 * Said, not offered: a new key is created with one type in every environment
 * it lands in, chosen once beside its name, as the old Compare's new row chose
 * it. Hidden from a screen reader, which hears the type from that control.
 */
function DraftTypeSlot({ valueType }: { valueType: SecretValueType }) {
  const label = SECRET_VALUE_TYPE_DESCRIPTORS[valueType].label;
  return (
    <TypeSlot>
      <span
        aria-hidden="true"
        title={`Created as ${label} in every environment with a value. Change the type beside the name.`}
        className="text-fg-subtle truncate px-2 text-sm font-medium"
      >
        {label}
      </span>
    </TypeSlot>
  );
}
