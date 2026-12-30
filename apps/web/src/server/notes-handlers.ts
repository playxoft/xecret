import {
  MAX_NOTE_ATTACHMENT_BYTES,
  MAX_NOTE_IMAGE_BYTES,
  NOTE_FILE_OVERHEAD_BYTES,
  looksLikeNoteFile,
} from '@xecret/core/crypto/client';
import type { AuditBuilder, AuditRecord } from '@xecret/core/audit';
import {
  deleteNoteFileRow,
  findNoteFile,
  findNotePage,
  findNoteVersion,
  insertNoteFile,
  listNoteVersions,
  markNoteFilesReferenced,
  moveNotePage,
  noteObjectKey,
  countNoteKinds,
  pagesRestoredWith,
  purgeNotePage,
  RepositoryError,
  restoreNotePage,
  setNotePageFlags,
  trashNotePage,
  updateNotePageContent,
} from '@xecret/db/repositories';
import type { NotePageRecord } from '@xecret/db/repositories';
import type { NotePageRole } from '@xecret/db/schema';
import type { ServiceContext } from './context';
import { errors } from './errors';
import { json, parseWith, readBinaryBody } from './http';
import {
  deleteNoteObjects,
  getNoteObject,
  keepVersionIfDue,
  objectResponse,
  personalNoteLimits,
  putNoteObject,
  requireFolderCapacity,
  requirePageCapacity,
  requireStorageCapacity,
} from './notes-service';
import type { NoteLimits, OrgNotes, PersonalNotes } from './notes-service';
import { fileUploadQuerySchema, pageUpdateSchema, toPage, toVersion } from './schemas/notes';
import { encodeBlob } from './schemas/vault';

/**
 * The page-level handlers both notebooks share: a person's own (`/api/notes/…`)
 * and an organisation's (`/api/orgs/{org}/notes/…`). The route files resolve
 * the notebook and the caller; everything after that is the same code, so the
 * two cannot drift into enforcing different rules about the same page.
 *
 * What differs is stated once, here: on an organisation page the caller's role
 * on that page decides what they may do (`requirePageRole`), and the
 * organisation's audit log records it; a personal page is its owner's, wholly,
 * and has no audit log to write to.
 */

export type Notes = PersonalNotes | OrgNotes;

/** How a handler records to the audit log, when the notebook has one. */
export interface NotesAudit {
  builder: AuditBuilder;
  record: (...events: AuditRecord[]) => void;
}

export async function limitsFor(services: ServiceContext, notes: Notes): Promise<NoteLimits> {
  return notes.kind === 'org' ? notes.limits : personalNoteLimits(services.db, notes.userId);
}

const ROLE_RANK: Record<NotePageRole, number> = { viewer: 0, editor: 1, manager: 2 };

/**
 * Refuses a caller whose role on an organisation page is below `needed`. A
 * personal page has no roles: its owner may do everything to it.
 */
export function requirePageRole(notes: Notes, page: NotePageRecord, needed: NotePageRole): void {
  if (notes.kind === 'personal') return;
  const role = page.grant?.role;
  if (role === undefined || ROLE_RANK[role]! < ROLE_RANK[needed]!) {
    throw errors.forbidden(
      needed === 'manager'
        ? 'Only a manager of this page can do that.'
        : 'You can read this page but not change it.',
    );
  }
}

/** The page, or the same `not_found` for a page elsewhere, unshared, or absent. */
export async function requirePage(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
): Promise<NotePageRecord> {
  const page = await findNotePage(services.db, notes.space, pageId);
  if (!page) throw errors.notFound('no such page in this notebook');
  return page;
}

function auditPage(
  audit: NotesAudit | undefined,
  action: Parameters<AuditBuilder['success']>[0],
  pageId: string,
) {
  audit?.record(audit.builder.success(action, { type: 'note_page', id: pageId }, {}));
}

/** Maps the repository's refusals onto the API's answers. */
export function repositoryAnswer(cause: unknown): never {
  if (cause instanceof RepositoryError) {
    if (cause.code === 'conflict') throw errors.conflict(cause.message);
    if (cause.code === 'notFound') throw errors.notFound(cause.message);
    if (cause.code === 'quotaExceeded') throw errors.conflict(cause.message);
  }
  throw cause;
}

/* ── Read ──────────────────────────────────────────────────────────────────── */

export async function getPage(services: ServiceContext, notes: Notes, pageId: string) {
  return json({ page: toPage(await requirePage(services, notes, pageId)) });
}

/* ── Change ────────────────────────────────────────────────────────────────── */

/**
 * One of three edits: a save of the title and/or body (from a revision), a move
 * in the tree, or a flag. A save of the body must name every file the body
 * shows, so the quota and the purge know which uploads are still in use.
 */
