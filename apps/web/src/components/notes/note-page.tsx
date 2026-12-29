'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { uuidv7 } from '@xecret/core/ids';
import {
  MAX_NOTE_ATTACHMENT_BYTES,
  MAX_NOTE_IMAGE_BYTES,
  toBase64Url,
} from '@xecret/core/crypto/client';
import type { Bytes } from '@xecret/core/crypto/client';
import { errorMessage, isApiError } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EyeIcon,
  EyeOffIcon,
  Input,
  LockIcon,
  MoreHorizontalIcon,
  Spinner,
  UnsavedChangesGuard,
  useToast,
} from '@/components/ui';
import { readVaultKeys, subscribeVaultKeys } from '@/components/vault/key-store';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import type { NoteEditorFiles } from './editor/note-editor';
import { toMarkdown } from './doc-markdown';
import { DocView } from './doc-view';
import { saveBlob } from './export';
import { formatBytes, isImageFile, prepareImage } from './image-processing';
import * as notesApi from './notes-api';
import {
  decryptBody,
  decryptFile,
  decryptTitle,
  encryptBody,
  encryptFile,
  encryptTitle,
  fileIdsIn,
  pageKey,
  rememberPageKey,
} from './notes-crypto';
import type { FileRef } from './notes-crypto';
import { rekeyOrgPage } from './notebook-modes';
import { verifyPassphrase } from './security';
import { HistoryDialog } from './history-dialog';
import { ShareLinkDialog } from './share-link-dialog';
import { ShareMembersDialog } from './share-members-dialog';
import type { Notebook } from './use-notebook';
import type { NoteDoc, NotePageItem, NoteTitle, PageWire } from './types';

/**
 * One open page: its title and emoji, the editor, and everything a page does
 * besides being written in — saving itself, its menu, and the gate in front of
 * a page marked "ask for my passphrase again".
 *
 * ── Saving ──
 * Every change saves itself a moment after typing stops, encrypted here first.
 * A save names the revision it was made from; if the page was saved somewhere
 * else since — another tab, another device — the server refuses, and the page
 * says so with three ways forward rather than quietly overwriting either side.
 */

const NoteEditor = dynamic(
  () => import('./editor/note-editor').then((module) => module.NoteEditor),
  {
    ssr: false,
    loading: () => (
      <div className="text-fg-subtle flex items-center gap-2 py-10 text-sm">
        <Spinner label="Opening the editor" /> Opening the editor…
      </div>
    ),
  },
);

const SAVE_DELAY_MS = 1200;

/** Pages unlocked by passphrase in this tab, until the vault locks. */
const relockPassed = new Set<string>();

type SaveState =
  | { kind: 'saved'; at: string }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'error'; message: string }
  | { kind: 'conflict' };

interface Opened {
  page: PageWire;
  key: Bytes;
  title: NoteTitle;
  doc: NoteDoc;
}

export interface NotePageProps {
  notebook: Notebook;
  item: NotePageItem;
  onOpenPage: (pageId: string | null) => void;
  revealSecrets: boolean;
  onToggleReveal: () => void;
}

/**
 * Decrypted files, by id, for as long as the vault is open: a picture scrolled
 * past and back, or opened again from the history, is not fetched and
 * decrypted twice. Emptied the moment the vault locks, and bounded, oldest out
 * first, so a long session with many pictures does not grow without end.
 */
const decryptedFiles = new Map<string, Blob>();
const DECRYPTED_FILES_KEPT = 60;

if (typeof window !== 'undefined') {
  subscribeVaultKeys(() => {
    if (readVaultKeys() === null) {
      decryptedFiles.clear();
      relockPassed.clear();
    }
  });
}

function keepDecrypted(fileId: string, blob: Blob): void {
  decryptedFiles.delete(fileId);
  decryptedFiles.set(fileId, blob);
  while (decryptedFiles.size > DECRYPTED_FILES_KEPT) {
    const oldest = decryptedFiles.keys().next().value;
    if (oldest === undefined) break;
    decryptedFiles.delete(oldest);
  }
}

