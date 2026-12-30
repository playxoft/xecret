'use client';

import {
  decryptNoteField,
  decryptNoteFile,
  encryptNoteField,
  encryptNoteFile,
  fromBase64Url,
  generateNoteKey,
  MAX_NOTE_IMAGE_BYTES,
  MAX_NOTE_ATTACHMENT_BYTES,
  openNotebookKey,
  openPageGrant,
  sealNotebookKey,
  sealPageGrant,
  toBase64Url,
  unwrapPageKey,
  wrapPageKey,
  zeroize,
} from '@xecret/core/crypto/client';
import type { Bytes } from '@xecret/core/crypto/client';
import { readVaultKeys, subscribeVaultKeys, withVaultKeys } from '@/components/vault/key-store';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import type {
  NotebookWire,
  NoteBody,
  NoteDoc,
  NotesTarget,
  NoteTitle,
  PageSummaryWire,
} from './types';
import { EMPTY_BODY } from './types';

/**
 * Secret Notes in the browser: opening the notebook key with the vault,
 * opening each page's key, and encrypting and decrypting titles, bodies and
 * files. Every key is held in this module's cache only while the vault is
 * unlocked; the cache empties the moment the vault's keys change or go, so a
 * lock leaves no notebook or page key behind in memory to find.
 *
 * ── Copies, not shared arrays ──
 * The cache keeps its own copy of every key and hands each caller a copy of
 * that. Emptying the cache zeroes only its own copies: a page open on screen
 * holds its key in its own array, and a cache emptied under it — a vault
 * handoff, a notebook re-key resumed in the settings — must never turn that
 * key into zeros the next autosave would encrypt under.
 */

/* ── The key cache ─────────────────────────────────────────────────────────── */

const cache = new Map<string, Bytes>();
let cachedFor: VaultKeyMaterial | null = null;

function wipeCache(): void {
  for (const key of cache.values()) zeroize(key);
  cache.clear();
}

/** Whether `vault` is still the key set the cache was filled from — a save checks it first. */
export function vaultIsCurrent(vault: VaultKeyMaterial): boolean {
  return readVaultKeys() === vault;
}

if (typeof window !== 'undefined') {
  subscribeVaultKeys(() => {
    if (readVaultKeys() !== cachedFor) {
      wipeCache();
      cachedFor = readVaultKeys();
    }
  });
}

/**
 * A key from the cache, or opened and cached. Opening reads the vault's private
 * key across awaits, so it runs under a lease: a lock that lands meanwhile
 * waits for it, and one that landed before refuses it outright.
 */
function cached(vault: VaultKeyMaterial, id: string, open: () => Promise<Bytes>): Promise<Bytes> {
  if (cachedFor !== vault) {
    wipeCache();
    cachedFor = vault;
  }
  const hit = cache.get(id);
  if (hit) return Promise.resolve(new Uint8Array(hit));
  return withVaultKeys(vault, open).then((key) => {
    if (cachedFor === vault) cache.set(id, new Uint8Array(key));
    return key;
  });
}

/** Forgets one cached key — a page re-keyed, a notebook generation retired. */
export function forgetKey(id: string): void {
  const key = cache.get(id);
  if (key) zeroize(key);
  cache.delete(id);
}

/** Forgets every cached key. Keys callers hold are their own copies, and stay whole. */
export function forgetAllKeys(): void {
  wipeCache();
}

/* ── The notebook key ──────────────────────────────────────────────────────── */

/** Opens the notebook key at a generation with the vault's private key. Cached. */
export function notebookKey(
  vault: VaultKeyMaterial,
  sealedKey: string,
  keyVersion: number,
): Promise<Bytes> {
  return cached(vault, `nk:${keyVersion}`, () =>
    openNotebookKey({
      ownerPrivateKey: vault.encPrivateKey,
      userId: vault.userId,
      keyVersion,
      blob: sealedKey,
    }),
  );
}

/** A new notebook: its key, sealed to the owner, and — when recoverable — the key for escrow. */
export async function newNotebook(vault: VaultKeyMaterial, keyVersion: number) {
  const key = generateNoteKey();
  const sealedKey = await sealNotebookKey({
    ownerPublicKey: vault.encPublicKey,
    userId: vault.userId,
    keyVersion,
    notebookKey: key,
  });
  return { key, sealedKey, sealedTo: toBase64Url(vault.encPublicKey) };
}

/** Seals an opened notebook key to the vault's current public key — a reseal. */
export async function sealNotebookTo(
  vault: VaultKeyMaterial,
  key: Bytes,
  keyVersion: number,
): Promise<string> {
  return sealNotebookKey({
    ownerPublicKey: vault.encPublicKey,
    userId: vault.userId,
    keyVersion,
    notebookKey: key,
  });
}

