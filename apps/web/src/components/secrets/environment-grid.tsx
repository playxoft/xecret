'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';

import type { SecretValueType } from '@xecret/core/validation';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { pluralize } from '@/lib/format';
import { apiPath } from '@/app/(dashboard)/_lib/paths';
import { useGlobalShortcut } from '@/components/layout';
import {
  Alert,
  ariaKeyShortcuts,
  Badge,
  Button,
  CheckIcon,
  CloseIcon,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  EyeIcon,
  EyeOffIcon,
  Input,
  KeyIcon,
  Label,
  LockIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  Shortcut,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  Tooltip,
  TrashIcon,
  UnsavedChangesGuard,
  useModKey,
  useToast,
} from '@/components/ui';
import { useSecretPolicy } from '@/components/policies/secret-policy-context';
import { usePlanView } from '@/components/plans/plan-entitlements';
import { limitBlock } from '@/components/plans/plan-gate';
import type { PlanBlock } from '@/components/plans/plan-gate';
import { PlanLockBadge } from '@/components/plans/plan-lock';
import type { Environment } from '@/components/projects/types';
import {
  allSucceeded,
  copyValueBetween,
  COPIED,
  CREATED,
  createInEach,
  createProblems,
  DELETED,
  hasProblems,
  refusal,
  RENAMED,
  renameInEach,
  renameProblems,
  runAcross,
  summarizeAcross,
} from './across-environments';
import type { AcrossOutcome, AcrossProblems } from './across-environments';
import { EnvironmentGridCell } from './environment-grid-cell';
import {
  cellCreatable,
  createBlock,
  distinctKeyCount,
  gridRows,
  inheritanceFor,
  lockLabel,
  lockReason,
  missingLabel,
} from './environment-grid-model';
import type { SecretPermissions } from './environment-grid-model';
import type { EnvironmentTarget } from './environment-target';
import type { SecretSummary } from './types';
import { useEnvironmentColumns } from './use-environment-columns';
import type { EnvironmentColumn } from './use-environment-columns';
import { REVEAL_DURATION_MS } from './use-reveal-all';
import { ValueTypeMenu } from './value-type-menu';
import { VersionHistoryDialog } from './version-history-dialog';

/** The key column's width, and each environment's, in rem. See the table's layout note. */
const NAME_COLUMN_REM = 12;
const ENVIRONMENT_COLUMN_REM = 17;

export interface EnvironmentGridProps {
  orgId: string;
  projectId: string;
  /** The environments on screen, in the project's order: one column each. */
  environments: readonly Environment[];
  /** Every environment of the project, for inheritance and for names. */
  allEnvironments: readonly Environment[];
  /** The address of one environment on its own, for each column's heading. */
  href: (slug: string) => string;
  /** What the viewer's role allows: see `secretPermissions`. */
  permissions: SecretPermissions;
}

/** A key being added in several environments at once. Nothing here has reached the server. */
interface GridDraft {
  id: number;
  name: string;
  valueType: SecretValueType;
  /** slug → value. Empty, or absent, means "not in that environment". */
  values: Readonly<Record<string, string>>;
  /** What the checks found before anything was written. */
  problems: AcrossProblems | null;
  /** The last attempt, environment by environment. */
  outcomes: readonly AcrossOutcome[] | null;
  saving: boolean;
}

/**
 * Several environments side by side, as one editor: a row per key, a column
 * per environment.
 *
 * ── Everything a single environment offers, per cell ──
 * Each cell reveals through the audited endpoint, copies without rendering,
 * edits inline and saves to its own environment, keeps a note, opens that
 * environment's version history, and deletes from that environment. An empty
 * cell creates the key there. See `EnvironmentGridCell`.
 *
 * ── And what only several can offer ──
 *  - **Add secret** adds a row: the name typed once, a value box per
 *    environment, and an empty box means "not here". One Create writes to each
 *    environment with a value, one request each.
 *  - A row's menu **renames** the key in every environment on screen that holds
 *    it, or **deletes** it from all of them. Both list each environment before
 *    anything happens, and production's delete still asks for the name typed.
 *  - A value can be **copied** from one environment's cell into another's,
 *    through the same reveal and the same encrypt-and-write path a typed value
 *    takes.
 *
 * Every one of those reports each environment's outcome. Two of three is
 * reported as two of three, with the reason for the third, and never as
 * success. See `across-environments.ts`.
 *
 * ── Each environment's own rules ──
 * Access (a column this person may not read says "No access"), the key (a
 * column whose key this browser cannot open is locked, with the reason), the
 * plan's ceiling on secrets in an environment (an environment at its ceiling
 * offers no create), the organisation's secret policy on that side of the
 * production line, and each key's declared value type. The server decides
 * every write regardless; this is so the screen does not offer what it would
 * refuse.
 *
 * ── Reads ──
 * One listing, one key state and one override list per environment, made when
 * a column appears and after a write to it. Nothing polls. "Reveal all" is one
 * audited pull per environment.
 *
 * ── Layout ──
 * A real `<table>`, so a screen reader announces the row's key and the
 * column's environment as it moves. Fixed layout: the key column is a set
 * width and the environments share the rest, never narrower than a value field
 * needs. On a screen too narrow for all of them the table scrolls sideways
 * inside its frame, with the key column held in place.
 */
