import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  sql,
  sum,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  noteFiles,
  noteNotebooks,
  noteObjectDeletions,
  noteOrgSettings,
  notePageGrants,
  notePages,
  noteShareLinks,
  noteVersions,
} from '../schema/notes';
import { MAX_NOTE_FOLDER_DEPTH } from '@xecret/core/crypto/client';
import type { NoteFileKind, NoteItemKind, NotePageRole, NoteRecoveryMode } from '../schema/notes';
import { orgSubscriptions } from '../schema/billing';
import { users } from '../schema/identity';
import { userKeys } from '../schema/vault';
import { orgMembers, organizations } from '../schema/tenancy';
import { entitlementColumns } from './subscriptions';
import type { SubscriptionEntitlementRow } from './subscriptions';
import { RepositoryError, rowsOf } from './shared';
import type { Executor } from './shared';

/**
 * Secret Notes (migration 0039).
 *
 * ── The isolation rule, restated for this table set ──
 * Every page read and write is scoped by a **space**: a person's own notebook
 * (`owner_user_id`) or one organisation (`org_id`). No function here returns a
 * page by id alone. For an organisation page the space is necessary and not
 * sufficient — the caller must also hold a grant on the page — and the grant is
 * checked here, in the query, rather than left to the route: `pageAccess` is the
 * one way in.
 *
 * ── What this file never sees ──
 * A key or a plaintext. Every blob arrives and leaves as the ASCII bytes of an
 * `xk2.` string the client made, and the escrow columns hold what the envelope
 * service made; nothing here can tell one byte of either from noise.
 */

/** Whose notebook a page lives in. */
export type NoteSpace =
  { kind: 'personal'; userId: string } | { kind: 'org'; orgId: string; userId: string };

/** The R2 object key prefixes. The deletion triggers write the same three. */
export const NOTE_OBJECT_PREFIX = {
  file: 'files',
  version: 'versions',
  share: 'shares',
} as const;

export function noteObjectKey(kind: keyof typeof NOTE_OBJECT_PREFIX, id: string): string {
  return `${NOTE_OBJECT_PREFIX[kind]}/${id}`;
}

/* ── Notebooks ─────────────────────────────────────────────────────────────── */

export type NotebookRecord = typeof noteNotebooks.$inferSelect;

/** An escrow copy as the envelope service makes it. */
export interface EscrowColumns {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  keyVersion: number;
}

export async function findNotebook(
  exec: Executor,
  userId: string,
  options: { lock?: boolean } = {},
): Promise<NotebookRecord | null> {
  // Locked for share by a page being created, so a re-key cannot finish — and
  // drop the generation the new page is wrapped under — before it commits.
  const query = exec.select().from(noteNotebooks).where(eq(noteNotebooks.userId, userId)).limit(1);
  const [row] = await (options.lock ? query.for('share') : query);
  return row ?? null;
}

/**
 * Creates a person's notebook. `conflict` when one already exists: two tabs
 * finishing the first-run choice at once must not leave the second's key
 * sealed over the first's, with pages already wrapped under the first.
 */
export async function createNotebook(
  exec: Executor,
  input: {
    userId: string;
    recoveryMode: NoteRecoveryMode;
    sealedKey: Uint8Array;
    sealedTo: Uint8Array;
    escrow: EscrowColumns | null;
  },
): Promise<NotebookRecord> {
  const [row] = await exec
    .insert(noteNotebooks)
    .values({
      userId: input.userId,
      recoveryMode: input.recoveryMode,
      sealedKey: input.sealedKey,
      sealedTo: input.sealedTo,
      escrowCiphertext: input.escrow?.ciphertext ?? null,
      escrowIv: input.escrow?.iv ?? null,
      escrowRootKeyVersion: input.escrow?.keyVersion ?? null,
    })
    .onConflictDoNothing({ target: noteNotebooks.userId })
    .returning();
  if (!row) throw new RepositoryError('conflict', 'This account already has a notebook.');
  return row;
}

/**
 * Makes a private notebook recoverable: stores the escrow copy of the current
 * generation. Refused (`conflict`) while a re-key is still retiring an older
 * generation — the escrow would cover only the pages already moved — and when
 * the generation the client escrowed is not the current one.
 */
export async function makeNotebookRecoverable(
  exec: Executor,
  userId: string,
  input: { keyVersion: number; escrow: EscrowColumns },
): Promise<NotebookRecord> {
  const [row] = await exec
    .update(noteNotebooks)
    .set({
      recoveryMode: 'recoverable',
      escrowCiphertext: input.escrow.ciphertext,
      escrowIv: input.escrow.iv,
      escrowRootKeyVersion: input.escrow.keyVersion,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(noteNotebooks.userId, userId),
        eq(noteNotebooks.keyVersion, input.keyVersion),
        isNull(noteNotebooks.previousKeyVersion),
      ),
    )
    .returning();
  if (!row) {
    throw new RepositoryError(
      'conflict',
      'The notebook changed, or is still re-encrypting pages. Reload and try again.',
    );
  }
  return row;
}

/**
 * Starts a re-key — what every switch to private is. In one statement: the
 * escrow copy is deleted, the notebook becomes private, the current generation
 * becomes the previous one, and the new generation's sealed key is current.
 * Pages are then moved one by one (`rekeyPersonalPage`) and the previous
 * generation dropped when none is left (`finishNotebookRekey`).
 *
 * `conflict` when the generation the client re-keyed from is not current, or a
 * re-key is already under way.
 */
export async function beginNotebookRekey(
  exec: Executor,
  userId: string,
  input: { fromKeyVersion: number; sealedKey: Uint8Array; sealedTo: Uint8Array },
): Promise<NotebookRecord> {
  const [row] = await exec
    .update(noteNotebooks)
    .set({
      recoveryMode: 'private',
      escrowCiphertext: null,
      escrowIv: null,
      escrowRootKeyVersion: null,
      previousKeyVersion: noteNotebooks.keyVersion,
      previousSealedKey: noteNotebooks.sealedKey,
      previousSealedTo: noteNotebooks.sealedTo,
      keyVersion: sql`${noteNotebooks.keyVersion} + 1`,
      sealedKey: input.sealedKey,
      sealedTo: input.sealedTo,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(noteNotebooks.userId, userId),
        eq(noteNotebooks.keyVersion, input.fromKeyVersion),
        isNull(noteNotebooks.previousKeyVersion),
      ),
    )
    .returning();
  if (!row) {
    throw new RepositoryError(
      'conflict',
      'The notebook changed, or is already re-encrypting pages. Reload and try again.',
    );
  }
  return row;
}

/**
 * Drops the previous generation once no page — live or in the Trash — is
 * wrapped under it. `conflict`, naming how many are left, otherwise.
 */
export async function finishNotebookRekey(exec: Executor, userId: string): Promise<NotebookRecord> {
  return exec.transaction(async (tx) => {
    const [notebook] = await tx
      .select()
      .from(noteNotebooks)
      .where(eq(noteNotebooks.userId, userId))
      .for('update')
      .limit(1);
    if (!notebook) throw new RepositoryError('notFound', 'This account has no notebook.');
    if (notebook.previousKeyVersion === null) return notebook;

    const [left] = await tx
      .select({ total: count() })
      .from(notePages)
      .where(
        and(
          eq(notePages.ownerUserId, userId),
          ne(notePages.notebookKeyVersion, notebook.keyVersion),
        ),
      );
    if ((left?.total ?? 0) > 0) {
      throw new RepositoryError(
        'conflict',
        `${left?.total} pages still need re-encrypting before the old key can be dropped.`,
      );
    }

    const [row] = await tx
      .update(noteNotebooks)
      .set({
        previousKeyVersion: null,
        previousSealedKey: null,
        previousSealedTo: null,
        updatedAt: sql`now()`,
      })
      .where(eq(noteNotebooks.userId, userId))
      .returning();
    return row!;
  });
}

/**
 * Replaces the sealed key boxes with ones sealed to the account's current
 * public key — after a vault reset, by a client that still opened the old box
 * (the retained vault, inside its seven days), or by the server from escrow.
 *
 * The generation must match: a reseal never changes which notebook key is
 * current, only who it is sealed to.
 */
export async function resealNotebook(
  exec: Executor,
  userId: string,
  input: {
    keyVersion: number;
    sealedKey: Uint8Array;
    sealedTo: Uint8Array;
    previous?: { keyVersion: number; sealedKey: Uint8Array; sealedTo: Uint8Array } | undefined;
  },
): Promise<NotebookRecord> {
  const [row] = await exec
    .update(noteNotebooks)
    .set({
      sealedKey: input.sealedKey,
      sealedTo: input.sealedTo,
      ...(input.previous
        ? { previousSealedKey: input.previous.sealedKey, previousSealedTo: input.previous.sealedTo }
        : {}),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(noteNotebooks.userId, userId),
        eq(noteNotebooks.keyVersion, input.keyVersion),
        input.previous
          ? eq(noteNotebooks.previousKeyVersion, input.previous.keyVersion)
          : sql`true`,
      ),
    )
    .returning();
  if (!row) throw new RepositoryError('conflict', 'The notebook changed. Reload and try again.');
  return row;
}

/**
 * Deletes a person's notebook and every personal page in it, Trash included —
 * "start again" for somebody whose notebook key is gone for good. The files'
 * and versions' objects are queued for deletion by the triggers.
 */
export async function deleteNotebook(exec: Executor, userId: string): Promise<number> {
  return exec.transaction(async (tx) => {
    const deleted = await tx
      .delete(notePages)
      .where(eq(notePages.ownerUserId, userId))
      .returning({ id: notePages.id });
    await tx.delete(noteNotebooks).where(eq(noteNotebooks.userId, userId));
    return deleted.length;
  });
}

