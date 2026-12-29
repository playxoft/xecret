'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DragEvent, ReactNode } from 'react';

import { isApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatRelativeTime } from '@/lib/format';
import { appPath } from '@/app/(dashboard)/_lib/paths';
import {
  Alert,
  Button,
  ChevronDownIcon,
  ConfirmDialog,
  ChevronRightIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Skeleton,
  Spinner,
  TrashIcon,
  useToast,
} from '@/components/ui';
import { searchablePage } from './export';
import { formatBytes } from './image-processing';
import { ModeChooser } from './mode-chooser';
import * as notesApi from './notes-api';
import { createNotebook, switchToPrivate } from './notebook-modes';
import { NotePage } from './note-page';
import { notesError } from './notes-errors';
import { NotesSettingsDialog } from './notes-settings-dialog';
import { relockPassed } from './relock';
import { NOTE_TEMPLATES } from './templates';
import type { NoteTemplate } from './templates';
import { useNotebook } from './use-notebook';
import type { Notebook } from './use-notebook';
import type { NotePageItem, NotesTarget, RecoveryMode } from './types';

/**
 * Secret Notes: the whole screen — a person's own notebook at `/app/notes`, or
 * an organisation's shared one at `/app/{org}/notes`.
 *
 * On the left, every page as a tree (pinned pages first), a search box, and
 * "New page" with ready-made templates; drag a page onto another to put it
 * inside, or onto "Pages" to bring it back to the top. On the right, the open
 * page. `?page=<id>` says which, so the back button and a bookmark work, and
 * the address names a page by an id that says nothing about it.
 */

const PRIVACY_BLUR_KEY = 'xecret.notes.privacyBlur.v1';

/*
 * The blur preference belongs to this device, like the theme, and the window's
 * focus to the browser: both are outside React, so both are read through
 * `useSyncExternalStore`, which also answers "off" while server rendering.
 */

const blurListeners = new Set<() => void>();
let blurOverride: boolean | null = null;

function readBlurPreference(): boolean {
  if (blurOverride !== null) return blurOverride;
  try {
    return window.localStorage.getItem(PRIVACY_BLUR_KEY) === '1';
  } catch {
    return false;
  }
}

function writeBlurPreference(on: boolean): void {
  blurOverride = on;
  try {
    window.localStorage.setItem(PRIVACY_BLUR_KEY, on ? '1' : '0');
  } catch {
    // Not remembered on this device; still on for this visit.
  }
  for (const listener of blurListeners) listener();
}

function subscribeBlurPreference(listener: () => void): () => void {
  blurListeners.add(listener);
  return () => blurListeners.delete(listener);
}

function windowIsAway(): boolean {
  return document.visibilityState === 'hidden' || !document.hasFocus();
}

function subscribeWindowFocus(listener: () => void): () => void {
  window.addEventListener('blur', listener);
  window.addEventListener('focus', listener);
  document.addEventListener('visibilitychange', listener);
  return () => {
    window.removeEventListener('blur', listener);
    window.removeEventListener('focus', listener);
    document.removeEventListener('visibilitychange', listener);
  };
}

export interface NotesScreenProps {
  target: NotesTarget;
  heading: string;
}

