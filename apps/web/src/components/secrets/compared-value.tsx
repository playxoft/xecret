'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { toSecretValueType } from '@xecret/core/validation';
import type { SecretValueType } from '@xecret/core/validation';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useSecretPolicy } from '@/components/policies/secret-policy-context';
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  LockIcon,
  Tooltip,
  UserIcon,
} from '@/components/ui';
import {
  crossingMessage,
  KEY_UNAVAILABLE,
  lineWriteRefusal,
  refusal,
  writeCellType,
  writeCellValue,
} from './across-environments';
import type { EnvironmentTarget } from './environment-target';
import {
  isServerModeColumn,
  lockLabel,
  lockReason,
  SERVER_MODE_LABEL,
  serverModeReason,
} from './environment-stack-model';
import { acknowledgeServerWrite, needsServerDisclosure } from './server-write-disclosure';
import { crossesTemplateBoundary } from './template-references';
import type { SecretSummary } from './types';
import type { EnvironmentColumn } from './use-environment-columns';
import { EnvironmentLabel, TypeSlot, ValueField } from './value-field';
import { ValueTypeMenu } from './value-type-menu';
import { WriteConfirmDialog } from './write-confirm-dialog';

/**
 * The same key, as one environment holds it: one line of a stacked row.
 *
 * This is the Compare view's compared value, restored. Several environments
 * are shown in the single table's own rows, and inside each row's value cell
 * every environment on screen gets a line like this one, stacked under the
 * others: the environment's name on the left with its details beside it, the
 * key's type in that environment, then the value, with the same floating bar
 * of actions the single table has, raised by hovering or focusing this line
 * and no other.
 *
 * ── Why this writes on its own ──
 * The single table's staged changes belong to the environment it is about:
 * one save button, one batch, one environment. A line here belongs to one
 * environment of several, and a save bar that quietly wrote to production
 * because a value was typed into a row opened to *look* at is the thing this
 * avoids. So the line saves itself, explicitly, with its own Save, through its
 * own environment's IO: encrypted in this browser under that environment's
 * key (or sent to a server-encrypted one as it is), authorised by the server
 * against that environment's grants, and recorded in that environment's audit
 * log. A row holding three lines is three independent editors.
 *
 * ── Production is confirmed, and so is the server reading it ──
 * Ctrl+Enter here is a write that lands immediately. In production the dialog
 * restores the beat a save bar would have given, names the environment, and
 * says whether the write creates the key or appends a version; a note and a
 * type change written here wait for the same beat. In an environment on
 * server-side encryption the first save of the page, a value or a note, says
 * the server will be able to read it, and waits for a checkbox saying so
 * (`server-write-disclosure.ts`). Elsewhere the write goes straight through.
 *
 * ── A link to production is confirmed the way the table confirms it ──
 * A template that would make production read from an environment that is not
 * is refused by the server with a warning. The line shows that warning with
 * "Save again to make the link anyway.", and only the next save sends the
 * confirmation. Any edit to the value retires it.
 *
 * ── Everything a single row offers, for this environment ──
 * Reveal through the audited endpoint, copy without rendering, edit in place,
 * the formatted JSON view, the version history, the note and its history, the
 * type, delete (confirmed, and typed in production), and copying the value to
 * another environment on screen. Where the environment has no such key, the
 * dashed box offers to create it through the same editor, if this browser
 * holds the key to encrypt with, the role allows creating secrets, the plan
 * has room, and the listing was read to the end. Otherwise it says why it is
 * empty: not set, inherited, or past what was read.
 *
 * ── Each environment's locks ──
 * A line this person may not read says "No access"; one whose key this
 * browser cannot open is locked, with the reason; a role that may not change
 * values reads it and copies it and nothing more. The key state behind all of
 * it is read by `use-environment-columns.ts` through the screen's own door,
 * `readEnvironmentKeyState`, which checks the encryption mode against what
 * this browser has seen before believing it.
 */
