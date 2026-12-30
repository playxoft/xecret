/**
 * Secret Notes: the cryptography of a notebook, its pages, their pictures and
 * attachments, and one-time share links (spec §2.2 types 14–20).
 *
 * ── The hierarchy ──
 *
 *   owner's X25519 keypair (the vault)
 *        │ sealed box (type 14)
 *        ▼
 *   notebook key NK ── one per person, for their personal pages
 *        │ AES-256-GCM (type 15)
 *        ▼
 *   page key PGK ── one per page ──► title (type 17), body (type 18)
 *                                        │ the body carries each file's own key
 *                                        ▼
 *                                   file key ──► picture / attachment (type 19)
 *
 * A workspace page has no notebook key above it: its page key is sealed to
 * each member it is shared with (type 16), as an environment key is.
 *
 * ── Why a key per page ──
 * So a page can be re-keyed alone, moved into a workspace and shared, or have
 * one member's access withdrawn, without touching any other page.
 *
 * ── Why a key per file, carried in the body ──
 * A picture never changes once added, so it should never have to be downloaded
 * and re-encrypted when the page around it is re-keyed. Keeping its key inside
 * the page body — which is encrypted under the page key — means the stored
 * object is opaque without the page, and a re-key is a rewrite of the body
 * alone.
 *
 * ── Recoverable and private ──
 * Nothing in this file differs between the two. A recoverable notebook is one
 * whose notebook key the client has also handed to the server to escrow under
 * the Root KEK (`userEscrowAad`); a private one is one where it has not. The
 * ciphertexts are identical, which is what lets a person switch at any time.
 */

import {
  notebookKeyAad,
  noteContentAad,
  noteFileAad,
  notePageGrantAad,
  notePageKeyAad,
  noteShareAad,
} from '../aad';
import type { NoteField } from '../aad';
import { IV_LENGTH } from '../aead';
import { randomBytes, utf8Decode } from '../encoding';
import type { Bytes } from '../types';
import { BlobFormatError, formatGcmBlob, parseGcmBlob } from './blob';
import { normalizedUtf8 } from './bytes';
import { decryptGcm, encryptGcm } from './gcm';
import { deriveKey, HKDF_INFO } from './hkdf';
import { openSealedBox, sealToPublicKey } from './sealed-box';

/** AES-GCM's tag, appended to every ciphertext in this file. */
const GCM_TAG_BYTES = 16;

/** Every key in this file is 32 bytes: AES-256. */
export const NOTE_KEY_BYTES = 32;

/**
 * The largest page title, in UTF-8 bytes of its JSON (`{ title, icon }`).
 * Generous for any title a person types; small enough that a listing of every
 * page in a large notebook stays a small response.
 */
export const MAX_NOTE_TITLE_BYTES = 2 * 1024;

/**
 * The largest page body, in UTF-8 bytes of its editor JSON.
 *
 * Pictures and attachments are separate objects, so this is text alone — and
 * 640 KiB of the editor's JSON is a long book chapter. Chosen so the largest
 * body's blob, base64url and all, fits a JSON request under the API's 1 MiB
 * body limit with the title beside it.
 */
export const MAX_NOTE_BODY_BYTES = 640 * 1024;

/** The longest body blob a conforming client can produce. Servers bound requests by it. */
export const MAX_NOTE_BODY_BLOB_LENGTH = gcmBlobLength(MAX_NOTE_BODY_BYTES);

/** The longest title blob a conforming client can produce. */
export const MAX_NOTE_TITLE_BLOB_LENGTH = gcmBlobLength(MAX_NOTE_TITLE_BYTES);

/**
 * How deep folders nest: a folder inside a folder, five levels at most. Pages
 * go inside folders, never inside pages. Not a security bound — a tree a person
 * can still read in a sidebar — and the server enforces it on every create and
 * move.
 */
export const MAX_NOTE_FOLDER_DEPTH = 5;

/**
 * Folders in one notebook. They do not count towards the plan's pages; this is
 * what keeps them finite.
 */
export const MAX_NOTE_FOLDERS = 100;

/** The longest wrapped page key (type 15): an `xk2.gcm.` blob of 32 bytes. */
export const NOTE_WRAPPED_KEY_BLOB_LENGTH = gcmBlobLength(NOTE_KEY_BYTES);

/**
 * Four ASCII bytes, `xkf2`, at the head of every encrypted file object.
 *
 * Files are the one artifact this specification stores as **bytes rather than
 * an `xk2.` string**: base64url would cost a third more storage on objects
 * measured in megabytes, against a quota people pay for. The magic plays the
 * part the `xk2.gcm.` prefix plays for a string — a parser refuses anything
 * without it rather than guessing — and the layout after it is the `gcm`
 * payload exactly: `iv(12) ‖ ciphertext‖tag`.
 */