/* ── Organisation settings ─────────────────────────────────────────────────── */

export type NoteOrgSettingsRecord = typeof noteOrgSettings.$inferSelect;

export async function findNoteOrgSettings(
  exec: Executor,
  orgId: string,
): Promise<NoteOrgSettingsRecord | null> {
  const [row] = await exec
    .select()
    .from(noteOrgSettings)
    .where(eq(noteOrgSettings.orgId, orgId))
    .limit(1);
  return row ?? null;
}

/**
 * Sets an organisation's notes settings. A switch to private deletes every
 * page's escrow copy and marks every page due a re-key, in the same
 * transaction; a switch to recoverable leaves the pages to be escrowed as the
 * members who can open them next open them.
 */
export async function saveNoteOrgSettings(
  exec: Executor,
  input: {
    orgId: string;
    recoveryMode: NoteRecoveryMode;
    allowShareLinks: boolean;
    updatedBy: string;
  },
): Promise<{ settings: NoteOrgSettingsRecord; becamePrivate: boolean }> {
  return exec.transaction(async (tx) => {
    // Under the notebook's lock, which every page create and re-key also takes,
    // so none of them can decide to escrow on a "recoverable" this switch is
    // about to retire — and then land after it.
    await lockNoteSpace(tx, { kind: 'org', orgId: input.orgId, userId: input.updatedBy });
    const [before] = await tx
      .select({ recoveryMode: noteOrgSettings.recoveryMode })
      .from(noteOrgSettings)
      .where(eq(noteOrgSettings.orgId, input.orgId))
      .for('update')
      .limit(1);

    const [settings] = await tx
      .insert(noteOrgSettings)
      .values(input)
      .onConflictDoUpdate({
        target: noteOrgSettings.orgId,
        set: {
          recoveryMode: input.recoveryMode,
          allowShareLinks: input.allowShareLinks,
          updatedBy: input.updatedBy,
          updatedAt: sql`now()`,
        },
      })
      .returning();

    const becamePrivate =
      before?.recoveryMode === 'recoverable' && input.recoveryMode === 'private';
    if (becamePrivate) {
      await tx
        .update(notePages)
        .set({ escrowCiphertext: null, escrowIv: null, escrowKeyVersion: null, rekeyDue: true })
        .where(eq(notePages.orgId, input.orgId));
    }
    return { settings: settings!, becamePrivate };
  });
}

/**
 * Whether an organisation keeps its notes recoverable *now*, read under the
 * notebook's lock. Every write that would store an escrow copy asks this inside
 * its own transaction and drops the copy on "private", so a switch to private
 * that committed a moment earlier is never undone.
 */
export async function orgKeepsEscrow(exec: Executor, orgId: string): Promise<boolean> {
  const [row] = await exec
    .select({ recoveryMode: noteOrgSettings.recoveryMode })
    .from(noteOrgSettings)
    .where(eq(noteOrgSettings.orgId, orgId))
    .limit(1);
  return row?.recoveryMode === 'recoverable';
}

/* ── Pages ─────────────────────────────────────────────────────────────────── */

/** A page as a listing carries it: everything but the body. */
export interface NotePageSummary {
  id: string;
  kind: NoteItemKind;
  parentId: string | null;
  position: number;
  keyVersion: number;
  notebookKeyVersion: number | null;
  wrappedKey: Uint8Array | null;
  encTitle: Uint8Array;
  revision: number;
  pinned: boolean;
  relock: boolean;
  rekeyDue: boolean;
  escrowed: boolean;
  bodyBytes: number;
  createdBy: string | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Organisation pages: the caller's own grant. */
  grant: NoteGrantView | null;
}

/** The caller's grant on an organisation page. */
export interface NoteGrantView {
  role: NotePageRole;
  keyVersion: number;
  sealedKey: Uint8Array | null;
  sealedTo: Uint8Array | null;
}

export interface NotePageRecord extends NotePageSummary {
  encBody: Uint8Array;
}

const SUMMARY_COLUMNS = {
  id: notePages.id,
  kind: notePages.kind,
  parentId: notePages.parentId,
  position: notePages.position,
  keyVersion: notePages.keyVersion,
  notebookKeyVersion: notePages.notebookKeyVersion,
  wrappedKey: notePages.wrappedKey,
  encTitle: notePages.encTitle,
  revision: notePages.revision,
  pinned: notePages.pinned,
  relock: notePages.relock,
  rekeyDue: notePages.rekeyDue,
  escrowed: sql<boolean>`${notePages.escrowCiphertext} is not null`,
  bodyBytes: sql<number>`octet_length(${notePages.encBody})`.mapWith(Number),
  createdBy: notePages.createdBy,
  deletedAt: notePages.deletedAt,
  createdAt: notePages.createdAt,
  updatedAt: notePages.updatedAt,
};

const GRANT_COLUMNS = {
  grantRole: notePageGrants.role,
  grantKeyVersion: notePageGrants.keyVersion,
  grantSealedKey: notePageGrants.sealedKey,
  grantSealedTo: notePageGrants.sealedTo,
};

type GrantRow = {
  grantRole: NotePageRole | null;
  grantKeyVersion: number | null;
  grantSealedKey: Uint8Array | null;
  grantSealedTo: Uint8Array | null;
};

function toGrant(row: GrantRow): NoteGrantView | null {
  if (row.grantRole === null || row.grantKeyVersion === null) return null;
  return {
    role: row.grantRole,
    keyVersion: row.grantKeyVersion,
    sealedKey: row.grantSealedKey,
    sealedTo: row.grantSealedTo,
  };
}

function stripGrant<T extends GrantRow>(row: T): Omit<T, keyof GrantRow> {
  const {
    grantRole: _role,
    grantKeyVersion: _version,
    grantSealedKey: _sealed,
    grantSealedTo: _to,
    ...rest
  } = row;
  return rest;
}

/** The space's half of every page query. */
function inSpace(space: NoteSpace): SQL {
  return space.kind === 'personal'
    ? eq(notePages.ownerUserId, space.userId)
    : eq(notePages.orgId, space.orgId);
}

/** The most pages one listing request returns. A client pages past it with `after`. */
export const NOTE_LIST_PAGE_SIZE = 1000;

/**
 * The pages a caller can see in a space — every page of their own notebook, or
 * every organisation page shared with them — live or in the Trash.
 *
 * Ordered by id (time-ordered UUIDv7), and paged by `after`, so a notebook at
 * its fair-use ceiling is still a handful of bounded requests.
 */
export async function listNotePages(
  exec: Executor,
  space: NoteSpace,
  options: { trash: boolean; after?: string | undefined },
): Promise<NotePageSummary[]> {
  const filters = [
    inSpace(space),
    options.trash ? isNotNull(notePages.deletedAt) : isNull(notePages.deletedAt),
    ...(options.after ? [sql`${notePages.id} > ${options.after}`] : []),
  ];

  if (space.kind === 'personal') {
    const rows = await exec
      .select(SUMMARY_COLUMNS)
      .from(notePages)
      .where(and(...filters))
      .orderBy(asc(notePages.id))
      .limit(NOTE_LIST_PAGE_SIZE);
    return rows.map((row) => ({ ...row, grant: null }));
  }

  const rows = await exec
    .select({ ...SUMMARY_COLUMNS, ...GRANT_COLUMNS })
    .from(notePages)
    .innerJoin(
      notePageGrants,
      and(eq(notePageGrants.pageId, notePages.id), eq(notePageGrants.userId, space.userId)),
    )
    .where(and(...filters))
    .orderBy(asc(notePages.id))
    .limit(NOTE_LIST_PAGE_SIZE);
  return rows.map((row) => ({ ...stripGrant(row), grant: toGrant(row) }));
}

/**
 * One page with its body, if the caller may see it — the one way any route
 * reaches a page. `null` for a page in another space, one never shared with the
 * caller, or one that does not exist, alike.
 */
export async function findNotePage(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
  options: { lock?: boolean } = {},
): Promise<NotePageRecord | null> {
  const columns = { ...SUMMARY_COLUMNS, encBody: notePages.encBody };
  if (space.kind === 'personal') {
    const query = exec
      .select(columns)
      .from(notePages)
      .where(and(eq(notePages.id, pageId), inSpace(space)))
      .limit(1);
    const [row] = await (options.lock ? query.for('update') : query);
    return row ? { ...row, grant: null } : null;
  }

  const query = exec
    .select({ ...columns, ...GRANT_COLUMNS })
    .from(notePages)
    .innerJoin(
      notePageGrants,
      and(eq(notePageGrants.pageId, notePages.id), eq(notePageGrants.userId, space.userId)),
    )
    .where(and(eq(notePages.id, pageId), inSpace(space)))
    .limit(1);
  const [row] = await (options.lock ? query.for('update', { of: notePages }) : query);
  return row ? { ...stripGrant(row), grant: toGrant(row) } : null;
}

/**
 * Live pages in a space — the `notePages` count. Folders and the Trash are not
 * counted.
 */
export async function countLiveNotePages(exec: Executor, space: NoteSpace): Promise<number> {
  const [row] = await exec
    .select({ total: count() })
    .from(notePages)
    .where(and(inSpace(space), isNull(notePages.deletedAt), eq(notePages.kind, 'page')));
  return row?.total ?? 0;
}

/**
 * Live folders against `MAX_NOTE_FOLDERS`: a person's own, in their notebook;
 * in an organisation, the ones the caller made. Counted per member there, so
 * one member's folders — which nobody else may even see — never use up
 * everybody's.
 */
