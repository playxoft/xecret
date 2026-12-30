'use client';

import { useEffect, useState } from 'react';

import type { Bytes } from '@xecret/core/crypto/client';
import { formatAbsoluteTime, formatRelativeTime } from '@/lib/format';
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner,
} from '@/components/ui';
import { cn } from '@/lib/cn';
import { DocView } from './doc-view';
import * as notesApi from './notes-api';
import { notesError } from './notes-errors';
import { decryptBody, decryptTitle } from './notes-crypto';
import type { FileRef } from './notes-crypto';
import type { Notebook } from './use-notebook';
import type { NoteDoc, NoteTitle, PageWire, VersionWire } from './types';

/**
 * A page's earlier versions: what it said, and the way back to it.
 *
 * A version is kept at most every quarter of an hour of editing, and the plan
 * decides how many (Free 5, Pro 100, Team 250, Enterprise 1,000). Each is the
 * ciphertext as it was stored, so it opens only with the page key of its time;
 * a page given a new key starts a fresh history.
 */

export interface HistoryDialogProps {
  notebook: Notebook;
  page: PageWire;
  pageKey: Bytes;
  canRestore: boolean;
  load: ((ref: FileRef, mime: string) => Promise<Blob>) | undefined;
  onClose: () => void;
  onRestore: (doc: NoteDoc, title: NoteTitle) => Promise<void>;
}

interface OpenedVersion {
  id: string;
  title: NoteTitle;
  doc: NoteDoc;
}

export function HistoryDialog({
  notebook,
  page,
  pageKey,
  canRestore,
  load,
  onClose,
  onRestore,
}: HistoryDialogProps) {
  const [versions, setVersions] = useState<VersionWire[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<OpenedVersion | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    notesApi
      .listVersions(notebook.target, page.id)
      .then((answer) => setVersions(answer.versions))
      .catch(setError);
  }, [notebook.target, page.id]);

  async function openVersion(version: VersionWire): Promise<void> {
    setOpening(version.id);
    setError(null);
    try {
      const { version: content } = await notesApi.getVersion(notebook.target, page.id, version.id);
      const context = { pageId: page.id, keyVersion: content.keyVersion };
      const [title, body] = await Promise.all([
        decryptTitle(pageKey, context, content.encTitle),
        decryptBody(pageKey, context, content.encBody),
      ]);
      setSelected({ id: version.id, title, doc: body.doc });
    } catch (cause) {
      setError(cause);
    } finally {
      setOpening(null);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Page history</DialogTitle>
          <DialogDescription>
            Earlier versions of this page, kept as you edit — up to{' '}
            {notebook.usage?.versionsRetained ?? 5} on your plan.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {error !== null ? (
            <Alert tone="danger" className="mb-3">
              {notesError(error)}
            </Alert>
          ) : null}
          {versions === null ? (
            <div className="text-fg-subtle flex items-center gap-2 text-sm">
              <Spinner label="Loading" /> Loading history…
            </div>
          ) : versions.length === 0 ? (
            <p className="text-fg-muted text-sm">
              No earlier versions yet. One is kept each time you come back to edit this page after a
              while.
            </p>
          ) : (
            <div className="grid gap-4 md:grid-cols-[14rem_1fr]">
              <ul className="border-line max-h-[60vh] space-y-1 overflow-y-auto md:border-r md:pr-3">
                {versions.map((version) => (
                  <li key={version.id}>
                    <button
                      type="button"
                      disabled={version.keyVersion !== page.keyVersion}
                      onClick={() => void openVersion(version)}
                      className={cn(
                        'w-full rounded-md px-2.5 py-2 text-left text-sm disabled:opacity-50',
                        selected?.id === version.id
                          ? 'bg-accent-tint text-accent-text'
                          : 'hover:bg-surface-hover',
                      )}
                      title={
                        version.keyVersion !== page.keyVersion
                          ? 'Saved before the page was re-encrypted with a new key, so it cannot be opened any more.'
                          : formatAbsoluteTime(version.createdAt)
                      }
                    >
                      <div className="font-medium">{formatRelativeTime(version.createdAt)}</div>
                      <div className="text-fg-subtle text-xs">
                        {opening === version.id
                          ? 'Decrypting…'
                          : version.keyVersion !== page.keyVersion
                            ? 'Under an older key — cannot be opened'
                            : formatAbsoluteTime(version.createdAt)}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="max-h-[60vh] min-h-48 overflow-y-auto">
                {selected ? (
                  <>
                    <h2 className="text-fg mb-3 text-2xl font-bold">
                      {selected.title.icon ? `${selected.title.icon} ` : ''}
                      {selected.title.title || 'Untitled'}
                    </h2>
                    <DocView doc={selected.doc} load={load} />
                  </>
                ) : (
                  <p className="text-fg-muted text-sm">
                    Choose a version to see what the page said then.
                  </p>
                )}
              </div>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          {canRestore && selected ? (
            <p className="text-fg-muted mr-auto text-xs">
              What the page says now is kept in its history first, so you can come back to it.
            </p>
          ) : null}
          <Button onClick={onClose}>Close</Button>
          {canRestore && selected ? (
            <Button
              variant="primary"
              loading={restoring}
              onClick={async () => {
                setRestoring(true);
                try {
                  await onRestore(selected.doc, selected.title);
                  onClose();
                } catch (cause) {
                  setError(cause);
                } finally {
                  setRestoring(false);
                }
              }}
            >
              Restore this version
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