/**
 * Fetches a page and opens it — and, on an organisation page, first does what
 * the page is owed: a new key if somebody lost access, or its escrow copy if
 * the organisation turned recoverable after it was made. Touches no React
 * state, so the effect and the retry button can share it.
 */
async function fetchOpened(
  notebook: Notebook,
  vault: VaultKeyMaterial,
  pageId: string,
): Promise<Opened> {
  const { target } = notebook;
  let { page } = await notesApi.getPage(target, pageId);
  let key = await pageKey(vault, page, notebook.notebook);

  if (target.kind === 'org' && page.rekeyDue && page.grant?.role !== 'viewer') {
    const fresh = await rekeyOrgPage({
      vault,
      orgId: target.orgId,
      page,
      oldKey: key,
      escrow: notebook.settings?.recoveryMode === 'recoverable',
    });
    ({ page } = await notesApi.getPage(target, pageId));
    rememberPageKey(vault, page.id, page.keyVersion, fresh);
    key = await pageKey(vault, page, notebook.notebook);
  } else if (
    target.kind === 'org' &&
    notebook.settings?.recoveryMode === 'recoverable' &&
    !page.escrowed &&
    !page.rekeyDue
  ) {
    await notesApi
      .escrowOrgPage(target.orgId, page.id, {
        keyVersion: page.keyVersion,
        pageKey: toBase64Url(key),
      })
      .catch(() => undefined);
  }

  const context = { pageId: page.id, keyVersion: page.keyVersion };
  const [title, body] = await Promise.all([
    decryptTitle(key, context, page.encTitle),
    decryptBody(key, context, page.encBody),
  ]);
  return { page, key, title, doc: body.doc };
}