export async function countLiveNoteFolders(exec: Executor, space: NoteSpace): Promise<number> {
  const [row] = await exec
    .select({ total: count() })
    .from(notePages)
    .where(
      and(
        inSpace(space),
        isNull(notePages.deletedAt),
        eq(notePages.kind, 'folder'),
        ...(space.kind === 'org' ? [eq(notePages.createdBy, space.userId)] : []),
      ),
    );
  return row?.total ?? 0;
}

/** How many of `ids` are pages and how many folders — what a restore brings back. */
export async function countNoteKinds(
  exec: Executor,
  ids: readonly string[],
): Promise<{ pages: number; folders: number }> {
  if (ids.length === 0) return { pages: 0, folders: 0 };
  const rows = await exec
    .select({ kind: notePages.kind, total: count() })
    .from(notePages)
    .where(inArray(notePages.id, [...ids]))
    .groupBy(notePages.kind);
  return {
    pages: rows.find((row) => row.kind === 'page')?.total ?? 0,
    folders: rows.find((row) => row.kind === 'folder')?.total ?? 0,
  };
}

/**
 * Bytes a space holds — the `noteStorageMb` count: its files, and its pages'
 * encrypted titles and bodies. Every stored file counts until it is deleted:
 * the Trash's, because a restored page brings its pictures back, and an upload
 * no page names yet, or names no longer, until the purge removes it a day
 * later. Counting less would let a person upload past the quota, wait for the
 * uploads to stop counting, then name them all.
 */
export async function noteStorageBytes(exec: Executor, space: NoteSpace): Promise<number> {
  const owner =
    space.kind === 'personal'
      ? eq(noteFiles.ownerUserId, space.userId)
      : eq(noteFiles.orgId, space.orgId);
  const [files] = await exec
    .select({ total: sum(noteFiles.sizeBytes).mapWith(Number) })
    .from(noteFiles)
    .where(owner);
  // The pages' own titles and bodies, which live in the database: the Trash's
  // too, for 30 days. Left out, a page and folder count of live rows only would
  // let anybody fill the database by writing big pages and trashing them.
  const [pages] = await exec
    .select({
      total: sum(
        sql`octet_length(${notePages.encTitle}) + octet_length(${notePages.encBody})`,
      ).mapWith(Number),
    })
    .from(notePages)
    .where(inSpace(space));
  return (files?.total ?? 0) + (pages?.total ?? 0);
}

/**
 * Serialises every capacity-changing write in one space — creating, restoring
 * and uploading — so two tabs at the ceiling cannot both pass the count.
 */
export async function lockNoteSpace(exec: Executor, space: NoteSpace): Promise<void> {
  const key = space.kind === 'personal' ? `user:${space.userId}` : `org:${space.orgId}`;
  await exec.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`xecret.notes:${key}`}, 0))`,
  );
}

/** What creating a page writes. The id is the client's: it is bound into the AAD. */
export interface NewNotePage {
  id: string;
  /** A page, or a folder. Defaults to a page. */
  kind?: NoteItemKind | undefined;
  parentId: string | null;
  position: number;
  encTitle: Uint8Array;
  encBody: Uint8Array;
  /** Personal pages. */
  wrappedKey?: Uint8Array | undefined;
  notebookKeyVersion?: number | undefined;
  /** Organisation pages, while the organisation is recoverable. */
  escrow?: EscrowColumns | null | undefined;
}

/**
 * Inserts a page. For an organisation page the caller is its first manager,
 * with the page key sealed to them, in the same transaction.
 *
 * `conflict` for an id already taken; `notFound` for a parent outside the space.
 */
export async function insertNotePage(
  exec: Executor,
  space: NoteSpace,
  page: NewNotePage,
  creatorGrant?: { sealedKey: Uint8Array; sealedTo: Uint8Array },
): Promise<void> {
  await exec.transaction(async (tx) => {
    // Every create under the space's lock: the tree checks below, and the
    // organisation's recovery mode, are then read against nothing changing
    // underneath — a move making a loop or a sixth level, or a switch to
    // private landing between the mode's read and the insert.
    await lockNoteSpace(tx, space);
    const kind = page.kind ?? 'page';
    if (page.parentId !== null) {
      await requireParentInSpace(tx, space, page.parentId, null, kind);
    }
    const keepsEscrow = space.kind === 'org' && (await orgKeepsEscrow(tx, space.orgId));
    const escrow = page.escrow && keepsEscrow ? page.escrow : null;
    // The key arrived for escrow and the organisation turned private meanwhile:
    // the server has seen it, so the page gets a new one at the next open.
    const rekeyDue =
      space.kind === 'org' && page.escrow !== undefined && page.escrow !== null && !keepsEscrow;

    const inserted = await tx
      .insert(notePages)
      .values({
        id: page.id,
        ownerUserId: space.kind === 'personal' ? space.userId : null,
        orgId: space.kind === 'org' ? space.orgId : null,
        createdBy: space.userId,
        kind,
        parentId: page.parentId,
        position: page.position,
        encTitle: page.encTitle,
        encBody: page.encBody,
        wrappedKey: space.kind === 'personal' ? (page.wrappedKey ?? null) : null,
        notebookKeyVersion: space.kind === 'personal' ? (page.notebookKeyVersion ?? null) : null,
        escrowCiphertext: escrow?.ciphertext ?? null,
        escrowIv: escrow?.iv ?? null,
        escrowKeyVersion: escrow?.keyVersion ?? null,
        rekeyDue,
      })
      .onConflictDoNothing({ target: notePages.id })
      .returning({ id: notePages.id });
    if (inserted.length === 0) throw new RepositoryError('conflict', 'That page id is taken.');

    if (space.kind === 'org') {
      if (!creatorGrant) throw new TypeError('An organisation page needs its creator’s grant');
      await tx.insert(notePageGrants).values({
        pageId: page.id,
        userId: space.userId,
        role: 'manager',
        keyVersion: 1,
        sealedKey: creatorGrant.sealedKey,
        sealedTo: creatorGrant.sealedTo,
        grantedBy: space.userId,
      });
    }
  });
}

/**
 * Refuses a parent that is not a live folder of the same space; one inside the
 * moved item's own subtree, which would detach both from the tree in a cycle;
 * and a folder that would end up more than `MAX_NOTE_FOLDER_DEPTH` levels deep,
 * counting the folders inside a moved folder.
 *
 * In an organisation the caller must also be able to edit the parent. Putting a
 * page under another is a change to the other's place in the tree, and a page
 * under a page somebody manages is one they could otherwise move to the Trash.
 */
async function requireParentInSpace(
  exec: Executor,
  space: NoteSpace,
  parentId: string,
  pageId: string | null,
  kind: NoteItemKind,
): Promise<void> {
  const editable =
    space.kind === 'org'
      ? [
          sql`exists (
            select 1 from note_page_grants g
            where g.page_id = ${notePages.id} and g.user_id = ${space.userId}
              and g.role in ('editor', 'manager')
          )`,
        ]
      : [];
  const [parent] = await exec
    .select({ id: notePages.id, kind: notePages.kind })
    .from(notePages)
    .where(
      and(eq(notePages.id, parentId), inSpace(space), isNull(notePages.deletedAt), ...editable),
    )
    .limit(1);
  if (!parent) throw new RepositoryError('notFound', 'No such parent page.');
  if (parent.kind !== 'folder') {
    throw new RepositoryError('conflict', 'Pages and folders go inside folders, not inside pages.');
  }

  // The parent and every folder above it: the parent's own level is how many.
  const ancestry = rowsOf<{ id: string }>(
    await exec.execute(sql`
      with recursive ancestry(id, parent_id, depth) as (
        select id, parent_id, 1 from note_pages where id = ${parentId}
        union all
        select p.id, p.parent_id, a.depth + 1
        from note_pages p join ancestry a on p.id = a.parent_id
        where a.depth < 64
      )
      select id from ancestry
    `),
  );
  if (pageId !== null && ancestry.some((row) => row.id === pageId)) {
    throw new RepositoryError('conflict', 'A folder cannot be moved inside itself.');
  }
  if (kind !== 'folder') return;

  // A folder takes its own level, and a moved one brings the folders inside it.
  let height = 1;
  if (pageId !== null) {
    const [row] = rowsOf<{ height: number | string }>(
      await exec.execute(sql`
        with recursive below(id, depth) as (
          select id, 1 from note_pages where id = ${pageId}
          union all
          select p.id, b.depth + 1
          from note_pages p join below b on p.parent_id = b.id
          where p.kind = 'folder' and b.depth < 64
        )
        select max(depth) as height from below
      `),
    );
    height = Number(row?.height ?? 1);
  }
  if (ancestry.length + height > MAX_NOTE_FOLDER_DEPTH) {
    throw new RepositoryError(
      'conflict',
      `Folders go ${MAX_NOTE_FOLDER_DEPTH} levels deep at most.`,
    );
  }
}

/** A save of a page's title, body or both, made from `expectedRevision`. */
export interface NotePageContentChange {
  expectedRevision: number;
  /** The page-key generation the blobs are encrypted under. Must be the page's. */
  keyVersion: number;
  encTitle?: Uint8Array | undefined;
  encBody?: Uint8Array | undefined;
}

/**
 * Saves a page's content if nobody saved it since `expectedRevision`, and
 * answers the new revision. `conflict` otherwise, so the client can show both
 * versions rather than overwrite a save it never saw.
 */
export async function updateNotePageContent(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
  change: NotePageContentChange,
): Promise<{ revision: number; updatedAt: Date }> {
  const [row] = await exec
    .update(notePages)
    .set({
      ...(change.encTitle ? { encTitle: change.encTitle } : {}),
      ...(change.encBody ? { encBody: change.encBody } : {}),
      revision: sql`${notePages.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(notePages.id, pageId),
        inSpace(space),
        isNull(notePages.deletedAt),
        eq(notePages.revision, change.expectedRevision),
        // Encrypted under the generation the row says it is, or not at all: a
        // body under an older key would open for nobody, and on a shared page
        // would open again for whoever lost access.
        eq(notePages.keyVersion, change.keyVersion),
        // An organisation page due a re-key takes no content until it has one:
        // a member who just lost access may still hold the old key.
        eq(notePages.rekeyDue, false),
      ),
    )
    .returning({ revision: notePages.revision, updatedAt: notePages.updatedAt });
  if (!row) {
    throw new RepositoryError(
      'conflict',
      'This page was changed somewhere else since you opened it.',
    );
  }
  return row;
}