/* ── Page keys ─────────────────────────────────────────────────────────────── */

/**
 * Opens a page's key: from the notebook key for a personal page, from the
 * caller's grant for an organisation page. Cached by page and generation.
 */
export async function pageKey(
  vault: VaultKeyMaterial,
  page: Pick<PageSummaryWire, 'id' | 'keyVersion' | 'notebookKeyVersion' | 'wrappedKey' | 'grant'>,
  notebook: NotebookWire | null,
): Promise<Bytes> {
  return cached(vault, `pk:${page.id}:${page.keyVersion}`, async () => {
    if (page.wrappedKey !== null && page.notebookKeyVersion !== null) {
      if (notebook === null) throw new Error('No notebook to open this page with.');
      const sealed =
        page.notebookKeyVersion === notebook.keyVersion
          ? notebook.sealedKey
          : notebook.previous?.keyVersion === page.notebookKeyVersion
            ? notebook.previous.sealedKey
            : null;
      if (sealed === null) throw new Error('This page is under a notebook key that is gone.');
      const nk = await notebookKey(vault, sealed, page.notebookKeyVersion);
      try {
        return await unwrapPageKey({
          notebookKey: nk,
          notebookKeyVersion: page.notebookKeyVersion,
          page: { pageId: page.id, keyVersion: page.keyVersion },
          blob: page.wrappedKey,
        });
      } finally {
        zeroize(nk);
      }
    }
    const sealedKey = page.grant?.sealedKey;
    if (!sealedKey) throw new Error('This page has not been shared with your current vault yet.');
    return openPageGrant({
      recipientPrivateKey: vault.encPrivateKey,
      recipientUserId: vault.userId,
      page: { pageId: page.id, keyVersion: page.grant!.keyVersion },
      blob: sealedKey,
    });
  });
}

/** Holds a page key just made, so the page opens without a round trip. */
export function rememberPageKey(
  vault: VaultKeyMaterial,
  pageId: string,
  keyVersion: number,
  key: Bytes,
): void {
  if (cachedFor !== vault) {
    wipeCache();
    cachedFor = vault;
  }
  cache.set(`pk:${pageId}:${keyVersion}`, new Uint8Array(key));
}

/* ── Titles and bodies ─────────────────────────────────────────────────────── */

export async function encryptTitle(
  key: Bytes,
  page: { pageId: string; keyVersion: number },
  title: NoteTitle,
): Promise<string> {
  return encryptNoteField({
    pageKey: key,
    page,
    field: 'title',
    text: JSON.stringify({
      title: title.title,
      icon: title.icon,
      ...(title.color ? { color: title.color } : {}),
    }),
  });
}

export async function decryptTitle(
  key: Bytes,
  page: { pageId: string; keyVersion: number },
  blob: string,
): Promise<NoteTitle> {
  const parsed = JSON.parse(
    await decryptNoteField({ pageKey: key, page, field: 'title', blob }),
  ) as Partial<NoteTitle>;
  return {
    title: typeof parsed.title === 'string' ? parsed.title : '',
    icon: typeof parsed.icon === 'string' ? parsed.icon : null,
    ...(typeof parsed.color === 'string' ? { color: parsed.color } : {}),
  };
}

export async function encryptBody(
  key: Bytes,
  page: { pageId: string; keyVersion: number },
  body: NoteBody,
): Promise<string> {
  return encryptNoteField({ pageKey: key, page, field: 'body', text: JSON.stringify(body) });
}

export async function decryptBody(
  key: Bytes,
  page: { pageId: string; keyVersion: number },
  blob: string,
): Promise<NoteBody> {
  const parsed = JSON.parse(
    await decryptNoteField({ pageKey: key, page, field: 'body', blob }),
  ) as Partial<NoteBody>;
  if (parsed.v !== 1 || typeof parsed.doc !== 'object' || parsed.doc === null) {
    throw new Error('This page was written by a newer version of xecret. Reload to read it.');
  }
  return parsed as NoteBody;
}

/** The files a body shows — what a save names, so the quota and the purge know them. */
export function fileIdsIn(doc: NoteDoc): string[] {
  const ids = new Set<string>();
  const walk = (node: NoteDoc): void => {
    if (
      (node.type === 'secureImage' || node.type === 'attachment') &&
      typeof node.attrs?.['fileId'] === 'string'
    ) {
      ids.add(node.attrs['fileId']);
    }
    node.content?.forEach(walk);
  };
  walk(doc);
  return [...ids];
}

