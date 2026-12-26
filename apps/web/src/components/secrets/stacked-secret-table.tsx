'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { toSecretValueType } from '@xecret/core/validation';
import type { SecretValueType } from '@xecret/core/validation';
import { api } from '@/lib/api';
import { pluralize } from '@/lib/format';
import { apiPath } from '@/app/(dashboard)/_lib/paths';
import { useGlobalShortcut } from '@/components/layout';
import {
  Alert,
  Button,
  Checkbox,
  EmptyState,
  KeyIcon,
  Label,
  PlusIcon,
  SearchIcon,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  UnsavedChangesGuard,
  useToast,
} from '@/components/ui';
import { useSecretPolicy } from '@/components/policies/secret-policy-context';
import { usePlanView } from '@/components/plans/plan-entitlements';
import { limitBlock } from '@/components/plans/plan-gate';
import type { PlanBlock } from '@/components/plans/plan-gate';
import { LockedAction } from '@/components/plans/plan-lock';
import type { Environment } from '@/components/projects/types';
import { AcrossDialog, BulkDeleteAcrossDialog, DeleteFromOneDialog } from './across-dialogs';
import {
  allSucceeded,
  COPIED,
  copyValueBetween,
  createDisclosure,
  crossingMessage,
  deleteEachAcross,
  DELETED,
  isServerReadable,
  refusal,
  RENAMED,
  renameInEach,
  renameProblems,
  runAcross,
  summarizeAcross,
  summarizeBulkDelete,
  TRY_AGAIN_CROSSING_HINT,
} from './across-environments';
import { ComparedValue } from './compared-value';
import { DraftRow } from './draft-row';
import {
  bulkDeletePlan,
  copyTargets,
  createBlock,
  distinctKeyCount,
  inheritanceFor,
  inlineRenameProblem,
  lineCreatable,
  lockReason,
  missingLabel,
  namesNoLongerHeld,
  presence,
  rowActTargets,
  sortStackedRows,
  stackedRows,
  UNREAD_RENAME_BLOCK,
  unreadHolders,
  withoutRenames,
} from './environment-stack-model';
import type { SecretPermissions } from './environment-stack-model';
import type { EnvironmentTarget } from './environment-target';
import {
  lineKey,
  msUntilMasked,
  shownOnHover,
  withHovered,
  withoutEnvironments,
} from './hover-reveal';
import {
  KeyColumnHead,
  SaveBar,
  saveSummary,
  SecretTableSkeleton,
  SortButton,
  Toolbar,
} from './secret-table';
import { acknowledgeServerWrite } from './server-write-disclosure';
import { draftTargets, isBlankDraft, useStagedChanges } from './staged-changes';
import type { DraftPlacement, SaveTarget } from './staged-changes';
import { StackedRow } from './stacked-row';
import type { SecretSummary } from './types';
import type { EnvironmentColumn, EnvironmentColumns } from './use-environment-columns';
import { REVEAL_DURATION_MS } from './use-reveal-all';
import { VersionHistoryDialog } from './version-history-dialog';
import { WriteConfirmDialog } from './write-confirm-dialog';

type SortKey = 'name' | 'updatedAt';
type SortDirection = 'asc' | 'desc';

export interface StackedSecretTableProps {
  orgId: string;
  projectId: string;
  /** Every environment of the project, for inheritance and for names. */
  allEnvironments: readonly Environment[];
  /** What the viewer's role allows: see `secretPermissions`. */
  permissions: SecretPermissions;
  /**
   * Each environment's listing, key state and snapshot, read by the screen
   * (`useEnvironmentColumns`), so the screen's own controls (the Changes menu,
   * the settings) and this table see one answer.
   */
  data: EnvironmentColumns;
  /**
   * How many times each environment has been written to since this page
   * opened, by slug. Bumped by `onWrote`, whoever wrote: the lines the
   * pointer brought up there are dropped, and each line forgets the value it
   * revealed itself.
   */
  writes: Readonly<Record<string, number>>;
  /**
   * Something on this page wrote to these environments: their listings are
   * read again and their snapshots forgotten (`reloadFresh`), and `writes`
   * moves on.
   */
  onWrote: (slugs: readonly string[]) => void;
}

/**
 * Several environments in the single table's own layout: a row per key, and
 * inside each row's value cell a line per environment, stacked under each
 * other, exactly as the Compare view stacked the other environments' values
 * under the one the page was about.
 *
 * ── The single table, with the environments stacked ──
 * The same toolbar (the filter, Reveal all, Reveal on hover, Add secret; import
 * and export are in the page's Settings menu), the same count under it, the
 * same selection bar, the same
 * three columns with the same sorting, the same rows for new keys, and the
 * same save bar. What differs is that each row holds a line per environment on
 * screen (`ComparedValue`), and that each line is a complete editor of its
 * own environment's copy of the key: the value with its floating bar of
 * actions on hover, the type, the note and its history, delete, and copy to
 * another environment, each saved to its own environment. See
 * `ComparedValue` for why a line saves on its own and what it confirms.
 *
 * ── What the save bar is for here ──
 * New keys. "Add secret" adds the single table's new row with a box per
 * environment on screen; an empty box means "not here". The save bar writes
 * every new row, one request per environment with a value, each through that
 * environment's own IO, and confirms first where production or an
 * environment on server-side encryption is among them. What did not land
 * stays in the row, under the box of the environment that refused it.
 *
 * ── Selection ──
 * The checkboxes tick keys. The selection bar names the environments a bulk
 * delete reaches, each one a checkbox, and the confirmation lists each
 * environment with the keys it holds before anything is deleted.
 *
 * ── Reveal all, and Reveal on hover ──
 * Turning either on is one audited pull per environment (`loadValues`), and
 * "Reveal on hover" then shows a line under the pointer or the keyboard focus
 * out of that same decryption (`hover-reveal.ts`). The window is a hard one
 * on the decryption: three minutes from the pull, whichever control asked,
 * never restarted by a line coming up. When it ends, the tab is hidden, or
 * "Hide all" is pressed, everything masks and the snapshot is forgotten, so a
 * copy or an edit is never seeded from a value a teammate has since rotated.
 *
 * ── Reads ──
 * One listing, one key state and one override list per environment, made when
 * an environment appears and after a write to it (`use-environment-columns.ts`).
 * Nothing polls.
 */