export function NotesScreen({ target, heading }: NotesScreenProps) {
  const notebook = useNotebook(target);
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const pageId = search.get('page');
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Hidden words are shown for one page at a time: opening another blurs them again.
  const [revealedPage, setRevealedPage] = useState<string | null>(null);
  const revealSecrets = pageId !== null && revealedPage === pageId;
  const privacyBlur = useSyncExternalStore(
    subscribeBlurPreference,
    readBlurPreference,
    () => false,
  );
  const away = useSyncExternalStore(subscribeWindowFocus, windowIsAway, () => false);
  const blurred = privacyBlur && away;
  const [showTree, setShowTree] = useState(false);

  const openPage = useCallback(
    (id: string | null) => {
      const next = new URLSearchParams(search.toString());
      if (id === null) next.delete('page');
      else next.set('page', id);
      const query = next.toString();
      router.push(query === '' ? pathname : `${pathname}?${query}`);
      setShowTree(false);
    },
    [router, pathname, search],
  );

  const current = notebook.pages.find((page) => page.wire.id === pageId) ?? null;

  return (
    <div
      className={cn(
        'flex min-h-[calc(100dvh-var(--topbar-height))] flex-col',
        blurred && 'note-privacy-blur',
      )}
    >
      <Header
        notebook={notebook}
        heading={heading}
        onSettings={() => setSettingsOpen(true)}
        onToggleTree={() => setShowTree((open) => !open)}
      />
      <Body
        notebook={notebook}
        current={current}
        pageId={pageId}
        openPage={openPage}
        showTree={showTree}
        revealSecrets={revealSecrets}
        onToggleReveal={() => setRevealedPage(revealSecrets ? null : pageId)}
      />
      {settingsOpen ? (
        <NotesSettingsDialog
          notebook={notebook}
          privacyBlur={privacyBlur}
          onPrivacyBlurChange={writeBlurPreference}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
    </div>
  );
}

/* ── Header ────────────────────────────────────────────────────────────────── */

function Header({
  notebook,
  heading,
  onSettings,
  onToggleTree,
}: {
  notebook: Notebook;
  heading: string;
  onSettings: () => void;
  onToggleTree: () => void;
}) {
  const ready = notebook.status.kind === 'ready';
  return (
    <header className="border-line flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 sm:px-6 print:hidden">
      <div className="flex items-center gap-3">
        {ready ? (
          <Button variant="ghost" size="sm" className="md:hidden" onClick={onToggleTree}>
            Pages
          </Button>
        ) : null}
        <div>
          <h1 className="text-fg flex items-center gap-2 text-lg font-semibold">
            <LockIcon className="text-accent-text size-4" />
            {heading}
          </h1>
          <p className="text-fg-muted text-xs">
            End-to-end encrypted.{' '}
            {notebook.target.kind === 'personal'
              ? 'Only you can read these pages.'
              : 'Each page is readable only by the people it is shared with.'}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-3">
        {notebook.usage && ready ? <UsageMeter notebook={notebook} /> : null}
        {ready || notebook.status.kind === 'waiting' ? (
          <Button variant="ghost" size="sm" onClick={onSettings} aria-label="Notes settings">
            <SettingsIcon className="size-4" />
            <span className="hidden sm:inline">Settings</span>
          </Button>
        ) : null}
      </div>
    </header>
  );
}

function UsageMeter({ notebook }: { notebook: Notebook }) {
  const usage = notebook.usage!;
  const pagesLimit = usage.pages.limit;
  const ratio = pagesLimit === null ? 0 : Math.min(1, usage.pages.used / pagesLimit);
  const plansHref =
    notebook.target.kind === 'org' ? appPath.orgPlans(notebook.target.orgId) : '/pricing';
  return (
    <div className="hidden min-w-44 text-right sm:block" title={`${usage.planName} plan`}>
      <div className="text-fg-muted text-xs">
        {usage.pages.used}
        {pagesLimit === null ? '' : ` of ${pagesLimit}`} pages ·{' '}
        {formatBytes(usage.storage.usedBytes)}
        {usage.storage.limitBytes === null ? '' : ` of ${formatBytes(usage.storage.limitBytes)}`}
      </div>
      {pagesLimit !== null ? (
        <div className="bg-canvas-inset mt-1 h-1.5 overflow-hidden rounded-full">
          <div
            className={cn(
              'h-full rounded-full',
              ratio >= 1 ? 'bg-danger' : ratio >= 0.8 ? 'bg-warning' : 'bg-accent',
            )}
            style={{ width: `${Math.round(ratio * 100)}%` }}
          />
        </div>
      ) : null}
      {pagesLimit !== null && ratio >= 0.8 ? (
        <a href={plansHref} className="text-accent-text text-xs font-medium hover:underline">
          Get more space
        </a>
      ) : null}
    </div>
  );
}

/* ── Body: the states ──────────────────────────────────────────────────────── */

function Body(props: {
  notebook: Notebook;
  current: NotePageItem | null;
  pageId: string | null;
  openPage: (id: string | null) => void;
  showTree: boolean;
  revealSecrets: boolean;
  onToggleReveal: () => void;
}) {
  const { notebook } = props;
  switch (notebook.status.kind) {
    case 'loading':
      return (
        <div className="space-y-3 p-6">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-4 w-80" />
          <Skeleton className="h-4 w-64" />
        </div>
      );
    case 'error':
      return (
        <div className="mx-auto w-full max-w-xl p-6">
          <Alert tone="danger" title="Your notes could not be loaded">
            {notesError(notebook.status.error)}
          </Alert>
          <Button className="mt-4" onClick={() => void notebook.reload()}>
            Try again
          </Button>
        </div>
      );
    case 'choose':
      return <ChooseScreen notebook={notebook} />;
    case 'waiting':
      return (
        <div className="mx-auto max-w-lg p-10 text-center">
          <h2 className="text-fg text-lg font-semibold">Shared notes are not set up yet</h2>
          <p className="text-fg-muted mt-2 text-sm">
            An owner or admin of this organisation chooses how its shared pages are protected first.
            Ask one of them to open Shared notes.
          </p>
        </div>
      );
    case 'recover':
      return <RecoverScreen notebook={notebook} mode={notebook.status.mode} />;
    case 'ready':
      return <ReadyScreen {...props} />;
  }
}

function ChooseScreen({ notebook }: { notebook: Notebook }) {
  const [mode, setMode] = useState<RecoveryMode | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const personal = notebook.target.kind === 'personal';

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6">
      <div className="mb-6 text-center">
        <div className="mb-3 text-4xl" aria-hidden>
          🔐
        </div>
        <h2 className="text-fg text-2xl font-bold">
          {personal ? 'A safe place for your secrets' : 'Shared notes for your team'}
        </h2>
        <p className="text-fg-muted mx-auto mt-2 max-w-xl text-sm">
          {personal
            ? 'Keep backup codes, two-step sign-in keys, bank details, recovery phrases and anything else private. Everything is encrypted on this device before it is saved.'
            : 'Keep the team’s shared secrets — root account backup codes, shared logins — in pages encrypted to the members you choose.'}
        </p>
      </div>
      <h3 className="text-fg mb-3 text-sm font-semibold">
        First, choose what happens if {personal ? 'you forget' : 'a member forgets'} everything:
      </h3>
      <ModeChooser
        value={mode}
        onChange={setMode}
        scope={personal ? 'personal' : 'org'}
        disabled={working}
      />
      <p className="text-fg-subtle mt-3 text-center text-xs">
        You can change this at any time in Settings.
      </p>
      {error !== null ? (
        <Alert tone="danger" className="mt-4">
          {notesError(error)}
        </Alert>
      ) : null}
      <div className="mt-6 flex justify-center">
        <Button
          variant="primary"
          size="lg"
          disabled={mode === null}
          loading={working}
          onClick={async () => {
            if (mode === null || notebook.vault === null) return;
            setWorking(true);
            setError(null);
            try {
              if (personal) await createNotebook(notebook.vault, mode);
              else
                await notesApi.saveOrgSettings((notebook.target as { orgId: string }).orgId, {
                  recoveryMode: mode,
                  allowShareLinks: true,
                });
              await notebook.reload();
            } catch (cause) {
              setError(cause);
            } finally {
              setWorking(false);
            }
          }}
        >
          {personal ? 'Start my notebook' : 'Set up shared notes'}
        </Button>
      </div>
      {personal ? (
        <p className="text-fg-muted mx-auto mt-6 max-w-xl text-center text-xs">
          Before you start: make sure you have saved your vault&apos;s recovery codes. You can see
          how many you have left in{' '}
          <a className="text-accent-text underline" href={appPath.settingsVault()}>
            Account settings → Vault
          </a>
          .
        </p>
      ) : null}
    </div>
  );
}

function RecoverScreen({ notebook, mode }: { notebook: Notebook; mode: RecoveryMode }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <div className="mx-auto w-full max-w-xl px-4 py-10 text-center sm:px-6">
      <div className="mb-3 text-4xl" aria-hidden>
        {mode === 'recoverable' ? '🛟' : '🔒'}
      </div>
      <h2 className="text-fg text-xl font-semibold">Your vault was reset</h2>
      {mode === 'recoverable' ? (
        <>
          <p className="text-fg-muted mt-2 text-sm">
            Your notes are recoverable, so they can be unlocked with your new vault.
          </p>
          {error !== null ? (
            <Alert tone="danger" className="mt-4 text-left">
              {notesError(error)}
            </Alert>
          ) : null}
          <Button
            className="mt-6"
            variant="primary"
            loading={working}
            onClick={async () => {
              setWorking(true);
              setError(null);
              try {
                await notesApi.recoverNotebook();
                await notebook.reload();
              } catch (cause) {
                setError(cause);
              } finally {
                setWorking(false);
              }
            }}
          >
            Recover my notes
          </Button>
        </>
      ) : (
        <>
          <p className="text-fg-muted mt-2 text-sm">
            Your notes are fully private, so only your old vault can open them. For seven days after
            a reset you can bring the old vault back with its passphrase or a recovery code — your
            notes come back with it.
          </p>
          <div className="mt-6 flex flex-col items-center gap-3">
            <Button variant="primary" asChild>
              <a href={appPath.settingsVault()}>Restore my old vault</a>
            </Button>
            <StartAgain notebook={notebook} />
          </div>
        </>
      )}
    </div>
  );
}

