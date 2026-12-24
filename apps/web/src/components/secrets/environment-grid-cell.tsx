'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { toSecretValueType } from '@xecret/core/validation';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useSecretPolicy } from '@/components/policies/secret-policy-context';
import {
  ArrowRightIcon,
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  LockIcon,
  Tooltip,
  UserIcon,
} from '@/components/ui';
import { KEY_UNAVAILABLE, refusal, writeCellValue } from './across-environments';
import type { EnvironmentTarget } from './environment-target';
import { lockReason } from './environment-grid-model';
import type { SecretSummary } from './types';
import type { EnvironmentColumn } from './use-environment-columns';
import { ValueField } from './value-field';

/**
 * One key, as one environment holds it: a cell of the side-by-side editor.
 *
 * ── Every cell writes to its own environment, on its own ──
 * There is no save bar here. A value typed into staging's cell is saved by
 * that cell's own Save, through staging's own IO: encrypted in this browser
 * under staging's key, and sent to staging's own endpoint, which authorises it
 * against staging's grants and writes staging's audit record. A row holding
 * three cells is three independent editors, and saving one says nothing about
 * the other two.
 *
 * ── Production is confirmed ──
 * Ctrl+Enter here is a write that lands immediately. In production the dialog
 * restores the beat a save bar would have given, names the environment, and
 * says whether the write creates the key or appends a version. Elsewhere the
 * write goes straight through, as it does everywhere else in the product.
 *
 * ── An empty cell is an invitation, when it can be one ──
 * Where the environment has no such key, the box offers to create it through
 * the same editor, if this browser holds the key to encrypt with, the role
 * allows creating secrets, the plan has room, and the listing was read to the
 * end. Otherwise it says why it is empty: not set, inherited, or past what was
 * read.
 *
 * ── What it is marked with ──
 * A template, the viewer's own personal override, and an inherited value are
 * each said beside the value, in words and for a screen reader, so a column
 * can be read for "where does this come from" without opening anything.
 */