/**
 * Moves a page or folder in the tree. `notFound` / `conflict` as
 * `requireParentInSpace`. Under the space's lock, so two moves at once — A into
 * B and B into A — cannot both pass the loop check and leave both folders, and
 * everything in them, attached to nothing.
 */
export async function moveNotePage(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
  input: { parentId: string | null; position: number },
): Promise<void> {
  await exec.transaction(async (tx) => {
    await lockNoteSpace(tx, space);
    if (input.parentId !== null) {
      if (input.parentId === pageId) {
        throw new RepositoryError('conflict', 'A folder cannot be moved inside itself.');
      }
      const [moving] = await tx
        .select({ kind: notePages.kind })
        .from(notePages)
        .where(and(eq(notePages.id, pageId), inSpace(space)))
        .limit(1);
      if (!moving) throw new RepositoryError('notFound', 'No such page.');
      await requireParentInSpace(tx, space, input.parentId, pageId, moving.kind);
    }
    const moved = await tx
      .update(notePages)
      .set({ parentId: input.parentId, position: input.position, updatedAt: sql`now()` })
      .where(and(eq(notePages.id, pageId), inSpace(space), isNull(notePages.deletedAt)))
      .returning({ id: notePages.id });
    if (moved.length === 0) throw new RepositoryError('notFound', 'No such page.');
  });
}

/** Pins or unpins a page, or turns its re-lock on or off. */
export async function setNotePageFlags(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
  flags: { pinned?: boolean | undefined; relock?: boolean | undefined },
): Promise<void> {
  const updated = await exec
    .update(notePages)
    .set({
      ...(flags.pinned === undefined ? {} : { pinned: flags.pinned }),
      ...(flags.relock === undefined ? {} : { relock: flags.relock }),
    })
    .where(and(eq(notePages.id, pageId), inSpace(space)))
    .returning({ id: notePages.id });
  if (updated.length === 0) throw new RepositoryError('notFound', 'No such page.');
}

/**
 * A page and the pages beneath it that a Trash, restore or purge of it reaches,
 * as ids. Depth-bounded against a corrupt tree.
 *
 * In a personal notebook, everything beneath it. In an organisation, only pages
 * the caller manages, down to the first one they do not: a page beneath that
 * belongs to whoever manages it, and a manager of the parent — who may never
 * have seen it — must not be able to delete it by deleting the parent.
 */
async function subtreeIds(exec: Executor, space: NoteSpace, pageId: string): Promise<string[]> {
  if (space.kind === 'personal') {
    const result = await exec.execute(sql`
      with recursive subtree(id, depth) as (
        select id, 0 from note_pages where id = ${pageId} and owner_user_id = ${space.userId}
        union all
        select p.id, s.depth + 1
        from note_pages p join subtree s on p.parent_id = s.id
        where s.depth < 64 and p.owner_user_id = ${space.userId}
      )
      select id from subtree
    `);
    return rowsOf<{ id: string }>(result).map((row) => row.id);
  }

  const result = await exec.execute(sql`
    with recursive subtree(id, depth) as (
      select p.id, 0 from note_pages p
      join note_page_grants g on g.page_id = p.id and g.user_id = ${space.userId} and g.role = 'manager'
      where p.id = ${pageId} and p.org_id = ${space.orgId}
      union all
      select p.id, s.depth + 1
      from note_pages p
      join subtree s on p.parent_id = s.id
      join note_page_grants g on g.page_id = p.id and g.user_id = ${space.userId} and g.role = 'manager'
      where s.depth < 64 and p.org_id = ${space.orgId}
    )
    select id from subtree
  `);
  return rowsOf<{ id: string }>(result).map((row) => row.id);
}

/**
 * Moves a page and every live page beneath it that the caller may delete to
 * the Trash, with one shared timestamp — which is what lets a restore bring
 * back exactly that set. A live page beneath it that stays (another
 * manager's, in an organisation) moves to the top level rather than hang under
 * a page in the Trash. Answers how many pages moved; `notFound` when the page
 * is not live, or not the caller's to delete.
 */
export async function trashNotePage(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
  deletedBy: string,
): Promise<number> {
  return exec.transaction(async (tx) => {
    const ids = await subtreeIds(tx, space, pageId);
    if (ids.length === 0) throw new RepositoryError('notFound', 'No such page.');
    const moved = await tx
      .update(notePages)
      .set({ deletedAt: sql`now()`, deletedBy })
      .where(and(inArray(notePages.id, ids), inSpace(space), isNull(notePages.deletedAt)))
      .returning({ id: notePages.id });
    if (!moved.some((row) => row.id === pageId)) {
      throw new RepositoryError('notFound', 'No such page.');
    }
    await tx
      .update(notePages)
      .set({ parentId: null })
      .where(
        and(
          inArray(notePages.parentId, ids),
          notInArray(notePages.id, ids),
          inSpace(space),
          isNull(notePages.deletedAt),
        ),
      );
    return moved.length;
  });
}

/**
 * The pages a restore of `pageId` would bring back: it and every page beneath
 * it that went to the Trash at the same moment, and that the caller may
 * restore. Counted before the restore so the plan's ceiling can weigh the
 * whole set.
 */
export async function pagesRestoredWith(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
): Promise<string[]> {
  const [page] = await exec
    .select({ deletedAt: notePages.deletedAt })
    .from(notePages)
    .where(and(eq(notePages.id, pageId), inSpace(space), isNotNull(notePages.deletedAt)))
    .limit(1);
  if (!page?.deletedAt) return [];
  const ids = await subtreeIds(exec, space, pageId);
  if (ids.length === 0) return [];
  const rows = await exec
    .select({ id: notePages.id })
    .from(notePages)
    .where(and(inArray(notePages.id, ids), eq(notePages.deletedAt, page.deletedAt)));
  return rows.map((row) => row.id);
}

/**
 * Restores a page from the Trash with the set that went with it. A page whose
 * parent is still in the Trash comes back at the top level.
 */
export async function restoreNotePage(
  exec: Executor,
  space: NoteSpace,
  ids: readonly string[],
  pageId: string,
): Promise<void> {
  await exec.transaction(async (tx) => {
    if (ids.length === 0) throw new RepositoryError('notFound', 'No such page in the Trash.');
    await tx
      .update(notePages)
      .set({ deletedAt: null, deletedBy: null })
      .where(and(inArray(notePages.id, [...ids]), inSpace(space)));
    await tx.execute(sql`
      update note_pages p set parent_id = null
      where p.id = ${pageId}
        and p.parent_id is not null
        and not exists (
          select 1 from note_pages parent
          where parent.id = p.parent_id and parent.deleted_at is null
        )
    `);
  });
}

/**
 * Deletes a page from the Trash for good, with everything beneath it that is
 * also in the Trash and the caller's to delete. Its files and versions go by
 * cascade, and their objects are queued for the purge by the triggers. A page
 * beneath it that stays loses its parent (the foreign key sets it null) and
 * sits at the top level. Answers the number deleted.
 */
export async function purgeNotePage(
  exec: Executor,
  space: NoteSpace,
  pageId: string,
): Promise<number> {
  return exec.transaction(async (tx) => {
    const ids = await subtreeIds(tx, space, pageId);
    if (ids.length === 0) throw new RepositoryError('notFound', 'No such page.');
    const deleted = await tx
      .delete(notePages)
      .where(and(inArray(notePages.id, ids), inSpace(space), isNotNull(notePages.deletedAt)))
      .returning({ id: notePages.id });
    if (!deleted.some((row) => row.id === pageId)) {
      throw new RepositoryError('notFound', 'No such page in the Trash.');
    }
    return deleted.length;
  });
}

/**
 * Moves one personal page to the notebook's new generation: a new page key,
 * wrapped under the new notebook key, with the title and body re-encrypted
 * under it. The page's versions are deleted — their key went with the old
 * generation. `conflict` when the page is not on the generation being retired.
 */
export async function rekeyPersonalPage(
  exec: Executor,
  userId: string,
  pageId: string,
  input: {
    fromNotebookKeyVersion: number;
    toNotebookKeyVersion: number;
    /** The revision the client read the title and body at; a save since is not overwritten. */
    expectedRevision: number;
    wrappedKey: Uint8Array;
    encTitle: Uint8Array;
    encBody: Uint8Array;
  },
): Promise<void> {
  await exec.transaction(async (tx) => {
    const updated = await tx
      .update(notePages)
      .set({
        wrappedKey: input.wrappedKey,
        notebookKeyVersion: input.toNotebookKeyVersion,
        keyVersion: sql`${notePages.keyVersion} + 1`,
        encTitle: input.encTitle,
        encBody: input.encBody,
        revision: sql`${notePages.revision} + 1`,
      })
      .where(
        and(
          eq(notePages.id, pageId),
          eq(notePages.ownerUserId, userId),
          eq(notePages.notebookKeyVersion, input.fromNotebookKeyVersion),
          eq(notePages.revision, input.expectedRevision),
        ),
      )
      .returning({ id: notePages.id });
    if (updated.length === 0) {
      throw new RepositoryError(
        'conflict',
        'This page changed, or is not waiting to be re-encrypted. Try again.',
      );
    }
    await tx.delete(noteVersions).where(eq(noteVersions.pageId, pageId));
  });
}