function StartAgain({ notebook }: { notebook: Notebook }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (!confirming) {
    return (
      <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
        I can’t get it back — start a new notebook
      </Button>
    );
  }
  return (
    <div className="border-danger-line rounded-md border p-3 text-left text-sm">
      <p className="text-fg">
        This deletes every page in your old notebook for good. They cannot be opened by anyone, so
        nothing is lost that could be recovered.
      </p>
      {failure ? (
        <Alert tone="danger" className="mt-3">
          {failure}
        </Alert>
      ) : null}
      <div className="mt-3 flex gap-2">
        <Button
          size="sm"
          variant="danger"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            setFailure(null);
            try {
              await notesApi.deleteNotebook();
              await notebook.reload();
            } catch (cause) {
              setFailure(notesError(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          Delete and start again
        </Button>
        <Button size="sm" onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/* ── Ready ─────────────────────────────────────────────────────────────────── */

function ReadyScreen({
  notebook,
  current,
  pageId,
  openPage,
  showTree,
  revealSecrets,
  onToggleReveal,
}: {
  notebook: Notebook;
  current: NotePageItem | null;
  pageId: string | null;
  openPage: (id: string | null) => void;
  showTree: boolean;
  revealSecrets: boolean;
  onToggleReveal: () => void;
}) {
  const { toast } = useToast();
  const [view, setView] = useState<'pages' | 'trash'>('pages');
  // The Trash shows only while no page is open: opening one — from the
  // sidebar, a new page, the back button — leaves it, whatever opened it.
  const trashShown = view === 'trash' && pageId === null;
  const [rekeying, setRekeying] = useState<{ done: number; total: number } | null>(null);
  const resumed = useRef(false);

  // A switch to private interrupted half-way — a closed tab, a lost
  // connection — picks up where it stopped the next time the notebook opens.
  useEffect(() => {
    const nb = notebook.notebook;
    if (resumed.current || nb === null || nb.previous === null || notebook.vault === null) return;
    resumed.current = true;
    setRekeying({ done: 0, total: 0 });
    void switchToPrivate(notebook.vault, nb, (done, total) => setRekeying({ done, total }))
      .then(() => notebook.reload())
      .catch((cause: unknown) =>
        toast({
          title: 'Re-encrypting stopped',
          description: notesError(cause),
          variant: 'error',
        }),
      )
      .finally(() => setRekeying(null));
  }, [notebook, toast]);

  /** Opens a page, or the notebook's home, leaving the Trash. */
  const showPage = useCallback(
    (id: string | null) => {
      setView('pages');
      openPage(id);
    },
    [openPage],
  );

  const changeView = useCallback(
    (next: 'pages' | 'trash') => {
      setView(next);
      if (next === 'trash') openPage(null);
    },
    [openPage],
  );

  const create = useCallback(
    async (template?: NoteTemplate, parentId: string | null = null) => {
      try {
        const id = await notebook.createPage({
          parentId,
          ...(template ? { title: template.title, body: template.body } : {}),
        });
        showPage(id);
      } catch (cause) {
        toast({
          title:
            isApiError(cause) && cause.code === 'plan_limit'
              ? 'Your notebook is full'
              : 'The page could not be created',
          description: notesError(cause),
          variant: 'error',
        });
      }
    },
    [notebook, showPage, toast],
  );

  return (
    <div className="flex min-h-0 flex-1">
      <aside
        className={cn(
          'border-line bg-canvas-inset w-full shrink-0 border-r md:block md:w-72 print:hidden',
          // On a phone, one column at a time: the tree, or what it opened —
          // a page, or the Trash.
          showTree || (pageId === null && !trashShown) ? 'block' : 'hidden',
        )}
      >
        <Sidebar
          notebook={notebook}
          pageId={pageId}
          view={trashShown ? 'trash' : 'pages'}
          onView={changeView}
          openPage={showPage}
          create={create}
        />
      </aside>
      <main
        className={cn(
          'min-w-0 flex-1 overflow-y-auto px-4 py-4 sm:px-8',
          pageId === null && !trashShown && 'hidden md:block',
          showTree && 'hidden md:block',
        )}
      >
        {rekeying ? (
          <Alert tone="info" className="mb-4">
            Making your notes fully private: re-encrypting your pages with new keys
            {rekeying.total > 0 ? ` (${rekeying.done} of ${rekeying.total})` : ''}… Keep this tab
            open.
          </Alert>
        ) : null}
        {trashShown ? (
          <TrashView notebook={notebook} onBack={() => changeView('pages')} />
        ) : current ? (
          <NotePage
            key={current.wire.id}
            notebook={notebook}
            item={current}
            onOpenPage={showPage}
            revealSecrets={revealSecrets}
            onToggleReveal={onToggleReveal}
          />
        ) : pageId !== null ? (
          <p className="text-fg-muted p-6 text-sm">
            This page is not in this notebook, or it is in the Trash.
          </p>
        ) : (
          <Home notebook={notebook} create={create} openPage={showPage} />
        )}
      </main>
    </div>
  );
}

/* ── The sidebar ───────────────────────────────────────────────────────────── */

function sortPages(pages: NotePageItem[]): NotePageItem[] {
  return [...pages].sort(
    (a, b) => a.wire.position - b.wire.position || a.wire.createdAt.localeCompare(b.wire.createdAt),
  );
}

function Sidebar({
  notebook,
  pageId,
  view,
  onView,
  openPage,
  create,
}: {
  notebook: Notebook;
  pageId: string | null;
  view: 'pages' | 'trash';
  onView: (view: 'pages' | 'trash') => void;
  openPage: (id: string | null) => void;
  create: (template?: NoteTemplate, parentId?: string | null) => Promise<void>;
}) {
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const [bodies, setBodies] = useState<Map<string, string>>(new Map());
  const [searchingBodies, setSearchingBodies] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const live = notebook.pages;
  const ids = useMemo(() => new Set(live.map((page) => page.wire.id)), [live]);
  const children = useMemo(() => {
    const map = new Map<string | null, NotePageItem[]>();
    for (const page of live) {
      const parent =
        page.wire.parentId !== null && ids.has(page.wire.parentId) ? page.wire.parentId : null;
      map.set(parent, [...(map.get(parent) ?? []), page]);
    }
    for (const [key, list] of map) map.set(key, sortPages(list));
    return map;
  }, [live, ids]);
  const pinned = sortPages(live.filter((page) => page.wire.pinned));

  const needle = query.trim().toLowerCase();
  const results = needle
    ? live.filter(
        (page) =>
          page.title.title.toLowerCase().includes(needle) ||
          (bodies.get(page.wire.id)?.includes(needle) ?? false),
      )
    : [];

  async function searchInside(): Promise<void> {
    if (notebook.vault === null) return;
    const vault = notebook.vault;
    // The most recently edited first, and a bounded number: every body is a
    // request and a decryption, and search should answer in seconds.
    // A page that asks for the passphrase is read only once it was opened with
    // it: search must not be the way round the question.
    const toRead = [...live]
      .filter((page) => !page.locked && !bodies.has(page.wire.id))
      .filter((page) => !page.wire.relock || relockPassed(page.wire.id))
      .sort((a, b) => b.wire.updatedAt.localeCompare(a.wire.updatedAt))
      .slice(0, 100);
    setSearchingBodies({ done: 0, total: toRead.length });
    const next = new Map(bodies);
    let done = 0;
    for (const page of toRead) {
      try {
        next.set(
          page.wire.id,
          await searchablePage(vault, notebook.target, page, notebook.notebook),
        );
      } catch {
        // Skipped: a page that cannot be read now is not a search result.
      }
      done += 1;
      setSearchingBodies({ done, total: toRead.length });
    }
    setBodies(next);
    setSearchingBodies(null);
  }

  async function move(id: string, parentId: string | null): Promise<void> {
    if (id === parentId) return;
    const siblings = children.get(parentId) ?? [];
    const position = siblings.reduce((max, page) => Math.max(max, page.wire.position), 0) + 1;
    try {
      await notesApi.movePage(notebook.target, id, { parentId, position });
      await notebook.reload();
    } catch (cause) {
      toast({
        title: 'The page could not be moved',
        description: notesError(cause),
        variant: 'error',
      });
    }
  }

  const renderTree = (parent: string | null, depth: number): ReactNode =>
    (children.get(parent) ?? []).map((page) => {
      const kids = children.get(page.wire.id) ?? [];
      const isCollapsed = collapsed.has(page.wire.id);
      return (
        <li key={page.wire.id}>
          <PageRow
            page={page}
            depth={depth}
            active={page.wire.id === pageId}
            hasChildren={kids.length > 0}
            collapsed={isCollapsed}
            onToggle={() =>
              setCollapsed((current) => {
                const next = new Set(current);
                if (next.has(page.wire.id)) next.delete(page.wire.id);
                else next.add(page.wire.id);
                return next;
              })
            }
            onOpen={() => openPage(page.wire.id)}
            onAddInside={() => void create(undefined, page.wire.id)}
            dragging={dragging}
            onDragStart={() => setDragging(page.wire.id)}
            onDragEnd={() => setDragging(null)}
            onDropInside={(id) => void move(id, page.wire.id)}
            canEdit={notebook.target.kind === 'personal' || page.wire.grant?.role !== 'viewer'}
          />
          {kids.length > 0 && !isCollapsed ? <ul>{renderTree(page.wire.id, depth + 1)}</ul> : null}
        </li>
      );
    });

  return (
    <div className="flex h-full flex-col gap-3 p-3">
      <div className="flex gap-2">
        <NewPageMenu create={create} />
      </div>
      <div className="relative">
        <SearchIcon className="text-fg-subtle pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search pages"
          aria-label="Search pages"
          className="pl-8"
        />
      </div>

      <nav aria-label="Pages" className="-mx-1 min-h-0 flex-1 overflow-y-auto">
        {needle ? (
          <div className="space-y-1">
            {results.length === 0 ? (
              <p className="text-fg-muted px-2 text-sm">No page titles match.</p>
            ) : (
              <ul>
                {results.map((page) => (
                  <li key={page.wire.id}>
                    <PageRow
                      page={page}
                      depth={0}
                      active={page.wire.id === pageId}
                      onOpen={() => openPage(page.wire.id)}
                      canEdit={false}
                    />
                  </li>
                ))}
              </ul>
            )}
            <button
              type="button"
              className="text-accent-text px-2 pt-2 text-left text-xs font-medium hover:underline disabled:opacity-60"
              onClick={() => void searchInside()}
              disabled={searchingBodies !== null}
            >
              {searchingBodies
                ? `Searching inside pages… ${searchingBodies.done} of ${searchingBodies.total}`
                : 'Search inside pages too'}
            </button>
            <p className="text-fg-subtle px-2 text-xs">
              Search happens on this device. Your pages are never searched on our servers.
              {live.some((page) => page.wire.relock && !relockPassed(page.wire.id))
                ? ' Pages that ask for your passphrase are searched once you have opened them.'
                : ''}
            </p>
          </div>
        ) : (
          <>
            {pinned.length > 0 ? (
              <>
                <SectionLabel>Pinned</SectionLabel>
                <ul className="mb-2">
                  {pinned.map((page) => (
                    <li key={`pinned:${page.wire.id}`}>
                      <PageRow
                        page={page}
                        depth={0}
                        active={page.wire.id === pageId}
                        onOpen={() => openPage(page.wire.id)}
                        canEdit={false}
                      />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            <div
              onDragOver={(event) => {
                if (dragging) event.preventDefault();
              }}
              onDrop={(event) => {
                const id = event.dataTransfer.getData('text/x-note-page');
                if (id) void move(id, null);
              }}
            >
              <SectionLabel>
                {dragging ? 'Drop here to move to the top level' : 'Pages'}
              </SectionLabel>
            </div>
            {live.length === 0 ? (
              <p className="text-fg-muted px-2 text-sm">No pages yet.</p>
            ) : (
              <ul>{renderTree(null, 0)}</ul>
            )}
          </>
        )}
      </nav>

      <button
        type="button"
        onClick={() => onView(view === 'trash' ? 'pages' : 'trash')}
        className={cn(
          'flex items-center gap-2 rounded-md px-2 py-1.5 text-sm',
          view === 'trash'
            ? 'bg-surface-active text-fg'
            : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
        )}
      >
        <TrashIcon className="size-4" />
        {view === 'trash' ? 'Back to pages' : 'Trash'}
      </button>
    </div>
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="text-fg-subtle px-2 pt-1 pb-1 text-[0.6875rem] font-semibold tracking-wider uppercase">
      {children}
    </div>
  );
}

function PageRow({
  page,
  depth,
  active,
  hasChildren = false,
  collapsed = false,
  onToggle,
  onOpen,
  onAddInside,
  dragging,
  onDragStart,
  onDragEnd,
  onDropInside,
  canEdit,
}: {
  page: NotePageItem;
  depth: number;
  active: boolean;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggle?: () => void;
  onOpen: () => void;
  onAddInside?: () => void;
  dragging?: string | null;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onDropInside?: (id: string) => void;
  canEdit: boolean;
}) {
  const [over, setOver] = useState(false);
  const draggable = canEdit && onDragStart !== undefined;

  return (
    <div
      className={cn(
        'group flex items-center gap-1 rounded-md pr-1 text-sm',
        active ? 'bg-surface-active text-fg' : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
        over && 'ring-accent ring-2',
      )}
      style={{ paddingLeft: `${depth * 14 + 4}px` }}
      draggable={draggable}
      onDragStart={(event: DragEvent) => {
        event.dataTransfer.setData('text/x-note-page', page.wire.id);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart?.();
      }}
      onDragEnd={() => onDragEnd?.()}
      onDragOver={(event) => {
        if (dragging && dragging !== page.wire.id && onDropInside) {
          event.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const id = event.dataTransfer.getData('text/x-note-page');
        if (id && id !== page.wire.id) {
          event.stopPropagation();
          onDropInside?.(id);
        }
      }}
    >
      <button
        type="button"
        className={cn(
          'text-fg-subtle hover:bg-surface-active flex size-5 shrink-0 items-center justify-center rounded',
          !hasChildren && 'invisible',
        )}
        onClick={onToggle}
        aria-label={collapsed ? 'Show pages inside' : 'Hide pages inside'}
        tabIndex={hasChildren ? 0 : -1}
      >
        {collapsed ? (
          <ChevronRightIcon className="size-3.5" />
        ) : (
          <ChevronDownIcon className="size-3.5" />
        )}
      </button>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-left"
      >
        <span className="shrink-0">{page.title.icon ?? '📝'}</span>
        <span className={cn('truncate', page.locked && 'italic')}>
          {page.title.title || 'Untitled'}
        </span>
        {page.wire.relock ? <LockIcon className="text-fg-subtle size-3 shrink-0" /> : null}
      </button>
      {onAddInside && canEdit ? (
        <button
          type="button"
          className="text-fg-subtle hover:text-fg rounded p-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          onClick={onAddInside}
          aria-label="Add a page inside"
          title="Add a page inside"
        >
          <PlusIcon className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function NewPageMenu({ create }: { create: (template?: NoteTemplate) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const run = async (template?: NoteTemplate) => {
    setBusy(true);
    try {
      await create(template);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex w-full">
      <Button
        variant="primary"
        className="flex-1 rounded-r-none"
        loading={busy}
        onClick={() => void run()}
      >
        <PlusIcon className="size-4" />
        New page
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="primary"
            className="rounded-l-none border-l border-l-white/20 px-2"
            aria-label="New page from a template"
          >
            <ChevronDownIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          <DropdownMenuLabel>Start from a template</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {NOTE_TEMPLATES.map((template) => (
            <DropdownMenuItem key={template.id} onSelect={() => void run(template)}>
              <span className="mr-2">{template.title.icon}</span>
              {template.title.title}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/* ── Home and Trash ────────────────────────────────────────────────────────── */

function Home({
  notebook,
  create,
  openPage,
}: {
  notebook: Notebook;
  create: (template?: NoteTemplate) => Promise<void>;
  openPage: (id: string | null) => void;
}) {
  const recent = [...notebook.pages]
    .sort((a, b) => b.wire.updatedAt.localeCompare(a.wire.updatedAt))
    .slice(0, 6);

  return (
    <div className="mx-auto max-w-3xl py-6">
      {recent.length > 0 ? (
        <section className="mb-10">
          <h2 className="text-fg mb-3 text-sm font-semibold">Recently edited</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {recent.map((page) => (
              <button
                key={page.wire.id}
                type="button"
                onClick={() => openPage(page.wire.id)}
                className="border-line bg-surface hover:border-line-strong hover:bg-surface-hover rounded-lg border p-4 text-left transition-colors"
              >
                <div className="mb-2 text-2xl">{page.title.icon ?? '📝'}</div>
                <div className="text-fg truncate text-sm font-medium">
                  {page.title.title || 'Untitled'}
                </div>
                <div className="text-fg-subtle text-xs">
                  edited {formatRelativeTime(page.wire.updatedAt)}
                </div>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <div className="mb-8 text-center">
          <div className="mb-3 text-4xl" aria-hidden>
            📝
          </div>
          <h2 className="text-fg text-xl font-semibold">Your first page</h2>
          <p className="text-fg-muted mx-auto mt-1 max-w-md text-sm">
            Start with a blank page, or pick a template below — each one marks the secret parts as
            hidden text for you.
          </p>
        </div>
      )}
      <section>
        <h2 className="text-fg mb-3 text-sm font-semibold">Start from a template</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {NOTE_TEMPLATES.map((template) => (
            <button
              key={template.id}
              type="button"
              onClick={() => void create(template)}
              className="border-line bg-surface hover:border-line-strong hover:bg-surface-hover flex gap-3 rounded-lg border p-3 text-left transition-colors"
            >
              <span className="text-2xl">{template.title.icon}</span>
              <span>
                <span className="text-fg block text-sm font-medium">{template.title.title}</span>
                <span className="text-fg-muted block text-xs">{template.description}</span>
              </span>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

function TrashView({ notebook, onBack }: { notebook: Notebook; onBack: () => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<'loading' | 'ready' | { failed: string }>('loading');
  const [attempt, setAttempt] = useState(0);
  const [purging, setPurging] = useState<NotePageItem | null>(null);

  // Read when the Trash opens, and again on "Try again". A failed read says so,
  // rather than showing an empty Trash that is not empty.
  useEffect(() => {
    let cancelled = false;
    notebook
      .loadTrash()
      .then(() => {
        if (!cancelled) setLoaded('ready');
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoaded({ failed: notesError(cause) });
      });
    return () => {
      cancelled = true;
    };
    // Once per opening: `loadTrash` changes identity with every listing refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  async function run(id: string, action: () => Promise<unknown>, done: string) {
    setBusy(id);
    try {
      await action();
      toast({ title: done });
      await Promise.all([notebook.loadTrash(), notebook.reload()]);
    } catch (cause) {
      toast({ title: 'That did not work', description: notesError(cause), variant: 'error' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mx-auto max-w-2xl py-4">
      <Button variant="ghost" size="sm" className="mb-2 md:hidden" onClick={onBack}>
        <ChevronRightIcon className="size-4 rotate-180" />
        Back to pages
      </Button>
      <h2 className="text-fg text-lg font-semibold">Trash</h2>
      <p className="text-fg-muted mb-4 text-sm">
        Pages stay here for 30 days, then they are deleted for good. Pages in the Trash do not count
        towards your plan.
      </p>
      {loaded === 'loading' ? (
        <div className="text-fg-subtle flex items-center gap-2 text-sm">
          <Spinner label="Opening the Trash" /> Opening the Trash…
        </div>
      ) : typeof loaded === 'object' ? (
        <Alert tone="danger" title="The Trash could not be opened">
          <p>{loaded.failed}</p>
          <Button
            size="sm"
            className="mt-3"
            onClick={() => {
              setLoaded('loading');
              setAttempt((value) => value + 1);
            }}
          >
            Try again
          </Button>
        </Alert>
      ) : notebook.trash.length === 0 ? (
        <p className="text-fg-muted text-sm">The Trash is empty.</p>
      ) : (
        <ul className="divide-line border-line divide-y rounded-md border">
          {notebook.trash.map((page) => (
            <li key={page.wire.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <div className="text-fg truncate text-sm">
                  {page.title.icon ?? '📝'} {page.title.title || 'Untitled'}
                </div>
                {page.wire.deletedAt ? (
                  <div className="text-fg-subtle text-xs">
                    deleted {formatRelativeTime(page.wire.deletedAt)}
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  loading={busy === `restore:${page.wire.id}`}
                  onClick={() =>
                    void run(
                      `restore:${page.wire.id}`,
                      () => notesApi.restorePage(notebook.target, page.wire.id),
                      'Restored',
                    )
                  }
                >
                  Restore
                </Button>
                <Button
                  size="sm"
                  variant="danger-outline"
                  loading={busy === `purge:${page.wire.id}`}
                  onClick={() => setPurging(page)}
                >
                  Delete for good
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {notebook.refreshing ? <Spinner label="Refreshing" /> : null}
      <ConfirmDialog
        open={purging !== null}
        onOpenChange={(open) => {
          if (!open) setPurging(null);
        }}
        title={`Delete “${purging?.title.title || 'Untitled'}” for good?`}
        description={
          notebook.target.kind === 'org'
            ? 'The page and the pages inside it that you manage are deleted now, with their pictures, files and history; pages inside it that others manage move to the top level. This cannot be undone — not by you, and not by xecret.'
            : 'The page and the pages inside it are deleted now, with their pictures, files and history. This cannot be undone — not by you, and not by xecret.'
        }
        confirmLabel="Delete for good"
        onConfirm={async () => {
          const page = purging;
          if (page === null) return;
          setPurging(null);
          await run(
            `purge:${page.wire.id}`,
            () => notesApi.purgePage(notebook.target, page.wire.id),
            'Deleted for good',
          );
        }}
      />
    </div>
  );
}
