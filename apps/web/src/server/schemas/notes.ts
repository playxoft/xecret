import * as z from 'zod/mini';
import {
  MAX_NOTE_BODY_BLOB_LENGTH,
  MAX_NOTE_TITLE_BLOB_LENGTH,
  NOTE_WRAPPED_KEY_BLOB_LENGTH,
} from '@xecret/core/crypto/client';
import { toBase64Url } from '@xecret/core/crypto';
import type {
  NotebookRecord,
  NoteGrantListing,
  NotePageRecord,
  NotePageSummary,
  NoteShareLinkRecord,
  NoteVersionRecord,
} from '@xecret/db/repositories';
import { NOTE_PAGE_ROLES } from '@xecret/db/schema';
import { sealedBlobSchema } from './env-keys';
import { errors } from '../errors';
import { isUuid, uuidField } from './ids';
import { decodeBlob } from './vault';

/**
 * Secret Notes request bodies and response shapes.
 *
 * Every blob is validated for its prefix and its length here and never decoded:
 * the server holds no key for any of them. The bounds are the client's own,
 * imported from the module that makes the blobs, so a body the browser can
 * produce is a body this accepts, and nothing larger.
 */

const MALFORMED_BLOB = 'That value is not a well-formed xk2.gcm blob.';
const MIN_GCM_BLOB_LENGTH = 'xk2.gcm.'.length + Math.ceil((28 * 4) / 3);

function gcmBlob(maxLength: number) {
  return z
    .string()
    .check(
      z.regex(/^xk2\.gcm\.[A-Za-z0-9_-]+$/, MALFORMED_BLOB),
      z.minLength(MIN_GCM_BLOB_LENGTH, MALFORMED_BLOB),
      z.maxLength(maxLength, MALFORMED_BLOB),
    );
}

const titleBlob = gcmBlob(MAX_NOTE_TITLE_BLOB_LENGTH);
const bodyBlob = gcmBlob(MAX_NOTE_BODY_BLOB_LENGTH);
const wrappedKeyBlob = gcmBlob(NOTE_WRAPPED_KEY_BLOB_LENGTH);

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const KEY_MESSAGE = 'A key is 32 bytes, base64url encoded.';

/** A 32-byte key or public key, base64url. */
const key32 = z.string().check(z.regex(BASE64URL, KEY_MESSAGE), z.length(43, KEY_MESSAGE));

const pageId = uuidField('A page id is a UUID.');
const userId = uuidField('A member id is a UUID.');
const position = z.number().check(z.gte(-1e12), z.lte(1e12));
const version = z.int().check(z.gte(1), z.lte(1_000_000));

/** The most files one save may name. A page with more pictures than this is a gallery. */
export const MAX_FILES_PER_PAGE = 500;

const fileIds = z
  .array(uuidField('A file id is a UUID.'))
  .check(z.maxLength(MAX_FILES_PER_PAGE, `A page may hold at most ${MAX_FILES_PER_PAGE} files.`));

export const RECOVERY_MODES = ['recoverable', 'private'] as const;

/* ── Notebooks ─────────────────────────────────────────────────────────────── */

/**
 * Creating a notebook. `notebookKey` is present exactly when the person chose
 * recoverable: it is the key the server escrows, and the only time a notebook
 * key crosses the wire.
 */
export const notebookCreateSchema = z.union([
  z.strictObject({
    recoveryMode: z.literal('private'),
    sealedKey: sealedBlobSchema,
    sealedTo: key32,
  }),
  z.strictObject({
    recoveryMode: z.literal('recoverable'),
    sealedKey: sealedBlobSchema,
    sealedTo: key32,
    notebookKey: key32,
  }),
]);

/** Switching a notebook's mode. */
export const notebookModeSchema = z.union([
  z.strictObject({
    recoveryMode: z.literal('recoverable'),
    keyVersion: version,
    notebookKey: key32,
  }),
  z.strictObject({
    recoveryMode: z.literal('private'),
    fromKeyVersion: version,
    sealedKey: sealedBlobSchema,
    sealedTo: key32,
  }),
]);

/** Sealing the notebook key again to the account's current public key. */
export const notebookResealSchema = z.strictObject({
  keyVersion: version,
  sealedKey: sealedBlobSchema,
  sealedTo: key32,
  previous: z.optional(
    z.strictObject({ keyVersion: version, sealedKey: sealedBlobSchema, sealedTo: key32 }),
  ),
});

/**
 * Deleting a whole notebook: the one-time proof that this person signed in
 * again and entered the code emailed to them, minted by `POST
 * /api/auth/reauth/verify` — the same two locks the vault reset uses.
 */
export const notebookDeleteSchema = z.strictObject({
  reauthProof: z.string().check(z.minLength(16), z.maxLength(200)),
});

