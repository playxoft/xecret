'use client';

import { useEffect, useState } from 'react';

import { cn } from '@/lib/cn';
import { formatRelativeTime } from '@/lib/format';
import {
  Alert,
  Button,
  CheckIcon,
  CopyIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  EyeIcon,
  EyeOffIcon,
  Spinner,
  useToast,
} from '@/components/ui';
import { scheduleClipboardClear } from './editor/clipboard';
import type { FileLoader } from './editor/file-nodes';
import { plainText, toMarkdown } from './doc-markdown';
import { DocView } from './doc-view';
import { notesError } from './notes-errors';
import type { NoteDoc, NoteTitle } from './types';

/**
 * "This page was changed somewhere else": the two versions side by side —
 * what is on this screen and was not saved, and what was saved elsewhere —
 * with the blocks that differ marked, so a person can see what they would
 * keep and what they would lose before choosing.
 *
 * A choice, not a merge: one version is kept whole. Either can also be copied
 * out in full, or saved as a page of its own first, so nothing has to be lost
 * to pick the other.
 */

export interface PageVersion {
  title: NoteTitle;
  doc: NoteDoc;
}

type Side = 'mine' | 'theirs';

export interface ConflictDialogProps {
  mine: PageVersion;
  loadTheirs: () => Promise<PageVersion & { updatedAt: string }>;
  load: FileLoader | undefined;
  onUse: (side: Side) => Promise<void>;
  onDuplicate: (version: PageVersion, side: Side) => Promise<void>;
  onClose: () => void;
}

