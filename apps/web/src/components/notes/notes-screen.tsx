'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';

import { isApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatRelativeTime } from '@/lib/format';
import { appPath } from '@/app/(dashboard)/_lib/paths';
import {
  Alert,
  Button,
  ConfirmDialog,
  ChevronRightIcon,
  LockIcon,
  PlusIcon,
  SettingsIcon,
  Skeleton,
  Spinner,
  useToast,
} from '@/components/ui';
import { DELETE_NOTES_PARAM, DeleteNotebookDialog } from './delete-notebook-dialog';
import { folderColor } from './folders';
import { formatBytes } from './image-processing';
import { ModeChooser } from './mode-chooser';
import * as notesApi from './notes-api';
import { createNotebook, switchToPrivate } from './notebook-modes';
import { NotePage } from './note-page';
import { notesError } from './notes-errors';
import { NotesSettingsDialog } from './notes-settings-dialog';
import { FolderSolidIcon } from './notes-icons';
import { NotesSidebar, SidebarResizer } from './sidebar';
import { useSidebarWidth } from './sidebar-width';
import { NOTE_TEMPLATES } from './templates';
import type { NoteTemplate } from './templates';
import { useNotebook } from './use-notebook';
import { buildTree, isFolder } from './tree';
import type { Notebook } from './use-notebook';
import type { NotePageItem, NotesTarget, RecoveryMode } from './types';