/* ── Organisation page grants ──────────────────────────────────────────────── */

/** One member's grant on an organisation page, with who they are. */
export interface NoteGrantListing {
  userId: string;
  email: string;
  displayName: string | null;
  role: NotePageRole;
  keyVersion: number;
  sealed: boolean;
  /** Whether the box is sealed to the member's current public key. */
  current: boolean;
  /** The member's current X25519 public key, or null without a vault. */
  publicKey: Uint8Array | null;
}

export async function listNotePageGrants(
  exec: Executor,
  pageId: string,
): Promise<NoteGrantListing[]> {
  const rows = await exec
    .select({
      userId: notePageGrants.userId,
      email: users.email,
      displayName: users.displayName,
      role: notePageGrants.role,
      keyVersion: notePageGrants.keyVersion,
      sealedTo: notePageGrants.sealedTo,
      publicKey: userKeys.encPublicKey,
    })
    .from(notePageGrants)
    .innerJoin(users, eq(users.id, notePageGrants.userId))
    .leftJoin(userKeys, eq(userKeys.userId, notePageGrants.userId))
    .where(eq(notePageGrants.pageId, pageId))
    .orderBy(asc(users.email));
  return rows.map((row) => ({
    userId: row.userId,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    keyVersion: row.keyVersion,
    sealed: row.sealedTo !== null,
    current:
      row.sealedTo !== null && row.publicKey !== null && bytesEqual(row.sealedTo, row.publicKey),
    publicKey: row.publicKey,
  }));
}

/** A member a page could be shared with, and the public key to seal it to. */
export interface NoteShareCandidate {
  userId: string;
  email: string;
  displayName: string | null;
  /** Null for a member with no vault yet: nothing can be sealed to them until they make one. */
  publicKey: Uint8Array | null;
}

/** Every active member of an organisation, for the share dialog. */
export async function listNoteShareCandidates(
  exec: Executor,
  orgId: string,
): Promise<NoteShareCandidate[]> {
  return exec
    .select({
      userId: orgMembers.userId,
      email: users.email,
      displayName: users.displayName,
      publicKey: userKeys.encPublicKey,
    })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.userId))
    .leftJoin(userKeys, eq(userKeys.userId, orgMembers.userId))
    .where(
      and(eq(orgMembers.orgId, orgId), eq(orgMembers.status, 'active'), isNull(users.deletedAt)),
    )
    .orderBy(asc(users.email))
    .limit(1000);
}

/** A grant as a manager writes it: a member, a role and the page key sealed to them. */
export interface NoteGrantWrite {
  userId: string;
  role: NotePageRole;
  keyVersion: number;
  sealedKey: Uint8Array;
  sealedTo: Uint8Array;
}

/**
 * Refuses (`conflict`, `vault_changed`) a box claimed to be sealed to a key that
 * is not the member's current vault key. The client says which key it sealed
 * to; the server holds the truth, and a grant stored as "current" over a box
 * nobody can open is a member locked out with nothing saying so.
 */
async function requireSealedToCurrent(
  exec: Executor,
  grants: readonly { userId: string; sealedTo: Uint8Array }[],
): Promise<void> {
  if (grants.length === 0) return;
  const keys = await exec
    .select({ userId: userKeys.userId, publicKey: userKeys.encPublicKey })
    .from(userKeys)
    .where(inArray(userKeys.userId, [...new Set(grants.map((grant) => grant.userId))]));
  const byUser = new Map(keys.map((row) => [row.userId, row.publicKey]));
  for (const grant of grants) {
    const current = byUser.get(grant.userId);
    if (!current || !bytesEqual(current, grant.sealedTo)) {
      throw new RepositoryError(
        'conflict',
        'vault_changed: somebody’s vault changed. Reload and try again.',
      );
    }
  }
}

/**
 * Adds or replaces grants on an organisation page. Every member named must be
 * an active member of the page's organisation (`notFound` otherwise), the key
 * generation must be the page's current one, and every box must be sealed to
 * the member's current vault key (`conflict`).
 */
export async function upsertNotePageGrants(
  exec: Executor,
  orgId: string,
  pageId: string,
  grants: readonly NoteGrantWrite[],
  grantedBy: string,
): Promise<void> {
  if (grants.length === 0) return;
  await exec.transaction(async (tx) => {
    const [page] = await tx
      .select({ keyVersion: notePages.keyVersion })
      .from(notePages)
      .where(and(eq(notePages.id, pageId), eq(notePages.orgId, orgId)))
      .for('update')
      .limit(1);
    if (!page) throw new RepositoryError('notFound', 'No such page.');
    if (grants.some((grant) => grant.keyVersion !== page.keyVersion)) {
      throw new RepositoryError('conflict', 'The page was given a new key. Reload and try again.');
    }

    const ids = grants.map((grant) => grant.userId);
    const members = await tx
      .select({ userId: orgMembers.userId })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, orgId),
          inArray(orgMembers.userId, ids),
          eq(orgMembers.status, 'active'),
        ),
      );
    if (members.length !== new Set(ids).size) {
      throw new RepositoryError('notFound', 'Every person shared with must be a member here.');
    }
    await requireSealedToCurrent(tx, grants);

    for (const grant of grants) {
      await tx
        .insert(notePageGrants)
        .values({ pageId, ...grant, grantedBy })
        .onConflictDoUpdate({
          target: [notePageGrants.pageId, notePageGrants.userId],
          set: {
            role: grant.role,
            keyVersion: grant.keyVersion,
            sealedKey: grant.sealedKey,
            sealedTo: grant.sealedTo,
            grantedBy,
            updatedAt: sql`now()`,
          },
        });
    }

    // Still somebody to share it, trash it and restore it: the page row is
    // locked above, so two of these demoting each other cannot both pass.
    const [managers] = await tx
      .select({ total: count() })
      .from(notePageGrants)
      .where(and(eq(notePageGrants.pageId, pageId), eq(notePageGrants.role, 'manager')));
    if ((managers?.total ?? 0) === 0) {
      throw new RepositoryError(
        'conflict',
        'A page needs at least one manager. Make somebody else a manager first.',
      );
    }
  });
}

/**
 * Changes a member's role on a page without touching their sealed key. Refuses
 * (`conflict`) to demote the page's last manager — checked with every grant on
 * the page locked, so two managers demoting each other at once cannot both
 * succeed and leave nobody able to share or delete it.
 */
export async function setNotePageGrantRole(
  exec: Executor,
  orgId: string,
  pageId: string,
  userId: string,
  role: NotePageRole,
): Promise<void> {
  await exec.transaction(async (tx) => {
    const grants = await tx
      .select({ userId: notePageGrants.userId, role: notePageGrants.role })
      .from(notePageGrants)
      .innerJoin(notePages, eq(notePages.id, notePageGrants.pageId))
      .where(and(eq(notePageGrants.pageId, pageId), eq(notePages.orgId, orgId)))
      .for('update', { of: notePageGrants });
    const target = grants.find((grant) => grant.userId === userId);
    if (!target) throw new RepositoryError('notFound', 'No such grant.');
    const managers = grants.filter((grant) => grant.role === 'manager');
    if (target.role === 'manager' && role !== 'manager' && managers.length === 1) {
      throw new RepositoryError(
        'conflict',
        'A page needs at least one manager. Make somebody else a manager first.',
      );
    }
    await tx
      .update(notePageGrants)
      .set({ role, updatedAt: sql`now()` })
      .where(and(eq(notePageGrants.pageId, pageId), eq(notePageGrants.userId, userId)));
  });
}

/**
 * Withdraws a member's access to a page, and marks the page due a re-key: the
 * member may still hold the page key, so nothing new may be written under it.
 * Refuses (`conflict`) to remove the page's last manager.
 */
export async function removeNotePageGrant(
  exec: Executor,
  orgId: string,
  pageId: string,
  userId: string,
): Promise<void> {
  await exec.transaction(async (tx) => {
    const grants = await tx
      .select({ userId: notePageGrants.userId, role: notePageGrants.role })
      .from(notePageGrants)
      .innerJoin(notePages, eq(notePages.id, notePageGrants.pageId))
      .where(and(eq(notePageGrants.pageId, pageId), eq(notePages.orgId, orgId)))
      .for('update', { of: notePageGrants });
    const target = grants.find((grant) => grant.userId === userId);
    if (!target) throw new RepositoryError('notFound', 'No such grant.');
    const managers = grants.filter((grant) => grant.role === 'manager');
    if (target.role === 'manager' && managers.length === 1) {
      throw new RepositoryError(
        'conflict',
        'A page needs at least one manager. Make somebody else a manager first.',
      );
    }
    await tx
      .delete(notePageGrants)
      .where(and(eq(notePageGrants.pageId, pageId), eq(notePageGrants.userId, userId)));
    await tx.update(notePages).set({ rekeyDue: true }).where(eq(notePages.id, pageId));
  });
}

/**
 * Removes a departing member's grants on every page of an organisation and
 * marks those pages due a re-key. Called in the same transaction as the
 * membership's removal.
 *
 * A page shared with the departing member alone goes to the Trash instead,
 * their grant kept: nobody left holds its key, so nobody could open it, and in
 * the Trash it no longer counts against the plan's pages. A member removed by
 * mistake and invited back within 30 days finds those pages in their Trash and
 * restores them; otherwise the purge deletes them with everything else in the
 * Trash. While they are away their grant opens nothing — Secret Notes answer
 * members only.
 *
 * A page whose only manager leaves passes management to its longest-standing
 * remaining editor — or, when only viewers are left, its longest-standing
 * viewer — so no page is left that nobody can share or delete.
 */