export const NOTE_FILE_MAGIC: readonly number[] = Object.freeze([0x78, 0x6b, 0x66, 0x32]);

const FILE_HEADER_BYTES = NOTE_FILE_MAGIC.length + IV_LENGTH;

/** The overhead an encrypted file object adds to its plaintext. */
export const NOTE_FILE_OVERHEAD_BYTES = FILE_HEADER_BYTES + GCM_TAG_BYTES;

function gcmBlobLength(plaintextBytes: number): number {
  return 'xk2.gcm.'.length + Math.ceil(((IV_LENGTH + plaintextBytes + GCM_TAG_BYTES) * 4) / 3);
}

/** A plaintext larger than its field allows, refused before anything is encrypted. */
export class NoteTooLargeError extends Error {
  constructor(
    readonly field: NoteField | 'file' | 'share',
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(`This ${field} is ${bytes} bytes, more than the ${limit} a note may hold.`);
    this.name = 'NoteTooLargeError';
  }
}

/** A fresh 32-byte key: a notebook key, a page key, a file key or a share secret. */
export function generateNoteKey(): Bytes {
  return randomBytes(NOTE_KEY_BYTES);
}

function assertKey(key: Bytes, label: string): void {
  if (key.length !== NOTE_KEY_BYTES) {
    throw new TypeError(`${label} must be ${NOTE_KEY_BYTES} bytes`);
  }
}

function opened32(bytes: Bytes, label: string): Bytes {
  // The tag verified, so the key was right and these are the bytes the writer
  // sealed. A length that is not 32 is therefore a format error, never a
  // decryption one: see the UTF-8 rule in spec §2.2.
  if (bytes.length !== NOTE_KEY_BYTES) {
    bytes.fill(0);
    throw new BlobFormatError(`${label} must open to ${NOTE_KEY_BYTES} bytes`);
  }
  return bytes;
}

/* ── The notebook key (type 14) ───────────────────────────────────────────── */

/** Seals a notebook key to its owner's public key. */
export async function sealNotebookKey(params: {
  ownerPublicKey: Bytes;
  userId: string;
  keyVersion: number;
  notebookKey: Bytes;
}): Promise<string> {
  assertKey(params.notebookKey, 'A notebook key');
  return sealToPublicKey({
    recipientPublicKey: params.ownerPublicKey,
    plaintext: params.notebookKey,
    aad: notebookKeyAad({ userId: params.userId, keyVersion: params.keyVersion }),
  });
}

/** Opens a notebook key with its owner's private key. */
export async function openNotebookKey(params: {
  ownerPrivateKey: Bytes;
  userId: string;
  keyVersion: number;
  blob: string;
}): Promise<Bytes> {
  return opened32(
    await openSealedBox({
      recipientPrivateKey: params.ownerPrivateKey,
      blob: params.blob,
      aad: notebookKeyAad({ userId: params.userId, keyVersion: params.keyVersion }),
    }),
    'A notebook key',
  );
}

/* ── A personal page's key under the notebook key (type 15) ───────────────── */

/** The generations a page key is bound to. */
export interface PageKeyContext {
  pageId: string;
  /** The page key's own generation. Moves on every re-key. */
  keyVersion: number;
}

/** Wraps a page key under the notebook key. */
export async function wrapPageKey(params: {
  notebookKey: Bytes;
  notebookKeyVersion: number;
  page: PageKeyContext;
  pageKey: Bytes;
}): Promise<string> {
  assertKey(params.notebookKey, 'A notebook key');
  assertKey(params.pageKey, 'A page key');
  return formatGcmBlob(
    await encryptGcm(
      params.notebookKey,
      params.pageKey,
      notePageKeyAad({ ...params.page, notebookKeyVersion: params.notebookKeyVersion }),
    ),
  );
}

/** Unwraps a page key with the notebook key. */
export async function unwrapPageKey(params: {
  notebookKey: Bytes;
  notebookKeyVersion: number;
  page: PageKeyContext;
  blob: string;
}): Promise<Bytes> {
  return opened32(
    await decryptGcm(
      params.notebookKey,
      parseGcmBlob(params.blob),
      notePageKeyAad({ ...params.page, notebookKeyVersion: params.notebookKeyVersion }),
    ),
    'A page key',
  );
}

/* ── A workspace page's key, sealed to one member (type 16) ───────────────── */