export async function patchPage(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
  body: unknown,
) {
  const change = parseWith(pageUpdateSchema, body);
  const page = await requirePage(services, notes, pageId);
  if (page.deletedAt !== null)
    throw errors.conflict('This page is in the Trash. Restore it first.');

  if ('expectedRevision' in change) {
    requirePageRole(notes, page, 'editor');
    if (change.encTitle === undefined && change.encBody === undefined) {
      throw errors.badRequest('A save carries a title, a body, or both.');
    }
    if (page.kind === 'folder' && (change.encBody !== undefined || change.fileIds !== undefined)) {
      throw errors.badRequest('A folder has a name and a colour, not a body.');
    }
    if (change.encBody !== undefined && change.fileIds === undefined) {
      throw errors.badRequest('A save of the body names the files it shows (fileIds).');
    }
    const limits = await limitsFor(services, notes);
    // A save that makes the page bigger is weighed against the storage quota
    // — page text lives in the database and counts, the Trash's included.
    // Taken before the row lock, in the order a re-key takes them.
    const before = page.encTitle.byteLength + page.encBody.byteLength;
    const after =
      (change.encTitle?.length ?? page.encTitle.byteLength) +
      (change.encBody?.length ?? page.encBody.byteLength);
    let versionWritten: string | null = null;
    const saved = await services.db
      .transaction(async (tx) => {
        if (after > before) await requireStorageCapacity(tx, notes.space, limits, after - before);
        const locked = await findNotePage(tx, notes.space, pageId, { lock: true });
        if (!locked) throw errors.notFound('page deleted concurrently');
        // Checked on the locked row, before anything is written: a page due a
        // new key takes no content, and a save under another key generation
        // would be a body nobody — or the wrong somebody — can open.
        if (notes.kind === 'org' && locked.rekeyDue) {
          throw errors.conflict('rekey_due: this page needs a new key before it can be changed.');
        }
        if (locked.keyVersion !== change.keyVersion) {
          throw errors.conflict('key_changed: this page was given a new key. Reload it.');
        }
        if (locked.revision !== change.expectedRevision) {
          throw new RepositoryError(
            'conflict',
            'This page was changed somewhere else since you opened it.',
          );
        }
        // A folder's history would be a list of its names; it keeps none.
        versionWritten =
          locked.kind === 'folder'
            ? null
            : await keepVersionIfDue(services, tx, locked, limits, notes.userId, {
                force: change.keepVersion === true,
              });
        const result = await updateNotePageContent(tx, notes.space, pageId, {
          expectedRevision: change.expectedRevision,
          keyVersion: change.keyVersion,
          encTitle: change.encTitle === undefined ? undefined : encodeBlob(change.encTitle),
          encBody: change.encBody === undefined ? undefined : encodeBlob(change.encBody),
        });
        if (change.fileIds !== undefined) await markNoteFilesReferenced(tx, pageId, change.fileIds);
        return result;
      })
      .catch(async (cause: unknown) => {
        if (versionWritten !== null) {
          await deleteNoteObjects(services, [versionWritten]).catch(() => undefined);
        }
        return repositoryAnswer(cause);
      });
    return json({ revision: saved.revision, updatedAt: saved.updatedAt.toISOString() });
  }

  if ('position' in change) {
    requirePageRole(notes, page, 'editor');
    await moveNotePage(services.db, notes.space, pageId, change).catch(repositoryAnswer);
    return json({ moved: true });
  }

  if (page.kind === 'folder') {
    throw errors.badRequest('A folder is not pinned or locked; the pages inside it are.');
  }
  if (change.pinned === undefined && change.relock === undefined) {
    throw errors.badRequest('Nothing to change.');
  }
  requirePageRole(notes, page, change.relock === undefined ? 'editor' : 'manager');
  await setNotePageFlags(services.db, notes.space, pageId, change).catch(repositoryAnswer);
  return json({ updated: true });
}

/* ── Trash ─────────────────────────────────────────────────────────────────── */

/** To the Trash, or — from the Trash, with `permanent` — gone for good. */
export async function deletePage(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
  permanent: boolean,
  audit?: NotesAudit,
) {
  const page = await requirePage(services, notes, pageId);
  requirePageRole(notes, page, 'manager');

  if (permanent) {
    if (page.deletedAt === null) {
      throw errors.conflict('Move the page to the Trash first; it is deleted for good from there.');
    }
    const deleted = await purgeNotePage(services.db, notes.space, pageId).catch(repositoryAnswer);
    auditPage(audit, 'note.page_deleted', pageId);
    return json({ deleted, permanent: true });
  }

  const moved = await trashNotePage(services.db, notes.space, pageId, notes.userId).catch(
    repositoryAnswer,
  );
  auditPage(audit, 'note.page_trashed', pageId);
  return json({ trashed: moved });
}