export async function removeMemberNoteGrants(
  exec: Executor,
  orgId: string,
  userId: string,
): Promise<number> {
  await exec.execute(sql`
    update note_pages p set deleted_at = now(), deleted_by = ${userId}
    where p.org_id = ${orgId} and p.deleted_at is null
      and exists (select 1 from note_page_grants g where g.page_id = p.id and g.user_id = ${userId})
      and not exists (
        select 1 from note_page_grants o where o.page_id = p.id and o.user_id <> ${userId}
      )
  `);
  const removed = await exec.execute(sql`
    with gone as (
      delete from note_page_grants g
      using note_pages p
      where p.id = g.page_id and p.org_id = ${orgId} and g.user_id = ${userId}
        and exists (
          select 1 from note_page_grants o where o.page_id = g.page_id and o.user_id <> ${userId}
        )
      returning g.page_id
    ),
    marked as (
      update note_pages set rekey_due = true
      where id in (select page_id from gone)
      returning id
    )
    select id from marked
  `);
  const pageIds = rowsOf<{ id: string }>(removed).map((row) => row.id);
  if (pageIds.length > 0) {
    const listed = sql.join(
      pageIds.map((id) => sql`${id}`),
      sql`, `,
    );
    await exec.execute(sql`
      update note_page_grants g set role = 'manager', updated_at = now()
      from (
        select distinct on (c.page_id) c.page_id, c.user_id
        from note_page_grants c
        where c.page_id in (${listed})
          and not exists (
            select 1 from note_page_grants m where m.page_id = c.page_id and m.role = 'manager'
          )
        order by c.page_id, (c.role = 'editor') desc, c.created_at asc
      ) pick
      where g.page_id = pick.page_id and g.user_id = pick.user_id
    `);
  }
  return pageIds.length;
}

/**
 * Re-keys an organisation page: a new page key, its title and body
 * re-encrypted, and the key sealed again to every member who keeps access —
 * all of them, or the re-key is refused (`conflict`), because a grant left on
 * the old generation is a member silently locked out.
 */
export async function rekeyOrgPage(
  exec: Executor,
  orgId: string,
  pageId: string,
  input: {
    fromKeyVersion: number;
    /** The revision the client read the title and body at. */
    expectedRevision: number;
    encTitle: Uint8Array;
    encBody: Uint8Array;
    grants: readonly { userId: string; sealedKey: Uint8Array; sealedTo: Uint8Array }[];
    escrow: EscrowColumns | null;
    /**
     * The caller is an editor, not a manager: allowed only while the page is
     * due a new key — checked here, on the locked row, so a manager's re-key
     * landing first leaves nothing for an editor's to replace.
     */
    onlyIfDue?: boolean;
  },
): Promise<number> {
  return exec.transaction(async (tx) => {
    await lockNoteSpace(tx, { kind: 'org', orgId, userId: '' });
    const [page] = await tx
      .select({
        keyVersion: notePages.keyVersion,
        revision: notePages.revision,
        rekeyDue: notePages.rekeyDue,
      })
      .from(notePages)
      .where(and(eq(notePages.id, pageId), eq(notePages.orgId, orgId)))
      .for('update')
      .limit(1);
    if (!page) throw new RepositoryError('notFound', 'No such page.');
    if (page.keyVersion !== input.fromKeyVersion || page.revision !== input.expectedRevision) {
      throw new RepositoryError('conflict', 'The page changed. Reload and try again.');
    }
    if (input.onlyIfDue && !page.rekeyDue) {
      throw new RepositoryError(
        'conflict',
        'The page already has a new key. Reload and try again.',
      );
    }

    const existing = await tx
      .select({ userId: notePageGrants.userId })
      .from(notePageGrants)
      .where(eq(notePageGrants.pageId, pageId));
    const supplied = new Set(input.grants.map((grant) => grant.userId));
    if (existing.length !== supplied.size || existing.some((row) => !supplied.has(row.userId))) {
      throw new RepositoryError(
        'conflict',
        'Everybody the page is shared with must be given the new key. Reload and try again.',
      );
    }
    await requireSealedToCurrent(tx, input.grants);
    const keepsEscrow = await orgKeepsEscrow(tx, orgId);
    const escrow = input.escrow && keepsEscrow ? input.escrow : null;

    const keyVersion = page.keyVersion + 1;
    await tx
      .update(notePages)
      .set({
        keyVersion,
        encTitle: input.encTitle,
        encBody: input.encBody,
        revision: sql`${notePages.revision} + 1`,
        // The new key arrived for escrow and the organisation turned private
        // meanwhile: the server has seen it, so the page is due another.
        rekeyDue: input.escrow !== null && !keepsEscrow,
        escrowCiphertext: escrow?.ciphertext ?? null,
        escrowIv: escrow?.iv ?? null,
        escrowKeyVersion: escrow?.keyVersion ?? null,
        updatedAt: sql`now()`,
      })
      .where(eq(notePages.id, pageId));
    for (const grant of input.grants) {
      await tx
        .update(notePageGrants)
        .set({
          keyVersion,
          sealedKey: grant.sealedKey,
          sealedTo: grant.sealedTo,
          updatedAt: sql`now()`,
        })
        .where(and(eq(notePageGrants.pageId, pageId), eq(notePageGrants.userId, grant.userId)));
    }
    await tx.delete(noteVersions).where(eq(noteVersions.pageId, pageId));
    return keyVersion;
  });
}

/**
 * Stores a page's escrow copy, for the generation it is of — only where it has
 * none, and only while the organisation keeps its notes recoverable. Never an
 * overwrite: an escrow copy that already exists was made from the page key,
 * and replacing it with whatever a member sends would let one member plant a
 * key a later recovery seals to everybody. Answers whether it was stored.
 */
export async function setOrgPageEscrow(
  exec: Executor,
  orgId: string,
  pageId: string,
  keyVersion: number,
  escrow: EscrowColumns,
): Promise<boolean> {
  return exec.transaction(async (tx) => {
    await lockNoteSpace(tx, { kind: 'org', orgId, userId: '' });
    if (!(await orgKeepsEscrow(tx, orgId))) return false;
    const updated = await tx
      .update(notePages)
      .set({
        escrowCiphertext: escrow.ciphertext,
        escrowIv: escrow.iv,
        escrowKeyVersion: escrow.keyVersion,
      })
      .where(
        and(
          eq(notePages.id, pageId),
          eq(notePages.orgId, orgId),
          eq(notePages.keyVersion, keyVersion),
          eq(notePages.rekeyDue, false),
          isNull(notePages.escrowCiphertext),
        ),
      )
      .returning({ id: notePages.id });
    return updated.length > 0;
  });
}

/** The escrow copies of every organisation page a member holds a grant on but cannot open. */
export async function orgPagesToReseal(
  exec: Executor,
  orgId: string,
  userId: string,
  currentPublicKey: Uint8Array,
): Promise<
  {
    pageId: string;
    keyVersion: number;
    escrowCiphertext: Uint8Array;
    escrowIv: Uint8Array;
    escrowKeyVersion: number;
  }[]
> {
  const rows = await exec
    .select({
      pageId: notePages.id,
      keyVersion: notePages.keyVersion,
      escrowCiphertext: notePages.escrowCiphertext,
      escrowIv: notePages.escrowIv,
      escrowKeyVersion: notePages.escrowKeyVersion,
      sealedTo: notePageGrants.sealedTo,
    })
    .from(notePageGrants)
    .innerJoin(notePages, eq(notePages.id, notePageGrants.pageId))
    .where(
      and(
        eq(notePages.orgId, orgId),
        eq(notePageGrants.userId, userId),
        isNotNull(notePages.escrowCiphertext),
        eq(notePages.rekeyDue, false),
      ),
    );
  return rows
    .filter((row) => row.sealedTo === null || !bytesEqual(row.sealedTo, currentPublicKey))
    .map((row) => ({
      pageId: row.pageId,
      keyVersion: row.keyVersion,
      escrowCiphertext: row.escrowCiphertext!,
      escrowIv: row.escrowIv!,
      escrowKeyVersion: row.escrowKeyVersion!,
    }));
}

/** Seals one member's grant again, at the page's current generation. */
export async function resealNotePageGrant(
  exec: Executor,
  pageId: string,
  userId: string,
  input: { keyVersion: number; sealedKey: Uint8Array; sealedTo: Uint8Array },
): Promise<void> {
  const updated = await exec
    .update(notePageGrants)
    .set({
      sealedKey: input.sealedKey,
      sealedTo: input.sealedTo,
      keyVersion: input.keyVersion,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(notePageGrants.pageId, pageId),
        eq(notePageGrants.userId, userId),
        sql`exists (select 1 from note_pages p where p.id = ${pageId} and p.key_version = ${input.keyVersion})`,
      ),
    )
    .returning({ userId: notePageGrants.userId });
  if (updated.length === 0) throw new RepositoryError('conflict', 'The page changed.');
}

/* ── Files ─────────────────────────────────────────────────────────────────── */

export interface NoteFileRecord {
  id: string;
  pageId: string;
  kind: NoteFileKind;
  sizeBytes: number;
}