/** Seals a page key to one member's public key. */
export async function sealPageGrant(params: {
  recipientPublicKey: Bytes;
  recipientUserId: string;
  page: PageKeyContext;
  pageKey: Bytes;
}): Promise<string> {
  assertKey(params.pageKey, 'A page key');
  return sealToPublicKey({
    recipientPublicKey: params.recipientPublicKey,
    plaintext: params.pageKey,
    aad: notePageGrantAad({ ...params.page, userId: params.recipientUserId }),
  });
}

/** Opens a page key sealed to the caller. */
export async function openPageGrant(params: {
  recipientPrivateKey: Bytes;
  recipientUserId: string;
  page: PageKeyContext;
  blob: string;
}): Promise<Bytes> {
  return opened32(
    await openSealedBox({
      recipientPrivateKey: params.recipientPrivateKey,
      blob: params.blob,
      aad: notePageGrantAad({ ...params.page, userId: params.recipientUserId }),
    }),
    'A page key',
  );
}

/* ── Title and body (types 17–18) ─────────────────────────────────────────── */

const FIELD_LIMITS: Record<NoteField, number> = {
  title: MAX_NOTE_TITLE_BYTES,
  body: MAX_NOTE_BODY_BYTES,
};

/** Encrypts a page's title or body, as text (JSON, in practice), under its page key. */
export async function encryptNoteField(params: {
  pageKey: Bytes;
  page: PageKeyContext;
  field: NoteField;
  text: string;
}): Promise<string> {
  assertKey(params.pageKey, 'A page key');
  const plaintext = normalizedUtf8(params.text);
  const limit = FIELD_LIMITS[params.field];
  try {
    if (plaintext.length > limit)
      throw new NoteTooLargeError(params.field, plaintext.length, limit);
    return formatGcmBlob(
      await encryptGcm(
        params.pageKey,
        plaintext,
        noteContentAad({ ...params.page, field: params.field }),
      ),
    );
  } finally {
    plaintext.fill(0);
  }
}

/** Decrypts a page's title or body. */
export async function decryptNoteField(params: {
  pageKey: Bytes;
  page: PageKeyContext;
  field: NoteField;
  blob: string;
}): Promise<string> {
  const plaintext = await decryptGcm(
    params.pageKey,
    parseGcmBlob(params.blob),
    noteContentAad({ ...params.page, field: params.field }),
  );
  return decodeText(plaintext, `A page ${params.field}`);
}

/* ── Pictures and attachments (type 19) ───────────────────────────────────── */

/**
 * The largest picture, after the browser has shrunk and re-encoded it. A phone
 * photograph re-encoded at the editor's size is a fraction of this.
 */
export const MAX_NOTE_IMAGE_BYTES = 10 * 1024 * 1024;

/** The largest attachment — a PDF, a scanned document. */
export const MAX_NOTE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Encrypts a file under its own key, as the `xkf2` byte container. */
export async function encryptNoteFile(params: {
  fileKey: Bytes;
  fileId: string;
  bytes: Bytes;
  limit?: number;
}): Promise<Bytes> {
  assertKey(params.fileKey, 'A file key');
  const limit = params.limit ?? MAX_NOTE_ATTACHMENT_BYTES;
  if (params.bytes.length > limit) throw new NoteTooLargeError('file', params.bytes.length, limit);

  const sealed = await encryptGcm(
    params.fileKey,
    params.bytes,
    noteFileAad({ fileId: params.fileId }),
  );
  return packFile(sealed.iv, sealed.ciphertext);
}

/** Decrypts an `xkf2` file object. */
export async function decryptNoteFile(params: {
  fileKey: Bytes;
  fileId: string;
  object: Bytes;
}): Promise<Bytes> {
  const { iv, ciphertext } = unpackFile(params.object);
  return decryptGcm(params.fileKey, { iv, ciphertext }, noteFileAad({ fileId: params.fileId }));
}

function packFile(iv: Bytes, ciphertext: Bytes): Bytes {
  const out = new Uint8Array(FILE_HEADER_BYTES + ciphertext.length);
  out.set(NOTE_FILE_MAGIC, 0);
  out.set(iv, NOTE_FILE_MAGIC.length);
  out.set(ciphertext, FILE_HEADER_BYTES);
  return out;
}

/**
 * Splits an `xkf2` object, refusing anything that is not one — the rule spec §2
 * sets for every artifact: unknown is a hard error, never a guess.
 */