/**
 * Secret Notes: the whole screen — a person's own notebook at `/app/notes`, or
 * an organisation's shared one at `/app/{org}/notes`.
 *
 * On the left, folders and pages as a tree (pinned pages first), a search
 * box, "New page" with ready-made templates and "New folder"; the sidebar is
 * as wide as it was last dragged. On the right, the open page. The screen is
 * exactly as tall as the window: the sidebar and the page scroll on their own,
 * and the header stays where it is. `?page=<id>` says which, so the back button and a bookmark work, and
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

  // Back from signing in again to delete every note: carry on where it left
  // off, but only for the account that started it.
  const resumeDelete =
    notebook.target.kind === 'personal' &&
    notebook.vault !== null &&
    search.get(DELETE_NOTES_PARAM) === notebook.vault.userId;
  const endResumedDelete = useCallback(() => {
    const next = new URLSearchParams(search.toString());
    next.delete(DELETE_NOTES_PARAM);
    const query = next.toString();
    router.replace(query === '' ? pathname : `${pathname}?${query}`);
  }, [router, pathname, search]);
  // A different account came back from the sign-in: say so, delete nothing,
  // and drop the marker so it does not follow every page opened from here.
  const { toast } = useToast();
  const strayDelete =
    search.get(DELETE_NOTES_PARAM) !== null && notebook.vault !== null && !resumeDelete;
  useEffect(() => {
    if (!strayDelete) return;
    toast({
      title: 'Nothing was deleted',
      description:
        'You started deleting your notes, then signed in as a different account. Start again from Settings if you still want to.',
      variant: 'error',
    });
    endResumedDelete();
  }, [strayDelete, toast, endResumedDelete]);

  return (
    <div
      className={cn(
        // The shell pads its content; the notes take the whole area instead,
        // and exactly the window's height, so nothing but the panes scrolls.
        '-mx-4 -my-6 flex h-[calc(100dvh-var(--topbar-height))] flex-col overflow-hidden sm:-mx-6 sm:-my-8',
        // Printed, the page runs its full length, not one window's height.
        'print:m-0 print:block print:h-auto print:overflow-visible',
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
      {resumeDelete && notebook.vault !== null ? (
        <DeleteNotebookDialog
          userId={notebook.vault.userId}
          resumed
          onClose={endResumedDelete}
          onDeleted={async () => {
            endResumedDelete();
            await notebook.reload();
          }}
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
    <header className="border-line flex shrink-0 items-center gap-3 border-b px-4 py-2.5 sm:px-6 print:hidden">
      {ready ? (
        <Button variant="ghost" size="sm" className="shrink-0 md:hidden" onClick={onToggleTree}>
          Pages
        </Button>
      ) : null}
      <div className="min-w-0 flex-1">
        <h1 className="text-fg flex items-center gap-2 text-base font-semibold sm:text-lg">
          <LockIcon className="text-accent-text size-4 shrink-0" />
          <span className="truncate">{heading}</span>
        </h1>
        <p className="text-fg-muted hidden truncate text-xs sm:block">
          End-to-end encrypted.{' '}
          {notebook.target.kind === 'personal'
            ? 'Only you can read these pages.'
            : 'Each page is readable only by the people it is shared with.'}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-3">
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
        <div
          className="bg-line-strong mt-1 h-2 overflow-hidden rounded-full"
          role="progressbar"
          aria-label="Pages used"
          aria-valuenow={usage.pages.used}
          aria-valuemin={0}
          aria-valuemax={pagesLimit}
        >
          <div
            className={cn(
              'h-full rounded-full',
              ratio >= 1 ? 'bg-danger' : ratio >= 0.8 ? 'bg-warning' : 'bg-accent',
            )}
            // Any use at all shows as a sliver: 3 of 2,000 pages is not nothing.
            style={{ width: `${usage.pages.used > 0 ? Math.max(3, ratio * 100) : 0}%` }}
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
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
        I can’t get it back — start a new notebook
      </Button>
      {confirming && notebook.vault !== null ? (
        <DeleteNotebookDialog
          userId={notebook.vault.userId}
          resumed={false}
          title="Delete your old notebook?"
          onClose={() => setConfirming(false)}
          onDeleted={async () => {
            setConfirming(false);
            await notebook.reload();
          }}
        />
      ) : null}
    </>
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
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();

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
    <div className="flex min-h-0 flex-1 print:block">
      <aside
        className={cn(
          'border-line bg-canvas-inset relative w-full shrink-0 border-r md:block md:w-(--notes-sidebar) print:hidden',
          // On a phone, one column at a time: the tree, or what it opened —
          // a page, or the Trash.
          showTree || (pageId === null && !trashShown) ? 'block' : 'hidden',
        )}
        style={{ '--notes-sidebar': `${sidebarWidth}px` } as CSSProperties}
      >
        <NotesSidebar
          notebook={notebook}
          pageId={pageId}
          view={trashShown ? 'trash' : 'pages'}
          onView={changeView}
          openPage={showPage}
          create={create}
        />
        <SidebarResizer width={sidebarWidth} onWidthChange={setSidebarWidth} />
      </aside>
      <main
        className={cn(
          // Relative: the page's floating menus are placed in, scroll with and
          // are clipped by this pane, not the window.
          'relative min-w-0 flex-1 overflow-y-auto px-4 py-4 sm:px-8 print:overflow-visible print:p-0',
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
        ) : current && isFolder(current) ? (
          <FolderOverview
            notebook={notebook}
            folder={current}
            openPage={showPage}
            onNewPage={() => void create(undefined, current.wire.id)}
          />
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
  const recent = notebook.pages
    .filter((page) => !isFolder(page))
    .sort((a, b) => b.wire.updatedAt.localeCompare(a.wire.updatedAt))
    .slice(0, 6);
  // Always an even number of cards, so every row is full: an odd count is
  // made even with a "New page" card. Six fill three columns; fewer, two.
  const withNewCard = recent.length % 2 === 1;
  const cards = recent.length + (withNewCard ? 1 : 0);

  return (
    <div className="mx-auto max-w-3xl py-6">
      {recent.length > 0 ? (
        <section className="mb-10">
          <h2 className="text-fg mb-3 text-sm font-semibold">Recently edited</h2>
          <div className={cn('grid gap-3 sm:grid-cols-2', cards === 6 && 'lg:grid-cols-3')}>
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
            {withNewCard ? (
              <button
                type="button"
                onClick={() => void create()}
                className="border-line text-fg-muted hover:border-line-strong hover:bg-surface-hover hover:text-fg flex flex-col justify-center rounded-lg border border-dashed p-4 text-left transition-colors"
              >
                <PlusIcon className="mb-2 size-6" />
                <div className="text-sm font-medium">New page</div>
                <div className="text-fg-subtle text-xs">Start a blank page</div>
              </button>
            ) : null}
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

/** A folder opened by its address: what is inside it, one click from each. */
function FolderOverview({
  notebook,
  folder,
  openPage,
  onNewPage,
}: {
  notebook: Notebook;
  folder: NotePageItem;
  openPage: (id: string | null) => void;
  onNewPage: () => void;
}) {
  const tree = useMemo(() => buildTree(notebook.pages), [notebook.pages]);
  const inside = tree.children.get(folder.wire.id) ?? [];
  return (
    <div className="mx-auto max-w-3xl py-6">
      <h2 className="text-fg flex items-center gap-3 text-2xl font-bold">
        <FolderSolidIcon className={cn('size-7', folderColor(folder.title.color).text)} />
        {folder.title.title || 'Untitled folder'}
      </h2>
      <p className="text-fg-muted mt-1 text-sm">
        {inside.length === 0
          ? 'This folder is empty.'
          : `${inside.length} ${inside.length === 1 ? 'item' : 'items'} inside.`}
      </p>
      {inside.length > 0 ? (
        <ul className="divide-line border-line mt-5 divide-y rounded-lg border">
          {inside.map((item) => (
            <li key={item.wire.id}>
              <button
                type="button"
                onClick={() => openPage(item.wire.id)}
                className="hover:bg-surface-hover flex w-full items-center gap-3 px-4 py-3 text-left text-sm"
              >
                {isFolder(item) ? (
                  <FolderSolidIcon className={cn('size-4', folderColor(item.title.color).text)} />
                ) : (
                  <span>{item.title.icon ?? '📝'}</span>
                )}
                <span className="text-fg flex-1 truncate">
                  {item.title.title || (isFolder(item) ? 'Untitled folder' : 'Untitled')}
                </span>
                <span className="text-fg-subtle text-xs">
                  edited {formatRelativeTime(item.wire.updatedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <Button className="mt-5" onClick={onNewPage}>
        <PlusIcon className="size-4" />
        New page in this folder
      </Button>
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
                <div className="text-fg flex items-center gap-1.5 truncate text-sm">
                  {isFolder(page) ? (
                    <FolderSolidIcon
                      className={cn('size-4 shrink-0', folderColor(page.title.color).text)}
                    />
                  ) : (
                    <span>{page.title.icon ?? '📝'}</span>
                  )}
                  <span className="truncate">
                    {page.title.title || (isFolder(page) ? 'Untitled folder' : 'Untitled')}
                  </span>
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
        title={`Delete “${purging?.title.title || (purging && isFolder(purging) ? 'Untitled folder' : 'Untitled')}” for good?`}
        description={
          purging && isFolder(purging)
            ? notebook.target.kind === 'org'
              ? 'The folder and what is inside it that you manage are deleted now, pages with their pictures, files and history; anything inside that others manage moves to the top level. This cannot be undone — not by you, and not by xecret.'
              : 'The folder and everything inside it are deleted now, pages with their pictures, files and history. This cannot be undone — not by you, and not by xecret.'
            : 'The page is deleted now, with its pictures, files and history. This cannot be undone — not by you, and not by xecret.'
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
