'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { toSecretValueType } from '@xecret/core/validation';
import { api, errorMessage, isApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { pluralize } from '@/lib/format';
import { apiPath } from '@/app/(dashboard)/_lib/paths';
import {
  infiniteScrollSupported,
  useInfiniteScroll,
} from '@/app/(dashboard)/_lib/use-infinite-scroll';
import { useGlobalShortcut } from '@/components/layout';
import {
  Alert,
  ariaKeyShortcuts,
  Badge,
  Button,
  Checkbox,
  ChevronUpDownIcon,
  ConfirmDialog,
  DownloadIcon,
  EmptyState,
  EyeIcon,
  EyeOffIcon,
  Input,
  KeyIcon,
  PlusIcon,
  PointerIcon,
  SearchIcon,
  Shortcut,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  UnsavedChangesGuard,
  UploadIcon,
  useModKey,
  useToast,
} from '@/components/ui';
import type { SecretIo } from '@/components/envkeys';
import { useSecretPolicy } from '@/components/policies/secret-policy-context';
import { useControlPlaneLock, usePlanLimit } from '@/components/plans/plan-entitlements';
import { LockedAction } from '@/components/plans/plan-lock';
import type { PlanBlock } from '@/components/plans/plan-gate';
import type { EnvironmentTarget } from './environment-target';
import { shownOnHover, withHovered } from './hover-reveal';
import { usePlaintextCache } from './use-plaintext-cache';
import { REVEAL_DURATION_MS, useRevealAll } from './use-reveal-all';
import { DraftRow } from './draft-row';
import { SecretRow } from './secret-row';
import { useStagedChanges } from './staged-changes';
import type { SaveOutcome } from './staged-changes';
import { VersionHistoryDialog } from './version-history-dialog';
import type { SecretSummary } from './types';
import type { WrittenNote } from './use-opened-notes';

export interface SecretTableProps {
  orgId: string;
  projectId: string;
  envSlug: string;
  isProduction: boolean;
  /**
   * How this environment's values are read and written.
   *
   * `null` for an `e2ee` environment whose key this browser has not opened. The
   * table still renders — names are plaintext in both modes and the listing is
   * exactly as useful — but nothing can be revealed or saved, and the screen
   * above is already saying why. Passing `null` rather than hiding the table is
   * deliberate: a person waiting for a key share should still be able to see
   * what they are waiting for.
   */
  io: SecretIo | null;
  /**
   * Every environment in this project — read for `isProduction`, which decides
   * which writes are confirmed, and to name the one on screen.
   */
  environments: readonly EnvironmentTarget[];
  secrets: readonly SecretSummary[];
  /**
   * Bumped by every write to this environment that happens outside this
   * component — an import, today.
   *
   * The table holds a decrypted snapshot of the environment behind "Reveal all",
   * and a write it cannot see makes that snapshot a set of superseded
   * credentials: displayed, copied to the clipboard, and seeded into the next
   * edit, which then writes them back over what the import just landed. The
   * dialogs that do those writes are owned by the screen above, so this is how
   * they say so.
   */
  externalWrites: number;
  /** Present when the environment holds more than one page. */
  onLoadMore: (() => void) | null;
  loadingMore: boolean;
  /**
   * Why the last attempt at the next page failed, or `null`.
   *
   * Set, the table stops asking for more on scroll and offers a Retry at the
   * end of the rows instead. Without it the sentinel sat in the viewport, was
   * re-observed on every `loadingMore` transition, and each fresh observer
   * fired immediately — so one 429 became a page request per frame.
   */
  loadMoreError: unknown;
  onChanged: () => void;
  /**
   * The sealed notes a save wrote, handed back to whoever opens the listing's
   * notes so the rows show them at once — `useOpenedNotes`'s `remember`.
   */
  onNotesWritten?: ((notes: readonly WrittenNote[]) => void) | undefined;
  /** Opens the import and export dialogs, which the environment screen owns. */
  onImport?: (() => void) | undefined;
  onExport?: (() => void) | undefined;
}

type SortKey = 'name' | 'updatedAt';
type SortDirection = 'asc' | 'desc';

/**
 * The environment's secrets. The main screen of the product.
 *
 * ── An editor, not a viewer with dialogs bolted on ──
 * Adding six keys to a new environment is one task. Doing it through a modal
 * per key makes it six, and the modal is in the way of the only thing that
 * helps — seeing the other five while you type the sixth. So new rows are
 * composed in the table, existing values are rewritten in the table, and one
 * save button commits the lot. `staged-changes.ts` holds that work; this
 * component is the surface it is edited through.
 *
 * Dialogs survive where the task genuinely is modal and rare: version history,
 * import and export of whole documents, and deletion — which is the one action
 * here that cannot be undone by discarding.
 *
 * ── Keyboard and screen reader ──
 * A real `<table>`, so a screen reader announces row and column context as the
 * user moves ("row 4 of 60, Name, DATABASE_URL"). Sortable columns are buttons
 * inside their `<th>` and the `<th>` carries `aria-sort`, which is the only part
 * a screen reader reads — the arrow glyph is decorative. Every per-row control
 * names its row ("Reveal the value of DATABASE_URL"), because "Reveal" repeated
 * sixty times is unusable. Filtering announces its result count through a polite
 * live region rather than silently changing the number of rows under the cursor,
 * and so does the count of unsaved changes.
 */
export function SecretTable({
  orgId,
  projectId,
  envSlug,
  isProduction,
  io,
  environments,
  externalWrites,
  secrets,
  onLoadMore,
  loadingMore,
  loadMoreError,
  onChanged,
  onNotesWritten,
  onImport,
  onExport,
}: SecretTableProps) {
  const { toast } = useToast();

  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  // Pages in the rest of the table as the reader scrolls. Declared here, beside
  // the other table-wide machinery, because the sentinel it returns goes on the
  // element below the table body.
  const loadMoreSentinel = useInfiniteScroll<HTMLDivElement>({
    onLoadMore: () => onLoadMore?.(),
    hasMore: onLoadMore !== null,
    loading: loadingMore,
    // Asking again is the reader's decision once a page has failed; see the
    // Retry at the sentinel below.
    blocked: loadMoreError !== null,
  });
  const scrollLoads = infiniteScrollSupported();

  const revealAll = useRevealAll(orgId, projectId, envSlug, io);
  /**
   * The per-row decryptions, held above the rows so they survive a row
   * unmounting — which is what a filter keystroke does to fifty of them.
   */
  const plaintexts = usePlaintextCache(`${orgId}/${projectId}/${envSlug}`);
  const [hoverReveal, setHoverReveal] = useState(false);
  /**
   * The rows hover mode has shown so far.
   *
   * A set that only grows, so a value stays on screen once the pointer has
   * brought it up. Hiding it again the moment the pointer moved on made the mode
   * useless for the thing it exists for — reading one value while typing it
   * somewhere else — and turned a table into something that had to be re-hovered
   * to be re-read. Turning the mode off empties it.
   */
  const [hoverRevealed, setHoverRevealed] = useState<ReadonlySet<string>>(new Set());
  /** Bumped by `forgetDecrypted`; see the prop of the same name on `ValueField`. */
  const [forgetToken, setForgetToken] = useState(0);

  const [history, setHistory] = useState<SecretSummary | null>(null);
  const [deleting, setDeleting] = useState<SecretSummary | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  const staged = useStagedChanges(io);
  const secretPolicy = useSecretPolicy();

  /**
   * The plan's ceiling on secrets in an environment, asked before anything is
   * typed rather than after Save. Each draft row is one more key here, so
   * adding one is locked once the keys held and the drafts staged reach the
   * ceiling, and Save is locked when the drafts would carry it past (a paste
   * that expanded into more rows than fit). The count is this listing's: once
   * every page is in it is exact, and before then it is the least the
   * environment holds, so a lock drawn from it is never wrong, only sometimes
   * late, and the server's refusal is reported on the rows it stopped.
   *
   * Import is locked only while the organisation's control plane is closed:
   * an import can overwrite as well as add, and its preview, which is the
   * server's dry run, is what says whether its additions fit.
   */
  const addLock = usePlanLimit('secretsPerEnvironment', secrets.length + staged.drafts.length);
  const saveLock = usePlanLimit('secretsPerEnvironment', secrets.length, staged.drafts.length);
  const importLock = useControlPlaneLock();

  // Compared during render rather than in an effect: an effect runs after paint,
  // so the superseded value would be on screen for a frame — and could be
  // clicked into an editor in that frame.
  const [renderedWrites, setRenderedWrites] = useState(externalWrites);
  if (renderedWrites !== externalWrites) {
    setRenderedWrites(externalWrites);
    forgetDecrypted();
  }

  /**
   * Drops every decrypted value the page is holding — the whole-environment
   * snapshot behind "Reveal all" and the per-row cache alike.
   *
   * The two are one fact and are forgotten together: a write that left either
   * behind would leave the table showing a credential that has just been
   * replaced, put it on the clipboard, and seed it into the next edit — which
   * would write it back over what was saved. A function declaration rather than
   * a `const`, because the render-phase call above runs before this line.
   */
  function forgetDecrypted() {
    revealAll.forget();
    // The other place this screen holds plaintext for the environment that has
    // just been written behind its back. An import that overwrites a key whose
    // editor is open leaves that editor displaying the pre-import value as
    // though it were the stored one — and amending a character of it and saving
    // would write it back, silently reverting the import. Nothing here takes
    // what the user typed; only the seed it was typed over.
    staged.forgetSeeds();
    plaintexts.forget();
    // The hover set is a set of *names into* the snapshot above. Left behind, it
    // survives the write that just invalidated it, and the next time hover mode
    // is armed those same rows un-mask on their own without the pointer going
    // anywhere near them.
    setHoverRevealed(new Set());
    // Each row holds its own reveal as well, and only a refreshed listing
    // invalidates that one. This says so now.
    setForgetToken((token) => token + 1);
  }

  const currentEnvironment = environments.find((entry) => entry.slug === envSlug);

  // Hiding the tab masks the rows hover mode has stuck open, exactly as it
  // masks everything else on screen. `useRevealAll` cannot do this one: in hover
  // mode its values arrive through `load()`, which never sets `shown`, so its
  // own visibility listener is not even registered. Starting a screen share must
  // not leave three plaintexts rendered because the pointer once passed over
  // them.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') setHoverRevealed(new Set());
    };

    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // And the window masks them, on the same clock as everything else.
  //
  // Keyed on the reveal set, not on `revealAll.values`. The window no longer
  // drops the decryption — it masks — so `values` keeps its identity across the
  // end of a window, and an effect watching it would arm exactly one timer per
  // decryption. Every row the pointer crossed after that timer fired would then
  // stay in plaintext for the rest of the session, which is the thing this
  // timer exists to prevent.
  //
  // One clock for the set rather than one per row: revealing a further row
  // restarts it, so the last arrival is always the one counted from. Re-crossing
  // a row already in the set does not — the setter returns `current` unchanged —
  // so a pointer resting on one value cannot hold it open.
  useEffect(() => {
    if (hoverRevealed.size === 0) return;

    const maskAt = setTimeout(() => setHoverRevealed(new Set()), REVEAL_DURATION_MS);
    return () => clearTimeout(maskAt);
  }, [hoverRevealed]);

  const existingNames = useMemo(() => new Set(secrets.map((secret) => secret.name)), [secrets]);

  /**
   * The listing keyed by name, for the save path.
   *
   * One map rather than the two lookup tables this used to build. A save needs
   * the declared type (for the shape check), and in `e2ee` mode it also needs
   * the row's id and current version, because both are bound into the AAD of the
   * ciphertext it is about to produce. Parallel maps would be four facts that
   * can disagree about which row they describe.
   */
  const storedByName = useMemo(
    () => new Map(secrets.map((secret) => [secret.name, secret])),
    [secrets],
  );

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered =
      needle.length === 0
        ? [...secrets]
        : secrets.filter((secret) => secret.name.toLowerCase().includes(needle));

    // By code unit rather than `localeCompare`: secret names are ASCII
    // identifiers, and a locale-aware collation would order `API_KEY` and
    // `api_key` differently depending on the reader's browser.
    filtered.sort((a, b) => {
      const order =
        sortKey === 'name'
          ? a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0
          : a.updatedAt < b.updatedAt
            ? -1
            : a.updatedAt > b.updatedAt
              ? 1
              : 0;
      return sortDirection === 'asc' ? order : -order;
    });

    return filtered;
  }, [secrets, query, sortKey, sortDirection]);

  // Selection is tracked by name and intersected with what is on screen, so a
  // row that is filtered out or deleted cannot stay silently selected and be
  // included in the next bulk action.
  const selectedVisible = useMemo(
    () => visible.filter((secret) => selected.has(secret.name)),
    [visible, selected],
  );

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDirection((current) => (current === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    // Names read best A→Z; timestamps read best newest first. Choosing the
    // useful direction on the first click saves everybody a second one.
    setSortDirection(key === 'name' ? 'asc' : 'desc');
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? new Set(visible.map((secret) => secret.name)) : new Set());
  }

  /**
   * Whether hover mode can actually show anything.
   *
   * Derived rather than stored, so a failed decryption and a change of
   * environment put the toggle out on their own — a button that stays lit while
   * doing nothing is the worse of the two failures. The window ending no longer
   * does: it masks rather than forgets, so the decryption is still there and
   * hover mode stays armed against it. What the window ends is what is *on
   * screen*, which the timer above clears.
   * stays lit while doing nothing is the worse of the two failures. Re-arming it
   * is one click and is the user's decision to make: renewing the decryption
   * every three minutes on its own would hold an environment in memory for as
   * long as the tab stayed open, which is the thing the window exists to stop.
   */
  const hoverArmed = hoverReveal && revealAll.values !== null;

  /**
   * Hover mode runs on the same single decryption "Reveal all" uses, which is
   * why turning it on loads without showing anything: the alternative — each row
   * fetching itself as the pointer crosses it — would decrypt an environment one
   * credential at a time and write an audit record per mouse movement.
   */
  /**
   * Masks everything, including the rows hover mode has stuck open.
   *
   * "Hide all" used to leave those on screen — and their own eye buttons are
   * disabled while a value is supplied from here, so there was no control left
   * that could mask them.
   */
  function hideAll() {
    revealAll.hide();
    setHoverRevealed(new Set());
  }

  /** Reveals every value in this environment: one pull, one `secret.read` record. */
  function revealEverything() {
    revealAll.reveal();
  }

  function toggleHoverReveal() {
    setHoverRevealed(new Set());
    if (hoverArmed) {
      setHoverReveal(false);
      return;
    }
    setHoverReveal(true);
    revealAll.load();
  }

  /**
   * The plaintext this row should show, if it should be showing one at all:
   * the reveal window and the hover set govern what is *visible*, on one clock.
   */
  function shownValue(name: string): string | undefined {
    return shownOnHover({
      plaintext: revealAll.values?.[name],
      revealedAll: revealAll.revealed,
      armed: hoverArmed,
      hovered: hoverRevealed.has(name),
    });
  }

  function toggleOne(name: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  async function deleteOne(name: string) {
    await api.delete(apiPath.secret(orgId, projectId, envSlug, name));
    setSelected(new Set());
    // The snapshot "Reveal all" is holding describes an environment that no
    // longer exists. See `RevealAll.forget` for what a stale one does.
    forgetDecrypted();
    // A staged rewrite of a secret that no longer exists would fail on the next
    // save with a 404 nobody could explain.
    staged.closeEdit(name);
    toast({ variant: 'success', title: `Deleted ${name}` });
    onChanged();
  }

  async function deleteSelected() {
    const names = selectedVisible.map((secret) => secret.name);
    const failed: string[] = [];

    // Sequential, not `Promise.all`. Each delete is a separate audited mutation
    // against the `RL_MUTATION` bucket, and firing forty at once would trip the
    // rate limit and leave a partial deletion nobody asked for. Slower, and the
    // outcome is always describable.
    for (const name of names) {
      try {
        await api.delete(apiPath.secret(orgId, projectId, envSlug, name));
        staged.closeEdit(name);
      } catch {
        // The individual failure is not surfaced: it is one of a batch, and the
        // summary below is what the user needs. Nothing about the thrown value
        // is logged — see the note in `lib/api.ts` about response bodies.
        failed.push(name);
      }
    }

    setSelected(new Set());
    forgetDecrypted();
    onChanged();

    if (failed.length === 0) {
      toast({ variant: 'success', title: `Deleted ${pluralize(names.length, 'secret')}` });
      return;
    }

    toast({
      variant: 'error',
      title: `${failed.length} of ${names.length} could not be deleted`,
      description: `Still present: ${failed.join(', ')}`,
    });
  }

  async function saveStaged() {
    if (staged.pendingCount === 0 || staged.saving) return;
    await writeStaged();
  }

  async function writeStaged() {
    setActionError(null);

    // The organisation's secret policy (P19 §8), as it stands at the moment
    // Save is pressed, with this environment's side of a production-scoped
    // rule.
    const outcome = await staged.save(storedByName, [], {
      policy: secretPolicy,
      isProduction,
    });
    // Before the re-read: the save has just dropped each row's staged note, and
    // without this the row would show the note it replaced until the listing
    // lands. See `useOpenedNotes`.
    onNotesWritten?.(outcome.notesWritten);
    // Always, even on a total failure: a partial batch has already changed the
    // environment, and leaving the table showing the old versions would make the
    // next save operate on stale version numbers.
    onChanged();
    // The decrypted snapshot goes with them, but only if something was actually
    // written — a row that kept showing the value it had before the save would
    // seed the *next* edit from it and write it back over what was just saved.
    // A batch that failed validation wrote nothing, and un-revealing the whole
    // environment over it would cost a fresh decryption for no reason.
    //
    // `wrote` rather than `created || updated`: a row writes its value and its
    // metadata as two requests, so a rename rejected after the value has landed
    // counts only as `failed` while having changed the environment all the same.
    if (outcome.wrote) forgetDecrypted();
    toast(saveSummary(outcome));
  }

  const startDrafts = staged.drafts.filter((draft) => draft.placement === 'start');
  const endDrafts = staged.drafts.filter((draft) => draft.placement !== 'start');

  const allVisibleSelected = visible.length > 0 && selectedVisible.length === visible.length;
  const someVisibleSelected = selectedVisible.length > 0 && !allVisibleSelected;
  const hasRows = visible.length > 0 || staged.drafts.length > 0;

  /**
   * The four things this table does, under the keyboard.
   *
   * Shift-chords rather than bare letters, and ⌘/Ctrl for the filter. This
   * screen is where people paste values, so a bare `R` that emptied a field
   * and revealed the environment instead would be indistinguishable from data
   * loss — `useGlobalShortcut` already stands down inside a text field, and
   * the modifier is the second lock. Each cap is printed on the control it
   * drives, in `Toolbar` below, so nothing here is advertised only in a
   * changelog.
   */
  const filterRef = useRef<HTMLInputElement>(null);
  const anythingShown = revealAll.revealed || hoverRevealed.size > 0;

  useGlobalShortcut('shift:KeyR', () => {
    if (secrets.length === 0) return;
    if (anythingShown) hideAll();
    else revealEverything();
  });
  useGlobalShortcut('shift:KeyH', () => {
    if (secrets.length === 0) return;
    toggleHoverReveal();
  });
  useGlobalShortcut('shift:KeyN', () => {
    // The button the shortcut stands in for is locked: so is the shortcut.
    if (staged.saving || addLock !== null) return;
    staged.addDraft(undefined, 'start');
  });
  useGlobalShortcut('mod:KeyK', () => {
    // `select()` rather than `focus()`: ⌘K pressed a second time is somebody
    // starting a different search, not appending to the last one.
    filterRef.current?.select();
  });

  return (
    <div className="flex flex-col gap-4">
      <Toolbar
        query={query}
        onQueryChange={setQuery}
        // From the top of the table, so the new row lands where the button that
        // made it is. The one under the last row appends instead.
        onAddDraft={() => staged.addDraft(undefined, 'start')}
        addLock={addLock}
        importLock={importLock}
        disabled={staged.saving}
        revealLoading={revealAll.loading}
        onRevealAll={revealEverything}
        onHideAll={hideAll}
        anythingShown={anythingShown}
        filterRef={filterRef}
        hoverReveal={hoverArmed}
        hoverLoading={hoverReveal && revealAll.loading}
        onToggleHoverReveal={toggleHoverReveal}
        hasSecrets={secrets.length > 0}
        {...(onImport === undefined ? {} : { onImport })}
        {...(onExport === undefined ? {} : { onExport })}
      />

      {/* The visible count, and the same fact announced politely. Without this a
          screen reader user who types into the filter hears nothing at all. */}
      <p role="status" aria-live="polite" className="text-fg-subtle text-sm">
        {query.trim().length === 0
          ? `${pluralize(secrets.length, 'secret')}${onLoadMore === null ? '' : ' loaded so far'}`
          : `${visible.length} of ${pluralize(secrets.length, 'secret')} match “${query.trim()}”`}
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
          <Button variant="danger" size="sm" onClick={() => setBulkDeleting(true)}>
            Delete selected
          </Button>
        </div>
      ) : null}

      {revealAll.error !== null ? (
        // Both reveal controls run on the one decryption, so both fail through
        // here. Without this a failed "Reveal all" was a button that spun and
        // then did nothing, with no way to tell a permission error in production
        // apart from a dropped connection.
        <Alert tone="danger" title="Could not reveal these values">
          <p>{revealAll.error}</p>
        </Alert>
      ) : null}

      {actionError !== null ? (
        <Alert tone="danger" title="That action failed">
          <p>{errorMessage(actionError)}</p>
          {isApiError(actionError) && actionError.requestId ? (
            <p className="mt-1.5 text-sm">
              Request id: <code className="font-mono select-all">{actionError.requestId}</code>
            </p>
          ) : null}
        </Alert>
      ) : null}

      {!hasRows && secrets.length === 0 ? (
        <EmptyState
          icon={<KeyIcon />}
          title="No secrets in this environment yet"
          description="Add one here, or import an existing .env file and have every value in it here in a few seconds."
          action={
            <LockedAction lock={addLock}>
              <Button variant="primary" onClick={() => staged.addDraft()}>
                <PlusIcon className="size-4" />
                Add a secret
              </Button>
            </LockedAction>
          }
          {...(onImport === undefined
            ? {}
            : {
                secondaryAction: (
                  <LockedAction lock={importLock}>
                    <Button variant="secondary" onClick={onImport}>
                      <UploadIcon className="size-4" />
                      Import a file
                    </Button>
                  </LockedAction>
                ),
              })}
        />
      ) : !hasRows ? (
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
        <>
          <TableContainer aria-label={`Secrets in ${envSlug}`}>
            {/* `table-fixed`, so the columns are the widths declared in the
                header and nothing in a cell can argue with them.

                Under the browser's automatic layout every column is as wide as
                its widest cell wants to be — which meant that revealing a value
                re-measured the whole table. "Reveal all" on an environment
                holding one long connection string squeezed the key column to
                make room for it and moved every key on screen sideways; masking
                put it all back. The value field can only be a constant width if
                the column it sits in is, and that is decided here rather than in
                the field. */}
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10 pr-0">
                    <Checkbox
                      checked={
                        allVisibleSelected ? true : someVisibleSelected ? 'indeterminate' : false
                      }
                      onCheckedChange={(checked) => toggleAll(checked === true)}
                      aria-label={
                        allVisibleSelected ? 'Deselect all secrets' : 'Select all secrets shown'
                      }
                      disabled={visible.length === 0}
                    />
                  </TableHead>

                  <SortableHead
                    label="Key"
                    active={sortKey === 'name'}
                    direction={sortDirection}
                    onSort={() => toggleSort('name')}
                    className="w-[30%] min-w-56"
                  />

                  {/* Two columns, so the value gets every pixel the table can
                      give it. Sorting by "updated" lost its column with the
                      timestamp and keeps its control here: a table you cannot
                      order by recency is a table you cannot audit. */}
                  {/* No `aria-sort` here: it belongs to the column it describes,
                      and this control orders the table by a timestamp that no
                      longer has a column. Announcing "Value, sorted descending"
                      would be a plain misstatement, so the button carries its own
                      state instead. It sits beside the label rather than at the
                      far end of a very wide header, where it read as belonging to
                      whatever was underneath it. */}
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
                {/* Rows added from the toolbar sit above everything, in the
                    order they were added. A row being typed into must not move,
                    so drafts never take part in the sort or the filter. */}
                {startDrafts.map((draft) => (
                  <DraftRow
                    key={draft.id}
                    draft={draft}
                    drafts={staged.drafts}
                    existingNames={existingNames}
                    isProduction={isProduction}
                    disabled={staged.saving}
                    {...(currentEnvironment === undefined
                      ? {}
                      : { environment: currentEnvironment })}
                    onPatch={(patch) => staged.patchDraft(draft.id, patch)}
                    onExpand={(seeds) => staged.expandDraft(draft.id, seeds)}
                    onRemove={() => staged.removeDraft(draft.id)}
                    onAddNext={() => {
                      if (addLock === null) staged.addDraft(undefined, draft.placement);
                    }}
                    onCommit={saveStaged}
                  />
                ))}

                {visible.map((secret) => {
                  const plaintext = shownValue(secret.name);
                  return (
                    <SecretRow
                      key={secret.name}
                      io={io}
                      isProduction={isProduction}
                      secret={secret}
                      selected={selected.has(secret.name)}
                      edit={staged.edits.get(secret.name)}
                      existingNames={existingNames}
                      disabled={staged.saving}
                      plaintexts={plaintexts}
                      {...(plaintext === undefined ? {} : { revealed: plaintext })}
                      {...(hoverArmed
                        ? {
                            // Only the arrival is interesting. Leaving used to
                            // hide the value again, which is the behaviour this
                            // set exists to undo. Nothing is fetched here: the
                            // row shows its value out of the one pull that
                            // arming made.
                            onHoverChange: (hovering: boolean) => {
                              if (!hovering) return;
                              setHoverRevealed((current) => withHovered(current, secret.name));
                            },
                          }
                        : {})}
                      onSelectedChange={(checked) => toggleOne(secret.name, checked)}
                      forgetToken={forgetToken}
                      onEditOpen={() => staged.openEdit(secret.name)}
                      onEditSeed={(value) => staged.seedEdit(secret.name, value)}
                      onEditChange={(value) => staged.setEdit(secret.name, value)}
                      onEditCancel={() => staged.resetEditValue(secret.name)}
                      onMetaChange={(patch) => staged.setEditMeta(secret.name, patch)}
                      // Radix fires this for the item that is already checked,
                      // so re-picking a secret's own type has to un-stage rather
                      // than stage a change to nothing — which would otherwise
                      // save as a real write against a secret nobody altered.
                      onTypeChange={(type) =>
                        type === toSecretValueType(secret.valueType)
                          ? staged.clearEditType(secret.name)
                          : staged.setEditType(secret.name, type)
                      }
                      onHistory={() => setHistory(secret)}
                      onDelete={() => setDeleting(secret)}
                      onCommit={saveStaged}
                    />
                  );
                })}

                {/* And rows added from the button below the table stay below it,
                    for the same reason: the row appears where the click was. */}
                {endDrafts.map((draft) => (
                  <DraftRow
                    key={draft.id}
                    draft={draft}
                    drafts={staged.drafts}
                    existingNames={existingNames}
                    isProduction={isProduction}
                    disabled={staged.saving}
                    {...(currentEnvironment === undefined
                      ? {}
                      : { environment: currentEnvironment })}
                    onPatch={(patch) => staged.patchDraft(draft.id, patch)}
                    onExpand={(seeds) => staged.expandDraft(draft.id, seeds)}
                    onRemove={() => staged.removeDraft(draft.id)}
                    onAddNext={() => {
                      if (addLock === null) staged.addDraft(undefined, draft.placement);
                    }}
                    onCommit={saveStaged}
                  />
                ))}

                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={3} className="py-1.5">
                    <LockedAction lock={addLock}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-fg-muted w-full justify-start"
                        disabled={staged.saving}
                        onClick={() => staged.addDraft(undefined, 'end')}
                      >
                        <PlusIcon className="size-4" />
                        Add a secret
                      </Button>
                    </LockedAction>
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </TableContainer>

          {onLoadMore !== null ? (
            // The next page arrives when the reader reaches the end of this one,
            // rather than when they find a button. The element stays mounted
            // either way — an observer cannot watch something that is not in the
            // document — and holds the button only where there is no observer to
            // do the watching. See `use-infinite-scroll.ts`.
            <div ref={loadMoreSentinel} className="flex min-h-10 flex-col items-center gap-2">
              {loadMoreError !== null ? (
                // At the end of the rows, where the reader is looking for the
                // next ones. The rows already read stay exactly where they are,
                // and so does everything staged against them.
                <>
                  <p role="status" className="text-danger-text text-sm">
                    Couldn’t load more: {errorMessage(loadMoreError)}
                  </p>
                  <Button variant="secondary" onClick={onLoadMore} loading={loadingMore}>
                    Retry
                  </Button>
                </>
              ) : scrollLoads ? (
                <p role="status" className="text-fg-subtle text-sm">
                  {loadingMore ? 'Loading more secrets…' : ''}
                </p>
              ) : (
                <Button variant="secondary" onClick={onLoadMore} loading={loadingMore}>
                  Load more
                </Button>
              )}
            </div>
          ) : null}
        </>
      )}

      <SaveBar
        count={staged.pendingCount}
        saving={staged.saving}
        lock={saveLock}
        isProduction={isProduction}
        onDiscard={staged.discardAll}
        onSave={saveStaged}
      />

      {/* Nothing in this table is written until Save is pressed, and the table
          is reached by clicking through a sidebar full of other environments.
          Losing an afternoon's worth of staged rotations to a misplaced click is
          the one mistake this screen makes easy, and it is not recoverable —
          there is nothing on the server to go back to. */}
      <UnsavedChangesGuard
        when={staged.pendingCount > 0}
        writing={staged.saving}
        description={`${pluralize(staged.pendingCount, 'change')} to ${envSlug} ${
          staged.pendingCount === 1 ? 'has' : 'have'
        } not been saved.`}
      />

      {history !== null ? (
        <VersionHistoryDialog
          orgId={orgId}
          projectId={projectId}
          envSlug={envSlug}
          isProduction={isProduction}
          secret={history}
          io={io}
          onOpenChange={(next) => (next ? undefined : setHistory(null))}
          onRestored={() => {
            forgetDecrypted();
            onChanged();
          }}
        />
      ) : null}

      <DeleteSecretConfirm
        secret={deleting}
        isProduction={isProduction}
        onOpenChange={(next) => (next ? undefined : setDeleting(null))}
        // Recorded here *and* rethrown. The rethrow keeps `ConfirmDialog` open
        // with the message beside the button that failed, which is where a
        // person is looking; the copy kept here is what survives dismissal, and
        // it is the one carrying the request id a support ticket needs.
        onConfirm={async (name) => {
          setActionError(null);
          try {
            await deleteOne(name);
          } catch (cause) {
            setActionError(cause);
            throw cause;
          }
        }}
      />

      <BulkDeleteConfirm
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        names={selectedVisible.map((secret) => secret.name)}
        isProduction={isProduction}
        envSlug={envSlug}
        onConfirm={deleteSelected}
      />
    </div>
  );
}