/** Records an uploaded file, on a page in the space. `notFound` for a page outside it. */
export async function insertNoteFile(
  exec: Executor,
  space: NoteSpace,
  file: { id: string; pageId: string; kind: NoteFileKind; sizeBytes: number },
): Promise<void> {
  const inserted = await exec
    .insert(noteFiles)
    .values({
      id: file.id,
      pageId: file.pageId,
      ownerUserId: space.kind === 'personal' ? space.userId : null,
      orgId: space.kind === 'org' ? space.orgId : null,
      kind: file.kind,
      sizeBytes: file.sizeBytes,
      createdBy: space.userId,
      unreferencedSince: sql`now()`,
      createdAt: sql`now()`,
    })
    .onConflictDoNothing({ target: noteFiles.id })
    .returning({ id: noteFiles.id });
  if (inserted.length === 0) throw new RepositoryError('conflict', 'That file id is taken.');
}

/** Forgets an upload whose object never reached R2. The trigger queues the (absent) object. */
export async function deleteNoteFileRow(
  exec: Executor,
  pageId: string,
  fileId: string,
): Promise<void> {
  await exec.delete(noteFiles).where(and(eq(noteFiles.id, fileId), eq(noteFiles.pageId, pageId)));
}

/** A file on a page, by id. The caller has already found the page in its space. */
export async function findNoteFile(
  exec: Executor,
  pageId: string,
  fileId: string,
): Promise<NoteFileRecord | null> {
  const [row] = await exec
    .select({
      id: noteFiles.id,
      pageId: noteFiles.pageId,
      kind: noteFiles.kind,
      sizeBytes: noteFiles.sizeBytes,
    })
    .from(noteFiles)
    .where(and(eq(noteFiles.id, fileId), eq(noteFiles.pageId, pageId)))
    .limit(1);
  return row ?? null;
}

/**
 * Records which of a page's files its latest save names. Named files count
 * against the quota; the rest start their day's grace before the purge.
 */
export async function markNoteFilesReferenced(
  exec: Executor,
  pageId: string,
  fileIds: readonly string[],
): Promise<void> {
  if (fileIds.length > 0) {
    await exec
      .update(noteFiles)
      .set({ referenced: true, unreferencedSince: null })
      .where(and(eq(noteFiles.pageId, pageId), inArray(noteFiles.id, [...fileIds])));
  }
  await exec
    .update(noteFiles)
    .set({ referenced: false, unreferencedSince: sql`now()` })
    .where(
      and(
        eq(noteFiles.pageId, pageId),
        eq(noteFiles.referenced, true),
        ...(fileIds.length > 0 ? [notInArray(noteFiles.id, [...fileIds])] : []),
      ),
    );
}

/* ── Versions ──────────────────────────────────────────────────────────────── */

export type NoteVersionRecord = typeof noteVersions.$inferSelect;

export async function latestNoteVersionAt(exec: Executor, pageId: string): Promise<Date | null> {
  const [row] = await exec
    .select({ createdAt: noteVersions.createdAt })
    .from(noteVersions)
    .where(eq(noteVersions.pageId, pageId))
    .orderBy(desc(noteVersions.createdAt))
    .limit(1);
  return row?.createdAt ?? null;
}

export async function insertNoteVersion(
  exec: Executor,
  version: {
    id: string;
    pageId: string;
    keyVersion: number;
    revision: number;
    sizeBytes: number;
    createdBy: string;
    /** The files the page named when this version was taken; kept while it is. */
    fileIds: readonly string[];
  },
): Promise<void> {
  await exec.insert(noteVersions).values({ ...version, fileIds: [...version.fileIds] });
}

/** The files a page's last save named. */
export async function referencedNoteFileIds(exec: Executor, pageId: string): Promise<string[]> {
  const rows = await exec
    .select({ id: noteFiles.id })
    .from(noteFiles)
    .where(and(eq(noteFiles.pageId, pageId), eq(noteFiles.referenced, true)));
  return rows.map((row) => row.id);
}

/** Keeps the newest `keep` versions of a page and deletes the rest. */
export async function pruneNoteVersions(
  exec: Executor,
  pageId: string,
  keep: number,
): Promise<number> {
  const deleted = await exec.execute(sql`
    delete from note_versions
    where page_id = ${pageId}
      and id not in (
        select id from note_versions where page_id = ${pageId}
        order by created_at desc limit ${keep}
      )
    returning id
  `);
  return rowsOf(deleted).length;
}

export async function listNoteVersions(
  exec: Executor,
  pageId: string,
): Promise<NoteVersionRecord[]> {
  return exec
    .select()
    .from(noteVersions)
    .where(eq(noteVersions.pageId, pageId))
    .orderBy(desc(noteVersions.createdAt))
    .limit(1000);
}

export async function findNoteVersion(
  exec: Executor,
  pageId: string,
  versionId: string,
): Promise<NoteVersionRecord | null> {
  const [row] = await exec
    .select()
    .from(noteVersions)
    .where(and(eq(noteVersions.id, versionId), eq(noteVersions.pageId, pageId)))
    .limit(1);
  return row ?? null;
}

/* ── One-time share links ──────────────────────────────────────────────────── */

export type NoteShareLinkRecord = typeof noteShareLinks.$inferSelect;

/** How many live links one person may have at once. */
export const MAX_LIVE_SHARE_LINKS = 50;

export async function countLiveShareLinks(exec: Executor, userId: string): Promise<number> {
  const [row] = await exec
    .select({ total: count() })
    .from(noteShareLinks)
    .where(and(eq(noteShareLinks.createdBy, userId), isNull(noteShareLinks.payloadDeletedAt)));
  return row?.total ?? 0;
}

/**
 * Records a link before its payload is stored. `conflict` when the id is taken:
 * nothing about another person's link — its row or its payload — is touched by
 * an attempt to reuse its id.
 */
export async function insertShareLink(
  exec: Executor,
  link: {
    id: string;
    createdBy: string;
    orgId: string | null;
    pageId: string | null;
    sizeBytes: number;
    passcodeSalt: Uint8Array | null;
    openVerifierHash: Uint8Array;
    passcodeVerifierHash: Uint8Array | null;
    maxViews: number;
    expiresAt: Date;
  },
): Promise<void> {
  const inserted = await exec
    .insert(noteShareLinks)
    .values(link)
    .onConflictDoNothing({ target: noteShareLinks.id })
    .returning({ id: noteShareLinks.id });
  if (inserted.length === 0) throw new RepositoryError('conflict', 'That link id is taken.');
}

/** Marks a link's payload gone without it having been opened — its upload failed. */
export async function abandonShareLink(exec: Executor, id: string): Promise<void> {
  await exec
    .update(noteShareLinks)
    .set({ revokedAt: sql`now()`, payloadDeletedAt: sql`now()` })
    .where(eq(noteShareLinks.id, id));
}

/** Bytes of payload a person's links hold in storage right now. */
export async function liveShareLinkBytes(exec: Executor, userId: string): Promise<number> {
  const [row] = await exec
    .select({ total: sum(noteShareLinks.sizeBytes).mapWith(Number) })
    .from(noteShareLinks)
    .where(and(eq(noteShareLinks.createdBy, userId), isNull(noteShareLinks.payloadDeletedAt)));
  return row?.total ?? 0;
}

/** Queues one R2 object for the purge, when deleting it now failed. */
export async function queueNoteObjectDeletion(exec: Executor, objectKey: string): Promise<void> {
  await exec.insert(noteObjectDeletions).values({ objectKey }).onConflictDoNothing();
}

/** Wrong verifiers a link tolerates before it is used up for good. */
export const MAX_SHARE_OPEN_FAILURES = 5;

/**
 * Takes one of a passcode link's five attempts, before the passcode is
 * compared — from somebody who holds the link whole, fragment and all, since
 * only they can present the right link verifier. Taken first, atomically, so a
 * burst of guesses sent at once is still five guesses, not as many as arrive
 * before the fifth failure is written. Answers the attempts used, this one
 * included, or `null` when none is left (or the link is gone).
 */
export async function reserveShareAttempt(exec: Executor, id: string): Promise<number | null> {
  const [row] = await exec
    .update(noteShareLinks)
    .set({ failedAttempts: sql`${noteShareLinks.failedAttempts} + 1` })
    .where(
      and(
        eq(noteShareLinks.id, id),
        isNull(noteShareLinks.payloadDeletedAt),
        isNull(noteShareLinks.revokedAt),
        sql`${noteShareLinks.failedAttempts} < ${MAX_SHARE_OPEN_FAILURES}`,
      ),
    )
    .returning({ failedAttempts: noteShareLinks.failedAttempts });
  return row?.failedAttempts ?? null;
}

/** Gives back an attempt taken by `reserveShareAttempt` when the passcode was right. */
export async function releaseShareAttempt(exec: Executor, id: string): Promise<void> {
  await exec
    .update(noteShareLinks)
    .set({ failedAttempts: sql`greatest(${noteShareLinks.failedAttempts} - 1, 0)` })
    .where(eq(noteShareLinks.id, id));
}

/**
 * Ends a link after its last attempt went on a wrong passcode: somebody
 * guessing passcodes against it is the one person it must never open for.
 */
export async function endShareLink(exec: Executor, id: string): Promise<void> {
  await exec
    .update(noteShareLinks)
    .set({ payloadDeletedAt: sql`now()`, revokedAt: sql`now()` })
    .where(and(eq(noteShareLinks.id, id), isNull(noteShareLinks.payloadDeletedAt)));
}

/**
 * Whether an organisation link may still open: the organisation still allows
 * links from its notes, and the person who made it is still a member. Checked
 * when it is opened, so switching links off, or removing somebody, reaches the
 * links already sent. A personal link answers to its maker alone.
 */
