'use client';

import type { Editor } from '@tiptap/core';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { uuidv7 } from '@xecret/core/ids';
import {
  MAX_NOTE_ATTACHMENT_BYTES,
  MAX_NOTE_IMAGE_BYTES,
  toBase64Url,
} from '@xecret/core/crypto/client';
import type { Bytes } from '@xecret/core/crypto/client';
import { isApiError } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import {
  Alert,
  Button,
  ConfirmDialog,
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
import { readVaultKeys, subscribeVaultKeys, VaultLockedError } from '@/components/vault/key-store';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import { ConflictDialog } from './conflict-dialog';
import { clearDraft, readDraft, writeDraft } from './drafts';
import type { PageVersion } from './conflict-dialog';
import type { NoteEditorFiles } from './editor/note-editor';
import { toMarkdown } from './doc-markdown';
import { DocView } from './doc-view';
import { saveBlob } from './export';
import { inertBlob } from './files';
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
  withoutFiles,
} from './notes-crypto';
import type { FileRef } from './notes-crypto';
import { notesError, refusalReason } from './notes-errors';
import { rekeyOrgPage } from './notebook-modes';
import { markRelockPassed, relockPassed } from './relock';
import { verifyPassphrase } from './security';
import { HistoryDialog } from './history-dialog';
import { IconPicker } from './icon-picker';
import { MovePageDialog } from './move-page-dialog';
import { ShareLinkDialog } from './share-link-dialog';
import { ShareMembersDialog } from './share-members-dialog';
import type { Notebook } from './use-notebook';
import type { NoteDoc, NotePageItem, NoteTitle, PageWire, PersonalListResponse } from './types';

/**
 * One open page: its title and emoji, the editor, and everything a page does
 * besides being written in — saving itself, its menu, and the gate in front of
 * a page marked "ask for my passphrase again".
 *
 * ── Saving ──
 * Every change saves itself a moment after typing stops, encrypted here first.
 * A save names the revision it was made from and the key generation it is
 * encrypted under; if the page was saved somewhere else since — another tab,
 * another device — or given a new key, the server refuses, and the page says
 * so with three ways forward rather than quietly overwriting either side.
 *
 * What a save reads lives in refs, not state: the page and its key (`live`),
 * what is on screen (`latest`), and a count of changes made against changes
 * saved. A save in flight when more typing arrives goes again straight after,
 * and the page reads "saved" only once nothing newer is waiting. Leaving the
 * page — opening another, closing the tab — saves what is pending at once
 * instead of dropping it with the timer.
 *
 * ── Keys ──
 * The page holds its key in its own array, a copy of the cache's (see
 * `notes-crypto.ts`), so nothing that empties the cache can turn it to zeros
 * under a save. It is dropped with the page, not overwritten. A save after the
 * vault locks is refused: a lock means no key is used again until an unlock.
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

/** How many new keys one save gives its page before giving up — a member removed mid-way. */
const MAX_RENEWALS = 2;

type SaveState =
  | { kind: 'saved'; at: string }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'error'; message: string }
  | { kind: 'conflict' };

/** Writing kept on this device from a save that never reached the server. */
type DraftOffer =
  | { kind: 'restorable'; title: NoteTitle; doc: NoteDoc; savedAt: string }
  | { kind: 'stale'; savedAt: string };

interface Opened {
  page: PageWire;
  key: Bytes;
  title: NoteTitle;
  doc: NoteDoc;
  draft: DraftOffer | null;
  /** Why the page could not be given the new key it is due, when it could not. */
  rekeyFailed: string | null;
}

/**
 * Saves still on their way out, by page: a page opened again while its save
 * from the last visit is in flight waits for it, rather than loading the
 * revision before it and calling its own save a conflict.
 */
const savesInFlight = new Map<string, Promise<void>>();

export interface NotePageProps {
  notebook: Notebook;
  item: NotePageItem;
  onOpenPage: (pageId: string | null) => void;
  revealSecrets: boolean;
  onToggleReveal: () => void;
}