/**
 * What a save reported, as one toast. Shared by the stacked view, whose new
 * keys are saved by the same batch.
 */
export function saveSummary(outcome: SaveOutcome): {
  variant: 'success' | 'info' | 'error';
  title: string;
  description?: string;
} {
  const wrote = outcome.created + outcome.updated;
  const parts: string[] = [];
  if (outcome.created > 0) parts.push(`${pluralize(outcome.created, 'secret')} created`);
  if (outcome.updated > 0) parts.push(`${outcome.updated} updated`);
  if (outcome.unchanged > 0) parts.push(`${outcome.unchanged} already had that value`);

  if (outcome.failed === 0) {
    return {
      variant: wrote === 0 ? 'info' : 'success',
      title: wrote === 0 ? 'Nothing to save' : 'Saved',
      ...(parts.length > 0 ? { description: `${parts.join(', ')}.` } : {}),
    };
  }

  // A batch the server stopped is not a batch of mistakes. Reporting "nine
  // rows could not be saved" for one rate limit and eight rows nobody tried
  // sends somebody hunting through nine rows for a problem that is in none of
  // them — and the honest headline is also the actionable one: wait, save
  // again.
  if (outcome.rateLimited) {
    return {
      variant: 'error',
      title: 'Rate limited: the save stopped part way',
      description: `${
        parts.length > 0 ? `${parts.join(', ')}. ` : ''
      }${pluralize(outcome.notAttempted, 'row')} not attempted. Everything still in the table can be saved again in a moment.`,
    };
  }

  return {
    variant: 'error',
    title: `${pluralize(outcome.failed, 'row')} could not be saved`,
    description:
      parts.length > 0
        ? `${parts.join(', ')}. The rows that failed are still in the table with the reason.`
        : 'They are still in the table, each with the reason.',
  };
}

