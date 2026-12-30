'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';

import { MAX_NOTE_FOLDER_DEPTH } from '@xecret/core/crypto/client';
import { cn } from '@/lib/cn';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  LockIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  Tooltip,
  TrashIcon,
  useToast,
} from '@/components/ui';
import { searchablePage } from './export';
import { FOLDER_COLORS, folderColor, NEW_FOLDER_TITLE, saveFolderTitle } from './folders';
import { MovePageDialog } from './move-page-dialog';
import { pageKey } from './notes-crypto';
import { ShareMembersDialog } from './share-members-dialog';
import * as notesApi from './notes-api';
import { notesError } from './notes-errors';
import { FolderPlusIcon, FolderSolidIcon, PaletteIcon } from './notes-icons';
import { relockPassed } from './relock';
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  sidebarWidthAfterKey,
} from './sidebar-width';
import { NOTE_TEMPLATES } from './templates';
import type { NoteTemplate } from './templates';
import {
  buildTree,
  canAddFolderInside,
  canMoveInto,
  isFolder,
  nextPosition,
  pagesInside,
} from './tree';
import type { NoteTree } from './tree';
import type { Notebook } from './use-notebook';
import type { NotePageItem } from './types';

/**
 * The notebook's sidebar: "New page" with its templates, "New folder", search,
 * pinned pages, and the tree — folders holding pages and other folders, five
 * levels deep at most, each folder with its own colour. Drag a page or a folder
 * onto a folder to put it inside, onto a page to put it beside that page, or
 * onto "Pages" for the top level; or use "Move to…", which needs no mouse.
 */

const DRAG_TYPE = 'text/x-note-page';

export interface NotesSidebarProps {
  notebook: Notebook;
  pageId: string | null;
  view: 'pages' | 'trash';
  onView: (view: 'pages' | 'trash') => void;
  openPage: (id: string | null) => void;
  create: (template?: NoteTemplate, parentId?: string | null) => Promise<void>;
}