/** The page changed, or was given a new key, somewhere else since it was opened here. */
class ChangedElsewhere extends Error {
  constructor() {
    super('This page was changed somewhere else since you opened it.');
    this.name = 'ChangedElsewhere';
  }
}

function isChangedElsewhere(cause: unknown): boolean {
  if (cause instanceof ChangedElsewhere) return true;
  if (!isApiError(cause) || cause.code !== 'conflict') return false;
  return refusalReason(cause) === 'key_changed' || /changed somewhere else/.test(cause.message);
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
    if (readVaultKeys() === null) decryptedFiles.clear();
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
 * A page's key at whatever generation it has now. A personal page re-keyed
 * since this screen listed the notebook may be under a notebook generation the
 * listing does not know yet, so a miss reads the notebook again.
 */
async function openKeyFor(
  notebook: Notebook,
  vault: VaultKeyMaterial,
  page: PageWire,
): Promise<Bytes> {
  try {
    return await pageKey(vault, page, notebook.notebook);
  } catch (cause) {
    if (notebook.target.kind !== 'personal') throw cause;
    const listing = await notesApi.listAll<PersonalListResponse>({ kind: 'personal' }, false);
    return pageKey(vault, page, listing.notebook);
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
  await savesInFlight.get(pageId)?.catch(() => undefined);
  let { page } = await notesApi.getPage(target, pageId);
  let key = await openKeyFor(notebook, vault, page);
  let rekeyFailed: string | null = null;

  if (target.kind === 'org' && page.rekeyDue && page.grant?.role !== 'viewer') {
    try {
      const fresh = await rekeyOrgPage({
        vault,
        orgId: target.orgId,
        page,
        oldKey: key,
        escrow: notebook.settings?.recoveryMode === 'recoverable',
      });
      ({ page } = await notesApi.getPage(target, pageId));
      rememberPageKey(vault, page.id, page.keyVersion, fresh);
      key = fresh;
    } catch (cause) {
      // Opened under the key it has, to read; a save tries the new key again.
      // A member mid vault reset, or another editor getting there first, must
      // not lock everybody out of the page.
      rekeyFailed = notesError(cause);
      ({ page } = await notesApi.getPage(target, pageId));
      key = await openKeyFor(notebook, vault, page);
    }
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
  return {
    page,
    key,
    title,
    doc: body.doc,
    draft: await draftFor(page, key, title, body.doc),
    rekeyFailed,
  };
}

/** Writing kept on this device for a page, when it differs from what the server has. */
async function draftFor(
  page: PageWire,
  key: Bytes,
  title: NoteTitle,
  doc: NoteDoc,
): Promise<DraftOffer | null> {
  const kept = readDraft(page.id);
  if (kept === null) return null;
  if (kept.keyVersion !== page.keyVersion) return { kind: 'stale', savedAt: kept.savedAt };
  const context = { pageId: page.id, keyVersion: page.keyVersion };
  try {
    const [keptTitle, keptBody] = await Promise.all([
      decryptTitle(key, context, kept.encTitle),
      decryptBody(key, context, kept.encBody),
    ]);
    const same =
      keptTitle.title === title.title &&
      keptTitle.icon === title.icon &&
      JSON.stringify(keptBody.doc) === JSON.stringify(doc);
    if (same) {
      clearDraft(page.id);
      return null;
    }
    return { kind: 'restorable', title: keptTitle, doc: keptBody.doc, savedAt: kept.savedAt };
  } catch {
    clearDraft(page.id);
    return null;
  }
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
  // Bumped whenever the page's content is replaced from outside the editor —
  // opened, "Use theirs", a version restored — so the editor starts again from
  // it. The editor reads its content once, when it is made.
  const [epoch, setEpoch] = useState(0);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [gate, setGate] = useState(item.wire.relock && !relockPassed(item.wire.id));
  const [save, setSave] = useState<SaveState>({ kind: 'saved', at: item.wire.updatedAt });
  const [dialog, setDialog] = useState<'history' | 'share' | 'link' | 'move' | null>(null);
  const [linkDoc, setLinkDoc] = useState<NoteDoc | null>(null);
  const [title, setTitle] = useState<NoteTitle>(item.title);
  const [draftOffer, setDraftOffer] = useState<DraftOffer | null>(null);
  const [confirmingDownload, setConfirmingDownload] = useState(false);
  const [confirmingTrash, setConfirmingTrash] = useState(false);
  const [rekeyFailed, setRekeyFailed] = useState<string | null>(null);
  /** The next save keeps what the page says now in its history first: a version restored. */
  const forceVersion = useRef(false);
  /** Unmounted pages still finish their last save; this says whether anybody is watching. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** Your version as it was when the comparison opened, while it is open. */
  const [comparing, setComparing] = useState<PageVersion | null>(null);
  /** The editor, once it exists: Enter in the title moves the caret into it. */
  const editorRef = useRef<Editor | null>(null);
  const onEditorReady = useCallback((editor: Editor) => {
    editorRef.current = editor;
  }, []);

  /** The page and the key saves go under; swapped in place when the page gets a new key. */
  const live = useRef<{ page: PageWire; key: Bytes } | null>(null);
  /** What is on screen, and the revision the server last saved. */
  const latest = useRef<{ title: NoteTitle; doc: NoteDoc; revision: number } | null>(null);
  /** Changes made, and how many of them are saved: equal means nothing waits. */
  const edits = useRef(0);
  const savedEdits = useRef(0);
  const timer = useRef<number | null>(null);
  const saving = useRef(false);
  const queued = useRef(false);
  /** Set while the conflict choice is on screen: nothing saves until it is made. */
  const conflicted = useRef(false);

  const role = item.wire.grant?.role ?? 'manager';
  const canEdit = target.kind === 'personal' || role !== 'viewer';
  const canManage = target.kind === 'personal' || role === 'manager';
  const unlocked = vault !== null;
  const escrowPages = target.kind === 'org' && notebook.settings?.recoveryMode === 'recoverable';

  /* ── Open ── */

  const apply = useCallback((next: Opened) => {
    live.current = { page: next.page, key: next.key };
    latest.current = { title: next.title, doc: next.doc, revision: next.page.revision };
    savedEdits.current = edits.current;
    conflicted.current = false;
    setTitle(next.title);
    setOpened(next);
    setEpoch((current) => current + 1);
    setLoadError(null);
    setDraftOffer(next.draft);
    setRekeyFailed(next.rekeyFailed);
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
    // Opened once per page, and again only after an unlock. `notebook` changes
    // identity on every listing refresh, the vault's keys on a handoff from
    // another tab, and the listed key version when this page re-keys itself:
    // none of them may reopen — and so discard — a page being written in. A
    // key changed somewhere else surfaces at the next save, as a conflict.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate, unlocked, item.wire.id, apply]);

  const reopen = useCallback(async () => {
    if (vault === null) return;
    try {
      apply(await fetchOpened(notebook, vault, item.wire.id));
    } catch (cause) {
      setLoadError(cause);
    }
  }, [notebook, vault, item.wire.id, apply]);

  /* ── Save ── */

  /**
   * An organisation page due a new key — somebody lost access to it since it
   * was opened — takes no saves until it has one. Gives it one here, from the
   * revision this page was saved at, and swaps the key under the editor
   * without touching what is being written; the save then goes again. A page
   * saved or re-keyed by somebody else meanwhile is a conflict instead.
   */
  const renewKey = useCallback(
    async (revision: number): Promise<void> => {
      const current = live.current;
      if (target.kind !== 'org' || current === null || vault === null) {
        throw new ChangedElsewhere();
      }
      const { page } = await notesApi.getPage(target, current.page.id);
      if (page.revision !== revision || page.keyVersion !== current.page.keyVersion) {
        throw new ChangedElsewhere();
      }
      let renewed = page;
      let key = current.key;
      if (page.rekeyDue) {
        key = await rekeyOrgPage({
          vault,
          orgId: target.orgId,
          page,
          oldKey: current.key,
          escrow: escrowPages,
        });
        ({ page: renewed } = await notesApi.getPage(target, page.id));
        rememberPageKey(vault, renewed.id, renewed.keyVersion, key);
      }
      live.current = { page: renewed, key };
      if (latest.current) latest.current = { ...latest.current, revision: renewed.revision };
      setOpened((open) => (open ? { ...open, page: renewed, key } : open));
    },
    [target, vault, escrowPages],
  );

  const flush = useCallback(async (): Promise<void> => {
    if (saving.current) {
      queued.current = true;
      return;
    }
    if (conflicted.current) return;
    saving.current = true;
    // Saves until nothing changed during the last one: an edit made while a
    // save is in flight is saved straight after it, from the new revision.
    const loop = async (): Promise<void> => {
      let renewals = 0;
      try {
        do {
          queued.current = false;
          const current = live.current;
          const snapshot = latest.current;
          if (current === null || snapshot === null || edits.current === savedEdits.current) break;
          if (readVaultKeys() === null) {
            throw new VaultLockedError(
              'The vault locked before this page was saved. Unlock it, then press Retry.',
            );
          }
          const mark = edits.current;
          setSave({ kind: 'saving' });
          const context = { pageId: current.page.id, keyVersion: current.page.keyVersion };
          const [encTitle, encBody] = await Promise.all([
            encryptTitle(current.key, context, snapshot.title),
            encryptBody(current.key, context, { v: 1, doc: snapshot.doc }),
          ]);
          // On this device before it goes out — exactly what is sent, encrypted —
          // so a save that never arrives loses nothing.
          writeDraft(current.page.id, {
            keyVersion: current.page.keyVersion,
            revision: snapshot.revision,
            encTitle,
            encBody,
            savedAt: new Date().toISOString(),
          });
          let answer: { revision: number; updatedAt: string };
          try {
            answer = await notesApi.savePage(target, current.page.id, {
              expectedRevision: snapshot.revision,
              keyVersion: current.page.keyVersion,
              encTitle,
              encBody,
              fileIds: fileIdsIn(snapshot.doc),
              ...(forceVersion.current ? { keepVersion: true } : {}),
            });
            forceVersion.current = false;
          } catch (cause) {
            if (refusalReason(cause) !== 'rekey_due' || renewals >= MAX_RENEWALS) throw cause;
            renewals += 1;
            await renewKey(snapshot.revision);
            queued.current = true;
            continue;
          }
          if (latest.current) latest.current = { ...latest.current, revision: answer.revision };
          savedEdits.current = mark;
          setLocalTitle(current.page.id, snapshot.title);
          if (edits.current === mark) {
            clearDraft(current.page.id);
            setSave({ kind: 'saved', at: answer.updatedAt });
          } else {
            queued.current = true;
          }
        } while (queued.current);
      } catch (cause) {
        if (isChangedElsewhere(cause)) {
          conflicted.current = true;
          setSave({ kind: 'conflict' });
        } else {
          setSave({ kind: 'error', message: notesError(cause) });
        }
        if (!mounted.current) {
          // Nobody is looking at the page any more: say where the writing went.
          toast({
            title: 'A page could not be saved',
            description:
              'What you wrote is kept on this device, encrypted. Open the page again to restore it.',
            variant: 'error',
          });
        }
      } finally {
        saving.current = false;
      }
    };
    const flushedPage = live.current?.page.id ?? null;
    const run = loop();
    if (flushedPage !== null) {
      savesInFlight.set(flushedPage, run);
      void run.finally(() => {
        if (savesInFlight.get(flushedPage) === run) savesInFlight.delete(flushedPage);
      });
    }
    await run;
  }, [target, setLocalTitle, renewKey, toast]);

  const schedule = useCallback(() => {
    edits.current += 1;
    setSave((current) => (current.kind === 'conflict' ? current : { kind: 'dirty' }));
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void flush();
    }, SAVE_DELAY_MS);
  }, [flush]);

  // The latest `flush`, for the save on the way out below, which must not
  // re-run — and so save early — each time `flush` is made again.
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  // Leaving the page — another page opened, the notes left, the tab closed —
  // saves what is pending now, rather than dropping the last second or so of
  // typing with the timer. The in-flight save finishes after the unmount.
  useEffect(() => {
    const saveNow = () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      if (edits.current !== savedEdits.current) void flushRef.current();
    };
    window.addEventListener('pagehide', saveNow);
    return () => {
      window.removeEventListener('pagehide', saveNow);
      saveNow();
    };
  }, []);

  // Ctrl/⌘+S saves now — what everybody presses out of habit — instead of
  // opening the browser's "Save page as", which would write the decrypted page
  // to a file.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const isS = event.key.toLowerCase() === 's' || event.code === 'KeyS';
      if (!isS || !(event.ctrlKey || event.metaKey)) return;
      if (event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      if (conflicted.current) {
        toast({ title: 'Choose which version to keep first.' });
      } else if (edits.current !== savedEdits.current) {
        void flushRef.current();
      } else {
        toast({ title: 'Everything on this page is saved.' });
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [toast]);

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

  /**
   * Fresh page details after a grant changed. Removing somebody leaves the page
   * due a new key; whoever removed them gives it one now, rather than at their
   * next save, so sharing works again straight away. Held as a save, so an
   * autosave waits for it instead of racing it to a second new key.
   */
  const refreshPage = useCallback(async () => {
    const current = live.current;
    if (current === null) return;
    const answer = await notesApi.getPage(target, current.page.id).catch(() => null);
    if (answer === null || live.current === null) return;
    if (answer.page.keyVersion !== live.current.page.keyVersion) return;
    const page = answer.page;
    live.current = { ...live.current, page };
    setOpened((open) => (open ? { ...open, page } : open));
    if (!page.rekeyDue || !canEdit || saving.current || latest.current === null) return;
    saving.current = true;
    try {
      await renewKey(latest.current.revision);
    } catch {
      // Left for the next save, which says what went wrong.
    } finally {
      saving.current = false;
    }
    if (queued.current) void flushRef.current();
  }, [target, canEdit, renewKey]);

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
      // The type is the page body's claim; only an inert one reaches the Blob.
      const blob = inertBlob(bytes, mime);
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
          keepDecrypted(fileId, inertBlob(prepared.bytes, prepared.mime));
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

  /** The version saved elsewhere, opened under whatever key the page has now. */
  async function loadTheirs(): Promise<PageVersion & { updatedAt: string }> {
    const current = live.current;
    if (current === null || vault === null) throw new Error('This page is not open.');
    const { page } = await notesApi.getPage(target, current.page.id);
    const key =
      page.keyVersion === current.page.keyVersion
        ? current.key
        : await openKeyFor(notebook, vault, page);
    const context = { pageId: page.id, keyVersion: page.keyVersion };
    const [theirTitle, body] = await Promise.all([
      decryptTitle(key, context, page.encTitle),
      decryptBody(key, context, page.encBody),
    ]);
    return { title: theirTitle, doc: body.doc, updatedAt: page.updatedAt };
  }

  /** Either version, saved as a page of its own beside this one. The conflict stays open. */
  async function duplicateVersion(version: PageVersion, side: 'mine' | 'theirs'): Promise<void> {
    const current = live.current;
    if (current === null) return;
    const { doc, removed } = withoutFiles(version.doc);
    const label = side === 'mine' ? 'my copy' : 'their copy';
    const copyTitle = `${version.title.title || 'Untitled'} (${label})`;
    await createPage({
      parentId: current.page.parentId,
      title: { title: copyTitle, icon: version.title.icon },
      body: { v: 1, doc },
    });
    toast({
      title: `Saved as a new page: “${copyTitle}”.`,
      ...(removed > 0
        ? {
            description:
              'Pictures and files stay on the original page. Add them again to the copy if you need them there.',
          }
        : {}),
    });
  }

  async function resolveConflict(choice: 'mine' | 'theirs'): Promise<void> {
    const current = live.current;
    const mine = latest.current;
    if (current === null || mine === null || vault === null) return;
    try {
      if (choice === 'theirs') {
        await reopen();
        setComparing(null);
        return;
      }
      // Keep mine: saved over theirs, under whatever key the page has now — a
      // re-key somewhere else is opened here and the text encrypted under it.
      const { page } = await notesApi.getPage(target, current.page.id);
      const key =
        page.keyVersion === current.page.keyVersion
          ? current.key
          : await openKeyFor(notebook, vault, page);
      live.current = { page, key };
      latest.current = { ...mine, revision: page.revision };
      edits.current += 1;
      conflicted.current = false;
      setOpened((open) => (open ? { ...open, page, key } : open));
      setSave({ kind: 'dirty' });
      setComparing(null);
      await flush();
    } catch (cause) {
      toast({ title: 'That did not work', description: notesError(cause), variant: 'error' });
    }
  }

  /** The writing kept on this device goes back on the page, and is saved. */
  function restoreDraft(): void {
    if (draftOffer?.kind !== 'restorable' || latest.current === null) return;
    const { title: keptTitle, doc } = draftOffer;
    latest.current = { ...latest.current, title: keptTitle, doc };
    edits.current += 1;
    setOpened((open) => (open ? { ...open, title: keptTitle, doc } : open));
    setTitle(keptTitle);
    setEpoch((current) => current + 1);
    setDraftOffer(null);
    void flush();
  }

  /* ── Actions ── */

  async function act(run: () => Promise<unknown>, done?: string): Promise<void> {
    try {
      await run();
      if (done) toast({ title: done });
      await reload();
    } catch (cause) {
      toast({ title: 'That did not work', description: notesError(cause), variant: 'error' });
    }
  }

  function exportMarkdown(): void {
    setConfirmingDownload(false);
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
          markRelockPassed(item.wire.id);
          setGate(false);
        }}
      />
    );
  }

  if (loadError !== null) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <Alert tone="danger" title="This page could not be opened">
          {notesError(loadError)}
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

  const writable = canEdit && save.kind !== 'conflict';

  return (
    <article className="mx-auto w-full max-w-4xl px-1 pb-24 sm:px-4">
      <div className="flex items-center justify-between gap-3 pt-2 pb-3 print:hidden">
        <SaveStatus state={save} onRetry={() => void flush()} />
        <div className="flex shrink-0 items-center gap-1">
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
              {canEdit ? (
                <DropdownMenuItem onSelect={() => setDialog('move')}>Move to…</DropdownMenuItem>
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
              <DropdownMenuItem onSelect={() => setConfirmingDownload(true)}>
                Download as Markdown
              </DropdownMenuItem>
              {canManage ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-danger-text"
                    onSelect={() => setConfirmingTrash(true)}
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
          <p>
            Someone saved this page in another tab or on another device while you were writing, or
            its encryption key was changed. Nothing is lost: compare the two versions, then keep
            one.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                const mine = latest.current;
                if (mine) setComparing({ title: mine.title, doc: mine.doc });
              }}
            >
              Compare and choose
            </Button>
          </div>
        </Alert>
      ) : null}

      <UnsavedChangesGuard
        when={
          save.kind === 'dirty' ||
          save.kind === 'saving' ||
          save.kind === 'error' ||
          save.kind === 'conflict'
        }
        description={
          save.kind === 'conflict'
            ? 'This page was changed somewhere else, and you have not chosen which version to keep.'
            : save.kind === 'error'
              ? `Your latest writing on this page could not be saved (${save.message}).`
              : 'Your latest writing on this page has not finished saving.'
        }
        leaveNote={
          save.kind === 'conflict'
            ? 'If you leave now, your version stays only on this device, and the page asks again when you open it.'
            : 'If you leave now, it stays only on this device, encrypted, and the page offers it back when you open it again. It will not be on your other devices until it is saved.'
        }
        leaveLabel="Leave anyway"
      />
      {draftOffer?.kind === 'restorable' ? (
        <Alert tone="info" title="Writing from this device was not saved" className="mb-4">
          <p>
            You wrote on this page {formatRelativeTime(draftOffer.savedAt)}, but it never reached
            xecret — the connection dropped, the page was left, or your vault locked. It was kept on
            this device, encrypted.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={restoreDraft}>
              Restore it
            </Button>
            <Button
              size="sm"
              onClick={() => {
                clearDraft(opened.page.id);
                setDraftOffer(null);
              }}
            >
              Discard it
            </Button>
          </div>
        </Alert>
      ) : draftOffer?.kind === 'stale' ? (
        <Alert tone="warning" title="Unsaved writing could not be restored" className="mb-4">
          <p>
            Writing from {formatRelativeTime(draftOffer.savedAt)} was kept on this device, but this
            page has since been re-encrypted with a new key, so it can no longer be opened.
          </p>
          <Button
            size="sm"
            className="mt-3"
            onClick={() => {
              clearDraft(opened.page.id);
              setDraftOffer(null);
            }}
          >
            Dismiss
          </Button>
        </Alert>
      ) : null}
      {rekeyFailed !== null ? (
        <Alert tone="warning" title="This page could not be re-encrypted yet" className="mb-4">
          Someone lost access to this page, so it needs a new key before it can be changed. That did
          not work this time: {rekeyFailed} You can read the page; saving tries again.
        </Alert>
      ) : null}

      <TitleField
        title={title}
        editable={writable}
        onChange={onTitleChange}
        onEnter={() => {
          const editor = editorRef.current;
          if (!editor) return;
          // The caret goes to the start of the body, and the focus at once:
          // Tiptap's own focus waits a frame, and a quick first keystroke
          // would land in the title.
          editor.commands.focus('start');
          editor.view.focus();
        }}
      />

      {canEdit ? (
        <NoteEditor
          key={`${opened.page.id}:${epoch}`}
          doc={opened.doc}
          editable={writable}
          revealSecrets={revealSecrets}
          files={files}
          onChange={onDocChange}
          onError={showError}
          onReady={onEditorReady}
        />
      ) : (
        <DocView doc={opened.doc} load={files?.load} revealSecrets={revealSecrets} />
      )}

      <ConfirmDialog
        open={confirmingTrash}
        onOpenChange={setConfirmingTrash}
        title={`Move “${title.title || 'Untitled'}” to the Trash?`}
        description="You can restore it from the Trash for 30 days. After that it is deleted for good."
        confirmLabel="Move to Trash"
        onConfirm={async () => {
          setConfirmingTrash(false);
          await act(async () => {
            // What is not saved yet goes first: a page in the Trash takes no saves.
            if (timer.current !== null) {
              window.clearTimeout(timer.current);
              timer.current = null;
            }
            await flush();
            await notesApi.trashPage(target, opened.page.id);
            onOpenPage(null);
          }, 'Moved to the Trash. You can restore it for 30 days.');
        }}
      />
      <ConfirmDialog
        open={confirmingDownload}
        onOpenChange={setConfirmingDownload}
        title="Download this page as a plain file?"
        description="The file is not encrypted, and hidden text is written out as plain text. Anyone who gets the file can read everything on this page."
        confirmLabel="Download"
        confirmVariant="primary"
        onConfirm={exportMarkdown}
      />
      {comparing !== null && save.kind === 'conflict' ? (
        <ConflictDialog
          mine={comparing}
          loadTheirs={loadTheirs}
          load={files?.load}
          onUse={resolveConflict}
          onDuplicate={duplicateVersion}
          onClose={() => setComparing(null)}
        />
      ) : null}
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
            forceVersion.current = true;
            latest.current = { ...latest.current, doc, title: restoredTitle };
            edits.current += 1;
            setOpened((open) => (open ? { ...open, doc, title: restoredTitle } : open));
            setTitle(restoredTitle);
            setEpoch((current) => current + 1);
            await flush();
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
          onChanged={() => {
            void reload();
            void refreshPage();
          }}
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
      {dialog === 'move' ? (
        <MovePageDialog
          notebook={notebook}
          pageId={opened.page.id}
          onClose={() => setDialog(null)}
          onMoved={() => {
            setDialog(null);
            void reload();
          }}
        />
      ) : null}
    </article>
  );
}

