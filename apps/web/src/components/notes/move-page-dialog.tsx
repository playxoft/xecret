'use client';

import { useMemo, useState } from 'react';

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
import * as notesApi from './notes-api';
import { notesError } from './notes-errors';
import type { Notebook } from './use-notebook';

/**
 * Moving a page under another, or to the top level, from a list — the way to
 * move pages for a keyboard, a screen reader or a touch screen, where dragging
 * in the sidebar is out of reach.
 *
 * Offered as places: every page this person can edit, except the page itself
 * and the pages inside it, which would make a loop the server refuses anyway.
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
  const pages = notebook.pages;
  const moving = pages.find((page) => page.wire.id === pageId) ?? null;

  const ids = useMemo(() => new Set(pages.map((page) => page.wire.id)), [pages]);

  /** The page and everything inside it, at any depth. */
  const inside = useMemo(() => {
    const blocked = new Set([pageId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const page of pages) {
        const parent = page.wire.parentId;
        if (parent !== null && blocked.has(parent) && !blocked.has(page.wire.id)) {
          blocked.add(page.wire.id);
          grew = true;
        }
      }
    }
    return blocked;
  }, [pages, pageId]);

  const needle = query.trim().toLowerCase();
  const places = pages
    .filter((page) => !inside.has(page.wire.id) && !page.locked)
    .filter((page) => notebook.target.kind === 'personal' || page.wire.grant?.role !== 'viewer')
    .filter((page) => needle === '' || page.title.title.toLowerCase().includes(needle))
    .sort((a, b) => (a.title.title || 'Untitled').localeCompare(b.title.title || 'Untitled'))
    .slice(0, 50);

  const currentParent =
    moving?.wire.parentId !== null &&
    moving?.wire.parentId !== undefined &&
    ids.has(moving.wire.parentId)
      ? moving.wire.parentId
      : null;

  async function moveTo(parentId: string | null): Promise<void> {
    // Last among its new siblings, as a drop in the sidebar puts it.
    const siblings = pages.filter((page) => {
      const parent =
        page.wire.parentId !== null && ids.has(page.wire.parentId) ? page.wire.parentId : null;
      return parent === parentId;
    });
    const position = siblings.reduce((max, page) => Math.max(max, page.wire.position), 0) + 1;
    setBusy(parentId ?? 'top');
    try {
      await notesApi.movePage(notebook.target, pageId, { parentId, position });
      toast({ title: 'Page moved' });
      onMoved();
    } catch (cause) {
      toast({
        title: 'The page could not be moved',
        description: notesError(cause),
        variant: 'error',
      });
    } finally {
      setBusy(null);
    }
  }

  const row = (key: string, label: string, parentId: string | null) => {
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
          <span className="truncate">{label}</span>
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
          <DialogDescription>Choose the page to put it inside, or the top level.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a page"
            aria-label="Find a page to move it into"
          />
          <ul className="-mx-1 max-h-80 overflow-y-auto" aria-label="Places to move the page">
            {needle === '' ? row('top', 'Top level', null) : null}
            {places.map((page) =>
              row(
                page.wire.id,
                `${page.title.icon ?? '📝'} ${page.title.title || 'Untitled'}`,
                page.wire.id,
              ),
            )}
            {places.length === 0 && needle !== '' ? (
              <li className="text-fg-muted px-3 py-2 text-sm">No page matches.</li>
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