/**
 * The bar above the table: the filter, the controls that act on the values as
 * a set, and Add secret. Shared by the single table and the stacked view, so
 * the two read as one screen.
 */
export function Toolbar({
  query,
  onQueryChange,
  filterRef,
  onAddDraft,
  addLock,
  importLock,
  disabled,
  revealLoading,
  onRevealAll,
  onHideAll,
  anythingShown,
  hoverReveal,
  hoverLoading,
  onToggleHoverReveal,
  hasSecrets,
  onImport,
  onExport,
  importControl,
  exportControl,
  canAdd = true,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  /** So ⌘/Ctrl+K can put the caret here from anywhere on the screen. */
  filterRef: RefObject<HTMLInputElement | null>;
  onAddDraft: () => void;
  /** The plan's ceiling on secrets, reached: see `addLock` in the table. */
  addLock: PlanBlock | null;
  /** Every write closed while the organisation waits for a paid plan. */
  importLock: PlanBlock | null;
  disabled: boolean;
  /** Whether the decryption behind "Reveal all" is still arriving. */
  revealLoading: boolean;
  /** Reveals every value on screen: one audited pull per environment shown. */
  onRevealAll: () => void;
  /** Masks the "Reveal all" set *and* the rows hover mode has stuck open. */
  onHideAll: () => void;
  /**
   * Whether anything is on screen, by either route.
   *
   * Hover mode reveals through `load()`, which never sets `shown`, so the
   * button went on offering "Reveal all" while three plaintexts were rendered
   * beneath it — and their own eye buttons are disabled while a value is
   * supplied from here, so there was no control left anywhere that could mask
   * them short of disarming the mode.
   */
  anythingShown: boolean;
  hoverReveal: boolean;
  hoverLoading: boolean;
  onToggleHoverReveal: () => void;
  hasSecrets: boolean;
  onImport?: () => void;
  onExport?: () => void;
  /**
   * In place of the Import button, for a screen that has to ask which
   * environment: the stacked view's menu of environments.
   */
  importControl?: ReactNode;
  /** In place of the Export button, likewise. */
  exportControl?: ReactNode;
  /** Whether Add secret is offered at all: not to a role that may not create. */
  canAdd?: boolean;
}) {
  // `null` until the first commit, which is what keeps the server's markup and
  // the browser's identical — see `useModKey`.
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
              // Inside the field, where every search box in every editor puts
              // it. `pointer-events-none` because the cap is a label for a key,
              // not a button — clicking it should land in the field behind.
              <Shortcut keys={[mod, 'K']} className="pointer-events-none mr-2" />
            )
          }
        />
      </div>

      <span className="hidden flex-1 sm:block" />

      {/* One group, because these four are one subject: what happens to this
          environment's values as a set. Reveal them, reveal them under the
          pointer, bring a file in, take a file out. Separately they read as
          four unrelated buttons competing with "Add secret", which is the only
          thing on this bar about a single key. */}
      <div className="border-line bg-canvas-inset flex flex-wrap items-center gap-0.5 rounded-lg border p-0.5">
        {hasSecrets ? (
          <>
            <Button
              variant={anythingShown ? 'secondary' : 'ghost'}
              size="sm"
              onClick={anythingShown ? onHideAll : onRevealAll}
              loading={revealLoading && !hoverLoading}
              aria-pressed={anythingShown}
              aria-keyshortcuts={ariaKeyShortcuts(['Shift', 'R'])}
            >
              {anythingShown ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
              {anythingShown ? 'Hide all' : 'Reveal all'}
              <Shortcut keys={['Shift', 'R']} className="hidden lg:inline-flex" />
            </Button>

            {/* Between the two extremes this screen otherwise offers: one value at
                a time behind a click, or the whole environment on screen at once.
                Comparing eight rows against a `.env` file wants neither — it wants
                the value under the pointer and nothing else, which is also the
                smallest thing a screenshot can catch. */}
            <Button
              variant={hoverReveal ? 'secondary' : 'ghost'}
              size="sm"
              onClick={onToggleHoverReveal}
              loading={hoverLoading}
              aria-pressed={hoverReveal}
              aria-keyshortcuts={ariaKeyShortcuts(['Shift', 'H'])}
              title="Show each value while the pointer is over its row"
            >
              <PointerIcon className="size-4" />
              Reveal on hover
              <Shortcut keys={['Shift', 'H']} className="hidden lg:inline-flex" />
            </Button>
          </>
        ) : null}

        {importControl ??
          (onImport ? (
            <LockedAction lock={importLock}>
              <Button variant="ghost" size="sm" onClick={onImport}>
                <UploadIcon className="size-4" />
                Import
              </Button>
            </LockedAction>
          ) : null)}
        {exportControl ??
          (onExport ? (
            <Button variant="ghost" size="sm" onClick={onExport}>
              <DownloadIcon className="size-4" />
              Export
            </Button>
          ) : null)}
      </div>

      {canAdd ? (
        <LockedAction lock={addLock}>
          <Button
            variant="primary"
            onClick={onAddDraft}
            disabled={disabled}
            aria-keyshortcuts={ariaKeyShortcuts(['Shift', 'N'])}
          >
            <PlusIcon className="size-4" />
            Add secret
            {/* On the accent fill the cap's own surface would fight the button, so
                it borrows the foreground it sits on at reduced opacity. */}
            <Shortcut
              keys={['Shift', 'N']}
              className="hidden lg:inline-flex [&>kbd]:border-transparent [&>kbd]:bg-white/15 [&>kbd]:text-current"
            />
          </Button>
        </LockedAction>
      ) : null}
    </div>
  );
}

