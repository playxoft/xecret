import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea } from './columns';
import { users } from './identity';
import { organizations } from './tenancy';

/**
 * Secret Notes (migration 0039): a person's notebook, an organisation's shared
 * pages, their encrypted pictures and attachments, their history and one-time
 * share links.
 *
 * The migration carries the whole argument; what is here is the shape the code
 * reads. The property to check any future column against is the vault's: every
 * column is a public value, an opaque ciphertext, or — for a notebook or an
 * organisation that asked to be recoverable — a key escrowed under a key this
 * server holds, and nothing else.
 */

/** Whether a notebook's key is escrowed here (`recoverable`) or held only by its owner. */
export const NOTE_RECOVERY_MODES = ['recoverable', 'private'] as const;
export type NoteRecoveryMode = (typeof NOTE_RECOVERY_MODES)[number];

/** What a member may do with an organisation page shared with them. */
export const NOTE_PAGE_ROLES = ['manager', 'editor', 'viewer'] as const;
export type NotePageRole = (typeof NOTE_PAGE_ROLES)[number];

export const NOTE_FILE_KINDS = ['image', 'attachment'] as const;
export type NoteFileKind = (typeof NOTE_FILE_KINDS)[number];

/** One per person: their notebook key, sealed to them, and its escrow copy when recoverable. */
export const noteNotebooks = pgTable(
  'note_notebooks',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    recoveryMode: text('recovery_mode').$type<NoteRecoveryMode>().notNull(),
    keyVersion: integer('key_version').notNull().default(1),
    /** ASCII of an `xk2.x25519.` blob (type 14). */
    sealedKey: bytea('sealed_key').notNull(),
    /** The 32-byte public key `sealed_key` is sealed to. */
    sealedTo: bytea('sealed_to').notNull(),
    previousKeyVersion: integer('previous_key_version'),
    previousSealedKey: bytea('previous_sealed_key'),
    previousSealedTo: bytea('previous_sealed_to'),
    escrowCiphertext: bytea('escrow_ciphertext'),
    escrowIv: bytea('escrow_iv'),
    escrowRootKeyVersion: integer('escrow_root_key_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('note_notebooks_mode_check', sql`${t.recoveryMode} in ('recoverable', 'private')`),
    check('note_notebooks_version_check', sql`${t.keyVersion} >= 1`),
    check('note_notebooks_sealed_to_check', sql`octet_length(${t.sealedTo}) = 32`),
  ],
);