/* ── Pieces ────────────────────────────────────────────────────────────────── */

function TitleField({
  title,
  editable,
  onChange,
  onEnter,
}: {
  title: NoteTitle;
  editable: boolean;
  onChange: (title: NoteTitle) => void;
  /** Enter in the title: the caret goes to the start of the page's body. */
  onEnter: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);

  // Sized to its text when it opens and whenever the title is replaced — a
  // version restored, the other side of a conflict — and not only as it is
  // typed in. Browsers with `field-sizing` do this themselves.
  useEffect(() => {
    const element = field.current;
    if (element === null) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [title.title]);

  return (
    <div className="mb-2">
      <IconPicker
        icon={title.icon}
        editable={editable}
        onChange={(icon) => onChange({ ...title, icon })}
      />
      <textarea
        ref={field}
        value={title.title}
        readOnly={!editable}
        rows={1}
        maxLength={300}
        placeholder="Untitled"
        aria-label="Page title"
        onChange={(event) => onChange({ ...title, title: event.target.value.replace(/\n/g, ' ') })}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onEnter();
          }
        }}
        className="text-fg placeholder:text-fg-disabled [field-sizing:content] w-full resize-none overflow-hidden bg-transparent text-3xl leading-tight font-bold outline-none sm:text-4xl"
      />
    </div>
  );
}