/** Each top-level block, and whether the other version has the same block. */
function marked(doc: NoteDoc, other: NoteDoc): { block: NoteDoc; differs: boolean }[] {
  const signature = (block: NoteDoc) =>
    `${block.type}|${JSON.stringify(block.attrs ?? {})}|${plainText({ type: 'doc', content: [block] })}`;
  const remaining = new Map<string, number>();
  for (const block of other.content ?? []) {
    const key = signature(block);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return (doc.content ?? []).map((block) => {
    const key = signature(block);
    const left = remaining.get(key) ?? 0;
    if (left > 0) remaining.set(key, left - 1);
    return { block, differs: left === 0 };
  });
}

export function ConflictDialog({
  mine,
  loadTheirs,
  load,
  onUse,
  onDuplicate,
  onClose,
}: ConflictDialogProps) {
  const { toast } = useToast();
  const [theirs, setTheirs] = useState<(PageVersion & { updatedAt: string }) | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState<Side | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    loadTheirs()
      .then((version) => {
        if (!cancelled) setTheirs(version);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setFailure(cause);
      });
    return () => {
      cancelled = true;
    };
    // Read when the comparison opens, and again on Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  async function copyAll(version: PageVersion, side: Side): Promise<void> {
    const text = toMarkdown(version.title.title, version.doc);
    try {
      await navigator.clipboard.writeText(text);
      scheduleClipboardClear();
      setCopied(side);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      toast({
        title: 'Your browser did not allow copying',
        description: 'Select the text in the comparison and copy it yourself.',
        variant: 'error',
      });
    }
  }

  async function run(id: string, action: () => Promise<void>): Promise<void> {
    setBusy(id);
    try {
      await action();
    } catch (cause) {
      toast({ title: 'That did not work', description: notesError(cause), variant: 'error' });
    } finally {
      setBusy(null);
    }
  }

  const column = (side: Side, version: PageVersion, other: PageVersion | null, caption: string) => {
    // Without the other version to compare with, nothing is marked.
    const blocks = other
      ? marked(version.doc, other.doc)
      : (version.doc.content ?? []).map((block) => ({ block, differs: false }));
    const changed = blocks.filter((entry) => entry.differs).length;
    const titleDiffers = other !== null && version.title.title !== other.title.title;
    const tone =
      side === 'mine' ? 'border-emerald-500 bg-emerald-500/10' : 'border-amber-500 bg-amber-500/10';
    return (
      <section className="border-line flex min-h-0 flex-col rounded-lg border">
        <header className="border-line flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <div>
            <h3 className="text-fg text-sm font-semibold">
              {side === 'mine' ? 'Your version' : 'The saved version'}
            </h3>
            <p className="text-fg-muted text-xs">
              {caption}
              {changed > 0 ? ` · ${changed} ${changed === 1 ? 'block' : 'blocks'} differ` : ''}
            </p>
          </div>
          <span
            className={cn(
              'size-2.5 rounded-full',
              side === 'mine' ? 'bg-emerald-500' : 'bg-amber-500',
            )}
            aria-hidden
          />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <h4
            className={cn(
              'text-fg mb-3 rounded px-1 text-xl font-bold',
              titleDiffers && `border-l-2 ${tone}`,
            )}
          >
            {version.title.icon ? `${version.title.icon} ` : ''}
            {version.title.title || 'Untitled'}
          </h4>
          {blocks.length === 0 ? (
            <p className="text-fg-subtle text-sm">This version is empty.</p>
          ) : (
            blocks.map(({ block, differs }, index) => (
              <div key={index} className={cn('rounded-sm px-1', differs && `border-l-2 ${tone}`)}>
                {differs ? (
                  <span className="sr-only">
                    {side === 'mine' ? 'Only in your version:' : 'Only in the saved version:'}
                  </span>
                ) : null}
                <DocView
                  doc={{ type: 'doc', content: [block] }}
                  load={load}
                  revealSecrets={reveal}
                  className="note-prose-compact py-1"
                />
              </div>
            ))
          )}
        </div>
        <footer className="border-line flex flex-wrap items-center gap-2 border-t px-4 py-3">
          <Button size="sm" variant="ghost" onClick={() => void copyAll(version, side)}>
            {copied === side ? <CheckIcon className="size-4" /> : <CopyIcon className="size-4" />}
            {copied === side ? 'Copied' : 'Copy all'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={busy === `duplicate:${side}`}
            disabled={busy !== null}
            onClick={() => void run(`duplicate:${side}`, () => onDuplicate(version, side))}
          >
            Duplicate as a new page
          </Button>
          <Button
            size="sm"
            variant="primary"
            className="ml-auto"
            loading={busy === `use:${side}`}
            disabled={busy !== null}
            onClick={() => void run(`use:${side}`, () => onUse(side))}
          >
            {side === 'mine' ? 'Keep mine' : 'Keep theirs'}
          </Button>
        </footer>
      </section>
    );
  };

  return (
    <Dialog open onOpenChange={(open) => (open || busy !== null ? undefined : onClose())}>
      <DialogContent className="flex h-[min(90dvh,56rem)] max-w-6xl flex-col">
        <DialogHeader>
          <DialogTitle>Compare the two versions</DialogTitle>
          <DialogDescription>
            This page was saved somewhere else while you were writing. Keep one version whole — copy
            or duplicate the other first if you want to keep anything from it. Blocks that are not
            in the other version are marked{' '}
            <span className="text-emerald-600 dark:text-emerald-400">green in yours</span> and{' '}
            <span className="text-amber-600 dark:text-amber-400">amber in the saved one</span>.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex justify-end">
            <Button size="sm" variant="ghost" onClick={() => setReveal((on) => !on)}>
              {reveal ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
              {reveal ? 'Hide secrets' : 'Show secrets'}
            </Button>
          </div>
          {failure !== null ? (
            <>
              <Alert tone="danger" title="The saved version could not be opened">
                <p>{notesError(failure)}</p>
                <Button
                  size="sm"
                  className="mt-3"
                  onClick={() => {
                    setFailure(null);
                    setAttempt((value) => value + 1);
                  }}
                >
                  Try again
                </Button>
              </Alert>
              {/* Yours is still here to copy, duplicate or keep. */}
              <div className="grid min-h-0 flex-1 gap-3">
                {column('mine', mine, null, 'On this screen, not saved')}
              </div>
            </>
          ) : theirs === null ? (
            <div className="text-fg-muted flex items-center gap-2 text-sm">
              <Spinner label="Decrypting" /> Decrypting the saved version…
            </div>
          ) : (
            <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-2">
              {column('mine', mine, theirs, 'On this screen, not saved')}
              {column('theirs', theirs, mine, `Saved ${formatRelativeTime(theirs.updatedAt)}`)}
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