export function StackedSecretTable({
  orgId,
  projectId,
  allEnvironments,
  permissions,
  data,
  writes,
  onWrote,
}: StackedSecretTableProps) {
  const { toast } = useToast();
  const policy = useSecretPolicy();
  const plan = usePlanView();
  const entitlements = plan?.entitlements ?? null;
  const { columns, forgetValues, loadValues, reload } = data;

  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  /**
   * Environments unticked in the selection bar, by slug: everything shown is
   * reached by a bulk delete unless it is taken off here. Kept as what is
   * left out rather than what is in, so an environment added to the view is
   * in the next bulk act's list, where the confirmation names it.
   */
  const [bulkLeftOut, setBulkLeftOut] = useState<ReadonlySet<string>>(new Set());
  const [revealedAll, setRevealedAll] = useState(false);
  /** Whether "Reveal on hover" was turned on. See `hoverArmed` for whether it can show anything. */
  const [hoverMode, setHoverMode] = useState(false);
  /** The lines "Reveal on hover" has brought up, as `lineKey(slug, name)`. Only grows, until masked. */
  const [hovered, setHovered] = useState<ReadonlySet<string>>(new Set());
  /** Lines holding typed, unsaved work, as `lineKey(slug, name)`. */
  const [dirtyLines, setDirtyLines] = useState<ReadonlySet<string>>(new Set());

  // The dialogs below name their environment by slug and look it up when they
  // draw or act, never holding the environment itself: an environment carries
  // its decrypted snapshot, and a copy kept in a dialog's state would outlive
  // the masking that forgot it.
  const [history, setHistory] = useState<{ slug: string; secret: SecretSummary } | null>(null);
  const [deletingLine, setDeletingLine] = useState<{ slug: string; name: string } | null>(null);
  const [deletingRow, setDeletingRow] = useState<string | null>(null);
  /** The rename being confirmed: the key, and the new name the dialog opens on. */
  const [renamingRow, setRenamingRow] = useState<{ name: string; to: string } | null>(null);
  /**
   * New names typed into keys' fields and not yet confirmed, stored name to
   * typed. Held here rather than in the row, so a filter keystroke cannot
   * unmount the field and the name with it, and so the unsaved-changes guard
   * can speak for it.
   */
  const [renames, setRenames] = useState<ReadonlyMap<string, string>>(new Map());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [copying, setCopying] = useState<{
    fromSlug: string;
    secret: SecretSummary;
    to: EnvironmentTarget;
    /** Set once the server has warned this copy links production; the next try confirms it. */
    confirmCrossing?: true;
  } | null>(null);
  const [confirmingSave, setConfirmingSave] = useState(false);

  const filterRef = useRef<HTMLInputElement>(null);

  const bySlug = useMemo(() => new Map(columns.map((column) => [column.slug, column])), [columns]);
  const nameOf = useCallback(
    (slug: string) => allEnvironments.find((entry) => entry.slug === slug)?.name ?? slug,
    [allEnvironments],
  );

  // A write to an environment, from here or from the screen's own controls:
  // the lines the pointer brought up there are dropped with its snapshot, so
  // they cannot un-mask on their own when a new one arrives. Compared during
  // render, React's way to follow a prop that changes.
  const [seenWrites, setSeenWrites] = useState(writes);
  if (seenWrites !== writes) {
    const changed = Object.keys(writes).filter((slug) => writes[slug] !== seenWrites[slug]);
    setSeenWrites(writes);
    if (changed.length > 0) setHovered((current) => withoutEnvironments(current, changed));
  }

  /** The plan's lock on adding `adding` keys to an environment, or `null`. */
  const planLockFor = useCallback(
    (column: EnvironmentColumn, adding = 1): PlanBlock | null => {
      if (entitlements === null || column.status !== 'ready') return null;
      return limitBlock(entitlements, 'secretsPerEnvironment', column.byName.size, adding);
    },
    [entitlements],
  );

  const dirtyNames = useMemo(
    () =>
      new Set([
        ...[...dirtyLines].map((key) => key.slice(key.indexOf('\u0000') + 1)),
        ...renames.keys(),
      ]),
    [dirtyLines, renames],
  );
  const rows = useMemo(
    () => sortStackedRows(stackedRows(columns, query, dirtyNames), columns, sortKey, sortDirection),
    [columns, query, dirtyNames, sortKey, sortDirection],
  );
  const totalKeys = distinctKeyCount(columns);

  const markDirty = useCallback((slug: string, name: string, dirty: boolean) => {
    setDirtyLines((current) => {
      const key = lineKey(slug, name);
      if (current.has(key) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // ── Sorting and selection, as the single table has them ──

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDirection((current) => (current === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDirection(key === 'name' ? 'asc' : 'desc');
  }

  // Selection is by name and intersected with what is on screen, so a row
  // filtered out or deleted cannot stay silently selected into a bulk act.
  const selectedVisible = rows.filter((name) => selected.has(name));
  const allVisibleSelected = rows.length > 0 && selectedVisible.length === rows.length;
  const someVisibleSelected = selectedVisible.length > 0 && !allVisibleSelected;

  function toggleOne(name: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  const bulkChosen = useMemo(
    () => new Set(columns.map((column) => column.slug).filter((slug) => !bulkLeftOut.has(slug))),
    [columns, bulkLeftOut],
  );
  const bulkPlan = bulkDeletePlan(columns, selectedVisible, bulkChosen);

  function chooseForBulk(slug: string, chosen: boolean) {
    setBulkLeftOut((current) => {
      const next = new Set(current);
      if (chosen) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }

  // ── Reveal all, and Reveal on hover: one audited pull per environment ──

  /** Whether "Reveal all" is on, for the end of "Reveal on hover", which runs outside a render. */
  const revealedAllNow = useRef(revealedAll);
  useEffect(() => {
    revealedAllNow.current = revealedAll;
  });

  /**
   * When the decryption held now was asked for, or `null` while none is. One
   * clock for both controls, started by whichever asked first and never
   * restarted by the other, by a line coming up, or by a write: the snapshot
   * lives at most `REVEAL_DURATION_MS` from its pull, however the pointer
   * moves. See `msUntilMasked`.
   */
  const snapshotSince = useRef<number | null>(null);
  function startSnapshotClock() {
    snapshotSince.current ??= Date.now();
  }

  /**
   * Masks everything, and forgets it. A snapshot kept after the window closed
   * was the one a copy or an edit could still be seeded from, long after a
   * teammate rotated the value; the next reveal is a fresh audited pull.
   */
  const maskAll = useCallback(() => {
    setRevealedAll(false);
    setHoverMode(false);
    setHovered(new Set());
    forgetValues();
    snapshotSince.current = null;
  }, [forgetValues]);

  /**
   * Ends "Reveal on hover": its lines mask, and its snapshot is forgotten
   * unless "Reveal all" is still showing it.
   */
  const endHover = useCallback(() => {
    setHoverMode(false);
    setHovered(new Set());
    if (revealedAllNow.current) return;
    forgetValues();
    snapshotSince.current = null;
  }, [forgetValues]);

  // The window: everything masks, and the snapshot is forgotten, when the
  // decryption is `REVEAL_DURATION_MS` old, counted from the moment either
  // control asked for it.
  useEffect(() => {
    if (!revealedAll && !hoverMode) return;
    const maskAt = setTimeout(
      maskAll,
      msUntilMasked(snapshotSince.current, Date.now(), REVEAL_DURATION_MS),
    );
    return () => clearTimeout(maskAt);
  }, [revealedAll, hoverMode, maskAll]);

  // A hidden tab masks and forgets everything, whichever control showed it:
  // starting a screen share must not leave values rendered in a background
  // tab that gets restored later.
  useEffect(() => {
    if (!revealedAll && !hoverMode) return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') maskAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [revealedAll, hoverMode, maskAll]);

  /** Whether "Reveal on hover" can show anything: on, with a snapshot to show from. */
  const hoverArmed = hoverMode && columns.some((column) => column.values !== null);
  const hoverLoading = hoverMode && !revealedAll && data.loadingValues;
  const anythingShown = revealedAll || (hoverArmed && hovered.size > 0);

  function toggleRevealAll() {
    // "Hide all" masks both kinds, as the single table's does.
    if (anythingShown) {
      maskAll();
      return;
    }
    startSnapshotClock();
    setRevealedAll(true);
    loadValues();
  }

  function toggleHover() {
    if (hoverArmed || hoverLoading) {
      endHover();
      return;
    }
    startSnapshotClock();
    setHovered(new Set());
    setHoverMode(true);
    // The same pulls "Reveal all" makes, showing nothing: the pointer decides
    // what is visible from here on, and asks for nothing more.
    loadValues();
  }

  function shownValue(column: EnvironmentColumn, name: string): string | undefined {
    return shownOnHover({
      plaintext: column.values?.[name],
      revealedAll,
      armed: hoverArmed,
      hovered: hovered.has(lineKey(column.slug, name)),
    });
  }

  // ── New keys: the single table's new rows, a box per environment ──

  /** Where a new row's first box writes: the first environment shown that can take a new key. */
  const draftCandidate =
    columns.find((column) => createBlock(column, permissions, planLockFor(column)) === null) ??
    null;
  /**
   * The environment the new rows' first box writes to, held from the first new
   * row until the last is saved or discarded, so a value typed under one
   * environment's name is never written to another because the first one
   * locked in the meantime.
   */
  const [homeSlug, setHomeSlug] = useState<string | null>(null);
  const home = homeSlug === null ? draftCandidate : (bySlug.get(homeSlug) ?? null);
  const staged = useStagedChanges(home?.io ?? null);
  if (homeSlug !== null && staged.drafts.length === 0 && !staged.saving) setHomeSlug(null);

  /**
   * New rows discarded because the environment of their first box was taken
   * off the page and no environment left on it could take a new key: its
   * name and how many rows held work, said above the table until dismissed.
   */
  const [discardedDrafts, setDiscardedDrafts] = useState<{ from: string; count: number } | null>(
    null,
  );

  // The first box's environment taken off the page with new rows still in it.
  // Left alone, every row would vanish (there is no box to draw them under)
  // while the save bar still counted them and saved nothing. So the rows move
  // to the first environment on screen that can take a new key, each first
  // box taking what was typed for that environment, and what was typed for
  // the one that left is kept as the value of an environment no longer on
  // screen, which a save reports and keeps (`rehomedDraft`). Where no
  // environment on screen can take one, the rows are discarded, and that is
  // said. Not while a save is running: it holds the rows it is writing, and
  // the move happens once it lands. Adjusted during render, as the reset
  // above is, so the rows are never painted without a home.
  if (homeSlug !== null && !bySlug.has(homeSlug) && staged.drafts.length > 0 && !staged.saving) {
    if (draftCandidate !== null) {
      staged.rehomeDrafts(homeSlug, draftCandidate.slug);
      setHomeSlug(draftCandidate.slug);
    } else {
      if (staged.pendingCount > 0) {
        setDiscardedDrafts({ from: nameOf(homeSlug), count: staged.pendingCount });
      }
      staged.discardAll();
      setHomeSlug(null);
    }
  }

  function addDraft(placement: DraftPlacement) {
    if (home === null || !permissions.create) return;
    if (homeSlug === null) setHomeSlug(home.slug);
    setDiscardedDrafts(null);
    staged.addDraft(undefined, placement);
  }

  /** Every other environment on screen, as a new row's further boxes see it. */
  const otherEnvironments =
    home === null
      ? []
      : columns
          .filter((column) => column.slug !== home.slug)
          .map((column) => {
            const blocked = createBlock(column, permissions, planLockFor(column));
            return {
              slug: column.slug,
              name: column.name,
              isProduction: column.isProduction,
              writable: blocked === null,
              blocked,
            };
          });

  /** The environments the new rows would write to: those with a value typed. */
  function draftWriteTargets(): EnvironmentColumn[] {
    const slugs = new Set<string>();
    for (const draft of staged.drafts) {
      if (isBlankDraft(draft)) continue;
      if (draft.value.length > 0 && home !== null) slugs.add(home.slug);
      for (const target of draftTargets(draft)) slugs.add(target.slug);
    }
    return columns.filter((column) => slugs.has(column.slug));
  }

  function saveDrafts() {
    if (staged.pendingCount === 0 || staged.saving || home === null) return;
    // Production, and any server-encrypted environment, are named before
    // anything is written; see `createDisclosure`.
    if (createDisclosure(draftWriteTargets()).confirm) {
      setConfirmingSave(true);
      return;
    }
    void writeDrafts();
  }

  async function writeDrafts() {
    if (home === null) return;
    const targets = draftWriteTargets();
    // Resolved at the moment Save is pressed: an environment taken off the
    // page since a value was typed for it is not written to.
    const extras: SaveTarget[] = columns
      .filter((column) => column.slug !== home.slug)
      .map((column) => ({
        slug: column.slug,
        name: column.name,
        io: column.io,
        byName: column.byName,
        isProduction: column.isProduction,
      }));
    const outcome = await staged.save(home.byName, extras, {
      policy,
      isProduction: home.isProduction,
    });
    if (outcome.wrote) onWrote(targets.map((column) => column.slug));
    toast(saveSummary(outcome));
  }

  const draftTargetsNow = draftWriteTargets();
  const saveLock =
    home === null || entitlements === null
      ? null
      : limitBlock(
          entitlements,
          'secretsPerEnvironment',
          home.byName.size,
          staged.drafts.filter((draft) => draft.value.length > 0).length,
        );
  /**
   * What "Add secret" is locked by: the plan's ceiling where it is reached in
   * every environment shown, or nothing.
   */
  const addLock =
    draftCandidate === null
      ? (columns.map((column) => planLockFor(column)).find((lock) => lock !== null) ?? null)
      : planLockFor(draftCandidate, staged.drafts.length + 1);

  // ── Acts from a line, or a row ──

  async function deleteFromLine(slug: string, name: string) {
    await api.delete(apiPath.secret(orgId, projectId, slug, name));
    forgetRenamesOfDeleted([{ slug, names: [name] }], [name]);
    onWrote([slug]);
    toast({ variant: 'success', title: `Deleted ${name} from ${nameOf(slug)}` });
  }

  /**
   * Drops the new names typed for keys a delete has just taken off the page
   * entirely: nothing is left to rename, and a typed name kept for a key that
   * is gone would hold its row on screen, and the unsaved-changes guard
   * armed, with no way to confirm it. A key still held somewhere keeps what
   * was typed for it. See `namesNoLongerHeld`.
   */
  function forgetRenamesOfDeleted(
    deleted: readonly { slug: string; names: readonly string[] }[],
    names: readonly string[],
  ) {
    const gone = namesNoLongerHeld(columns, names, deleted);
    if (gone.length > 0) setRenames((current) => withoutRenames(current, gone));
  }

  async function copyValue(
    fromSlug: string,
    secret: SecretSummary,
    to: EnvironmentTarget,
    confirmCrossesProtection: boolean,
  ) {
    const from = bySlug.get(fromSlug);
    const target = bySlug.get(to.slug);
    if (from === undefined) throw refusal(`${nameOf(fromSlug)} is no longer on screen.`);
    if (target === undefined) throw refusal(`${to.name} is no longer on screen.`);
    // A fresh audited reveal of the source, then the target's own
    // encrypt-and-write path, exactly as a value typed there would take.
    // See `copyValueBetween`.
    await copyValueBetween({ from, to: target, secret, policy, confirmCrossesProtection });
    if (isServerReadable(target.io)) acknowledgeServerWrite(disclosureKey(target.slug));
    onWrote([target.slug]);
    toast(summarizeAcross(COPIED, secret.name, [{ slug: to.slug, name: to.name, ok: true }]));
  }

  /** A new name typed into a key's field: held, or dropped when it is the name again. */
  function typeName(name: string, next: string) {
    setRenames((current) => {
      if ((current.get(name) ?? name) === next) return current;
      const updated = new Map(current);
      if (next === name) updated.delete(name);
      else updated.set(name, next);
      return updated;
    });
  }

  /**
   * What every environment holding `from` says about renaming it to `to`,
   * a locked one included, and one that could not be read but whose kept
   * listing holds the key: a problem in any of them refuses the whole rename,
   * as a create is refused, rather than renaming the rest and reporting green.
   * The rule the confirmation goes by, and the key's field as it is typed.
   */
  function renameCheck(from: string, to: string) {
    const { holders, unread } = rowActTargets(columns, from);
    const stale = unreadHolders(unread, from);
    return {
      holders,
      /** Holders and unread holders, in the order the field names their problems. */
      everyHolder: [...holders, ...stale],
      problems: renameProblems({
        from,
        to,
        columns: [
          ...holders.map((column) => ({
            ...column,
            blocked:
              column.io === null
                ? column.lock === null
                  ? `${column.name} is locked.`
                  : lockReason(column.lock, column.name)
                : null,
          })),
          ...stale.map((column) => ({ ...column, blocked: UNREAD_RENAME_BLOCK })),
        ],
        policy,
      }),
    };
  }

  /** Where a stored value may be copied. See `copyTargets`. */
  function copyTargetsFor(column: EnvironmentColumn, name: string): EnvironmentTarget[] {
    return copyTargets(column, name, columns, permissions, planLockFor).map((other) => ({
      slug: other.slug,
      name: other.name,
      isProduction: other.isProduction,
    }));
  }

  /** Names an environment of this project for the server-side encryption disclosure. */
  function disclosureKey(slug: string): string {
    return `${orgId}/${projectId}/${slug}`;
  }

  /**
   * The type a key created in another environment starts as: the one the
   * environments that hold it declare, the first of them in the project's
   * order, so `PORT` stays an integer wherever it is added.
   */
  function heldType(name: string): SecretValueType | undefined {
    for (const column of columns) {
      const secret = column.byName.get(name);
      if (secret !== undefined) return toSecretValueType(secret.valueType);
    }
    return undefined;
  }

  // ── Keyboard: the single table's four keys ──

  useGlobalShortcut('shift:KeyR', () => {
    if (totalKeys > 0) toggleRevealAll();
  });
  useGlobalShortcut('shift:KeyH', () => {
    if (totalKeys > 0) toggleHover();
  });
  useGlobalShortcut('shift:KeyN', () => {
    if (staged.saving || addLock !== null) return;
    addDraft('start');
  });
  useGlobalShortcut('mod:KeyK', () => {
    filterRef.current?.select();
  });

  const unsaved = dirtyLines.size + renames.size + staged.pendingCount;
  const anyReady = columns.some((column) => column.status === 'ready');
  const allLoading = columns.every((column) => column.status === 'loading');
  const truncated = columns.filter((column) => column.truncated);
  const hasRows = rows.length > 0 || staged.drafts.length > 0;
  const startDrafts = staged.drafts.filter((draft) => draft.placement === 'start');
  const endDrafts = staged.drafts.filter((draft) => draft.placement !== 'start');

  const draftRow = (draft: (typeof staged.drafts)[number]) =>
    home === null ? null : (
      <DraftRow
        key={draft.id}
        draft={draft}
        drafts={staged.drafts}
        existingNames={new Set(home.byName.keys())}
        isProduction={home.isProduction}
        disabled={staged.saving}
        environment={{ name: home.name, isProduction: home.isProduction }}
        otherEnvironments={otherEnvironments}
        onPatch={(patch) => staged.patchDraft(draft.id, patch)}
        onPatchValueIn={(slug, value) => staged.setDraftValueIn(draft.id, slug, value)}
        onExpand={(seeds) => staged.expandDraft(draft.id, seeds)}
        onRemove={() => staged.removeDraft(draft.id)}
        onAddNext={() => {
          if (addLock === null) addDraft(draft.placement);
        }}
        onCommit={saveDrafts}
      />
    );

  return (
    <div className="flex flex-col gap-4">
      <Toolbar
        query={query}
        onQueryChange={setQuery}
        filterRef={filterRef}
        onAddDraft={() => addDraft('start')}
        addLock={addLock}
        disabled={staged.saving || draftCandidate === null}
        canAdd={permissions.create}
        revealLoading={data.loadingValues && revealedAll}
        onRevealAll={toggleRevealAll}
        onHideAll={maskAll}
        anythingShown={anythingShown}
        hoverReveal={hoverArmed}
        hoverLoading={hoverLoading}
        onToggleHoverReveal={toggleHover}
        hasSecrets={totalKeys > 0}
      />

      {/* The visible count, and the same fact announced politely: one number
          for the table, as the single one has, never a count per environment.
          Nothing while every listing is still being read, rather than a "0"
          that is not yet true. */}
      <p role="status" aria-live="polite" className="text-fg-subtle text-sm">
        {allLoading
          ? ''
          : query.trim().length === 0
            ? pluralize(totalKeys, 'secret')
            : `${rows.length} of ${pluralize(totalKeys, 'secret')} match “${query.trim()}”`}
      </p>

      {selectedVisible.length > 0 ? (
        <div className="border-line bg-canvas-inset flex flex-wrap items-center gap-3 rounded-lg border px-3.5 py-2.5">
          <span className="text-fg text-sm font-medium">
            {pluralize(selectedVisible.length, 'secret')} selected
          </span>
          <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
          <span className="flex-1" />
          {permissions.delete ? (
            <>
              {/* Which environments the delete reaches, each one a checkbox,
                  named before the button that acts on them. */}
              <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <legend className="sr-only">Environments the delete reaches</legend>
                <span aria-hidden="true" className="text-fg-subtle text-sm">
                  In
                </span>
                {columns.map((column) => {
                  const id = `bulk-${column.slug}`;
                  // An environment that could not be read is not reached by
                  // the delete, so its box is drawn as what it is: empty and
                  // closed, with the reason, rather than ticked and silently
                  // skipped. The confirmation names it as not deleted from.
                  const readable = column.status === 'ready';
                  return (
                    <span
                      key={column.slug}
                      className="flex items-center gap-1.5"
                      title={readable ? undefined : `${column.name} could not be read here`}
                    >
                      <Checkbox
                        id={id}
                        checked={readable && bulkChosen.has(column.slug)}
                        onCheckedChange={(checked) => chooseForBulk(column.slug, checked === true)}
                        disabled={!readable}
                      />
                      <Label
                        htmlFor={id}
                        className={
                          column.isProduction
                            ? 'text-production-text text-sm font-medium'
                            : 'text-fg text-sm font-normal'
                        }
                      >
                        {column.name}
                        {column.isProduction ? <span className="sr-only">, production</span> : null}
                        {readable ? null : <span className="sr-only">, could not be read</span>}
                      </Label>
                    </span>
                  );
                })}
              </fieldset>
              <Button
                variant="danger"
                size="sm"
                disabled={bulkPlan.targets.length === 0}
                onClick={() => setBulkDeleting(true)}
              >
                {`Delete from ${pluralize(bulkPlan.targets.length, 'environment')}`}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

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

      {discardedDrafts !== null ? (
        <Alert tone="warning" title={`${pluralize(discardedDrafts.count, 'new secret')} discarded`}>
          <p>
            {`${discardedDrafts.from} was taken off the page while ${
              discardedDrafts.count === 1 ? 'a new secret was' : 'new secrets were'
            } being added to it, and no environment still shown can take a new key, so ${
              discardedDrafts.count === 1 ? 'it was' : 'they were'
            } not kept. Nothing was written.`}
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => setDiscardedDrafts(null)}
          >
            Dismiss
          </Button>
        </Alert>
      ) : null}

      {allLoading && !hasRows ? (
        <SecretTableSkeleton />
      ) : anyReady && totalKeys === 0 && staged.drafts.length === 0 ? (
        <EmptyState
          icon={<KeyIcon />}
          title="No secrets in these environments yet"
          description="Add one here, with a value for each environment that should have it, or import a file into one of them from the Settings menu at the top of the page."
          action={
            permissions.create ? (
              <LockedAction lock={addLock}>
                <Button
                  variant="primary"
                  onClick={() => addDraft('start')}
                  disabled={draftCandidate === null}
                >
                  <PlusIcon className="size-4" />
                  Add a secret
                </Button>
              </LockedAction>
            ) : undefined
          }
        />
      ) : !hasRows && totalKeys > 0 ? (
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
        <TableContainer aria-label="Secrets in the environments shown">
          {/* `table-fixed`, as the single table has it: revealing a long value
              never re-measures the columns. */}
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 pr-0">
                  <Checkbox
                    checked={
                      allVisibleSelected ? true : someVisibleSelected ? 'indeterminate' : false
                    }
                    onCheckedChange={(checked) =>
                      setSelected(checked === true ? new Set(rows) : new Set())
                    }
                    aria-label={
                      allVisibleSelected ? 'Deselect all secrets' : 'Select all secrets shown'
                    }
                    disabled={rows.length === 0}
                  />
                </TableHead>
                <KeyColumnHead
                  active={sortKey === 'name'}
                  direction={sortDirection}
                  onSort={() => toggleSort('name')}
                />
                <TableHead>
                  <span className="flex items-center gap-3">
                    Value
                    <SortButton
                      label="Recently updated"
                      active={sortKey === 'updatedAt'}
                      direction={sortDirection}
                      onSort={() => toggleSort('updatedAt')}
                      pressed={sortKey === 'updatedAt'}
                    />
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {startDrafts.map(draftRow)}

              {rows.map((name) => {
                const where = presence(columns, name);
                const holding = columns.filter(
                  (column) => column.status === 'ready' && column.byName.has(name),
                );
                const draftName = renames.get(name) ?? name;
                const check = draftName === name ? null : renameCheck(name, draftName);
                return (
                  <StackedRow
                    key={name}
                    name={name}
                    draftName={draftName}
                    renameProblem={
                      check === null ? null : inlineRenameProblem(check.problems, check.everyHolder)
                    }
                    selected={selected.has(name)}
                    holders={where.holders}
                    missing={where.missing}
                    renamable={permissions.update && holding.some((column) => column.io !== null)}
                    deletable={permissions.delete && holding.length > 0}
                    onSelectedChange={(checked) => toggleOne(name, checked)}
                    onDraftNameChange={(next) => typeName(name, next)}
                    // Enter in the key's field, or the row's menu: the
                    // confirmation, on the name typed there.
                    onRename={() => setRenamingRow({ name, to: draftName })}
                    onDelete={() => setDeletingRow(name)}
                  >
                    {columns.map((column) => {
                      const secret = column.byName.get(name) ?? null;
                      const inheritance =
                        secret === null
                          ? inheritanceFor(name, column.slug, allEnvironments, bySlug)
                          : null;
                      const createType = secret === null ? heldType(name) : undefined;
                      return (
                        <ComparedValue
                          key={column.slug}
                          column={column}
                          secretName={name}
                          secret={secret}
                          revealed={shownValue(column, name)}
                          missing={missingLabel(column, inheritance, nameOf)}
                          creatable={lineCreatable(column, permissions, planLockFor(column))}
                          canUpdate={permissions.update}
                          canDelete={permissions.delete}
                          hasOverride={column.overrides?.has(name) === true}
                          {...(createType === undefined ? {} : { createType })}
                          copyTargets={secret === null ? [] : copyTargetsFor(column, name)}
                          forgetToken={writes[column.slug] ?? 0}
                          disclosureKey={disclosureKey(column.slug)}
                          onCopyTo={(to) => {
                            if (secret !== null) setCopying({ fromSlug: column.slug, secret, to });
                          }}
                          onHistory={() => {
                            if (secret !== null) setHistory({ slug: column.slug, secret });
                          }}
                          onSaved={() => onWrote([column.slug])}
                          onDelete={() => setDeletingLine({ slug: column.slug, name })}
                          onDirtyChange={(dirty) => markDirty(column.slug, name, dirty)}
                          {...(hoverArmed
                            ? {
                                // Only the arrival is interesting, and nothing is
                                // fetched for it: the line shows its value out of
                                // the one pull that arming made.
                                onArrive: () =>
                                  setHovered((current) =>
                                    withHovered(current, lineKey(column.slug, name)),
                                  ),
                              }
                            : {})}
                        />
                      );
                    })}
                  </StackedRow>
                );
              })}

              {endDrafts.map(draftRow)}

              {permissions.create ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={3} className="py-1.5">
                    <LockedAction lock={addLock}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-fg-muted w-full justify-start"
                        disabled={staged.saving || draftCandidate === null}
                        onClick={() => addDraft('end')}
                      >
                        <PlusIcon className="size-4" />
                        Add a secret
                      </Button>
                    </LockedAction>
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <SaveBar
        count={staged.pendingCount}
        saving={staged.saving}
        lock={saveLock}
        isProduction={draftTargetsNow.some((column) => column.isProduction)}
        note="Each new key is written separately to each environment it has a value for, and recorded in that environment's audit log."
        onDiscard={staged.discardAll}
        onSave={saveDrafts}
      />

      <UnsavedChangesGuard
        when={unsaved > 0}
        writing={staged.saving}
        description={
          renames.size > 0
            ? `${pluralize(renames.size, 'new name')} you typed ${
                renames.size === 1 ? 'has' : 'have'
              } not been confirmed.`
            : dirtyLines.size > 0
              ? `${pluralize(dirtyLines.size, 'value or note', 'values or notes')} you typed ${
                  dirtyLines.size === 1 ? 'has' : 'have'
                } not been saved.`
              : `${pluralize(staged.pendingCount, 'new secret')} ${
                  staged.pendingCount === 1 ? 'has' : 'have'
                } not been saved.`
        }
      />

      {history !== null && bySlug.has(history.slug)
        ? (() => {
            const column = bySlug.get(history.slug)!;
            return (
              <VersionHistoryDialog
                orgId={orgId}
                projectId={projectId}
                envSlug={column.slug}
                isProduction={column.isProduction}
                secret={history.secret}
                io={column.io}
                onOpenChange={(open) => (open ? undefined : setHistory(null))}
                // A restore replaces that environment's current value, so its
                // snapshot describes a version that is no longer current.
                onRestored={() => onWrote([column.slug])}
              />
            );
          })()
        : null}

      {deletingLine !== null && bySlug.has(deletingLine.slug) ? (
        <DeleteFromOneDialog
          name={deletingLine.name}
          environment={bySlug.get(deletingLine.slug)!}
          onOpenChange={(open) => (open ? undefined : setDeletingLine(null))}
          onConfirm={() => deleteFromLine(deletingLine.slug, deletingLine.name)}
        />
      ) : null}

      {deletingRow !== null
        ? (() => {
            const { holders, uncertain, unread } = rowActTargets(columns, deletingRow);
            return (
              <AcrossDialog
                key={`delete:${deletingRow}`}
                mode="delete"
                name={deletingRow}
                holders={holders}
                uncertain={uncertain}
                unread={unread}
                problems={null}
                onOpenChange={(open) => (open ? undefined : setDeletingRow(null))}
                run={async () => {
                  const outcomes = await runAcross(holders, (column) =>
                    api.delete(apiPath.secret(orgId, projectId, column.slug, deletingRow)),
                  );
                  const done = outcomes.filter((outcome) => outcome.ok).map((o) => o.slug);
                  forgetRenamesOfDeleted(
                    done.map((slug) => ({ slug, names: [deletingRow] })),
                    [deletingRow],
                  );
                  if (done.length > 0) onWrote(done);
                  toast(
                    summarizeAcross(
                      DELETED,
                      deletingRow,
                      outcomes,
                      uncertain.map((column) => column.name),
                      unread.map((column) => column.name),
                    ),
                  );
                  return outcomes;
                }}
              />
            );
          })()
        : null}

      {renamingRow !== null
        ? (() => {
            const from = renamingRow.name;
            const { holders, uncertain, unread } = rowActTargets(columns, from);
            return (
              <AcrossDialog
                key={`rename:${from}`}
                mode="rename"
                name={from}
                initialTo={renamingRow.to}
                holders={holders}
                uncertain={uncertain}
                unread={unread}
                problems={(to) => renameCheck(from, to).problems}
                onOpenChange={(open) => (open ? undefined : setRenamingRow(null))}
                run={async (to) => {
                  const name = to.trim();
                  const outcomes = await renameInEach(holders, from, name);
                  const done = outcomes.filter((outcome) => outcome.ok).map((o) => o.slug);
                  // Fresh, not a plain reload: a snapshot is keyed by name,
                  // and the name it was filed under now belongs to nothing,
                  // or soon to another secret.
                  if (done.length > 0) onWrote(done);
                  // Renamed everywhere: the name typed into the field is the
                  // key's name now. Anything less keeps it, to try again.
                  if (allSucceeded(outcomes)) typeName(from, from);
                  toast(
                    summarizeAcross(
                      RENAMED,
                      from,
                      outcomes,
                      uncertain.map((column) => column.name),
                      unread.map((column) => column.name),
                    ),
                  );
                  return outcomes;
                }}
              />
            );
          })()
        : null}

      {bulkDeleting ? (
        <BulkDeleteAcrossDialog
          targets={bulkPlan.targets.map(({ column, names }) => ({
            slug: column.slug,
            name: column.name,
            isProduction: column.isProduction,
            names,
          }))}
          uncertain={bulkPlan.uncertain}
          unread={bulkPlan.unread}
          onOpenChange={setBulkDeleting}
          run={async () => {
            const targets = bulkPlan.targets.map(({ column, names }) => ({
              slug: column.slug,
              name: column.name,
              isProduction: column.isProduction,
              names,
            }));
            const outcomes = await deleteEachAcross(targets, (target, name) =>
              api.delete(apiPath.secret(orgId, projectId, target.slug, name)),
            );
            const done = outcomes
              .filter((outcome) => outcome.deleted.length > 0)
              .map((outcome) => outcome.slug);
            forgetRenamesOfDeleted(
              outcomes.map((outcome) => ({ slug: outcome.slug, names: outcome.deleted })),
              outcomes.flatMap((outcome) => outcome.deleted),
            );
            if (done.length > 0) onWrote(done);
            setSelected(new Set());
            toast(
              summarizeBulkDelete(
                outcomes,
                bulkPlan.uncertain.map((column) => column.name),
                bulkPlan.unread.map((column) => column.name),
              ),
            );
            return outcomes;
          }}
        />
      ) : null}

      {copying !== null
        ? (() => {
            const target = bySlug.get(copying.to.slug);
            const fromName = nameOf(copying.fromSlug);
            const serverTarget = target !== undefined && isServerReadable(target.io);
            const exists = target?.byName.has(copying.secret.name) === true;
            const where = serverTarget
              ? `saved in ${copying.to.name}, which uses server-side encryption`
              : `encrypted in this browser for ${copying.to.name}`;
            return (
              <WriteConfirmDialog
                open
                onOpenChange={(open) => (open ? undefined : setCopying(null))}
                title={`Copy ${copying.secret.name} to ${copying.to.name}?`}
                description={
                  exists
                    ? `The value is read from ${fromName} now, which the audit log records, then ${where} as a new version. ${copying.to.name}'s current value stays in its history.`
                    : `The value is read from ${fromName} now, which the audit log records, then ${where}, creating the key there.`
                }
                production={copying.to.isProduction}
                serverReadable={serverTarget ? [copying.to.name] : []}
                confirmLabel={`Copy to ${copying.to.name}`}
                onConfirm={async () => {
                  try {
                    await copyValue(
                      copying.fromSlug,
                      copying.secret,
                      copying.to,
                      copying.confirmCrossing === true,
                    );
                  } catch (cause) {
                    // The server's warning about linking production: shown in
                    // the dialog, and the next press confirms the link.
                    const crossing =
                      copying.confirmCrossing === true
                        ? null
                        : crossingMessage(cause, TRY_AGAIN_CROSSING_HINT);
                    if (crossing === null) throw cause;
                    setCopying({ ...copying, confirmCrossing: true });
                    throw refusal(crossing);
                  }
                }}
              />
            );
          })()
        : null}

      {confirmingSave
        ? (() => {
            const targets = draftWriteTargets();
            const disclosure = createDisclosure(targets);
            return (
              <WriteConfirmDialog
                open
                onOpenChange={(open) => (open ? undefined : setConfirmingSave(false))}
                title={`Save new secrets to ${listOf(targets.map((column) => column.name))}?`}
                description={`Each environment is written separately and immediately, and each is recorded in its audit log.${
                  disclosure.production.length > 0
                    ? ` Production is one of them: ${listOf(disclosure.production)}.`
                    : ''
                }`}
                production={disclosure.production.length > 0}
                serverReadable={disclosure.serverReadable}
                confirmLabel="Save"
                onConfirm={() => {
                  for (const column of targets) {
                    if (isServerReadable(column.io)) {
                      acknowledgeServerWrite(disclosureKey(column.slug));
                    }
                  }
                  setConfirmingSave(false);
                  void writeDrafts();
                }}
              />
            );
          })()
        : null}

      {/* A column that could not be read keeps its last listing; a retry is
          offered once, here, rather than on every line. */}
      {columns.some((column) => column.status === 'failed') ? (
        <Alert tone="danger" title="Some environments could not be read">
          <p>
            {listOf(
              columns.filter((column) => column.status === 'failed').map((column) => column.name),
            )}{' '}
            could not be read. What was read before is still shown.
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() =>
              reload(
                columns.filter((column) => column.status === 'failed').map((column) => column.slug),
              )
            }
          >
            Try again
          </Button>
        </Alert>
      ) : null}
    </div>
  );
}

/** "Development", "Development and Staging", "Development, Staging and QA". */
function listOf(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