/* ── Pages ─────────────────────────────────────────────────────────────────── */

/** A page holds writing; a folder holds pages and folders. */
const itemKind = z.optional(z.enum(['page', 'folder']));

/**
 * The longest body a folder is created with: the encrypted empty document is
 * about 130 characters. A folder holds a name and a colour, never writing —
 * taking a full body would make every folder an extra page the plan never
 * counts.
 */
export const MAX_NOTE_FOLDER_BODY_LENGTH = 512;

export const personalPageCreateSchema = z.strictObject({
  id: pageId,
  kind: itemKind,
  parentId: z.nullable(pageId),
  position,
  encTitle: titleBlob,
  encBody: bodyBlob,
  wrappedKey: wrappedKeyBlob,
  notebookKeyVersion: version,
});

export const orgPageCreateSchema = z.strictObject({
  id: pageId,
  kind: itemKind,
  parentId: z.nullable(pageId),
  position,
  encTitle: titleBlob,
  encBody: bodyBlob,
  /** The page key sealed to its creator. */
  sealedKey: sealedBlobSchema,
  sealedTo: key32,
  /** The page key itself, when the organisation keeps its notes recoverable. */
  pageKey: z.optional(key32),
});

/** One of three edits to a page, distinguished by which fields are present. */
export const pageUpdateSchema = z.union([
  z.strictObject({
    expectedRevision: version,
    /** The page-key generation the blobs are encrypted under. */
    keyVersion: version,
    encTitle: z.optional(titleBlob),
    encBody: z.optional(bodyBlob),
    /** Every file the saved body names. Required with a body. */
    fileIds: z.optional(fileIds),
    /**
     * Keep what the page says now as a version first, however recent the last
     * one — sent with a version restored, so restoring never loses the text it
     * replaces.
     */
    keepVersion: z.optional(z.literal(true)),
  }),
  z.strictObject({ parentId: z.nullable(pageId), position }),
  z.strictObject({ pinned: z.optional(z.boolean()), relock: z.optional(z.boolean()) }),
]);

export const personalPageRekeySchema = z.strictObject({
  fromNotebookKeyVersion: version,
  toNotebookKeyVersion: version,
  expectedRevision: version,
  wrappedKey: wrappedKeyBlob,
  encTitle: titleBlob,
  encBody: bodyBlob,
});

export const orgPageRekeySchema = z.strictObject({
  fromKeyVersion: version,
  expectedRevision: version,
  encTitle: titleBlob,
  encBody: bodyBlob,
  grants: z
    .array(z.strictObject({ userId, sealedKey: sealedBlobSchema, sealedTo: key32 }))
    .check(z.minLength(1), z.maxLength(1000)),
  pageKey: z.optional(key32),
});

export const pageEscrowSchema = z.strictObject({ keyVersion: version, pageKey: key32 });

export const grantsWriteSchema = z.strictObject({
  grants: z
    .array(
      z.strictObject({
        userId,
        role: z.enum(NOTE_PAGE_ROLES),
        keyVersion: version,
        sealedKey: sealedBlobSchema,
        sealedTo: key32,
      }),
    )
    .check(z.minLength(1), z.maxLength(200)),
});

export const grantRoleSchema = z.strictObject({ role: z.enum(NOTE_PAGE_ROLES) });

export const grantResealSchema = z.strictObject({
  keyVersion: version,
  sealedKey: sealedBlobSchema,
  sealedTo: key32,
});

export const orgNoteSettingsSchema = z.strictObject({
  recoveryMode: z.enum(RECOVERY_MODES),
  allowShareLinks: z.boolean(),
});

export const listQuerySchema = z.object({
  trash: z.optional(z.enum(['0', '1'])),
  after: z.optional(pageId),
});

/* ── Files and share links ─────────────────────────────────────────────────── */

export const fileUploadQuerySchema = z.object({
  kind: z.enum(['image', 'attachment']),
});

/** How long a one-time link may live: an hour to thirty days. */
export const SHARE_LINK_MAX_HOURS = 30 * 24;

export const shareCreateQuerySchema = z.object({
  maxViews: z.optional(z.string().check(z.regex(/^([1-9]|10)$/, 'Between 1 and 10 views.'))),
  expiresInHours: z.string().check(z.regex(/^\d{1,3}$/, 'A whole number of hours.')),
  pageId: z.optional(pageId),
  orgId: z.optional(uuidField('An organisation id is a UUID.')),
  passcodeSalt: z.optional(
    z
      .string()
      .check(
        z.regex(BASE64URL, 'A passcode salt is 16 bytes, base64url encoded.'),
        z.length(22, 'A passcode salt is 16 bytes, base64url encoded.'),
      ),
  ),
  verifierHash: key32,
  passcodeVerifierHash: z.optional(key32),
});