export function unpackFile(object: Bytes): { iv: Bytes; ciphertext: Bytes } {
  if (object.length < NOTE_FILE_OVERHEAD_BYTES) {
    throw new BlobFormatError('An encrypted file is shorter than its header and tag');
  }
  for (let index = 0; index < NOTE_FILE_MAGIC.length; index += 1) {
    if (object[index] !== NOTE_FILE_MAGIC[index]) {
      throw new BlobFormatError('Not an encrypted note file');
    }
  }
  return {
    iv: object.slice(NOTE_FILE_MAGIC.length, FILE_HEADER_BYTES),
    ciphertext: object.slice(FILE_HEADER_BYTES),
  };
}

/** Whether bytes start with the `xkf2` magic. A server checks this on upload. */
export function looksLikeNoteFile(head: Bytes): boolean {
  if (head.length < NOTE_FILE_MAGIC.length) return false;
  return NOTE_FILE_MAGIC.every((byte, index) => head[index] === byte);
}

/* ── One-time share links (type 20) ───────────────────────────────────────── */

/** The largest share payload: a page's text and its pictures, together. */
export const MAX_NOTE_SHARE_BYTES = 20 * 1024 * 1024;

/** What a share link's fragment (and passcode) open: the payload key and the open verifier. */
export interface ShareSecrets {
  /** The payload's AES-256-GCM key. Never leaves the browser. */
  key: Bytes;
  /**
   * The link verifier: what proves the opener holds the whole link. Derived from
   * the fragment's secret alone. The server stores its SHA-256 and refuses a
   * wrong one at no cost to the link, so an id without its fragment can neither
   * open the link nor use it up.
   */
  verifier: Bytes;
  /**
   * The passcode verifier, for a link with a passcode: the same branch over the
   * secret and the passcode together. Only somebody who already holds the whole
   * link can be wrong about it, so the server counts its failures, and the fifth
   * ends the link.
   */
  passcodeVerifier: Bytes | null;
}

/**
 * Derives a share link's payload key and verifiers from the secret in its
 * fragment and, when the link has one, the passcode's 32-byte Argon2id output.
 * Sibling HKDF branches, so nothing the server sees says anything about the key
 * it never sees.
 */
export async function deriveShareSecrets(params: {
  secret: Bytes;
  passcodeKey?: Bytes | null;
}): Promise<ShareSecrets> {
  assertKey(params.secret, 'A share secret');
  const withPasscode = params.passcodeKey !== null && params.passcodeKey !== undefined;
  if (withPasscode) assertKey(params.passcodeKey!, 'A passcode key');

  const full = new Uint8Array(NOTE_KEY_BYTES * (withPasscode ? 2 : 1));
  full.set(params.secret, 0);
  if (withPasscode) full.set(params.passcodeKey!, NOTE_KEY_BYTES);
  try {
    const [key, verifier, passcodeVerifier] = await Promise.all([
      deriveKey({ ikm: full, info: HKDF_INFO.shareLinkKey }),
      deriveKey({ ikm: params.secret, info: HKDF_INFO.shareLinkVerifier }),
      withPasscode
        ? deriveKey({ ikm: full, info: HKDF_INFO.shareLinkVerifier })
        : Promise.resolve(null),
    ]);
    return { key, verifier, passcodeVerifier };
  } finally {
    full.fill(0);
  }
}

/** Encrypts a share payload under its derived key, as the `xkf2` byte container. */
export async function encryptSharePayload(params: {
  shareKey: Bytes;
  shareId: string;
  bytes: Bytes;
}): Promise<Bytes> {
  assertKey(params.shareKey, 'A share key');
  if (params.bytes.length > MAX_NOTE_SHARE_BYTES) {
    throw new NoteTooLargeError('share', params.bytes.length, MAX_NOTE_SHARE_BYTES);
  }
  const sealed = await encryptGcm(
    params.shareKey,
    params.bytes,
    noteShareAad({ shareId: params.shareId }),
  );
  return packFile(sealed.iv, sealed.ciphertext);
}

/** Decrypts a share payload. A wrong passcode fails here, as any wrong key does. */
export async function decryptSharePayload(params: {
  shareKey: Bytes;
  shareId: string;
  object: Bytes;
}): Promise<Bytes> {
  const { iv, ciphertext } = unpackFile(params.object);
  return decryptGcm(params.shareKey, { iv, ciphertext }, noteShareAad({ shareId: params.shareId }));
}

/* ── Shared helpers ───────────────────────────────────────────────────────── */

function decodeText(plaintext: Bytes, label: string): string {
  try {
    return utf8Decode(plaintext);
  } catch {
    throw new BlobFormatError(`${label} is not valid UTF-8`);
  } finally {
    plaintext.fill(0);
  }
}