/**
 * The unsaved-work bar.
 *
 * Sticky to the bottom of the viewport rather than pinned under the table: with
 * sixty rows the save button would otherwise be a scroll away from the row being
 * edited, and "I pressed save" / "no you didn't" is the failure mode that
 * follows.
 *
 * In production it is marked with the production tone, which is the one thing in
 * the design system that colour is reserved for. There is no typed confirmation
 * phrase here, deliberately: a write in production is recoverable — the previous
 * version stays in the history and can be restored in two clicks — and the same
 * write through the old dialog was not gated either. Deletion is where the typed
 * phrase belongs, and that is where it still is.
 */
export function SaveBar({
  count,
  saving,
  lock,
  isProduction,
  onDiscard,
  onSave,
  note,
}: {
  count: number;
  saving: boolean;
  /** Why the plan would refuse this save, before it is pressed: see `saveLock`. */
  lock: PlanBlock | null;
  isProduction: boolean;
  onDiscard: () => void;
  onSave: () => void;
  /** What the bar says beside the count, where the screen has more to say than the default. */
  note?: string | undefined;
}) {
  if (count === 0) return null;

  return (
    <div className="sticky bottom-4 z-20">
      <div
        className={cn(
          'bg-surface shadow-overlay mx-auto flex max-w-3xl flex-wrap items-center gap-3 rounded-xl border px-4 py-3',
          isProduction ? 'border-production-line' : 'border-line-strong',
        )}
      >
        {isProduction ? <Badge tone="production">Production</Badge> : null}

        <p role="status" aria-live="polite" className="text-fg text-sm font-medium">
          {pluralize(count, 'unsaved change')}
        </p>

        <p className="text-fg-subtle hidden text-sm sm:block">
          {note ??
            (isProduction
              ? 'Whatever reads these secrets picks the new values up on its next deploy, not immediately.'
              : 'Each row is written separately and recorded in the audit log.')}
        </p>

        <span className="flex-1" />

        <Button variant="ghost" onClick={onDiscard} disabled={saving}>
          Discard
        </Button>
        <LockedAction lock={lock}>
          <Button variant="primary" onClick={onSave} loading={saving}>
            {isProduction ? 'Save to production' : 'Save changes'}
          </Button>
        </LockedAction>
      </div>
    </div>
  );
}