export async function shareLinkStillAllowed(
  exec: Executor,
  link: Pick<NoteShareLinkRecord, 'orgId' | 'createdBy'>,
): Promise<boolean> {
  if (link.orgId === null) return true;
  if (link.createdBy === null) return false;
  const [settings] = await exec
    .select({ allow: noteOrgSettings.allowShareLinks })
    .from(noteOrgSettings)
    .where(eq(noteOrgSettings.orgId, link.orgId))
    .limit(1);
  if (settings?.allow === false) return false;
  const [member] = await exec
    .select({ userId: orgMembers.userId })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, link.orgId),
        eq(orgMembers.userId, link.createdBy),
        eq(orgMembers.status, 'active'),
      ),
    )
    .limit(1);
  return member !== undefined;
}

export async function listShareLinks(
  exec: Executor,
  userId: string,
): Promise<NoteShareLinkRecord[]> {
  return exec
    .select()
    .from(noteShareLinks)
    .where(eq(noteShareLinks.createdBy, userId))
    .orderBy(desc(noteShareLinks.createdAt))
    .limit(200);
}

export async function findShareLink(
  exec: Executor,
  id: string,
): Promise<NoteShareLinkRecord | null> {
  const [row] = await exec.select().from(noteShareLinks).where(eq(noteShareLinks.id, id)).limit(1);
  return row ?? null;
}

/** Revokes a link its maker owns, and marks its payload gone. */
export async function revokeShareLink(
  exec: Executor,
  userId: string,
  id: string,
): Promise<boolean> {
  const updated = await exec
    .update(noteShareLinks)
    .set({ revokedAt: sql`now()`, payloadDeletedAt: sql`now()` })
    .where(
      and(
        eq(noteShareLinks.id, id),
        eq(noteShareLinks.createdBy, userId),
        isNull(noteShareLinks.payloadDeletedAt),
      ),
    )
    .returning({ id: noteShareLinks.id });
  return updated.length > 0;
}

/**
 * Spends one view of a link, atomically: the count rises only while the link is
 * neither revoked, expired nor used up, so two people opening it at the same
 * instant cannot both have the last view. Answers whether this view used the
 * link up — the caller then deletes the payload — or `null` when no view was
 * left to spend.
 */
export async function spendShareView(
  exec: Executor,
  id: string,
): Promise<{ consumed: boolean; viewCount: number; maxViews: number } | null> {
  const [row] = await exec
    .update(noteShareLinks)
    .set({
      viewCount: sql`${noteShareLinks.viewCount} + 1`,
      lastViewedAt: sql`now()`,
      consumedAt: sql`case when ${noteShareLinks.viewCount} + 1 >= ${noteShareLinks.maxViews} then now() else null end`,
      payloadDeletedAt: sql`case when ${noteShareLinks.viewCount} + 1 >= ${noteShareLinks.maxViews} then now() else null end`,
    })
    .where(
      and(
        eq(noteShareLinks.id, id),
        isNull(noteShareLinks.revokedAt),
        isNull(noteShareLinks.payloadDeletedAt),
        sql`${noteShareLinks.expiresAt} > now()`,
        sql`${noteShareLinks.viewCount} < ${noteShareLinks.maxViews}`,
      ),
    )
    .returning({ viewCount: noteShareLinks.viewCount, maxViews: noteShareLinks.maxViews });
  if (!row) return null;
  return { ...row, consumed: row.viewCount >= row.maxViews };
}

/* ── The scheduled purge ───────────────────────────────────────────────────── */

/** How long a page stays in the Trash. */
export const NOTE_TRASH_DAYS = 30;

/** How long an upload no page names is kept before it is purged. */
export const NOTE_UNREFERENCED_GRACE_HOURS = 24;

/** How long a used-up or expired link's row is kept, to show its maker it was opened. */
export const NOTE_SHARE_LINK_KEEP_DAYS = 30;

/** What one run of the notes purge did. */
export interface NotePurgeReport {
  trashedPages: number;
  unreferencedFiles: number;
  expiredLinkPayloads: number;
  oldLinks: number;
  deletedAccounts: number;
}

/**
 * The database half of the notes purge: everything past its time is deleted,
 * and the triggers queue the objects. The caller then drains the queue against
 * R2 (`takeNoteObjectDeletions`, `forgetNoteObjectDeletions`).
 */
export async function purgeNotesData(exec: Executor, now: Date): Promise<NotePurgeReport> {
  const trashCutoff = new Date(now.getTime() - NOTE_TRASH_DAYS * 86_400_000);
  const graceCutoff = new Date(now.getTime() - NOTE_UNREFERENCED_GRACE_HOURS * 3_600_000);
  const linkCutoff = new Date(now.getTime() - NOTE_SHARE_LINK_KEEP_DAYS * 86_400_000);

  const trashed = await exec
    .delete(notePages)
    .where(and(isNotNull(notePages.deletedAt), lt(notePages.deletedAt, trashCutoff)))
    .returning({ id: notePages.id });

  // A file no save names any more, unless a kept version of its page still
  // shows it: restoring that version must bring the picture back with it.
  const unreferenced = await exec
    .delete(noteFiles)
    .where(
      and(
        eq(noteFiles.referenced, false),
        lt(noteFiles.unreferencedSince, graceCutoff),
        sql`not exists (
          select 1 from note_versions v
          where v.page_id = ${noteFiles.pageId} and ${noteFiles.id} = any(v.file_ids)
        )`,
      ),
    )
    .returning({ id: noteFiles.id });

  // An expired link's payload goes now, as does every live link of a deleted
  // account; the row stays a while, for its maker.
  const expired = await exec.execute(sql`
    with spent as (
      update note_share_links l set payload_deleted_at = ${now}
      where l.payload_deleted_at is null
        and (
          l.expires_at <= ${now}
          or exists (select 1 from users u where u.id = l.created_by and u.deleted_at is not null)
        )
      returning l.id
    )
    insert into note_object_deletions (object_key)
    select ${`${NOTE_OBJECT_PREFIX.share}/`} || id::text from spent
    on conflict (object_key) do nothing
    returning object_key
  `);

  const oldLinks = await exec
    .delete(noteShareLinks)
    .where(
      and(isNotNull(noteShareLinks.payloadDeletedAt), lt(noteShareLinks.createdAt, linkCutoff)),
    )
    .returning({ id: noteShareLinks.id });

  // A deleted account's notebook: soft-deleted accounts keep their row, so the
  // cascade never fires; the notes go here instead.
  const deletedAccounts = await exec.execute(sql`
    with gone as (
      delete from note_pages p
      using users u
      where u.id = p.owner_user_id and u.deleted_at is not null
      returning p.owner_user_id
    ),
    notebooks as (
      delete from note_notebooks n using users u
      where u.id = n.user_id and u.deleted_at is not null
      returning n.user_id
    )
    select (select count(distinct owner_user_id) from gone) + (select count(*) from notebooks) as total
  `);

  return {
    trashedPages: trashed.length,
    unreferencedFiles: unreferenced.length,
    expiredLinkPayloads: rowsOf(expired).length,
    oldLinks: oldLinks.length,
    deletedAccounts: Number(rowsOf<{ total: number | string }>(deletedAccounts)[0]?.total ?? 0),
  };
}

/** The oldest queued object deletions, up to `limit`. */
export async function takeNoteObjectDeletions(exec: Executor, limit: number): Promise<string[]> {
  const rows = await exec
    .select({ objectKey: noteObjectDeletions.objectKey })
    .from(noteObjectDeletions)
    .orderBy(asc(noteObjectDeletions.queuedAt))
    .limit(limit);
  return rows.map((row) => row.objectKey);
}

/** Forgets queued deletions R2 has carried out. */
export async function forgetNoteObjectDeletions(
  exec: Executor,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  await exec.delete(noteObjectDeletions).where(inArray(noteObjectDeletions.objectKey, [...keys]));
}

/* ── Plans ─────────────────────────────────────────────────────────────────── */

/**
 * The billing rows of every live organisation a person owns — from which a
 * personal notebook takes the best ceiling. An account that owns none reads as
 * Free.
 */
export async function ownedOrganizationEntitlementRows(
  exec: Executor,
  userId: string,
): Promise<SubscriptionEntitlementRow[]> {
  const rows = await exec
    .select({ ...entitlementColumns, awaitingSince: organizations.awaitingPaidPlanSince })
    .from(orgMembers)
    .innerJoin(organizations, eq(organizations.id, orgMembers.orgId))
    .leftJoin(orgSubscriptions, eq(orgSubscriptions.orgId, organizations.id))
    .where(
      and(
        eq(orgMembers.userId, userId),
        eq(orgMembers.role, 'owner'),
        eq(orgMembers.status, 'active'),
        isNull(organizations.deletedAt),
      ),
    );
  return rows.map((row) => ({
    plan: row.plan ?? 'free',
    status: row.status ?? 'active',
    addonSaml: row.addonSaml ?? false,
    addonDirectorySync: row.addonDirectorySync ?? false,
    limitOverrides: row.limitOverrides ?? null,
    currentPeriodEnd: row.currentPeriodEnd ?? null,
    awaitingPaidPlan: row.awaitingSince !== null,
  }));
}

/** Counts for the admin page: how much of Secret Notes an account or organisation uses. */
export async function noteUsageCounts(
  exec: Executor,
  space: NoteSpace,
): Promise<{ pages: number; trashed: number; storageBytes: number }> {
  const [pages] = await exec
    .select({
      live: sql<number>`count(*) filter (where ${notePages.deletedAt} is null)`.mapWith(Number),
      trashed: sql<number>`count(*) filter (where ${notePages.deletedAt} is not null)`.mapWith(
        Number,
      ),
    })
    .from(notePages)
    .where(and(inSpace(space), eq(notePages.kind, 'page')));
  return {
    pages: pages?.live ?? 0,
    trashed: pages?.trashed ?? 0,
    storageBytes: await noteStorageBytes(exec, space),
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}