export function EnvironmentGridCell({
  column,
  secretName,
  secret,
  revealed,
  missing,
  creatable,
  canUpdate,
  canDelete,
  hasOverride,
  copyTargets,
  onCopyTo,
  onHistory,
  onSaved,
  onDelete,
  onDirtyChange,
}: {
  column: EnvironmentColumn;
  secretName: string;
  /** `null` when this environment has no secret by that name. */
  secret: SecretSummary | null;
  /**
   * Plaintext a "Reveal all" already pulled and had audited for this
   * environment, supplied only while it may be on screen.
   */
  revealed?: string | undefined;
  /** What the empty box says, when `secret` is `null`. */
  missing: string;
  /** Whether the empty box offers to create the key here. */
  creatable: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  /** Whether the viewer has a personal override for this key in this environment. */
  hasOverride: boolean;
  /** The other environments on screen this value may be copied to. */
  copyTargets: readonly EnvironmentTarget[];
  onCopyTo: (target: EnvironmentTarget) => void;
  onHistory: () => void;
  /** This environment was written to: its listing is re-read and its plaintexts forgotten. */
  onSaved: () => void;
  /** Asks to delete this key from this environment; the editor confirms. */
  onDelete: () => void;
  /** Whether this cell holds typed work a save would write. */
  onDirtyChange: (dirty: boolean) => void;
}) {
  const policy = useSecretPolicy();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState('');
  const [prefilling, setPrefilling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Bumped when this cell writes, so its own reveal is dropped at once. See `ValueField`. */
  const [forgetToken, setForgetToken] = useState(0);

  /**
   * The note this cell wrote and has not yet seen come back, so the panel does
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

  const dirty = editing && draft !== baseline;
  useEffect(() => {
    reportDirty.current(dirty);
    return () => reportDirty.current(false);
  }, [dirty]);

  /**
   * This key's value **in this environment**, through the audited reveal and
   * this environment's own IO. A key of the same name elsewhere is a different
   * secret with its own id, version and key.
   */
  const reveal = useCallback(async () => {
    if (column.io === null || secret === null) throw refusal(KEY_UNAVAILABLE);
    return column.io.reveal({ id: secret.id, name: secretName, version: secret.version });
  }, [column.io, secret, secretName]);

  async function beginEdit(cached?: string) {
    if (editing) return;
    const generation = seedGeneration.current + 1;
    seedGeneration.current = generation;

    // Whatever this cell or a "Reveal all" already decrypted: both were audited
    // when they happened, and asking again would log a second read for one act.
    const known = cached ?? revealed;
    setError(null);
    setEditing(true);
    setDraft(known ?? '');
    setBaseline(known ?? '');
    if (known !== undefined || secret === null) return;

    setPrefilling(true);
    try {
      const plaintext = await reveal();
      if (seedGeneration.current !== generation) return;
      setDraft(plaintext);
      setBaseline(plaintext);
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
    setError(null);
  }

  function commit() {
    // Nothing typed is not a write: opening a value to read it and pressing
    // Save would otherwise append a version recording no change.
    if (draft === baseline) {
      cancel();
      return;
    }
    if (column.isProduction) {
      setConfirming(true);
      return;
    }
    // Swallowed here: the reason is already under the field, and letting it
    // escape would be an unhandled rejection carrying a credential's request.
    void write().catch(() => {});
  }

  async function write() {
    setSaving(true);
    setError(null);
    try {
      // This environment's IO, and this environment's side of the policy
      // line: a production-scoped rule applies here only if this column is
      // production. See `writeCellValue`.
      await writeCellValue({
        io: column.io,
        secret,
        name: secretName,
        value: draft,
        policy,
        isProduction: column.isProduction,
      });
      seedGeneration.current += 1;
      setEditing(false);
      setDraft('');
      setBaseline('');
      setForgetToken((token) => token + 1);
      onSaved();
    } catch (cause) {
      setError(errorMessage(cause));
      // Rethrown so the confirmation stays open with the reason beside the
      // button that failed.
      throw cause;
    } finally {
      setSaving(false);
    }
  }

  /** The note on this environment's secret, written at once: a note appends no version. */
  async function saveNote(next: string | null) {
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

  // ── The states with no value field ──

  if (column.status === 'denied') {
    return (
      <Placeholder title={`You do not have access to read ${column.name}.`}>No access</Placeholder>
    );
  }

  // A listing still arriving, or one that could not be read: `secret` is null
  // for a reason that is not "this environment does not have that key", and
  // saying so would be the wrong one of three things. Unless an editor is open
  // on it: a failed refetch must not replace typed work with a message.
  if (column.byName.size === 0 && !editing && column.status !== 'ready') {
    return (
      <Placeholder tone={column.status === 'failed' ? 'danger' : 'subtle'}>
        {column.status === 'failed' ? `Could not read ${column.name}.` : `Reading ${column.name}…`}
      </Placeholder>
    );
  }

  if (column.io === null && column.lock !== null) {
    const reason = lockReason(column.lock, column.name);
    return (
      <div className="flex flex-col gap-1">
        <Tooltip content={reason}>
          <div
            tabIndex={0}
            className="border-line-subtle bg-canvas-inset/60 text-fg-subtle flex h-9 w-full items-center gap-1.5 rounded-md border border-dashed px-2.5 text-sm leading-5"
          >
            <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{secret === null ? 'Not set' : 'Set, locked'}</span>
            <span className="sr-only">. {reason}</span>
          </div>
        </Tooltip>
        <Markers secret={secret} hasOverride={hasOverride} />
      </div>
    );
  }

  const offerCopy = secret !== null && copyTargets.length > 0;

  return (
    <div className="flex flex-col gap-1">
      <ValueField
        secret={secret}
        secretName={secretName}
        valueType={toSecretValueType(secret?.valueType ?? 'string')}
        isProduction={column.isProduction}
        creatable={creatable}
        missingLabel={missing}
        // Read-only for a role that may not change values. Reveal and copy stay.
        disabled={column.status === 'loading' || (secret !== null && !canUpdate)}
        {...(revealed === undefined ? {} : { revealed })}
        onReveal={reveal}
        editing={editing}
        draft={draft}
        forgetToken={forgetToken}
        dirty={draft !== baseline}
        prefilling={prefilling}
        error={error}
        onEditOpen={beginEdit}
        onDraftChange={setDraft}
        onEditCancel={cancel}
        onCommit={commit}
        note={writtenNote !== undefined ? writtenNote : (secret?.note ?? null)}
        noteState={writtenNote !== undefined ? undefined : secret?.noteState}
        noteFromRetiredKey={writtenNote === undefined && secret?.noteUnderRetiredKey === true}
        {...(canUpdate ? { onNoteChange: saveNote } : {})}
        noteSaving={noteSaving}
        noteError={noteError}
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

      <Markers secret={secret} hasOverride={hasOverride} />

      <ConfirmDialog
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
        confirmLabel={secret === null ? `Create in ${column.name}` : `Save to ${column.name}`}
        confirmVariant="primary"
        onConfirm={async () => {
          await write();
          setConfirming(false);
        }}
      >
        <Badge tone="production">Production</Badge>
      </ConfirmDialog>
    </div>
  );
}

/** A cell with nothing to edit in it, saying why. */
function Placeholder({
  children,
  title,
  tone = 'subtle',
}: {
  children: string;
  title?: string;
  tone?: 'subtle' | 'danger';
}) {
  return (
    <div
      title={title}
      className={cn(
        'border-line-subtle flex h-9 w-full items-center rounded-md border border-dashed px-2.5 text-sm leading-5',
        tone === 'danger' ? 'text-danger-text' : 'text-fg-subtle',
      )}
    >
      <span className="truncate">{children}</span>
    </div>
  );
}

/**
 * What a value is marked with: a template, the viewer's own override. Drawn
 * only when there is something to say, so an ordinary cell stays one line.
 */
function Markers({ secret, hasOverride }: { secret: SecretSummary | null; hasOverride: boolean }) {
  const template = secret !== null && toSecretValueType(secret.valueType) === 'template';
  if (!template && !hasOverride) return null;

  return (
    <div className="flex flex-wrap items-center gap-1">
      {template ? (
        <Tooltip content="Its value refers to other secrets, resolved when it is read.">
          <span tabIndex={0} className="rounded-full">
            <Badge tone="accent" className="text-xs">
              Template
            </Badge>
          </span>
        </Tooltip>
      ) : null}
      {hasOverride ? (
        <Tooltip content="You have a personal override for this key here. xecret run on your machine uses your own value instead of this one. Nobody else is affected.">
          <span tabIndex={0} className="rounded-full">
            <Badge tone="neutral" className="text-xs">
              <UserIcon aria-hidden="true" className="size-3" />
              Your override
            </Badge>
          </span>
        </Tooltip>
      ) : null}
    </div>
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
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