export function SortableHead({
  label,
  active,
  direction,
  onSort,
  className,
}: {
  label: string;
  active: boolean;
  direction: SortDirection;
  onSort: () => void;
  className?: string;
}) {
  return (
    // `aria-sort` belongs on the header cell, not on the button inside it, and
    // exactly one column may carry a value other than "none".
    <TableHead
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className}
    >
      <SortButton label={label} active={active} direction={direction} onSort={onSort} />
    </TableHead>
  );
}

/**
 * The control half of a sortable header.
 *
 * Separated from the `<th>` because one of the two sorts no longer has a column
 * of its own: "updated" lost its timestamp column to the value field and its
 * button now lives inside the value header. `aria-sort` stays on whichever
 * `<th>` the sort is *about*, which is the part a screen reader reads.
 */
export function SortButton({
  label,
  active,
  direction,
  onSort,
  pressed,
}: {
  label: string;
  active: boolean;
  direction: SortDirection;
  onSort: () => void;
  /**
   * Set only where the button is not inside the `<th>` it sorts. Where it is,
   * `aria-sort` on that header is the mechanism a screen reader reads, and a
   * pressed state beside it would say the same thing twice.
   */
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onSort}
      aria-pressed={pressed}
      // The glyph is decorative and `aria-sort` on the `<th>` is what a screen
      // reader reads; this is the sighted equivalent of the same fact.
      title={
        active
          ? `Sorted by ${label.toLowerCase()}, ${direction === 'asc' ? 'ascending' : 'descending'}. Click to reverse.`
          : `Sort by ${label.toLowerCase()}`
      }
      className={cn(
        '-mx-1 inline-flex items-center gap-1 rounded px-1 py-0.5 font-medium transition-colors',
        active ? 'text-fg' : 'hover:text-fg',
      )}
    >
      {label}
      <ChevronUpDownIcon
        aria-hidden="true"
        className={cn('size-3.5', active ? 'text-accent-text' : 'text-fg-subtle')}
      />
    </button>
  );
}