/** One per organisation using shared notes. */
export const noteOrgSettings = pgTable(
  'note_org_settings',
  {
    orgId: uuid('org_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    recoveryMode: text('recovery_mode').$type<NoteRecoveryMode>().notNull(),
    allowShareLinks: boolean('allow_share_links').notNull().default(true),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('note_org_settings_mode_check', sql`${t.recoveryMode} in ('recoverable', 'private')`),
  ],
);

/** Every page: personal (`ownerUserId`) or an organisation's (`orgId`), never both. */
/** A page holds writing; a folder holds pages and folders. */
export type NoteItemKind = 'page' | 'folder';

export const notePages = pgTable(
  'note_pages',
  {
    id: uuid('id').primaryKey(),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    kind: text('kind').$type<NoteItemKind>().notNull().default('page'),
    parentId: uuid('parent_id'),
    position: doublePrecision('position').notNull().default(0),
    keyVersion: integer('key_version').notNull().default(1),
    notebookKeyVersion: integer('notebook_key_version'),
    /** ASCII of an `xk2.gcm.` blob (type 15), personal pages only. */
    wrappedKey: bytea('wrapped_key'),
    /** ASCII of an `xk2.gcm.` blob (type 17). */
    encTitle: bytea('enc_title').notNull(),
    /** ASCII of an `xk2.gcm.` blob (type 18). */
    encBody: bytea('enc_body').notNull(),
    revision: integer('revision').notNull().default(1),
    pinned: boolean('pinned').notNull().default(false),
    relock: boolean('relock').notNull().default(false),
    escrowCiphertext: bytea('escrow_ciphertext'),
    escrowIv: bytea('escrow_iv'),
    escrowKeyVersion: integer('escrow_key_version'),
    rekeyDue: boolean('rekey_due').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedBy: uuid('deleted_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('note_pages_owner_check', sql`(${t.ownerUserId} is null) <> (${t.orgId} is null)`),
    check('note_pages_kind_check', sql`${t.kind} in ('page', 'folder')`),
    index('note_pages_owner_idx').on(t.ownerUserId, t.deletedAt),
    index('note_pages_org_idx').on(t.orgId, t.deletedAt),
    index('note_pages_parent_idx').on(t.parentId),
  ],
);

/** Who an organisation page is shared with, and the page key sealed to each. */
export const notePageGrants = pgTable(
  'note_page_grants',
  {
    pageId: uuid('page_id')
      .notNull()
      .references(() => notePages.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<NotePageRole>().notNull(),
    keyVersion: integer('key_version').notNull(),
    /** ASCII of an `xk2.x25519.` blob (type 16), or null while none is sealed yet. */
    sealedKey: bytea('sealed_key'),
    sealedTo: bytea('sealed_to'),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'note_page_grants_pk', columns: [t.pageId, t.userId] }),
    check('note_page_grants_role_check', sql`${t.role} in ('manager', 'editor', 'viewer')`),
    index('note_page_grants_user_idx').on(t.userId),
  ],
);

/** An encrypted picture or attachment. The object lives in R2 at `files/<id>`. */
export const noteFiles = pgTable(
  'note_files',
  {
    id: uuid('id').primaryKey(),
    pageId: uuid('page_id')
      .notNull()
      .references(() => notePages.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<NoteFileKind>().notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    referenced: boolean('referenced').notNull().default(false),
    unreferencedSince: timestamp('unreferenced_since', { withTimezone: true }).defaultNow(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('note_files_owner_check', sql`(${t.ownerUserId} is null) <> (${t.orgId} is null)`),
    index('note_files_page_idx').on(t.pageId),
    index('note_files_owner_idx').on(t.ownerUserId),
    index('note_files_org_idx').on(t.orgId),
  ],
);

/** A page's earlier version. The ciphertext lives in R2 at `versions/<id>`. */
export const noteVersions = pgTable(
  'note_versions',
  {
    id: uuid('id').primaryKey(),
    pageId: uuid('page_id')
      .notNull()
      .references(() => notePages.id, { onDelete: 'cascade' }),
    keyVersion: integer('key_version').notNull(),
    revision: integer('revision').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** The files the page named when the version was taken; the purge keeps them. */
    fileIds: uuid('file_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('note_versions_page_idx').on(t.pageId, t.createdAt.desc())],
);

/** A one-time share link. The payload lives in R2 at `shares/<id>` until it is used up. */
export const noteShareLinks = pgTable(
  'note_share_links',
  {
    id: uuid('id').primaryKey(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
    pageId: uuid('page_id').references(() => notePages.id, { onDelete: 'set null' }),
    sizeBytes: integer('size_bytes').notNull(),
    passcodeSalt: bytea('passcode_salt'),
    openVerifierHash: bytea('open_verifier_hash').notNull(),
    passcodeVerifierHash: bytea('passcode_verifier_hash'),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    maxViews: integer('max_views').notNull(),
    viewCount: integer('view_count').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    lastViewedAt: timestamp('last_viewed_at', { withTimezone: true }),
    payloadDeletedAt: timestamp('payload_deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('note_share_links_creator_idx').on(t.createdBy, t.createdAt.desc()),
    index('note_share_links_expiry_idx').on(t.expiresAt),
  ],
);

/** R2 objects whose rows are gone, waiting for the scheduled purge. Filled by triggers. */
export const noteObjectDeletions = pgTable('note_object_deletions', {
  objectKey: text('object_key').primaryKey(),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
});