export function NotePage({
  notebook,
  item,
  onOpenPage,
  revealSecrets,
  onToggleReveal,
}: NotePageProps) {
  const { vault, target, setLocalTitle, createPage, reload } = notebook;
  const { toast } = useToast();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [gate, setGate] = useState(item.wire.relock && !relockPassed.has(item.wire.id));
  const [save, setSave] = useState<SaveState>({ kind: 'saved', at: item.wire.updatedAt });
  const [dialog, setDialog] = useState<'history' | 'share' | 'link' | null>(null);
  const [linkDoc, setLinkDoc] = useState<NoteDoc | null>(null);
  const [title, setTitle] = useState<NoteTitle>(item.title);
  const latest = useRef<{ title: NoteTitle; doc: NoteDoc; revision: number } | null>(null);
  const timer = useRef<number | null>(null);
  const saving = useRef(false);
  const queued = useRef(false);

  const role = item.wire.grant?.role ?? 'manager';
  const canEdit = target.kind === 'personal' || role !== 'viewer';
  const canManage = target.kind === 'personal' || role === 'manager';

  /* ── Open ── */

  const apply = useCallback((next: Opened) => {
    latest.current = { title: next.title, doc: next.doc, revision: next.page.revision };
    setTitle(next.title);
    setOpened(next);
    setLoadError(null);
    setSave({ kind: 'saved', at: next.page.updatedAt });
  }, []);

  useEffect(() => {
    if (gate || vault === null) return;
    let cancelled = false;
    fetchOpened(notebook, vault, item.wire.id)
      .then((next) => {
        if (!cancelled) apply(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(cause);
      });
    return () => {
      cancelled = true;
    };
    // The page is opened once per page and key generation; `notebook` changes
    // identity on every listing refresh and must not reopen — and so discard —
    // a page being written in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate, vault, item.wire.id, item.wire.keyVersion, apply]);

  const reopen = useCallback(async () => {
    if (vault === null) return;
    try {
      apply(await fetchOpened(notebook, vault, item.wire.id));
    } catch (cause) {
      setLoadError(cause);
    }
  }, [notebook, vault, item.wire.id, apply]);

  /* ── Save ── */

  const flush = useCallback(async () => {
    if (!opened || latest.current === null) return;
    if (saving.current) {
      queued.current = true;
      return;
    }
    saving.current = true;
    const context = { pageId: opened.page.id, keyVersion: opened.page.keyVersion };
    try {
      // Saves until nothing changed during the last one: an edit made while a
      // save is in flight is saved straight after it, from the new revision.
      do {
        queued.current = false;
        setSave({ kind: 'saving' });
        const snapshot = latest.current;
        if (snapshot === null) break;
        const [encTitle, encBody] = await Promise.all([
          encryptTitle(opened.key, context, snapshot.title),
          encryptBody(opened.key, context, { v: 1, doc: snapshot.doc }),
        ]);
        const answer = await notesApi.savePage(target, opened.page.id, {
          expectedRevision: snapshot.revision,
          encTitle,
          encBody,
          fileIds: fileIdsIn(snapshot.doc),
        });
        if (latest.current) latest.current = { ...latest.current, revision: answer.revision };
        setLocalTitle(opened.page.id, snapshot.title);
        setSave({ kind: 'saved', at: answer.updatedAt });
      } while (queued.current);
    } catch (cause) {
      if (
        isApiError(cause) &&
        cause.code === 'conflict' &&
        /changed somewhere else/.test(cause.message)
      ) {
        setSave({ kind: 'conflict' });
      } else {
        setSave({ kind: 'error', message: errorMessage(cause) });
      }
    } finally {
      saving.current = false;
    }
  }, [opened, target, setLocalTitle]);

  const schedule = useCallback(() => {
    setSave((current) => (current.kind === 'conflict' ? current : { kind: 'dirty' }));
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void flush();
    }, SAVE_DELAY_MS);
  }, [flush]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const onDocChange = useCallback(
    (doc: NoteDoc) => {
      if (latest.current === null) return;
      latest.current = { ...latest.current, doc };
      schedule();
    },
    [schedule],
  );

  const onTitleChange = useCallback(
    (next: NoteTitle) => {
      setTitle(next);
      if (latest.current === null) return;
      latest.current = { ...latest.current, title: next };
      schedule();
    },
    [schedule],
  );

  /* ── Files ── */

  const pageIdForFiles = opened?.page.id ?? null;
  const files = useMemo<NoteEditorFiles | null>(() => {
    if (pageIdForFiles === null) return null;
    const pageId = pageIdForFiles;
    const load = async (ref: FileRef, mime: string): Promise<Blob> => {
      const cached = decryptedFiles.get(ref.fileId);
      if (cached) return cached;
      const object = await notesApi.downloadFile(target, pageId, ref.fileId);
      const bytes = await decryptFile(ref, object);
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime });
      keepDecrypted(ref.fileId, blob);
      return blob;
    };
    if (!canEdit) {
      return {
        load,
        upload: () => Promise.reject(new Error('You can read this page but not change it.')),
      };
    }
    return {
      load,
      upload: async (file, kind) => {
        const fileId = uuidv7();
        if (kind === 'image' && isImageFile(file)) {
          const prepared = await prepareImage(file);
          if (prepared.bytes.length > MAX_NOTE_IMAGE_BYTES) {
            throw new Error(
              `That picture is larger than ${formatBytes(MAX_NOTE_IMAGE_BYTES)}, even shrunk.`,
            );
          }
          const { object, key } = await encryptFile(fileId, prepared.bytes, 'image');
          await notesApi.uploadFile(target, pageId, fileId, 'image', object);
          keepDecrypted(fileId, new Blob([prepared.bytes], { type: prepared.mime }));
          return { fileId, key, mime: prepared.mime, width: 'medium', caption: '' };
        }
        if (file.size > MAX_NOTE_ATTACHMENT_BYTES) {
          throw new Error(
            `Files can be up to ${formatBytes(MAX_NOTE_ATTACHMENT_BYTES)}. “${file.name}” is ${formatBytes(file.size)}.`,
          );
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { object, key } = await encryptFile(fileId, bytes, 'attachment');
        await notesApi.uploadFile(target, pageId, fileId, 'attachment', object);
        return {
          fileId,
          key,
          name: file.name.slice(0, 200) || 'Attachment',
          mime: file.type || 'application/octet-stream',
          size: file.size,
        };
      },
    };
  }, [pageIdForFiles, canEdit, target]);

  const showError = useCallback(
    (message: string) => toast({ title: message, variant: 'error' }),
    [toast],
  );

  /* ── Conflict ── */

  async function resolveConflict(choice: 'mine' | 'theirs' | 'both'): Promise<void> {
    if (!opened || latest.current === null) return;
    const mine = latest.current;
    if (choice === 'theirs') {
      await reopen();
      return;
    }
    if (choice === 'both') {
      const id = await createPage({
        parentId: opened.page.parentId,
        title: { title: `${mine.title.title || 'Untitled'} (my copy)`, icon: mine.title.icon },
        body: { v: 1, doc: mine.doc },
      });
      toast({ title: 'Your version was saved as a new page.' });
      onOpenPage(id);
      return;
    }
    const { page } = await notesApi.getPage(target, opened.page.id);
    latest.current = { ...mine, revision: page.revision };
    setSave({ kind: 'dirty' });
    await flush();
  }

  /* ── Actions ── */

  async function act(run: () => Promise<unknown>, done?: string): Promise<void> {
    try {
      await run();
      if (done) toast({ title: done });
      await reload();
    } catch (cause) {
      toast({ title: 'That did not work', description: errorMessage(cause), variant: 'error' });
    }
  }

  function exportMarkdown(): void {
    if (!latest.current) return;
    const markdown = toMarkdown(latest.current.title.title, latest.current.doc);
    saveBlob(
      new Blob([markdown], { type: 'text/markdown' }),
      `${(latest.current.title.title || 'Untitled').slice(0, 60)}.md`,
    );
  }

  /* ── Render ── */

  if (gate) {
    return (
      <RelockGate
        userId={vault?.userId ?? ''}
        title={item.title}
        onPassed={() => {
          relockPassed.add(item.wire.id);
          setGate(false);
        }}
      />
    );
  }

  if (loadError !== null) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <Alert tone="danger" title="This page could not be opened">
          {loadError instanceof Error && !isApiError(loadError)
            ? loadError.message
            : errorMessage(loadError)}
        </Alert>
        <Button className="mt-4" onClick={() => void reopen()}>
          Try again
        </Button>
      </div>
    );
  }

  if (!opened) {
    return (
      <div className="text-fg-subtle flex items-center gap-2 px-2 py-10 text-sm">
        <Spinner label="Decrypting" /> Decrypting…
      </div>
    );
  }

  return (
    <article className="mx-auto w-full max-w-3xl px-1 pb-24 sm:px-4">
      <UnsavedChangesGuard
        when={save.kind === 'dirty' || save.kind === 'saving' || save.kind === 'error'}
        description="changes to this page that are not saved yet"
        writing={save.kind === 'saving'}
      />

      <div className="flex items-center justify-between gap-3 pt-2 pb-3">
        <SaveStatus state={save} onRetry={() => void flush()} />
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggleReveal}
            aria-pressed={revealSecrets}
            title={revealSecrets ? 'Blur hidden text again' : 'Show all hidden text on this page'}
          >
            {revealSecrets ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
            <span className="hidden sm:inline">
              {revealSecrets ? 'Hide secrets' : 'Show secrets'}
            </span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Page options">
                <MoreHorizontalIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem
                onSelect={() =>
                  void act(
                    () => notesApi.flagPage(target, opened.page.id, { pinned: !item.wire.pinned }),
                    item.wire.pinned ? 'Unpinned' : 'Pinned to the top',
                  )
                }
              >
                {item.wire.pinned ? 'Unpin' : 'Pin to the top'}
              </DropdownMenuItem>
              {canManage ? (
                <DropdownMenuItem
                  onSelect={() =>
                    void act(
                      () =>
                        notesApi.flagPage(target, opened.page.id, { relock: !item.wire.relock }),
                      item.wire.relock
                        ? 'This page no longer asks for your passphrase'
                        : 'This page now asks for your passphrase before opening',
                    )
                  }
                >
                  {item.wire.relock
                    ? 'Stop asking for my passphrase'
                    : 'Ask for my passphrase to open'}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => setDialog('history')}>
                Page history
              </DropdownMenuItem>
              {target.kind === 'org' ? (
                <DropdownMenuItem onSelect={() => setDialog('share')}>
                  Share with members
                </DropdownMenuItem>
              ) : null}
              {target.kind === 'personal' || notebook.settings?.allowShareLinks !== false ? (
                <DropdownMenuItem
                  onSelect={() => {
                    setLinkDoc(latest.current?.doc ?? opened.doc);
                    setDialog('link');
                  }}
                >
                  Send a one-time link
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => window.print()}>Print</DropdownMenuItem>
              <DropdownMenuItem onSelect={exportMarkdown}>Download as Markdown</DropdownMenuItem>
              {canManage ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-danger-text"
                    onSelect={() =>
                      void act(async () => {
                        await notesApi.trashPage(target, opened.page.id);
                        onOpenPage(null);
                      }, 'Moved to the Trash. You can restore it for 30 days.')
                    }
                  >
                    Move to Trash
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {save.kind === 'conflict' ? (
        <Alert tone="warning" title="This page was changed somewhere else" className="mb-4">
          <p>Someone saved this page in another tab or on another device while you were writing.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={() => void resolveConflict('both')}>
              Keep both
            </Button>
            <Button size="sm" onClick={() => void resolveConflict('mine')}>
              Keep mine
            </Button>
            <Button size="sm" onClick={() => void resolveConflict('theirs')}>
              Use theirs
            </Button>
          </div>
        </Alert>
      ) : null}

      <TitleField title={title} editable={canEdit} onChange={onTitleChange} />

      {canEdit ? (
        <NoteEditor
          key={`${opened.page.id}:${opened.page.keyVersion}`}
          doc={opened.doc}
          editable={canEdit && save.kind !== 'conflict'}
          revealSecrets={revealSecrets}
          files={files}
          onChange={onDocChange}
          onError={showError}
        />
      ) : (
        <DocView doc={opened.doc} load={files?.load} revealSecrets={revealSecrets} />
      )}

      {dialog === 'history' ? (
        <HistoryDialog
          notebook={notebook}
          page={opened.page}
          pageKey={opened.key}
          canRestore={canEdit}
          load={files?.load}
          onClose={() => setDialog(null)}
          onRestore={async (doc, restoredTitle) => {
            if (!latest.current) return;
            latest.current = { ...latest.current, doc, title: restoredTitle };
            setOpened((current) => (current ? { ...current, doc, title: restoredTitle } : current));
            setTitle(restoredTitle);
            await flush();
            await reopen();
          }}
        />
      ) : null}
      {dialog === 'share' && target.kind === 'org' ? (
        <ShareMembersDialog
          orgId={target.orgId}
          page={opened.page}
          pageKey={opened.key}
          canManage={canManage}
          onClose={() => setDialog(null)}
          onChanged={() => void reload()}
        />
      ) : null}
      {dialog === 'link' && linkDoc !== null ? (
        <ShareLinkDialog
          target={target}
          pageId={opened.page.id}
          title={title}
          doc={linkDoc}
          load={files?.load}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </article>
  );
}

/* ── Pieces ────────────────────────────────────────────────────────────────── */

const ICONS = [
  '📝',
  '🔑',
  '🔐',
  '🏦',
  '💳',
  '📱',
  '📶',
  '🪪',
  '🪙',
  '💿',
  '🆘',
  '🏠',
  '✈️',
  '❤️',
  '⭐',
  '📁',
];

function TitleField({
  title,
  editable,
  onChange,
}: {
  title: NoteTitle;
  editable: boolean;
  onChange: (title: NoteTitle) => void;
}) {
  const [picking, setPicking] = useState(false);
  return (
    <div className="mb-2">
      <div className="relative">
        <button
          type="button"
          disabled={!editable}
          onClick={() => setPicking((open) => !open)}
          className="hover:bg-surface-hover mb-1 rounded-md px-1 text-4xl leading-tight transition-colors disabled:pointer-events-none"
          aria-label="Choose an icon"
        >
          {title.icon ??
            (editable ? <span className="text-fg-subtle text-sm">+ Add icon</span> : '📝')}
        </button>
        {picking ? (
          <div className="border-line bg-surface absolute z-20 mt-1 grid w-72 grid-cols-8 gap-1 rounded-lg border p-2 shadow-lg">
            {ICONS.map((icon) => (
              <button
                key={icon}
                type="button"
                className="hover:bg-surface-hover rounded p-1 text-xl"
                onClick={() => {
                  onChange({ ...title, icon });
                  setPicking(false);
                }}
              >
                {icon}
              </button>
            ))}
            <button
              type="button"
              className="text-fg-muted hover:bg-surface-hover col-span-8 mt-1 rounded py-1 text-xs"
              onClick={() => {
                onChange({ ...title, icon: null });
                setPicking(false);
              }}
            >
              Remove icon
            </button>
          </div>
        ) : null}
      </div>
      <textarea
        value={title.title}
        readOnly={!editable}
        rows={1}
        maxLength={300}
        placeholder="Untitled"
        aria-label="Page title"
        onChange={(event) => onChange({ ...title, title: event.target.value.replace(/\n/g, ' ') })}
        onInput={(event) => {
          const element = event.currentTarget;
          element.style.height = 'auto';
          element.style.height = `${element.scrollHeight}px`;
        }}
        className="text-fg placeholder:text-fg-disabled w-full resize-none overflow-hidden bg-transparent text-3xl leading-tight font-bold outline-none sm:text-4xl"
      />
    </div>
  );
}

function SaveStatus({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  switch (state.kind) {
    case 'saved':
      return (
        <span className="text-fg-subtle flex items-center gap-1.5 text-xs">
          <LockIcon className="size-3.5" /> Encrypted and saved {formatRelativeTime(state.at)}
        </span>
      );
    case 'dirty':
      return <span className="text-fg-subtle text-xs">Unsaved changes…</span>;
    case 'saving':
      return (
        <span className="text-fg-subtle flex items-center gap-1.5 text-xs">
          <Spinner label="Saving" /> Encrypting and saving…
        </span>
      );
    case 'conflict':
      return <span className="text-warning-text text-xs font-medium">Changed somewhere else</span>;
    case 'error':
      return (
        <span className="text-danger-text flex items-center gap-2 text-xs">
          Not saved: {state.message}
          <button type="button" className="font-medium underline" onClick={onRetry}>
            Retry
          </button>
        </span>
      );
  }
}

function RelockGate({
  userId,
  title,
  onPassed,
}: {
  userId: string;
  title: NoteTitle;
  onPassed: () => void;
}) {
  const [passphrase, setPassphrase] = useState('');
  const [checking, setChecking] = useState(false);
  const [wrong, setWrong] = useState(false);

  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <div className="bg-accent-tint text-accent-text mx-auto mb-4 flex size-12 items-center justify-center rounded-xl">
        <LockIcon className="size-6" />
      </div>
      <h2 className="text-fg text-lg font-semibold">
        {title.icon ? `${title.icon} ` : ''}
        {title.title || 'Untitled'} is locked
      </h2>
      <p className="text-fg-muted mt-1 text-sm">Enter your vault passphrase to open this page.</p>
      <form
        className="mt-5 flex flex-col gap-3"
        onSubmit={async (event) => {
          event.preventDefault();
          setChecking(true);
          setWrong(false);
          const ok = await verifyPassphrase(userId, passphrase).catch(() => false);
          setChecking(false);
          if (ok) onPassed();
          else setWrong(true);
        }}
      >
        <Input
          type="password"
          autoFocus
          autoComplete="current-password"
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
          placeholder="Vault passphrase"
          aria-label="Vault passphrase"
        />
        {wrong ? <p className="text-danger-text text-sm">That passphrase is not right.</p> : null}
        <Button type="submit" variant="primary" loading={checking} disabled={passphrase === ''}>
          Open page
        </Button>
      </form>
    </div>
  );
}