/**
 * Deleting one secret.
 *
 * In production the confirmation demands the secret's name. That friction is the
 * whole mechanism: a dialog whose button sits under the pointer is a speed bump
 * people learn to clear without reading, and typing a name cannot be satisfied
 * by muscle memory — it forces a comparison between the name in the dialog and
 * the name in the user's head, which is exactly where `STRIPE_KEY_STAGING` and
 * `STRIPE_KEY_PRODUCTION` come apart.
 */
function DeleteSecretConfirm({
  secret,
  isProduction,
  onOpenChange,
  onConfirm,
}: {
  secret: SecretSummary | null;
  isProduction: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (name: string) => Promise<void>;
}) {
  if (secret === null) return null;

  const description =
    'Anything reading this secret keeps working until its next deploy, so a mistake here surfaces late.';

  if (isProduction) {
    return (
      <ConfirmDialog
        strength="production"
        confirmPhrase={secret.name}
        open
        onOpenChange={onOpenChange}
        title={`Delete ${secret.name}?`}
        description={description}
        confirmLabel="Delete secret"
        onConfirm={() => onConfirm(secret.name)}
      >
        <SecretSoftDeleteNote />
      </ConfirmDialog>
    );
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title={`Delete ${secret.name}?`}
      description={description}
      confirmLabel="Delete secret"
      onConfirm={() => onConfirm(secret.name)}
    >
      <SecretSoftDeleteNote />
    </ConfirmDialog>
  );
}