export function ComparedValue({
  column,
  secretName,
  secret,
  revealed,
  missing,
  creatable,
  canUpdate,
  canDelete,
  hasOverride,
  createType,
  copyTargets,
  forgetToken: tableForgetToken,
  disclosureKey,
  onCopyTo,
  onHistory,
  onSaved,
  onDelete,
  onDirtyChange,
  onArrive,
}: {
  column: EnvironmentColumn;
  secretName: string;
  /** `null` when this environment has no secret by that name. */
  secret: SecretSummary | null;
  /**
   * Plaintext a "Reveal all" or "Reveal on hover" already pulled and had
   * audited for this environment, supplied only while it may be on screen.
   * Without it this line would fetch its own value and put a second record in
   * the log for one act.
   */
  revealed?: string | undefined;
  /** What the dashed box says, when `secret` is `null`. */
  missing: string;
  /** Whether the dashed box offers to create the key here. */
  creatable: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  /** Whether the viewer has a personal override for this key in this environment. */
  hasOverride: boolean;
  /** The type a key created here starts as: the one the other environments shown declare. */
  createType?: SecretValueType | undefined;
  /** The other environments on screen this value may be copied to. */
  copyTargets: readonly EnvironmentTarget[];
  /** Bumped by the table when this environment's plaintexts are forgotten. See `ValueField`. */
  forgetToken: number;
  /** Names this environment for the server-side encryption disclosure. */
  disclosureKey: string;
  onCopyTo: (target: EnvironmentTarget) => void;
  onHistory: () => void;
  /** This environment was written to: its listing is re-read and its plaintexts forgotten. */
  onSaved: () => void;
  /** Asks to delete this key from this environment; the table confirms. */
  onDelete: () => void;
  /** Whether this line holds typed work a save would write: a value, or a note. */
  onDirtyChange: (dirty: boolean) => void;
  /**
   * The pointer or the keyboard focus arrived on this line: for "Reveal on
   * hover", passed only while that mode is on. Nothing is fetched for it.
   */
  onArrive?: (() => void) | undefined;
}) {
  const policy = useSecretPolicy();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState('');
  /**
   * Whether the open editor holds the stored value: read through the audited
   * reveal, or handed over from one already made. `false` where the seed
   * failed, so an empty box is known to mean "nothing was read" rather than
   * "the value is empty". See `lineWriteRefusal`.
   */
  const [seeded, setSeeded] = useState(false);
  const [prefilling, setPrefilling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Bumped when this line writes, so its own reveal is dropped at once. See `ValueField`. */
  const [forgetToken, setForgetToken] = useState(0);
  /**
   * Whether the next save confirms a link to production the server warned
   * about. Set by that warning, and dropped by any edit to the value.
   */
  const [confirmCrossing, setConfirmCrossing] = useState(false);
  /** Whether a note is being typed and not yet saved, as the details panel reports it. */
  const [noteDirty, setNoteDirty] = useState(false);
  /**
   * A note waiting for a confirmation (production, or the server reading it):
   * what it says, and how to tell the panel that wrote it whether it landed.
   * The panel keeps its editor open until then, so cancelling loses nothing.
   */
  const [pendingNote, setPendingNote] = useState<{
    note: string | null;
    settle: (saved: boolean, cause?: unknown) => void;
  } | null>(null);
  /**
   * A type picked on this line that rides with a value write: a change to or
   * from a template, which rewrites what the stored text means and so is
   * saved with the value; or the type a key created here starts as.
   */
  const [pendingType, setPendingType] = useState<SecretValueType | null>(null);
  /** A type-only change waiting for production's confirmation. */
  const [confirmingType, setConfirmingType] = useState<SecretValueType | null>(null);
  const [typeSaving, setTypeSaving] = useState(false);

  const serverMode = isServerModeColumn(column);

  /**
   * The note this line wrote and has not yet seen come back, so the panel does
   * not say "No note" for the second the listing takes to catch up. Cleared
   * during render once the server agrees.
   */
  const [writtenNote, setWrittenNote] = useState<string | null | undefined>(undefined);
  if (writtenNote !== undefined && (secret?.note ?? null) === writtenNote) {
    setWrittenNote(undefined);
  }

  /** A cancelled seed must not land. See the same ref in `SecretRow`. */
  const seedGeneration = useRef(0);

  // Latest-ref, because the caller passes a fresh closure every render.
  const reportDirty = useRef(onDirtyChange);
  useEffect(() => {
    reportDirty.current = onDirtyChange;
  });

  // A type picked for a key that does not exist here yet is not work on its
  // own: nothing is written until a value is typed.
  const valueDirty = editing && (draft !== baseline || (pendingType !== null && secret !== null));
  const dirty = valueDirty || noteDirty;
  useEffect(() => {
    reportDirty.current(dirty);
    return () => reportDirty.current(false);
  }, [dirty]);

  /** The type this line shows: picked here and not yet written, else stored, else a new key's. */
  const storedType = toSecretValueType(secret?.valueType ?? createType ?? 'string');
  const valueType = pendingType ?? storedType;

  /**
   * This key's value **in this environment**, through the audited reveal and
   * this environment's own IO. A key of the same name elsewhere is a different
   * secret with its own id, version and key: using another environment's IO
   * would decrypt one environment's ciphertext with another's AAD.
   */
  const reveal = useCallback(async () => {
    if (column.io === null || secret === null) throw refusal(KEY_UNAVAILABLE);
    return column.io.reveal({ id: secret.id, name: secretName, version: secret.version });
  }, [column.io, secret, secretName]);

  async function beginEdit(cached?: string) {
    if (editing) return;
    const generation = seedGeneration.current + 1;
    seedGeneration.current = generation;

    // Whatever this line or a "Reveal all" already decrypted: both were audited
    // when they happened, and asking again would log a second read for one act.
    // Both describe the version on screen: this line's own reveal is dropped
    // when the version moves (`ValueField`), and a snapshot keeps only the
    // values whose version the listing still shows (`pruneSnapshot`), and only
    // while the reveal window lasts.
    const known = cached ?? revealed;
    setError(null);
    setEditing(true);
    setDraft(known ?? '');
    setBaseline(known ?? '');
    setSeeded(known !== undefined);
    // Nothing stored here, so nothing to seed from: the editor opens empty and
    // its first save creates the key.
    if (known !== undefined || secret === null) return;

    setPrefilling(true);
    try {
      const plaintext = await reveal();
      if (seedGeneration.current !== generation) return;
      setDraft(plaintext);
      setBaseline(plaintext);
      setSeeded(true);
    } catch (cause) {
      if (seedGeneration.current !== generation) return;
      setError(errorMessage(cause));
    } finally {
      if (seedGeneration.current === generation) setPrefilling(false);
    }
  }

  function cancel() {
    seedGeneration.current += 1;
    setEditing(false);
    setPrefilling(false);
    setDraft('');
    setBaseline('');
    setSeeded(false);
    setError(null);
    setConfirmCrossing(false);
    // A template change rides with the value, and the value is what was just
    // put down. A new key's type stays picked for the next try.
    if (secret !== null) setPendingType(null);
  }

  /** The value as typed. A new value is a new question about any link it makes. */
  function changeDraft(value: string) {
    setDraft(value);
    setConfirmCrossing(false);
  }

  /**
   * A type picked from this line's menu.
   *
   *  - On a line with no such key: the type the key will be created with.
   *  - To or from a template: that rewrites what the stored text means, so the
   *    server takes it only as a value write. The editor opens on the current
   *    value, through the same audited reveal a click on the field makes, and
   *    Save writes it back declaring the new type, as the single table does.
   *  - While the editor is open: it rides with the value being written.
   *  - Otherwise: the metadata route, which appends no version, written at
   *    once as a note is, and confirmed first in production.
   */
  function changeType(next: SecretValueType) {
    if (secret === null) {
      setPendingType(next === toSecretValueType(createType ?? 'string') ? null : next);
      return;
    }
    const stored = toSecretValueType(secret.valueType);
    // Radix fires this for the item that is already checked: re-picking the
    // stored type un-picks a change rather than writing one to nothing.
    if (next === stored) {
      setPendingType(null);
      return;
    }
    if (crossesTemplateBoundary(stored, next)) {
      setPendingType(next);
      void beginEdit();
      return;
    }
    if (editing) {
      setPendingType(next);
      return;
    }
    if (column.isProduction) {
      setConfirmingType(next);
      return;
    }
    // Swallowed here: the reason is already under the field.
    void writeType(next).catch(() => {});
  }

  async function writeType(next: SecretValueType) {
    if (secret === null) return;
    setTypeSaving(true);
    setError(null);
    try {
      await writeCellType({ io: column.io, secret, valueType: next });
      onSaved();
    } catch (cause) {
      setError(errorMessage(cause));
      // Rethrown so a confirmation stays open with the reason beside its button.
      throw cause;
    } finally {
      setTypeSaving(false);
    }
  }

  /**
   * Why the editor's contents must not be written, or `null`: an emptied
   * value, or a template retype with nothing read. Said under the field, and
   * asked again at every write. See `lineWriteRefusal`.
   */
  function refusalNow(): string | null {
    return lineWriteRefusal({ stored: secret, seeded, draft, baseline, pendingType });
  }

  function commit() {
    // Nothing typed and no type picked is not a write: opening a value to read
    // it and pressing Save would otherwise append a version recording no
    // change, and on a line with no key it would create an empty secret.
    if (draft === baseline && (pendingType === null || secret === null)) {
      cancel();
      return;
    }
    // The field already says why, live, and holds Save and Enter back; this is
    // any other route here, refused the same way before any dialog opens.
    if (refusalNow() !== null) return;
    if (column.isProduction || needsServerDisclosure(serverMode, disclosureKey)) {
      setConfirming(true);
      return;
    }
    // Swallowed here: the reason is already under the field, and letting it
    // escape would be an unhandled rejection carrying a credential's request.
    void write().catch(() => {});
  }

  async function write() {
    // Asked again here: a confirmation can be pressed after the editor's
    // contents changed under it, and an empty string written over a
    // credential is the one outcome this must never reach.
    // Thrown, not set as the field's error: the field says it live, and an
    // open confirmation shows it beside its button.
    const refused = refusalNow();
    if (refused !== null) throw refusal(refused);
    setSaving(true);
    setError(null);
    try {
      if (
        secret !== null &&
        pendingType !== null &&
        draft === baseline &&
        !crossesTemplateBoundary(toSecretValueType(secret.valueType), pendingType)
      ) {
        // Only the type changed: the metadata route, which appends no version,
        // as the single table saves a type-only change.
        await writeCellType({ io: column.io, secret, valueType: pendingType });
      } else {
        // This environment's IO, and this environment's side of the policy
        // line: a production-scoped rule applies here only if this environment
        // is production. See `writeCellValue`.
        await writeCellValue({
          io: column.io,
          secret,
          name: secretName,
          value: draft,
          policy,
          isProduction: column.isProduction,
          confirmCrossesProtection: confirmCrossing,
          ...(pendingType === null && secret !== null ? {} : { valueType }),
        });
      }
      seedGeneration.current += 1;
      setConfirmCrossing(false);
      setEditing(false);
      setDraft('');
      setBaseline('');
      setSeeded(false);
      setPendingType(null);
      setForgetToken((token) => token + 1);
      onSaved();
    } catch (cause) {
      // The server's warning about linking production, said as the table says
      // it, with the next save as the confirmation. Rethrown in the same words
      // so an open confirmation shows them beside its button.
      const crossing = confirmCrossing ? null : crossingMessage(cause);
      if (crossing !== null) {
        setConfirmCrossing(true);
        setError(crossing);
        throw refusal(crossing);
      }
      setError(errorMessage(cause));
      // Rethrown so the confirmation stays open with the reason beside the
      // button that failed.
      throw cause;
    } finally {
      setSaving(false);
    }
  }

  /**
   * The note on this environment's secret. A note appends no version, so
   * elsewhere it is written at once. In production it waits for the
   * confirmation the single table's production save bar gives a staged note.
   * In an environment on server-side encryption the note is sent in clear, so
   * the first one of the page waits for the same disclosure and checkbox a
   * value does. Either way the panel keeps the typed note open until it has
   * landed or been cancelled.
   */
  function saveNote(next: string | null): Promise<void> {
    if (!column.isProduction && !needsServerDisclosure(serverMode, disclosureKey)) {
      return writeNote(next);
    }
    return new Promise<void>((resolve, reject) => {
      setPendingNote({
        note: next,
        settle: (saved, cause) => {
          if (saved) resolve();
          // Cancelled: rejected with nothing to say, so the panel keeps the
          // note it is holding and shows no error.
          else reject(cause ?? new Error('cancelled'));
        },
      });
    });
  }

  async function writeNote(next: string | null): Promise<void> {
    setNoteSaving(true);
    setNoteError(null);
    try {
      if (column.io === null || secret === null) {
        throw refusal(KEY_UNAVAILABLE);
      }
      await column.io.patchMetadata(
        { id: secret.id, name: secretName, version: secret.version },
        { note: next },
      );
      setWrittenNote(next);
      onSaved();
    } catch (cause) {
      setNoteError(errorMessage(cause));
      // Rethrown so the panel keeps the typed note: it is the only copy.
      throw cause;
    } finally {
      setNoteSaving(false);
    }
  }

  const label = { name: column.name, isProduction: column.isProduction };
  const subject = `${secretName} in ${column.name}`;
  const arrive =
    onArrive === undefined
      ? {}
      : // `onFocus` alongside the pointer: React maps it to `focusin`, which
        // bubbles, so tabbing into the line is the keyboard's hover.
        { onMouseEnter: onArrive, onFocus: onArrive };

  // ── The states with no value field ──

  if (column.status === 'denied') {
    return (
      <Placeholder
        label={label}
        adornment={null}
        title={`You do not have access to read ${column.name}.`}
      >
        No access
      </Placeholder>
    );
  }

  // A listing still arriving, or one that could not be read: `secret` is null
  // for a reason that is not "this environment does not have that key", and
  // saying so would be the wrong one of three things. Unless an editor is open
  // on it: a failed refetch must not replace typed work with a message.
  if (column.byName.size === 0 && !editing && column.status !== 'ready') {
    return (
      <Placeholder
        label={label}
        adornment={serverMode ? <ServerModeMark name={column.name} /> : null}
        tone={column.status === 'failed' ? 'danger' : 'subtle'}
      >
        {column.status === 'failed' ? `Could not read ${column.name}.` : `Reading ${column.name}…`}
      </Placeholder>
    );
  }

  if (column.io === null && column.lock !== null) {
    const reason = lockReason(column.lock, column.name);
    return (
      <div className="flex min-w-0 items-center gap-2" {...arrive}>
        <EnvironmentLabel
          environment={label}
          adornment={
            <Marks
              lock={{ label: lockLabel(column.lock), reason }}
              serverMode={false}
              environmentName={column.name}
              hasOverride={hasOverride}
            />
          }
        />
        <TypeSlot>
          {secret === null ? null : (
            <ValueTypeMenu
              value={secret.valueType}
              onChange={() => {}}
              disabled
              secretName={subject}
              className="w-full justify-between"
            />
          )}
        </TypeSlot>
        <Tooltip content={reason}>
          <div
            tabIndex={0}
            className="border-line-subtle bg-canvas-inset/60 text-fg-subtle flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-dashed px-2.5 text-sm leading-5"
          >
            <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{secret === null ? 'Not set' : 'Set, locked'}</span>
            <span className="sr-only">. {reason}</span>
          </div>
        </Tooltip>
      </div>
    );
  }

  /**
   * What the field says while the editor holds something that must not be
   * written. A failed seed's own reason comes first where there is one, so a
   * retype refused for want of the value also says why it was not read.
   */
  const lineRefusal = editing && !prefilling ? refusalNow() : null;
  const shownRefusal =
    lineRefusal !== null && error !== null && error !== lineRefusal
      ? `${error} ${lineRefusal}`
      : lineRefusal;

  const offerCopy = secret !== null && copyTargets.length > 0;
  // The type can be changed by a role that may change the value, and picked
  // for a new key wherever one may be created here.
  const typeChangeable = secret === null ? creatable : canUpdate;

  return (
    <div className="flex min-w-0 flex-col gap-1" {...arrive}>
      <ValueField
        secret={secret}
        secretName={secretName}
        valueType={valueType}
        environment={label}
        isProduction={column.isProduction}
        creatable={creatable}
        missingLabel={missing}
        labelAdornment={
          <Marks
            lock={null}
            serverMode={serverMode}
            environmentName={column.name}
            hasOverride={hasOverride}
          />
        }
        typeControl={
          <TypeSlot>
            {secret === null && !creatable ? null : (
              <ValueTypeMenu
                value={valueType}
                onChange={changeType}
                disabled={!typeChangeable || typeSaving || saving || column.status === 'loading'}
                secretName={subject}
                className="w-full justify-between"
              />
            )}
          </TypeSlot>
        }
        // Read-only for a role that may not change values. Reveal and copy stay.
        disabled={column.status === 'loading' || (secret !== null && !canUpdate)}
        {...(revealed === undefined ? {} : { revealed })}
        onReveal={reveal}
        editing={editing}
        draft={draft}
        forgetToken={tableForgetToken + forgetToken}
        dirty={draft !== baseline || (pendingType !== null && secret !== null)}
        prefilling={prefilling}
        error={error}
        refusal={shownRefusal}
        onEditOpen={beginEdit}
        onDraftChange={changeDraft}
        onEditCancel={cancel}
        onCommit={commit}
        note={writtenNote !== undefined ? writtenNote : (secret?.note ?? null)}
        noteState={writtenNote !== undefined ? undefined : secret?.noteState}
        noteFromRetiredKey={writtenNote === undefined && secret?.noteUnderRetiredKey === true}
        // Always offered, so the note can be read by everybody who can read the
        // line; a role that may not change values finds the editor disabled.
        onNoteChange={saveNote}
        noteSaving={noteSaving}
        noteError={noteError}
        onNoteDirtyChange={setNoteDirty}
        saveLabel={
          secret === null
            ? `Create in ${column.name}`
            : column.isProduction
              ? `Save to ${column.name}`
              : 'Save'
        }
        saving={saving}
        onHistory={onHistory}
        {...(canDelete && secret !== null ? { onDelete } : {})}
        extraActions={
          offerCopy ? (
            <CopyToMenu
              secretName={secretName}
              from={column.name}
              targets={copyTargets}
              onCopyTo={onCopyTo}
            />
          ) : null
        }
      />

      <WriteConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={
          secret === null
            ? `Create ${secretName} in ${column.name}?`
            : `Save ${secretName} to ${column.name}?`
        }
        description={
          secret === null
            ? 'This writes immediately, creating the key in that environment.'
            : 'This writes immediately and appends a version. The previous value stays in its history.'
        }
        production={column.isProduction}
        serverReadable={serverMode ? [column.name] : []}
        confirmLabel={secret === null ? `Create in ${column.name}` : `Save to ${column.name}`}
        onConfirm={async () => {
          await write();
          // Only once it has landed: a refused write has told the server
          // nothing, and the next attempt asks again.
          if (serverMode) acknowledgeServerWrite(disclosureKey);
          setConfirming(false);
        }}
      />

      {confirmingType !== null ? (
        <WriteConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setConfirmingType(null))}
          title={`Change the type of ${secretName} in ${column.name}?`}
          description="The type is written immediately. The value is not changed, and no version is appended."
          production={column.isProduction}
          serverReadable={[]}
          confirmLabel={`Change in ${column.name}`}
          onConfirm={async () => {
            await writeType(confirmingType);
            setConfirmingType(null);
          }}
        />
      ) : null}

      {pendingNote !== null ? (
        <WriteConfirmDialog
          open
          onOpenChange={(open) => {
            if (open) return;
            pendingNote.settle(false);
            setPendingNote(null);
          }}
          title={`Save the note on ${secretName} in ${column.name}?`}
          description="The note is written immediately, and everybody who can read this environment sees it. It appends no version."
          production={column.isProduction}
          serverReadable={serverMode ? [column.name] : []}
          subject="note"
          confirmLabel={`Save to ${column.name}`}
          onConfirm={async () => {
            try {
              await writeNote(pendingNote.note);
            } catch (cause) {
              // The panel holds the note and shows the reason; the dialog
              // closes, as nothing more can be done from it.
              pendingNote.settle(false, cause);
              setPendingNote(null);
              return;
            }
            // Only once it has landed, as for a value.
            if (serverMode) acknowledgeServerWrite(disclosureKey);
            pendingNote.settle(true);
            setPendingNote(null);
          }}
        />
      ) : null}
    </div>
  );
}

