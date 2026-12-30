'use client';

import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  useToast,
} from '@/components/ui';
import { cn } from '@/lib/cn';
import { folderColor } from './folders';
import * as notesApi from './notes-api';
import { notesError } from './notes-errors';
import { FolderSolidIcon } from './notes-icons';
import { buildTree, canMoveInto, foldersAbove, isFolder, nextPosition } from './tree';
import type { Notebook } from './use-notebook';

/**
 * Moving a page or a folder into a folder, or to the top level, from a list —
 * the way to move things for a keyboard, a screen reader or a touch screen,
 * where dragging in the sidebar is out of reach.
 *
 * Offered as places: every folder this person can edit that would take it —
 * not the folder itself or one inside it, and not one where a moved folder
 * would end up more than five levels deep. Each shows the folders above it, so
 * two folders called "Bank" can be told apart.
 */
export function MovePageDialog({
  notebook,
  pageId,
  onClose,
  onMoved,
}: {
  notebook: Notebook;
  pageId: string;
  onClose: () => void;
  onMoved: () => void;
}) {
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const tree = useMemo(() => buildTree(notebook.pages), [notebook.pages]);
  const moving = tree.byId.get(pageId) ?? null;
  const currentParent = tree.parentOf(pageId);

  const needle = query.trim().toLowerCase();
  const places = notebook.pages
    .filter((item) => isFolder(item) && !item.locked && canMoveInto(tree, pageId, item.wire.id))
    .filter((item) => notebook.target.kind === 'personal' || item.wire.grant?.role !== 'viewer')
    .map((item) => ({
      item,
      path: foldersAbove(tree, item.wire.id)
        .map((folder) => folder.title.title || 'Untitled folder')
        .join(' › '),
    }))
    .filter(
      ({ item, path }) =>
        needle === '' ||
        item.title.title.toLowerCase().includes(needle) ||
        path.toLowerCase().includes(needle),
    )
    .sort((a, b) =>
      `${a.path} › ${a.item.title.title}`.localeCompare(`${b.path} › ${b.item.title.title}`),
    )
    .slice(0, 50);

  async function moveTo(parentId: string | null): Promise<void> {
    // Last among its new siblings, as a drop in the sidebar puts it.
    const position = nextPosition(tree, parentId);
    setBusy(parentId ?? 'top');
    try {
      await notesApi.movePage(notebook.target, pageId, { parentId, position });
      toast({ title: 'Moved' });
      onMoved();
    } catch (cause) {
      toast({
        title: 'That could not be moved',
        description: notesError(cause),
        variant: 'error',
      });
    } finally {
      setBusy(null);
    }
  }

  const row = (
    key: string,
    label: ReactNode,
    parentId: string | null,
    path: string | null = null,
  ) => {
    const here = parentId === currentParent;
    return (
      <li key={key}>
        <button
          type="button"
          disabled={here || busy !== null}
          onClick={() => void moveTo(parentId)}
          className={cn(
            'flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-sm',
            'hover:bg-surface-hover focus-visible:bg-surface-hover disabled:cursor-default',
            here ? 'text-fg-subtle' : 'text-fg',
          )}
        >
          <span className="flex min-w-0 flex-col">
            <span className="flex min-w-0 items-center gap-2 truncate">{label}</span>
            {path ? <span className="text-fg-subtle truncate text-xs">in {path}</span> : null}
          </span>
          {here ? <span className="text-fg-subtle shrink-0 text-xs">It is here now</span> : null}
          {busy === (parentId ?? 'top') ? (
            <span className="text-fg-subtle shrink-0 text-xs">Moving…</span>
          ) : null}
        </button>
      </li>
    );
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Move “{moving?.title.title || 'Untitled'}”</DialogTitle>
          <DialogDescription>Choose a folder to put it in, or the top level.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a folder"
            aria-label="Find a folder to move it into"
          />
          <ul className="-mx-1 max-h-80 overflow-y-auto" aria-label="Places to move it">
            {needle === '' ? row('top', 'Top level', null) : null}
            {places.map(({ item, path }) =>
              row(
                item.wire.id,
                <>
                  <FolderSolidIcon
                    className={cn('size-4 shrink-0', folderColor(item.title.color).text)}
                  />
                  <span className="truncate">{item.title.title || 'Untitled folder'}</span>
                </>,
                item.wire.id,
                path === '' ? null : path,
              ),
            )}
            {places.length === 0 ? (
              <li className="text-fg-muted px-3 py-2 text-sm">
                {needle === ''
                  ? 'No folders yet. Make one with the folder button beside “New page”.'
                  : 'No folder matches.'}
              </li>
            ) : null}
          </ul>
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