/** Back from the Trash, with everything that went with it, inside the plan. */
export async function restorePage(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
  audit?: NotesAudit,
) {
  const page = await requirePage(services, notes, pageId);
  requirePageRole(notes, page, 'manager');
  if (page.deletedAt === null) return json({ restored: 0 });

  const limits = await limitsFor(services, notes);
  const restored = await services.db
    .transaction(async (tx) => {
      const ids = await pagesRestoredWith(tx, notes.space, pageId);
      const kinds = await countNoteKinds(tx, ids);
      await requirePageCapacity(tx, notes.space, limits, kinds.pages);
      await requireFolderCapacity(tx, notes.space, kinds.folders);
      await restoreNotePage(tx, notes.space, ids, pageId);
      return ids.length;
    })
    .catch(repositoryAnswer);
  auditPage(audit, 'note.page_restored', pageId);
  return json({ restored });
}

/* ── Files ─────────────────────────────────────────────────────────────────── */

const FILE_LIMITS = {
  image: MAX_NOTE_IMAGE_BYTES + NOTE_FILE_OVERHEAD_BYTES,
  attachment: MAX_NOTE_ATTACHMENT_BYTES + NOTE_FILE_OVERHEAD_BYTES,
} as const;

/**
 * Stores an encrypted picture or attachment. The bytes are an `xkf2` object the
 * browser made — checked for its magic and its size, never opened. The row is
 * written under the space's lock with the quota checked first, and the object
 * stored after: a failed upload leaves a row the purge removes in a day,
 * never an object nothing points at.
 */
export async function uploadFile(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
  fileId: string,
  request: Request,
) {
  const { kind } = parseWith(
    fileUploadQuerySchema,
    Object.fromEntries(new URL(request.url).searchParams.entries()),
  );
  const page = await requirePage(services, notes, pageId);
  requirePageRole(notes, page, 'editor');
  if (page.deletedAt !== null) throw errors.conflict('This page is in the Trash.');
  if (page.kind === 'folder') throw errors.badRequest('A folder holds pages, not files.');

  const bytes = await readBinaryBody(request, FILE_LIMITS[kind]);
  if (bytes.byteLength <= NOTE_FILE_OVERHEAD_BYTES || !looksLikeNoteFile(bytes)) {
    throw errors.badRequest('That is not an encrypted note file.');
  }

  const limits = await limitsFor(services, notes);
  await services.db
    .transaction(async (tx) => {
      await requireStorageCapacity(tx, notes.space, limits, bytes.byteLength);
      await insertNoteFile(tx, notes.space, {
        id: fileId,
        pageId,
        kind,
        sizeBytes: bytes.byteLength,
      });
    })
    .catch(repositoryAnswer);

  try {
    await putNoteObject(services, noteObjectKey('file', fileId), bytes);
  } catch (cause) {
    await deleteNoteFileRow(services.db, pageId, fileId);
    throw cause;
  }
  return json({ file: { id: fileId, sizeBytes: bytes.byteLength } }, { status: 201 });
}

export async function downloadFile(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
  fileId: string,
) {
  await requirePage(services, notes, pageId);
  const file = await findNoteFile(services.db, pageId, fileId);
  if (!file) throw errors.notFound('no such file on this page');
  const bytes = await getNoteObject(services, noteObjectKey('file', fileId));
  if (!bytes) throw errors.notFound('file object missing');
  return objectResponse(bytes);
}

/* ── History ───────────────────────────────────────────────────────────────── */

export async function listVersions(services: ServiceContext, notes: Notes, pageId: string) {
  await requirePage(services, notes, pageId);
  const versions = await listNoteVersions(services.db, pageId);
  return json({ versions: versions.map(toVersion) });
}

/** One earlier version: the title and body ciphertext as they were, and their key generation. */
export async function getVersion(
  services: ServiceContext,
  notes: Notes,
  pageId: string,
  versionId: string,
) {
  await requirePage(services, notes, pageId);
  const version = await findNoteVersion(services.db, pageId, versionId);
  if (!version) throw errors.notFound('no such version');
  const bytes = await getNoteObject(services, noteObjectKey('version', versionId));
  if (!bytes) throw errors.notFound('version object missing');
  const snapshot = JSON.parse(new TextDecoder().decode(bytes)) as {
    keyVersion: number;
    encTitle: string;
    encBody: string;
  };
  return json({ version: { ...toVersion(version), ...snapshot } });
}