/** A line with nothing to edit in it, saying why, in the line's own layout. */
function Placeholder({
  label,
  adornment,
  children,
  title,
  tone = 'subtle',
}: {
  label: { name: string; isProduction: boolean };
  adornment: ReactNode;
  children: string;
  title?: string;
  tone?: 'subtle' | 'danger';
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <EnvironmentLabel environment={label} adornment={adornment} />
      <TypeSlot />
      <div
        title={title}
        className={cn(
          'border-line-subtle flex min-h-9 min-w-0 flex-1 items-center rounded-md border border-dashed px-2.5 py-1.5 text-sm leading-5',
          tone === 'danger' ? 'text-danger-text' : 'text-fg-subtle',
        )}
      >
        <span className="truncate">{children}</span>
      </div>
    </div>
  );
}

/**
 * The small marks beside an environment's name on its line, each said in
 * words for a screen reader and on hover: that its key is locked here and
 * why, that the server can read its values, and that the viewer has a
 * personal override for this key there. Drawn only when there is something to
 * say, so an ordinary line carries none.
 */
function Marks({
  lock,
  serverMode,
  environmentName,
  hasOverride,
}: {
  lock: { label: string; reason: string } | null;
  serverMode: boolean;
  environmentName: string;
  hasOverride: boolean;
}) {
  if (lock === null && !serverMode && !hasOverride) return null;
  return (
    <span className="flex shrink-0 items-center">
      {lock !== null ? (
        <Tooltip content={`${lock.label}. ${lock.reason}`}>
          <span tabIndex={0} className="text-warning-text flex size-6 items-center justify-center">
            <LockIcon aria-hidden="true" className="size-3.5" />
            <span className="sr-only">{lock.label}</span>
          </span>
        </Tooltip>
      ) : null}
      {serverMode ? <ServerModeMark name={environmentName} /> : null}
      {hasOverride ? (
        <Tooltip content="You have a personal override for this key here. xecret run on your machine uses your own value instead of this one. Nobody else is affected.">
          <span tabIndex={0} className="text-fg-muted flex size-6 items-center justify-center">
            <UserIcon aria-hidden="true" className="size-3.5" />
            <span className="sr-only">Your override</span>
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}

/** That the server can read this environment's values, in the words its own page uses. */
function ServerModeMark({ name }: { name: string }) {
  return (
    <Tooltip content={serverModeReason(name)}>
      <span
        tabIndex={0}
        data-server-mode=""
        className="text-warning-text flex size-6 items-center justify-center"
      >
        <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
        <span className="sr-only">{SERVER_MODE_LABEL}</span>
      </span>
    </Tooltip>
  );
}

/** "Copy to another environment", on a stored value's floating bar. */
function CopyToMenu({
  secretName,
  from,
  targets,
  onCopyTo,
}: {
  secretName: string;
  from: string;
  targets: readonly EnvironmentTarget[];
  onCopyTo: (target: EnvironmentTarget) => void;
}) {
  return (
    <DropdownMenu>
      {/* A `title` rather than a tooltip: both Radix triggers write
          `data-state` onto the element they are given, and the floating bar
          reads the menu's `open` through it to stay on screen while the menu
          is up. See `FieldDetails` in `value-field.tsx`. */}
      <DropdownMenuTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          aria-label={`Copy the value of ${secretName} from ${from} to another environment`}
          title="Copy to another environment"
        >
          <ArrowRightIcon className="size-4.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>Copy this value to</DropdownMenuLabel>
        {targets.map((target) => (
          <DropdownMenuItem key={target.slug} onSelect={() => onCopyTo(target)}>
            {target.isProduction ? (
              <span
                aria-hidden="true"
                className="bg-production inline-block size-1.5 shrink-0 rounded-full"
              />
            ) : null}
            {target.name}
            {target.isProduction ? <span className="sr-only">, production</span> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