function BulkDeleteConfirm({
  open,
  onOpenChange,
  names,
  isProduction,
  envSlug,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  names: readonly string[];
  isProduction: boolean;
  envSlug: string;
  onConfirm: () => Promise<void>;
}) {
  const title = `Delete ${pluralize(names.length, 'secret')}?`;
  const description =
    'Each one is deleted separately and each is recorded in the audit log. Anything reading them keeps working until its next deploy.';

  const list = (
    <div className="border-line bg-canvas-inset max-h-40 overflow-y-auto rounded-lg border p-3">
      <ul className="text-fg-muted space-y-0.5 font-mono text-sm">
        {names.map((name) => (
          <li key={name} className="break-all">
            {name}
          </li>
        ))}
      </ul>
    </div>
  );

  if (isProduction) {
    return (
      <ConfirmDialog
        // The environment slug rather than a secret name: no single name
        // describes the set, and the environment is the thing whose contents are
        // about to change.
        strength="production"
        confirmPhrase={envSlug}
        open={open}
        onOpenChange={onOpenChange}
        title={title}
        description={description}
        confirmLabel="Delete them"
        onConfirm={onConfirm}
      >
        {list}
      </ConfirmDialog>
    );
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      confirmLabel="Delete them"
      onConfirm={onConfirm}
    >
      {list}
    </ConfirmDialog>
  );
}

function SecretSoftDeleteNote() {
  return (
    <Alert tone="info" title="The versions survive">
      This is a soft delete: the value&apos;s history stays in the database, and the name is
      released immediately, so a secret deleted by mistake can be created again.
    </Alert>
  );
}

/** The table's shape, while the first page is in flight. */
export function SecretTableSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading secrets" className="flex flex-col gap-4">
      <Skeleton className="h-9 w-full sm:max-w-xs" />
      <div className="border-line bg-surface rounded-xl border">
        {/* Two blocks, because the table has two columns: a key and a value
            field that takes the rest of the width. A third block here would
            promise a column that is not coming. */}
        {Array.from({ length: 6 }, (_, index) => (
          <div
            key={index}
            className="border-line-subtle flex items-center gap-4 border-b px-3 py-3.5 last:border-b-0"
          >
            <Skeleton className="h-5 w-40 shrink-0" />
            <Skeleton className="h-9 flex-1" />
          </div>
        ))}
      </div>
    </div>
  );
}