export function NotesSidebar({
  notebook,
  pageId,
  view,
  onView,
  openPage,
  create,
}: NotesSidebarProps) {
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const [bodies, setBodies] = useState<Map<string, string>>(new Map());
  const [searchingBodies, setSearchingBodies] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<NotePageItem | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [sharing, setSharing] = useState<NotePageItem | null>(null);

  const items = notebook.pages;
  const tree = useMemo(() => buildTree(items), [items]);
  const pages = items.filter((item) => !isFolder(item));
  const pinned = pages
    .filter((page) => page.wire.pinned)
    .sort((a, b) => a.wire.position - b.wire.position);
  const canWrite = (item: NotePageItem | null) =>
    notebook.target.kind === 'personal' || (item !== null && item.wire.grant?.role !== 'viewer');

  const needle = query.trim().toLowerCase();
  const results = needle
    ? pages.filter(
        (page) =>
          page.title.title.toLowerCase().includes(needle) ||
          (bodies.get(page.wire.id)?.includes(needle) ?? false),
      )
    : [];

  async function searchInside(): Promise<void> {
    if (notebook.vault === null) return;
    const vault = notebook.vault;
    // The most recently edited first, and a bounded number: every body is a
    // request and a decryption. A page that asks for the passphrase is read
    // only once it was opened with it — search must not be the way round it.
    const toRead = [...pages]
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
    if (!canMoveInto(tree, id, parentId) || tree.parentOf(id) === parentId) return;
    try {
      await notesApi.movePage(notebook.target, id, {
        parentId,
        position: nextPosition(tree, parentId),
      });
      if (parentId !== null) expand(parentId);
      await notebook.reload();
    } catch (cause) {
      toast({ title: 'That could not be moved', description: notesError(cause), variant: 'error' });
    }
  }

  function expand(id: string): void {
    setCollapsed((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }

  function toggle(id: string): void {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function newFolder(parentId: string | null): Promise<void> {
    try {
      const id = await notebook.createPage({ kind: 'folder', parentId, title: NEW_FOLDER_TITLE });
      if (parentId !== null) expand(parentId);
      setRenaming(id);
    } catch (cause) {
      toast({
        title: 'The folder could not be made',
        description: notesError(cause),
        variant: 'error',
      });
    }
  }

  async function saveFolder(folder: NotePageItem, change: { title?: string; color?: string }) {
    try {
      await saveFolderTitle(notebook, folder, {
        title: change.title ?? folder.title.title,
        icon: null,
        color: change.color ?? folder.title.color ?? null,
      });
    } catch (cause) {
      toast({
        title: 'The folder could not be saved',
        description: notesError(cause),
        variant: 'error',
      });
      await notebook.reload();
    }
  }

  const rowProps = {
    tree,
    pageId,
    dragging,
    setDragging,
    onMove: (id: string, parentId: string | null) => void move(id, parentId),
  };

  const renderTree = (parent: string | null, depth: number): ReactNode =>
    (tree.children.get(parent) ?? []).map((item) =>
      isFolder(item) ? (
        <li key={item.wire.id}>
          <FolderRow
            {...rowProps}
            folder={item}
            depth={depth}
            collapsed={collapsed.has(item.wire.id)}
            renaming={renaming === item.wire.id}
            canEdit={canWrite(item)}
            canAddFolder={canAddFolderInside(tree, item.wire.id)}
            onToggle={() => toggle(item.wire.id)}
            onRename={() => setRenaming(item.wire.id)}
            onRenamed={(title) => {
              setRenaming(null);
              if (title !== null && title !== item.title.title) void saveFolder(item, { title });
            }}
            onColor={(color) => void saveFolder(item, { color })}
            onNewPage={() => {
              expand(item.wire.id);
              void create(undefined, item.wire.id);
            }}
            onNewFolder={() => void newFolder(item.wire.id)}
            onMoveTo={() => setMoving(item.wire.id)}
            {...(notebook.target.kind === 'org' ? { onShare: () => setSharing(item) } : {})}
            onDelete={() => setDeleting(item)}
          />
          {!collapsed.has(item.wire.id) && (tree.children.get(item.wire.id)?.length ?? 0) > 0 ? (
            <ul>{renderTree(item.wire.id, depth + 1)}</ul>
          ) : null}
        </li>
      ) : (
        <li key={item.wire.id}>
          <PageRow
            {...rowProps}
            page={item}
            depth={depth}
            canEdit={canWrite(item)}
            onOpen={() => openPage(item.wire.id)}
          />
        </li>
      ),
    );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3">
      <div className="flex gap-2">
        <NewPageMenu create={create} />
        <Tooltip content="New folder">
          <Button
            variant="secondary"
            className="shrink-0 px-2.5"
            aria-label="New folder"
            onClick={() => void newFolder(null)}
          >
            <FolderPlusIcon className="size-4" />
          </Button>
        </Tooltip>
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
                      {...rowProps}
                      page={page}
                      depth={0}
                      canEdit={false}
                      onOpen={() => openPage(page.wire.id)}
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
              {pages.some((page) => page.wire.relock && !relockPassed(page.wire.id))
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
                        {...rowProps}
                        page={page}
                        depth={0}
                        canEdit={false}
                        onOpen={() => openPage(page.wire.id)}
                      />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            <div
              onDragOver={(event) => {
                if (dragging && tree.parentOf(dragging) !== null) event.preventDefault();
              }}
              onDrop={(event) => {
                const id = event.dataTransfer.getData(DRAG_TYPE);
                if (id) void move(id, null);
              }}
            >
              <SectionLabel>{dragging ? 'Drop here for the top level' : 'Pages'}</SectionLabel>
            </div>
            {items.length === 0 ? (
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

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title={`Move “${deleting?.title.title || 'Untitled folder'}” to the Trash?`}
        description={
          deleting === null
            ? ''
            : pagesInside(tree, deleting.wire.id) === 0
              ? 'The folder goes to the Trash. You can restore it for 30 days.'
              : `The folder and the ${pagesInside(tree, deleting.wire.id)} ${
                  pagesInside(tree, deleting.wire.id) === 1 ? 'page' : 'pages'
                } inside it go to the Trash. You can restore them for 30 days.`
        }
        confirmLabel="Move to Trash"
        onConfirm={async () => {
          const folder = deleting;
          if (folder === null) return;
          setDeleting(null);
          try {
            await notesApi.trashPage(notebook.target, folder.wire.id);
            if (pageId !== null && tree.byId.has(pageId)) {
              // The open page went with the folder: show the notebook instead.
              const gone = new Set<string>();
              const walk = (id: string) => {
                gone.add(id);
                for (const child of tree.children.get(id) ?? []) walk(child.wire.id);
              };
              walk(folder.wire.id);
              if (gone.has(pageId)) openPage(null);
            }
            toast({ title: 'Moved to the Trash. You can restore it for 30 days.' });
            await notebook.reload();
          } catch (cause) {
            toast({ title: 'That did not work', description: notesError(cause), variant: 'error' });
          }
        }}
      />
      {sharing !== null && notebook.target.kind === 'org' ? (
        <FolderShareDialog
          notebook={notebook}
          orgId={notebook.target.orgId}
          folder={sharing}
          onClose={() => setSharing(null)}
        />
      ) : null}
      {moving !== null ? (
        <MovePageDialog
          notebook={notebook}
          pageId={moving}
          onClose={() => setMoving(null)}
          onMoved={() => {
            setMoving(null);
            void notebook.reload();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * A folder shared with members, in an organisation: its key is opened here and
 * handed to the usual sharing dialog, which seals it to each person chosen.
 * Pages made in the folder afterwards are shared with the same people
 * (`use-notebook.ts`); pages already in it keep their own sharing.
 */
function FolderShareDialog({
  notebook,
  orgId,
  folder,
  onClose,
}: {
  notebook: Notebook;
  orgId: string;
  folder: NotePageItem;
  onClose: () => void;
}) {
  const [key, setKey] = useState<Uint8Array | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const vault = notebook.vault;
  useEffect(() => {
    if (vault === null) return;
    let cancelled = false;
    pageKey(vault, folder.wire, null)
      .then((opened) => {
        if (!cancelled) setKey(opened);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setFailed(notesError(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [vault, folder.wire]);
  if (failed !== null) {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => (open ? undefined : onClose())}
        title="This folder could not be opened"
        description={failed}
        confirmLabel="Close"
        confirmVariant="primary"
        onConfirm={onClose}
      />
    );
  }
  if (key === null) return null;
  return (
    <ShareMembersDialog
      orgId={orgId}
      page={{ ...folder.wire, encBody: '' }}
      pageKey={key as Uint8Array<ArrayBuffer>}
      canManage={folder.wire.grant?.role === 'manager'}
      onClose={onClose}
      onChanged={() => void notebook.reload()}
    />
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="text-fg-subtle px-2 pt-1 pb-1 text-[0.6875rem] font-semibold tracking-wider uppercase">
      {children}
    </div>
  );
}

/* ── Rows ──────────────────────────────────────────────────────────────────── */

interface RowCommon {
  tree: NoteTree;
  pageId: string | null;
  dragging: string | null;
  setDragging: (id: string | null) => void;
  onMove: (id: string, parentId: string | null) => void;
}

const indent = (depth: number) => ({ paddingLeft: `${depth * 14 + 4}px` });

function dragProps(id: string, canEdit: boolean, setDragging: (id: string | null) => void) {
  return canEdit
    ? {
        draggable: true,
        onDragStart: (event: DragEvent) => {
          event.dataTransfer.setData(DRAG_TYPE, id);
          event.dataTransfer.effectAllowed = 'move';
          setDragging(id);
        },
        onDragEnd: () => setDragging(null),
      }
    : {};
}

function PageRow({
  tree,
  page,
  depth,
  pageId,
  dragging,
  setDragging,
  onMove,
  canEdit,
  onOpen,
}: RowCommon & {
  page: NotePageItem;
  depth: number;
  canEdit: boolean;
  onOpen: () => void;
}) {
  const [over, setOver] = useState(false);
  // Dropped on a page: beside it, in the same folder.
  const besideTarget = tree.parentOf(page.wire.id);
  const accepts =
    dragging !== null &&
    dragging !== page.wire.id &&
    tree.parentOf(dragging) !== besideTarget &&
    canMoveInto(tree, dragging, besideTarget);

  return (
    <div
      className={cn(
        'group flex items-center gap-1 rounded-md pr-1 text-sm',
        page.wire.id === pageId
          ? 'bg-surface-active text-fg'
          : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
        over && 'ring-accent ring-2',
      )}
      style={indent(depth)}
      {...dragProps(page.wire.id, canEdit, setDragging)}
      onDragOver={(event) => {
        if (!accepts) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const id = event.dataTransfer.getData(DRAG_TYPE);
        if (id && accepts) {
          event.stopPropagation();
          onMove(id, besideTarget);
        }
      }}
    >
      <span className="size-5 shrink-0" aria-hidden />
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
    </div>
  );
}

function FolderRow({
  tree,
  folder,
  depth,
  dragging,
  setDragging,
  onMove,
  collapsed,
  renaming,
  canEdit,
  canAddFolder,
  onToggle,
  onRename,
  onRenamed,
  onColor,
  onNewPage,
  onNewFolder,
  onMoveTo,
  onShare,
  onDelete,
}: RowCommon & {
  folder: NotePageItem;
  depth: number;
  collapsed: boolean;
  renaming: boolean;
  canEdit: boolean;
  canAddFolder: boolean;
  onToggle: () => void;
  onRename: () => void;
  onRenamed: (title: string | null) => void;
  onColor: (color: string) => void;
  onNewPage: () => void;
  onNewFolder: () => void;
  onMoveTo: () => void;
  /** Organisations only: share the folder, and with it the pages made in it from now on. */
  onShare?: () => void;
  onDelete: () => void;
}) {
  const [over, setOver] = useState(false);
  const id = folder.wire.id;
  const accepts = dragging !== null && dragging !== id && canMoveInto(tree, dragging, id);
  const color = folderColor(folder.title.color);
  const count = pagesInside(tree, id);
  const hasChildren = (tree.children.get(id)?.length ?? 0) > 0;

  return (
    <div
      className={cn(
        'group text-fg-muted hover:bg-surface-hover hover:text-fg flex items-center gap-1 rounded-md pr-1 text-sm',
        over && 'ring-accent bg-accent-tint ring-2',
      )}
      style={indent(depth)}
      {...(renaming ? {} : dragProps(id, canEdit, setDragging))}
      onDragOver={(event) => {
        if (!accepts) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        const dropped = event.dataTransfer.getData(DRAG_TYPE);
        if (dropped && accepts) {
          event.stopPropagation();
          onMove(dropped, id);
        }
      }}
    >
      <button
        type="button"
        className={cn(
          'text-fg-subtle hover:bg-surface-active flex size-5 shrink-0 items-center justify-center rounded',
          !hasChildren && 'opacity-40',
        )}
        onClick={onToggle}
        aria-label={collapsed ? 'Open folder' : 'Close folder'}
        aria-expanded={!collapsed}
      >
        {collapsed ? (
          <ChevronRightIcon className="size-3.5" />
        ) : (
          <ChevronDownIcon className="size-3.5" />
        )}
      </button>
      {renaming ? (
        <RenameField initial={folder.title.title} onDone={onRenamed} />
      ) : (
        <button
          type="button"
          onClick={onToggle}
          onDoubleClick={canEdit ? onRename : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-left"
          aria-expanded={!collapsed}
        >
          <FolderSolidIcon className={cn('size-4 shrink-0', color.text)} />
          <span className="text-fg truncate font-medium">
            {folder.title.title || 'Untitled folder'}
          </span>
          {count > 0 ? <span className="text-fg-subtle shrink-0 text-xs">{count}</span> : null}
        </button>
      )}
      {canEdit && !renaming ? (
        <div className="flex shrink-0 items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
          <Tooltip content="New page in this folder">
            <button
              type="button"
              className="text-fg-subtle hover:text-fg hover:bg-surface-active rounded p-0.5 focus-visible:opacity-100"
              onClick={onNewPage}
              aria-label={`New page in ${folder.title.title || 'this folder'}`}
            >
              <PlusIcon className="size-3.5" />
            </button>
          </Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="text-fg-subtle hover:text-fg hover:bg-surface-active rounded p-0.5"
                aria-label={`${folder.title.title || 'Folder'} options`}
              >
                <MoreHorizontalIcon className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuItem onSelect={onNewPage}>New page</DropdownMenuItem>
              <DropdownMenuItem onSelect={onNewFolder} disabled={!canAddFolder}>
                {canAddFolder
                  ? 'New folder inside'
                  : `New folder (${MAX_NOTE_FOLDER_DEPTH} levels at most)`}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <PaletteIcon className="mr-2 size-4" /> Colour
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-44">
                  <DropdownMenuLabel>Folder colour</DropdownMenuLabel>
                  {FOLDER_COLORS.map((option) => (
                    <DropdownMenuItem key={option.id} onSelect={() => onColor(option.id)}>
                      <span className={cn('mr-2 size-3 rounded-full', option.swatch)} aria-hidden />
                      {option.label}
                      {option.id === color.id ? (
                        <span className="text-fg-subtle ml-auto text-xs">Current</span>
                      ) : null}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuItem onSelect={onMoveTo}>Move to…</DropdownMenuItem>
              {onShare ? (
                <DropdownMenuItem onSelect={onShare}>Share with members</DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-danger-text" onSelect={onDelete}>
                Move to Trash
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}
    </div>
  );
}

/** A folder's name, edited in place: Enter or leaving saves, Escape keeps the old name. */
function RenameField({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (title: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);
  const finish = (title: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(title === null ? null : title.trim() || initial);
  };
  return (
    <input
      autoFocus
      value={value}
      maxLength={120}
      aria-label="Folder name"
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') finish(value);
        if (event.key === 'Escape') finish(null);
      }}
      className="border-accent bg-surface text-fg my-0.5 h-7 min-w-0 flex-1 rounded-md border px-1.5 text-sm outline-none"
    />
  );
}

/* ── New page ──────────────────────────────────────────────────────────────── */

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
    <div className="flex min-w-0 flex-1">
      <Button
        variant="primary"
        className="min-w-0 flex-1 rounded-r-none"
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

/* ── Width ─────────────────────────────────────────────────────────────────── */

/** The sidebar's right edge: drag it, or focus it and use the arrow keys. */
export function SidebarResizer({
  width,
  onWidthChange,
}: {
  width: number;
  onWidthChange: (width: number) => void;
}) {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_WIDTH_MIN}
      aria-valuemax={SIDEBAR_WIDTH_MAX}
      aria-valuetext={`${width} pixels wide`}
      tabIndex={0}
      title="Drag to resize the sidebar. Double-click for the default width."
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { startX: event.clientX, startWidth: width };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start === null) return;
        onWidthChange(start.startWidth + (event.clientX - start.startX));
      }}
      onPointerUp={(event) => {
        drag.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const next = sidebarWidthAfterKey(width, event.key, event.shiftKey);
        if (next === null) return;
        event.preventDefault();
        onWidthChange(next);
      }}
      onDoubleClick={() => onWidthChange(SIDEBAR_WIDTH_DEFAULT)}
      className="group/resize absolute top-0 right-0 bottom-0 z-10 hidden w-3 translate-x-1/2 cursor-col-resize touch-none items-center justify-center md:flex"
    >
      <span
        aria-hidden="true"
        className="group-hover/resize:bg-accent group-focus-visible/resize:bg-accent h-10 w-0.5 rounded-full bg-transparent transition-colors"
      />
    </div>
  );
}