export function EnvironmentGrid({
  orgId,
  projectId,
  environments,
  allEnvironments,
  href,
  permissions,
}: EnvironmentGridProps) {
  const { toast } = useToast();
  const policy = useSecretPolicy();
  const plan = usePlanView();
  const entitlements = plan?.entitlements ?? null;

  const data = useEnvironmentColumns(orgId, projectId, environments);
  const { columns } = data;

  const [query, setQuery] = useState('');
  const [revealedAll, setRevealedAll] = useState(false);
  const [drafts, setDrafts] = useState<readonly GridDraft[]>([]);
  const nextDraftId = useRef(1);
  /** Cells holding typed, unsaved work, as `slug\u0000name`. */
  const [dirtyCells, setDirtyCells] = useState<ReadonlySet<string>>(new Set());

  const [history, setHistory] = useState<{
    column: EnvironmentColumn;
    secret: SecretSummary;
  } | null>(null);
  const [deletingCell, setDeletingCell] = useState<{
    column: EnvironmentColumn;
    name: string;
  } | null>(null);
  const [deletingRow, setDeletingRow] = useState<string | null>(null);
  const [renamingRow, setRenamingRow] = useState<string | null>(null);
  const [copying, setCopying] = useState<{
    from: EnvironmentColumn;
    secret: SecretSummary;
    to: EnvironmentTarget;
  } | null>(null);
  const [confirmingDraft, setConfirmingDraft] = useState<number | null>(null);

  const filterRef = useRef<HTMLInputElement>(null);

  const bySlug = useMemo(() => new Map(columns.map((column) => [column.slug, column])), [columns]);
  const nameOf = useCallback(
    (slug: string) => allEnvironments.find((entry) => entry.slug === slug)?.name ?? slug,
    [allEnvironments],
  );

  /** The plan's lock on adding `adding` keys to a column, or `null`. */
  const planLockFor = useCallback(
    (column: EnvironmentColumn, adding = 1): PlanBlock | null => {
      if (entitlements === null || column.status !== 'ready') return null;
      return limitBlock(entitlements, 'secretsPerEnvironment', column.byName.size, adding);
    },
    [entitlements],
  );

  const dirtyNames = useMemo(
    () => new Set([...dirtyCells].map((key) => key.slice(key.indexOf('\u0000') + 1))),
    [dirtyCells],
  );
  const rows = useMemo(() => gridRows(columns, query, dirtyNames), [columns, query, dirtyNames]);
  const totalKeys = distinctKeyCount(columns);

  const markDirty = useCallback((slug: string, name: string, dirty: boolean) => {
    setDirtyCells((current) => {
      const key = `${slug}\u0000${name}`;
      if (current.has(key) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // ── Reveal all: one audited pull per environment, masked on one clock ──

  useEffect(() => {
    if (!revealedAll) return;
    const maskAt = setTimeout(() => setRevealedAll(false), REVEAL_DURATION_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') setRevealedAll(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(maskAt);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [revealedAll]);

  function toggleRevealAll() {
    if (revealedAll) {
      setRevealedAll(false);
      return;
    }
    setRevealedAll(true);
    data.loadValues();
  }

  function shownValue(column: EnvironmentColumn, name: string): string | undefined {
    return revealedAll ? column.values?.[name] : undefined;
  }

  // ── Drafts ──

  const draftsHoldWork = drafts.some(
    (draft) => draft.name.trim().length > 0 || Object.values(draft.values).some((v) => v !== ''),
  );

  function addDraft() {
    const id = nextDraftId.current;
    nextDraftId.current += 1;
    setDrafts((current) => [
      {
        id,
        name: '',
        valueType: 'string',
        values: {},
        problems: null,
        outcomes: null,
        saving: false,
      },
      ...current,
    ]);
  }

  function patchDraft(id: number, patch: Partial<GridDraft>) {
    setDrafts((current) =>
      current.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)),
    );
  }

  function removeDraft(id: number) {
    setDrafts((current) => current.filter((draft) => draft.id !== id));
  }

  /** The columns a draft would write to: those with a value typed. */
  function draftTargets(draft: GridDraft): EnvironmentColumn[] {
    return columns.filter((column) => (draft.values[column.slug] ?? '').length > 0);
  }

  function checkDraft(draft: GridDraft): AcrossProblems {
    const problems = createProblems({
      name: draft.name,
      valueType: draft.valueType,
      values: draft.values,
      columns,
      policy,
    });
    // And what the boxes should not have let through: a column that cannot be
    // written from here. Said under its box rather than attempted.
    const bySlug: Record<string, string> = { ...problems.bySlug };
    for (const column of draftTargets(draft)) {
      if (bySlug[column.slug] !== undefined) continue;
      const blocked = draftBlock(column);
      if (blocked !== null) bySlug[column.slug] = blocked;
    }
    return { name: problems.name, bySlug };
  }

  /** Why a draft cannot write to this column at all, or `null`. See `createBlock`. */
  function draftBlock(column: EnvironmentColumn): string | null {
    return createBlock(column, permissions, planLockFor(column));
  }

  function submitDraft(id: number) {
    const draft = drafts.find((entry) => entry.id === id);
    if (draft === undefined || draft.saving) return;
    const problems = checkDraft(draft);
    if (hasProblems(problems)) {
      patchDraft(id, { problems, outcomes: null });
      return;
    }
    if (draftTargets(draft).some((column) => column.isProduction)) {
      patchDraft(id, { problems: null });
      setConfirmingDraft(id);
      return;
    }
    void writeDraft(draft);
  }

  async function writeDraft(draft: GridDraft) {
    const name = draft.name.trim();
    const targets = draftTargets(draft);
    patchDraft(draft.id, { saving: true, problems: null, outcomes: null });

    // One request per environment with a value, each through that
    // environment's own IO, each reported. See `createInEach`.
    const outcomes = await createInEach(targets, {
      name,
      valueType: draft.valueType,
      values: draft.values,
    });

    const written = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.slug);
    if (written.length > 0) data.reloadFresh(written);
    const summary = summarizeAcross(CREATED, name, outcomes);
    toast(summary);

    if (allSucceeded(outcomes)) {
      removeDraft(draft.id);
      return;
    }
    // What landed is no longer the draft's to hold: those boxes empty, and the
    // cells beside them show the key on the next listing. What failed keeps
    // its value, with the reason under it.
    const values: Record<string, string> = { ...draft.values };
    for (const slug of written) delete values[slug];
    patchDraft(draft.id, { saving: false, values, outcomes });
  }

  // ── Single-environment acts from a cell ──

  async function deleteFromCell(column: EnvironmentColumn, name: string) {
    await api.delete(apiPath.secret(orgId, projectId, column.slug, name));
    data.reloadFresh([column.slug]);
    toast({ variant: 'success', title: `Deleted ${name} from ${column.name}` });
  }

  async function copyValue(from: EnvironmentColumn, secret: SecretSummary, to: EnvironmentTarget) {
    const target = bySlug.get(to.slug);
    if (target === undefined) throw refusal(`${to.name} is no longer on screen.`);
    // The same reveal and the same encrypt-and-write path a typed value takes,
    // through the target's own IO. See `copyValueBetween`.
    await copyValueBetween({ from, to: target, secret, policy });
    data.reloadFresh([target.slug]);
    toast(summarizeAcross(COPIED, secret.name, [{ slug: to.slug, name: to.name, ok: true }]));
  }

  /** Where a stored value may be copied: every other column it could be written to. */
  function copyTargetsFor(column: EnvironmentColumn, name: string): EnvironmentTarget[] {
    return columns
      .filter((other) => {
        if (other.slug === column.slug || other.status !== 'ready' || other.io === null) {
          return false;
        }
        if (other.byName.has(name)) return permissions.update;
        return cellCreatable(other, permissions, planLockFor(other));
      })
      .map((other) => ({ slug: other.slug, name: other.name, isProduction: other.isProduction }));
  }

  // ── Keyboard ──

  useGlobalShortcut('shift:KeyN', () => {
    if (permissions.create) addDraft();
  });
  useGlobalShortcut('shift:KeyR', () => {
    if (totalKeys > 0) toggleRevealAll();
  });
  useGlobalShortcut('mod:KeyK', () => {
    filterRef.current?.select();
  });

  const unsaved = dirtyCells.size + (draftsHoldWork ? 1 : 0);
  const anyReady = columns.some((column) => column.status === 'ready');
  const truncated = columns.filter((column) => column.truncated);
  const draftConfirm = drafts.find((draft) => draft.id === confirmingDraft) ?? null;

  return (
    <div className="flex flex-col gap-4">
      <GridToolbar
        query={query}
        onQueryChange={setQuery}
        filterRef={filterRef}
        revealedAll={revealedAll}
        revealLoading={data.loadingValues && revealedAll}
        onToggleRevealAll={toggleRevealAll}
        hasKeys={totalKeys > 0}
        canAdd={permissions.create}
        onAdd={addDraft}
      />

      <p role="status" aria-live="polite" className="text-fg-subtle text-sm">
        {query.trim().length === 0
          ? `${pluralize(totalKeys, 'key')} across ${pluralize(columns.length, 'environment')}`
          : `${rows.length} of ${pluralize(totalKeys, 'key')} match “${query.trim()}”`}
      </p>

      {truncated.length > 0 ? (
        <Alert tone="info" title="Only the first 200 keys of some environments are listed">
          {truncated
            .map(
              (column) =>
                `${column.name} holds more than ${column.byName.size} secrets. Open it on its own to see the rest.`,
            )
            .join(' ')}
        </Alert>
      ) : null}

      {anyReady && totalKeys === 0 && drafts.length === 0 ? (
        <EmptyState
          icon={<KeyIcon />}
          title="No secrets in these environments yet"
          description="Add one here, with a value for each environment that should have it."
          action={
            permissions.create ? (
              <Button variant="primary" onClick={addDraft}>
                <PlusIcon className="size-4" />
                Add secret
              </Button>
            ) : undefined
          }
        />
      ) : totalKeys > 0 && rows.length === 0 && drafts.length === 0 ? (
        <EmptyState
          icon={<SearchIcon />}
          title={`Nothing matches “${query.trim()}”`}
          description="Filtering is on the name only. Values are never searched, because searching them would mean decrypting them."
          action={
            <Button variant="secondary" onClick={() => setQuery('')}>
              Clear the filter
            </Button>
          }
        />
      ) : (
        <TableContainer aria-label="Secrets in the environments shown, side by side">
          <Table
            className="table-fixed"
            style={{ minWidth: `${NAME_COLUMN_REM + ENVIRONMENT_COLUMN_REM * columns.length}rem` }}
          >
            <colgroup>
              <col style={{ width: `${NAME_COLUMN_REM}rem` }} />
              {columns.map((column) => (
                <col key={column.slug} />
              ))}
            </colgroup>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="bg-canvas-inset border-line-subtle sticky left-0 z-10 border-r align-bottom">
                  Key
                </TableHead>
                {columns.map((column) => (
                  <ColumnHeading
                    key={column.slug}
                    column={column}
                    href={href(column.slug)}
                    planLock={permissions.create ? planLockFor(column) : null}
                    parentName={column.parent === null ? null : nameOf(column.parent)}
                    onRetry={() => data.reload([column.slug])}
                  />
                ))}
              </TableRow>
            </TableHeader>

            <TableBody>
              {drafts.map((draft) => (
                <GridDraftRow
                  key={draft.id}
                  draft={draft}
                  columns={columns}
                  blockFor={draftBlock}
                  onPatch={(patch) =>
                    // Any edit retires what the last attempt said about the row.
                    patchDraft(draft.id, { ...patch, problems: null, outcomes: null })
                  }
                  onSubmit={() => submitDraft(draft.id)}
                  onRemove={() => removeDraft(draft.id)}
                />
              ))}

              {rows.map((name) => (
                <GridRow
                  key={name}
                  name={name}
                  columns={columns}
                  permissions={permissions}
                  onRename={() => setRenamingRow(name)}
                  onDelete={() => setDeletingRow(name)}
                >
                  {columns.map((column) => {
                    const secret = column.byName.get(name) ?? null;
                    const inheritance =
                      secret === null
                        ? inheritanceFor(name, column.slug, allEnvironments, bySlug)
                        : null;
                    return (
                      <TableCell key={column.slug} className="align-top">
                        <EnvironmentGridCell
                          column={column}
                          secretName={name}
                          secret={secret}
                          revealed={shownValue(column, name)}
                          missing={missingLabel(column, inheritance, nameOf)}
                          creatable={cellCreatable(column, permissions, planLockFor(column))}
                          canUpdate={permissions.update}
                          canDelete={permissions.delete}
                          hasOverride={column.overrides?.has(name) === true}
                          copyTargets={secret === null ? [] : copyTargetsFor(column, name)}
                          onCopyTo={(to) => {
                            if (secret !== null) setCopying({ from: column, secret, to });
                          }}
                          onHistory={() => {
                            if (secret !== null) setHistory({ column, secret });
                          }}
                          onSaved={() => data.reloadFresh([column.slug])}
                          onDelete={() => setDeletingCell({ column, name })}
                          onDirtyChange={(dirty) => markDirty(column.slug, name, dirty)}
                        />
                      </TableCell>
                    );
                  })}
                </GridRow>
              ))}

              {permissions.create ? (
                <TableRow className="hover:bg-transparent">
                  {/* In the key column, which stays put, so the button is in
                      reach however far the table has scrolled sideways. */}
                  <TableCell className="bg-surface border-line-subtle sticky left-0 z-10 border-r py-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-fg-muted w-full justify-start"
                      onClick={addDraft}
                    >
                      <PlusIcon className="size-4" />
                      Add secret
                    </Button>
                  </TableCell>
                  <TableCell colSpan={columns.length} />
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <UnsavedChangesGuard
        when={unsaved > 0}
        writing={drafts.some((draft) => draft.saving)}
        description={
          dirtyCells.size > 0
            ? `${pluralize(dirtyCells.size, 'value')} you typed ${
                dirtyCells.size === 1 ? 'has' : 'have'
              } not been saved.`
            : 'A new secret you started has not been created.'
        }
      />

      {history !== null ? (
        <VersionHistoryDialog
          orgId={orgId}
          projectId={projectId}
          envSlug={history.column.slug}
          isProduction={history.column.isProduction}
          secret={history.secret}
          io={history.column.io}
          onOpenChange={(open) => (open ? undefined : setHistory(null))}
          // A restore replaces that environment's current value, so its
          // snapshot describes a version that is no longer current.
          onRestored={() => data.reloadFresh([history.column.slug])}
        />
      ) : null}

      {deletingCell !== null ? (
        <DeleteFromOneDialog
          name={deletingCell.name}
          column={deletingCell.column}
          onOpenChange={(open) => (open ? undefined : setDeletingCell(null))}
          onConfirm={() => deleteFromCell(deletingCell.column, deletingCell.name)}
        />
      ) : null}

      {deletingRow !== null ? (
        <AcrossDialog
          key={`delete:${deletingRow}`}
          mode="delete"
          name={deletingRow}
          targets={columns
            .filter((column) => column.status === 'ready' && column.byName.has(deletingRow))
            .map((column) => ({ column, blocked: null }))}
          onOpenChange={(open) => (open ? undefined : setDeletingRow(null))}
          run={async (targets) => {
            const outcomes = await runAcross(targets, (column) =>
              api.delete(apiPath.secret(orgId, projectId, column.slug, deletingRow)),
            );
            const done = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.slug);
            if (done.length > 0) data.reloadFresh(done);
            toast(summarizeAcross(DELETED, deletingRow, outcomes));
            return outcomes;
          }}
        />
      ) : null}

      {renamingRow !== null ? (
        <AcrossDialog
          key={`rename:${renamingRow}`}
          mode="rename"
          name={renamingRow}
          targets={columns
            .filter((column) => column.status === 'ready' && column.byName.has(renamingRow))
            .map((column) => ({
              column,
              blocked:
                column.io === null
                  ? column.lock === null
                    ? `${column.name} is locked.`
                    : lockReason(column.lock, column.name)
                  : null,
            }))}
          checkRename={(to, targets) =>
            renameProblems({ from: renamingRow, to, columns: targets, policy })
          }
          onOpenChange={(open) => (open ? undefined : setRenamingRow(null))}
          run={async (targets, to) => {
            const name = to.trim();
            const outcomes = await renameInEach(targets, renamingRow, name);
            const done = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.slug);
            if (done.length > 0) data.reload(done);
            toast(summarizeAcross(RENAMED, renamingRow, outcomes));
            return outcomes;
          }}
        />
      ) : null}

      {copying !== null ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setCopying(null))}
          title={`Copy ${copying.secret.name} to ${copying.to.name}?`}
          description={
            bySlug.get(copying.to.slug)?.byName.has(copying.secret.name) === true
              ? `The value is read from ${copying.from.name}, which the audit log records, then encrypted for ${copying.to.name} and saved there as a new version. ${copying.to.name}'s current value stays in its history.`
              : `The value is read from ${copying.from.name}, which the audit log records, then encrypted for ${copying.to.name}, creating the key there.`
          }
          confirmLabel={`Copy to ${copying.to.name}`}
          confirmVariant="primary"
          onConfirm={() => copyValue(copying.from, copying.secret, copying.to)}
        >
          {copying.to.isProduction ? <Badge tone="production">Production</Badge> : null}
        </ConfirmDialog>
      ) : null}

      {draftConfirm !== null ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setConfirmingDraft(null))}
          title={`Create ${draftConfirm.name.trim()} in ${listNames(
            draftTargets(draftConfirm).map((column) => column.name),
          )}?`}
          description="Each environment is written separately and immediately, and each is recorded in the audit log. Production is one of them."
          confirmLabel="Create"
          confirmVariant="primary"
          onConfirm={() => {
            setConfirmingDraft(null);
            void writeDraft(draftConfirm);
          }}
        >
          <Badge tone="production">Production</Badge>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/** "Development", "Development and Staging", "Development, Staging and QA". */
function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function GridToolbar({
  query,
  onQueryChange,
  filterRef,
  revealedAll,
  revealLoading,
  onToggleRevealAll,
  hasKeys,
  canAdd,
  onAdd,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  filterRef: RefObject<HTMLInputElement | null>;
  revealedAll: boolean;
  revealLoading: boolean;
  onToggleRevealAll: () => void;
  hasKeys: boolean;
  canAdd: boolean;
  onAdd: () => void;
}) {
  // `null` until the first commit, which keeps the server's markup and the
  // browser's identical. See `useModKey`.
  const mod = useModKey();

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1 sm:max-w-xs">
        <Input
          ref={filterRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Filter by name"
          aria-label="Filter secrets by name"
          aria-keyshortcuts={ariaKeyShortcuts(['Control', 'K'])}
          autoComplete="off"
          startIcon={<SearchIcon className="size-4" />}
          endSlot={
            mod === null ? undefined : (
              <Shortcut keys={[mod, 'K']} className="pointer-events-none mr-2" />
            )
          }
        />
      </div>

      <span className="hidden flex-1 sm:block" />

      {hasKeys ? (
        <Button
          variant={revealedAll ? 'secondary' : 'ghost'}
          size="sm"
          onClick={onToggleRevealAll}
          loading={revealLoading}
          aria-pressed={revealedAll}
          aria-keyshortcuts={ariaKeyShortcuts(['Shift', 'R'])}
          title="One audited read per environment"
        >
          {revealedAll ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
          {revealedAll ? 'Hide all' : 'Reveal all'}
          <Shortcut keys={['Shift', 'R']} className="hidden lg:inline-flex" />
        </Button>
      ) : null}

      {canAdd ? (
        <Button
          variant="primary"
          onClick={onAdd}
          aria-keyshortcuts={ariaKeyShortcuts(['Shift', 'N'])}
        >
          <PlusIcon className="size-4" />
          Add secret
          <Shortcut
            keys={['Shift', 'N']}
            className="hidden lg:inline-flex [&>kbd]:border-transparent [&>kbd]:bg-white/15 [&>kbd]:text-current"
          />
        </Button>
      ) : null}
    </div>
  );
}

/** An environment's heading: its name, its count, and anything that limits it. */
function ColumnHeading({
  column,
  href,
  planLock,
  parentName,
  onRetry,
}: {
  column: EnvironmentColumn;
  href: string;
  planLock: PlanBlock | null;
  parentName: string | null;
  onRetry: () => void;
}) {
  return (
    <TableHead className="h-auto py-2 align-bottom whitespace-normal">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {column.isProduction ? (
            <span aria-hidden="true" className="bg-production size-1.5 shrink-0 rounded-full" />
          ) : null}
          {/* Opens the environment on its own, as its capsule does. */}
          <Link
            href={href}
            className="text-fg truncate font-semibold tracking-normal hover:underline"
            title={`Open ${column.name} on its own`}
          >
            {column.name}
          </Link>
          {column.isProduction ? (
            <Badge tone="production" className="shrink-0 text-[0.625rem]">
              Production
            </Badge>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-normal tracking-normal">
          {column.status === 'loading' ? (
            <span>Reading…</span>
          ) : column.status === 'denied' ? (
            <Badge tone="neutral" className="text-xs" title="You do not have access to read it.">
              No access
            </Badge>
          ) : column.status === 'failed' ? (
            <>
              <span className="text-danger-text">Could not read it</span>
              <Button variant="ghost" size="sm" className="h-6 px-1.5" onClick={onRetry}>
                Retry
              </Button>
            </>
          ) : (
            <span>
              {pluralize(column.byName.size, 'secret')}
              {column.truncated ? ' or more' : ''}
            </span>
          )}
          {column.lock !== null && column.status !== 'denied' ? (
            <Tooltip content={lockReason(column.lock, column.name)}>
              <span tabIndex={0} className="rounded-full">
                <Badge tone="warning" className="text-xs">
                  <LockIcon aria-hidden="true" className="size-3" />
                  {lockLabel(column.lock)}
                </Badge>
              </span>
            </Tooltip>
          ) : null}
          {planLock !== null ? <PlanLockBadge lock={planLock} className="size-5" /> : null}
          {parentName !== null ? (
            <span className="text-fg-subtle truncate" title={`Inherits from ${parentName}`}>
              Inherits from {parentName}
            </span>
          ) : null}
        </div>
      </div>
    </TableHead>
  );
}

/** A stored key: its name, the row's own actions, and a cell per environment. */
function GridRow({
  name,
  columns,
  permissions,
  onRename,
  onDelete,
  children,
}: {
  name: string;
  columns: readonly EnvironmentColumn[];
  permissions: SecretPermissions;
  onRename: () => void;
  onDelete: () => void;
  children: ReactNode;
}) {
  const holding = columns.filter((column) => column.status === 'ready' && column.byName.has(name));
  const renamable = permissions.update && holding.some((column) => column.io !== null);
  const deletable = permissions.delete && holding.length > 0;

  return (
    <TableRow className="group">
      <TableCell className="bg-surface group-hover:bg-surface-hover border-line-subtle sticky left-0 z-10 border-r align-top">
        <div className="flex h-9 min-w-0 items-center gap-1">
          <span
            className="text-fg min-w-0 flex-1 truncate font-mono text-sm font-medium"
            title={name}
          >
            {name}
          </span>
          {renamable || deletable ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-fg-subtle hover:text-fg size-7 shrink-0"
                  aria-label={`Actions for ${name} in every environment shown`}
                >
                  <MoreHorizontalIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                {renamable ? (
                  <DropdownMenuItem onSelect={onRename}>
                    <PencilIcon className="size-4" />
                    Rename in {pluralize(holding.length, 'environment')}…
                  </DropdownMenuItem>
                ) : null}
                {deletable ? (
                  <DropdownMenuItem destructive onSelect={onDelete}>
                    <TrashIcon className="size-4" />
                    Delete from {pluralize(holding.length, 'environment')}…
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </TableCell>
      {children}
    </TableRow>
  );
}

/**
 * A key being added: the name once, a value per environment, one Create.
 *
 * An empty box means "not here", so a key can go to staging and wait for
 * production. A box is closed, with the reason, where the environment cannot
 * take the key from here: no access, a locked key, a role without create, the
 * plan's ceiling, or a key of that name already there.
 */
function GridDraftRow({
  draft,
  columns,
  blockFor,
  onPatch,
  onSubmit,
  onRemove,
}: {
  draft: GridDraft;
  columns: readonly EnvironmentColumn[];
  blockFor: (column: EnvironmentColumn) => string | null;
  onPatch: (patch: Partial<GridDraft>) => void;
  onSubmit: () => void;
  onRemove: () => void;
}) {
  const name = draft.name.trim();
  const nameProblem = draft.problems?.name ?? null;
  const outcomeFor = (slug: string) => draft.outcomes?.find((outcome) => outcome.slug === slug);

  function keyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit();
    }
  }

  return (
    <TableRow className="bg-accent-tint/30 hover:bg-accent-tint/40">
      <TableCell className="bg-surface border-line-subtle sticky left-0 z-10 border-r align-top">
        <div className="flex flex-col gap-1.5">
          <Input
            value={draft.name}
            onChange={(event) => onPatch({ name: event.target.value })}
            onKeyDown={keyDown}
            placeholder="NEW_SECRET_NAME"
            aria-label="Name of the new secret"
            aria-invalid={nameProblem !== null ? true : undefined}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={draft.saving}
            className="h-9 px-2 font-mono text-sm"
            autoFocus
          />
          {nameProblem !== null ? (
            <p className="text-danger-text text-sm leading-5">{nameProblem}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1">
            <ValueTypeMenu
              value={draft.valueType}
              onChange={(valueType) => onPatch({ valueType })}
              disabled={draft.saving}
              secretName={name.length > 0 ? name : 'the new secret'}
              className="h-7"
            />
            <Button
              variant="primary"
              size="sm"
              className="h-7"
              onClick={onSubmit}
              loading={draft.saving}
              aria-keyshortcuts={ariaKeyShortcuts(['Control', 'Enter'])}
            >
              Create
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              onClick={onRemove}
              disabled={draft.saving}
              aria-label="Discard this new secret"
              title="Discard"
            >
              <CloseIcon className="size-4" />
            </Button>
          </div>
        </div>
      </TableCell>

      {columns.map((column) => {
        const blocked = blockFor(column);
        const taken = name.length > 0 && column.byName.has(name);
        const problem = draft.problems?.bySlug[column.slug] ?? null;
        const outcome = outcomeFor(column.slug);
        const id = `draft-${draft.id}-${column.slug}`;

        return (
          <TableCell key={column.slug} className="align-top">
            <div className="flex flex-col gap-1">
              <Label htmlFor={id} className="sr-only">
                Value of the new secret in {column.name}
              </Label>
              {blocked !== null || taken ? (
                <div
                  className="border-line-subtle bg-canvas-inset/60 text-fg-subtle flex min-h-9 w-full items-center gap-1.5 rounded-md border border-dashed px-2.5 py-1.5 text-sm leading-5"
                  title={blocked ?? undefined}
                >
                  {blocked !== null && column.status === 'ready' ? (
                    <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  ) : null}
                  <span className="line-clamp-2">
                    {taken ? `${column.name} already has ${name}` : blocked}
                  </span>
                </div>
              ) : (
                <Textarea
                  id={id}
                  value={draft.values[column.slug] ?? ''}
                  onChange={(event) =>
                    onPatch({ values: { ...draft.values, [column.slug]: event.target.value } })
                  }
                  onKeyDown={keyDown}
                  rows={1}
                  placeholder="Empty: not created here"
                  aria-invalid={problem !== null ? true : undefined}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  disabled={draft.saving}
                  className={cn(
                    'block field-sizing-content max-h-40 min-h-9 w-full px-2.5 py-[7px] font-mono text-sm leading-5 break-all',
                    problem !== null && 'border-danger',
                  )}
                />
              )}
              {problem !== null ? (
                <p className="text-danger-text text-sm leading-5">{problem}</p>
              ) : outcome !== undefined ? (
                outcome.ok ? (
                  <p className="text-success-text flex items-center gap-1 text-sm leading-5">
                    <CheckIcon aria-hidden="true" className="size-3.5" />
                    Created in {column.name}
                  </p>
                ) : (
                  <p role="alert" className="text-danger-text text-sm leading-5">
                    Not created in {column.name}: {outcome.message}
                  </p>
                )
              ) : null}
            </div>
          </TableCell>
        );
      })}
    </TableRow>
  );
}

/** Deleting a key from one environment, from its cell. Production asks for the name. */
function DeleteFromOneDialog({
  name,
  column,
  onOpenChange,
  onConfirm,
}: {
  name: string;
  column: EnvironmentColumn;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const title = `Delete ${name} from ${column.name}?`;
  const description = `Only ${column.name} loses it. Anything reading it there keeps working until its next deploy, so a mistake here surfaces late. Its versions stay in the database, and the name can be used again.`;

  if (column.isProduction) {
    return (
      <ConfirmDialog
        strength="production"
        confirmPhrase={name}
        open
        onOpenChange={onOpenChange}
        title={title}
        description={description}
        confirmLabel={`Delete from ${column.name}`}
        onConfirm={onConfirm}
      />
    );
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      confirmLabel={`Delete from ${column.name}`}
      onConfirm={onConfirm}
    />
  );
}

/**
 * Renaming a key, or deleting it, in every environment on screen that holds it.
 *
 * Lists each environment before anything happens, with the ones that cannot
 * take part marked and why. Production in the list asks for the key's name to
 * be typed, as deleting it from production alone does. Once it has run, the
 * dialog stays open on anything that did not succeed, listing each
 * environment's outcome, so a partial result is read rather than dismissed.
 */
function AcrossDialog({
  mode,
  name,
  targets,
  checkRename,
  onOpenChange,
  run,
}: {
  mode: 'rename' | 'delete';
  name: string;
  targets: readonly { column: EnvironmentColumn; blocked: string | null }[];
  checkRename?: (to: string, columns: readonly EnvironmentColumn[]) => AcrossProblems;
  onOpenChange: (open: boolean) => void;
  run: (columns: readonly EnvironmentColumn[], to: string) => Promise<AcrossOutcome[]>;
}) {
  const [to, setTo] = useState(name);
  const [typed, setTyped] = useState('');
  const [running, setRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<readonly AcrossOutcome[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const eligible = targets.filter((target) => target.blocked === null).map((t) => t.column);
  const problems =
    mode === 'rename' && checkRename !== undefined ? checkRename(to, eligible) : null;
  const going = eligible.filter((column) => problems?.bySlug[column.slug] === undefined);
  const production = going.some((column) => column.isProduction);
  const phraseOk = !production || mode !== 'delete' || typed === name;
  const canRun =
    outcomes === null &&
    !running &&
    going.length > 0 &&
    phraseOk &&
    (problems === null || problems.name === null);

  async function confirm() {
    if (!canRun) return;
    setRunning(true);
    setFailure(null);
    try {
      const result = await run(going, to);
      if (allSucceeded(result)) {
        onOpenChange(false);
        return;
      }
      setOutcomes(result);
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  const verb = mode === 'rename' ? 'Rename' : 'Delete';
  const title =
    mode === 'rename'
      ? `Rename ${name} in ${pluralize(targets.length, 'environment')}?`
      : `Delete ${name} from ${pluralize(targets.length, 'environment')}?`;
  const description =
    mode === 'rename'
      ? 'Each environment is renamed separately. The versions follow the key, but anything reading it by its old name stops finding it.'
      : 'Each environment is deleted from separately, and each is recorded in the audit log. Anything reading the key keeps working until its next deploy. The versions stay in the database.';

  return (
    <Dialog open onOpenChange={(next) => (running ? undefined : onOpenChange(next))}>
      <DialogContent className="max-w-lg" onPointerDownOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          {production ? (
            <Badge tone="production" className="mb-1 self-start">
              Production
            </Badge>
          ) : null}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {mode === 'rename' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rename-across">New name</Label>
              <Input
                id="rename-across"
                value={to}
                onChange={(event) => setTo(event.target.value)}
                disabled={running || outcomes !== null}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={problems?.name !== null && to !== name ? true : undefined}
                autoFocus
              />
              {problems?.name !== null && problems?.name !== undefined && to !== name ? (
                <p className="text-danger-text text-sm">{problems.name}</p>
              ) : null}
            </div>
          ) : null}

          <ul className="border-line bg-canvas-inset flex flex-col gap-1.5 rounded-lg border p-3 text-sm">
            {targets.map(({ column, blocked }) => {
              const problem = blocked ?? problems?.bySlug[column.slug] ?? null;
              const outcome = outcomes?.find((entry) => entry.slug === column.slug);
              return (
                <li key={column.slug} className="flex flex-col gap-0.5">
                  <span className="flex items-center gap-1.5">
                    {outcome === undefined ? (
                      column.isProduction ? (
                        <span
                          aria-hidden="true"
                          className="bg-production size-1.5 shrink-0 rounded-full"
                        />
                      ) : (
                        <span aria-hidden="true" className="bg-fg-subtle size-1.5 rounded-full" />
                      )
                    ) : outcome.ok ? (
                      <CheckIcon aria-hidden="true" className="text-success-text size-3.5" />
                    ) : (
                      <CloseIcon aria-hidden="true" className="text-danger-text size-3.5" />
                    )}
                    <span className="text-fg font-medium">{column.name}</span>
                    {column.isProduction ? (
                      <Badge tone="production" className="text-[0.625rem]">
                        Production
                      </Badge>
                    ) : null}
                    {outcome !== undefined ? (
                      <span className={outcome.ok ? 'text-success-text' : 'text-danger-text'}>
                        {outcome.ok
                          ? mode === 'rename'
                            ? 'Renamed'
                            : 'Deleted'
                          : mode === 'rename'
                            ? 'Not renamed'
                            : 'Not deleted'}
                      </span>
                    ) : problem !== null ? (
                      <span className="text-fg-subtle">Skipped</span>
                    ) : null}
                  </span>
                  {outcome !== undefined && !outcome.ok ? (
                    <span className="text-danger-text pl-5">{outcome.message}</span>
                  ) : outcome === undefined && problem !== null ? (
                    <span className="text-fg-subtle pl-5">{problem}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {production && mode === 'delete' && outcomes === null ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="delete-across-phrase">
                Type <span className="text-fg font-mono font-semibold">{name}</span> to confirm
              </Label>
              <Input
                id="delete-across-phrase"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                disabled={running}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className="font-mono"
              />
              <p className="text-fg-subtle text-sm">Case-sensitive, and must match exactly.</p>
            </div>
          ) : null}

          {outcomes !== null ? (
            <Alert tone="danger" title="Not every environment changed">
              {`${outcomes.filter((outcome) => outcome.ok).length} of ${outcomes.length} succeeded. The ones that did not still have ${name} as it was.`}
            </Alert>
          ) : null}
          {failure !== null ? <Alert tone="danger">{failure}</Alert> : null}
        </DialogBody>

        <DialogFooter>
          {outcomes === null ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={running}>
                Cancel
              </Button>
              <Button
                variant={mode === 'delete' ? 'danger' : 'primary'}
                onClick={() => void confirm()}
                loading={running}
                disabled={!canRun}
              >
                {verb} {mode === 'rename' ? 'in' : 'from'} {pluralize(going.length, 'environment')}
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