/** The most payload one person's live links may hold in storage at once. */
export const MAX_LIVE_SHARE_BYTES = 100 * 1024 * 1024;

/** Opening a link: the link verifier, and the passcode verifier when it has a passcode. */
export const shareOpenSchema = z.strictObject({
  verifier: key32,
  passcodeVerifier: z.optional(key32),
});

/* ── Responses ─────────────────────────────────────────────────────────────── */

const b64 = (bytes: Uint8Array | null): string | null =>
  bytes ? toBase64Url(new Uint8Array(bytes)) : null;

export function toNotebook(notebook: NotebookRecord | null, currentPublicKey: Uint8Array | null) {
  if (!notebook) return null;
  const sealedToCurrent =
    currentPublicKey !== null && b64(notebook.sealedTo) === b64(currentPublicKey);
  return {
    recoveryMode: notebook.recoveryMode,
    keyVersion: notebook.keyVersion,
    sealedKey: decodeBlob(notebook.sealedKey),
    /** False after a vault reset, until the key is sealed to the new vault. */
    sealedToCurrent,
    previous:
      notebook.previousKeyVersion !== null && notebook.previousSealedKey
        ? {
            keyVersion: notebook.previousKeyVersion,
            sealedKey: decodeBlob(notebook.previousSealedKey),
            sealedToCurrent:
              currentPublicKey !== null && b64(notebook.previousSealedTo) === b64(currentPublicKey),
          }
        : null,
    createdAt: notebook.createdAt.toISOString(),
  };
}

export function toPageSummary(page: NotePageSummary) {
  return {
    id: page.id,
    kind: page.kind,
    parentId: page.parentId,
    position: page.position,
    keyVersion: page.keyVersion,
    notebookKeyVersion: page.notebookKeyVersion,
    wrappedKey: page.wrappedKey ? decodeBlob(page.wrappedKey) : null,
    encTitle: decodeBlob(page.encTitle),
    revision: page.revision,
    pinned: page.pinned,
    relock: page.relock,
    rekeyDue: page.rekeyDue,
    escrowed: page.escrowed,
    bodyBytes: page.bodyBytes,
    deletedAt: page.deletedAt?.toISOString() ?? null,
    createdAt: page.createdAt.toISOString(),
    updatedAt: page.updatedAt.toISOString(),
    grant: page.grant
      ? {
          role: page.grant.role,
          keyVersion: page.grant.keyVersion,
          sealedKey: page.grant.sealedKey ? decodeBlob(page.grant.sealedKey) : null,
        }
      : null,
  };
}

export function toPage(page: NotePageRecord) {
  return { ...toPageSummary(page), encBody: decodeBlob(page.encBody) };
}

export function toGrant(grant: NoteGrantListing) {
  return {
    userId: grant.userId,
    email: grant.email,
    displayName: grant.displayName,
    role: grant.role,
    keyVersion: grant.keyVersion,
    sealed: grant.sealed,
    current: grant.current,
    publicKey: b64(grant.publicKey),
  };
}

export function toVersion(version: NoteVersionRecord) {
  return {
    id: version.id,
    keyVersion: version.keyVersion,
    revision: version.revision,
    sizeBytes: version.sizeBytes,
    createdAt: version.createdAt.toISOString(),
  };
}

export function toShareLink(link: NoteShareLinkRecord, now: Date) {
  const state =
    link.revokedAt !== null
      ? 'revoked'
      : link.consumedAt !== null
        ? 'opened'
        : link.expiresAt <= now
          ? 'expired'
          : 'active';
  return {
    id: link.id,
    pageId: link.pageId,
    orgId: link.orgId,
    state,
    maxViews: link.maxViews,
    viewCount: link.viewCount,
    hasPasscode: link.passcodeSalt !== null,
    expiresAt: link.expiresAt.toISOString(),
    lastViewedAt: link.lastViewedAt?.toISOString() ?? null,
    createdAt: link.createdAt.toISOString(),
  };
}

/* ── Path segments ─────────────────────────────────────────────────────────── */

function idFromPath(segment: string, what: string): string {
  let value: string;
  try {
    value = decodeURIComponent(segment);
  } catch {
    throw errors.notFound(`malformed ${what} id`);
  }
  if (!isUuid(value)) throw errors.notFound(`malformed ${what} id`);
  return value;
}

/** A page id from the path. Not a UUID is `not_found`, exactly as a page that does not exist. */
export const pageIdFromPath = (segment: string): string => idFromPath(segment, 'page');
export const fileIdFromPath = (segment: string): string => idFromPath(segment, 'file');
export const versionIdFromPath = (segment: string): string => idFromPath(segment, 'version');
export const shareIdFromPath = (segment: string): string => idFromPath(segment, 'share');
export const userIdFromPath = (segment: string): string => idFromPath(segment, 'member');