/**
 * A body without its pictures and files, for a copy saved as a new page: a
 * file belongs to the page it was uploaded to, and would show broken anywhere
 * else. Answers the body and how many blocks were left out.
 */
export function withoutFiles(doc: NoteDoc): { doc: NoteDoc; removed: number } {
  let removed = 0;
  const strip = (node: NoteDoc): NoteDoc => {
    if (!node.content) return node;
    const content = node.content.flatMap((child) =>
      child.type === 'secureImage' || child.type === 'attachment' ? [] : [strip(child)],
    );
    const here = node.content.length - content.length;
    removed += here;
    // Files are blocks, so their parent holds blocks — a document, a cell, a
    // list item — and one left empty takes an empty paragraph to stay valid.
    if (here > 0 && content.length === 0) content.push({ type: 'paragraph' });
    return { ...node, content };
  };
  return { doc: strip(doc), removed };
}

/* ── New pages ─────────────────────────────────────────────────────────────── */

export interface NewPageMaterial {
  pageKey: Bytes;
  body: Record<string, unknown>;
}

/**
 * Everything creating a page sends: its key (wrapped under the notebook key, or
 * sealed to its creator in an organisation), its encrypted title and body —
 * and, for an organisation kept recoverable, the key itself for escrow.
 */
export async function newPage(params: {
  vault: VaultKeyMaterial;
  target: NotesTarget;
  pageId: string;
  kind?: 'page' | 'folder';
  parentId: string | null;
  position: number;
  title: NoteTitle;
  body?: NoteBody;
  notebook: NotebookWire | null;
  escrow: boolean;
}): Promise<NewPageMaterial> {
  const key = generateNoteKey();
  const page = { pageId: params.pageId, keyVersion: 1 };
  const encTitle = await encryptTitle(key, page, params.title);
  const encBody = await encryptBody(key, page, params.body ?? EMPTY_BODY);
  const common = {
    id: params.pageId,
    ...(params.kind === 'folder' ? { kind: 'folder' } : {}),
    parentId: params.parentId,
    position: params.position,
    encTitle,
    encBody,
  };

  if (params.target.kind === 'personal') {
    if (params.notebook === null) throw new Error('Choose how your notes are protected first.');
    const nk = await notebookKey(
      params.vault,
      params.notebook.sealedKey,
      params.notebook.keyVersion,
    );
    const wrappedKey = await wrapPageKey({
      notebookKey: nk,
      notebookKeyVersion: params.notebook.keyVersion,
      page,
      pageKey: key,
    }).finally(() => zeroize(nk));
    return {
      pageKey: key,
      body: { ...common, wrappedKey, notebookKeyVersion: params.notebook.keyVersion },
    };
  }

  const sealedKey = await sealPageGrant({
    recipientPublicKey: params.vault.encPublicKey,
    recipientUserId: params.vault.userId,
    page,
    pageKey: key,
  });
  return {
    pageKey: key,
    body: {
      ...common,
      sealedKey,
      sealedTo: toBase64Url(params.vault.encPublicKey),
      ...(params.escrow ? { pageKey: toBase64Url(key) } : {}),
    },
  };
}

/** Seals a page key to one member — sharing, or sharing again after their vault reset. */
export async function sealPageFor(
  pageId: string,
  keyVersion: number,
  key: Bytes,
  member: { userId: string; publicKey: string },
): Promise<string> {
  return sealPageGrant({
    recipientPublicKey: fromBase64Url(member.publicKey),
    recipientUserId: member.userId,
    page: { pageId, keyVersion },
    pageKey: key,
  });
}

/* ── Files ─────────────────────────────────────────────────────────────────── */

/** A file's key and its id, as the body carries them. */
export interface FileRef {
  fileId: string;
  key: string;
}

/** Encrypts a file under a fresh key of its own; the body will carry the key. */
export async function encryptFile(
  fileId: string,
  bytes: Bytes,
  kind: 'image' | 'attachment',
): Promise<{ object: Bytes; key: string }> {
  const key = generateNoteKey();
  try {
    const object = await encryptNoteFile({
      fileKey: key,
      fileId,
      bytes,
      limit: kind === 'image' ? MAX_NOTE_IMAGE_BYTES : MAX_NOTE_ATTACHMENT_BYTES,
    });
    return { object, key: toBase64Url(key) };
  } finally {
    zeroize(key);
  }
}

export async function decryptFile(ref: FileRef, object: Bytes): Promise<Bytes> {
  const key = fromBase64Url(ref.key);
  try {
    return await decryptNoteFile({ fileKey: key, fileId: ref.fileId, object });
  } finally {
    zeroize(key);
  }
}