/**
 * The line that says whether the page is saved. Steady while somebody types:
 * waiting to save and saving read the same — "Saving…" — and "Saved" shows only
 * once a save has landed and stayed the newest for a moment, so a pause between
 * bursts of typing does not flash it. One icon slot and one line, so nothing
 * beside it moves as the words change.
 */
function SaveStatus({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  const [settledAt, setSettledAt] = useState<string | null>(
    state.kind === 'saved' ? state.at : null,
  );
  const landedAt = state.kind === 'saved' ? state.at : null;
  useEffect(() => {
    if (landedAt === null) return;
    const timer = window.setTimeout(() => setSettledAt(landedAt), SAVED_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [landedAt]);
  const shown: SaveState =
    state.kind === 'saved' && settledAt !== state.at ? { kind: 'saving' } : state;
  return (
    <div role="status" aria-live="polite" className="flex h-5 min-w-0 flex-1 items-center">
      <SaveStatusText state={shown} onRetry={onRetry} />
    </div>
  );
}

/** How long a landed save waits before the line says "Saved". */
const SAVED_SETTLE_MS = 800;

function SaveStatusText({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  switch (state.kind) {
    case 'saved':
      return (
        <span
          className="text-fg-subtle flex min-w-0 items-center gap-1.5 text-xs"
          title={`Encrypted on this device, then saved ${formatRelativeTime(state.at)}`}
        >
          <LockIcon className="size-3.5 shrink-0" />
          <span className="truncate">Saved · encrypted {formatRelativeTime(state.at)}</span>
        </span>
      );
    case 'dirty':
    case 'saving':
      return (
        <span className="text-fg-subtle flex min-w-0 items-center gap-1.5 text-xs">
          <span className="flex size-3.5 shrink-0 items-center justify-center">
            <span className="bg-accent size-1.5 animate-pulse rounded-full" aria-hidden />
          </span>
          <span className="truncate">Saving…</span>
        </span>
      );
    case 'conflict':
      return (
        <span className="text-warning-text truncate text-xs font-medium">
          Changed somewhere else
        </span>
      );
    case 'error':
      return (
        <span className="text-danger-text flex min-w-0 items-center gap-2 text-xs">
          <span className="truncate" title={state.message}>
            Not saved: {state.message}
          </span>
          <button type="button" className="shrink-0 font-medium underline" onClick={onRetry}>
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
