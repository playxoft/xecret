/**
 * Secret Notes, as the API speaks it and as the screens hold it once
 * decrypted. The wire types mirror `server/schemas/notes.ts`; everything with a
 * `title` or a `doc` exists only in this browser's memory.
 */

export type RecoveryMode = 'recoverable' | 'private';
export type NotePageRole = 'manager' | 'editor' | 'viewer';

/** Which notebook a screen is showing: the person's own, or an organisation's. */
export type NotesTarget = { kind: 'personal' } | { kind: 'org'; orgId: string };

export interface NotebookWire {
  recoveryMode: RecoveryMode;
  keyVersion: number;
  sealedKey: string;
  sealedToCurrent: boolean;
  previous: { keyVersion: number; sealedKey: string; sealedToCurrent: boolean } | null;
  createdAt: string;
}

export interface PageSummaryWire {
  id: string;
  /** A page holds writing; a folder holds pages and folders. */
  kind: 'page' | 'folder';
  parentId: string | null;
  position: number;
  keyVersion: number;
  notebookKeyVersion: number | null;
  wrappedKey: string | null;
  encTitle: string;
  revision: number;
  pinned: boolean;
  relock: boolean;
  rekeyDue: boolean;
  escrowed: boolean;
  bodyBytes: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  grant: { role: NotePageRole; keyVersion: number; sealedKey: string | null } | null;
}

export interface PageWire extends PageSummaryWire {
  encBody: string;
}

export interface NoteUsage {
  plan: string;
  planName: string;
  pages: { used: number; limit: number | null; warn: boolean };
  storage: { usedBytes: number; limitBytes: number | null };
  versionsRetained: number;
}

export interface PersonalListResponse {
  notebook: NotebookWire | null;
  pages: PageSummaryWire[];
  nextAfter: string | null;
  usage: NoteUsage;
}

export interface OrgSettings {
  recoveryMode: RecoveryMode;
  allowShareLinks: boolean;
}

export interface OrgListResponse {
  settings: OrgSettings | null;
  canManageSettings: boolean;
  pages: PageSummaryWire[];
  nextAfter: string | null;
  usage: NoteUsage;
}

export interface GrantWire {
  userId: string;
  email: string;
  displayName: string | null;
  role: NotePageRole;
  keyVersion: number;
  sealed: boolean;
  current: boolean;
  publicKey: string | null;
}

export interface ShareCandidate {
  userId: string;
  email: string;
  displayName: string | null;
  publicKey: string | null;
}

export interface VersionWire {
  id: string;
  keyVersion: number;
  revision: number;
  sizeBytes: number;
  createdAt: string;
}

export interface VersionContentWire extends VersionWire {
  encTitle: string;
  encBody: string;
}

export interface ShareLinkWire {
  id: string;
  pageId: string | null;
  orgId: string | null;
  state: 'active' | 'opened' | 'expired' | 'revoked';
  maxViews: number;
  viewCount: number;
  hasPasscode: boolean;
  expiresAt: string;
  lastViewedAt: string | null;
  createdAt: string;
}

/* ── Decrypted ─────────────────────────────────────────────────────────────── */

/** A page's title, as it is encrypted: the words and the emoji beside them. */
export interface NoteTitle {
  title: string;
  icon: string | null;
  /** A folder's colour, from `FOLDER_COLORS`. Pages have none. */
  color?: string | null;
}

/**
 * The editor's document. Tiptap's JSON, versioned so a body written by a later
 * editor is recognised rather than misread.
 */
export interface NoteBody {
  v: 1;
  doc: NoteDoc;
}

/** A ProseMirror node as JSON — the shape Tiptap's `getJSON()` returns. */
export interface NoteDoc {
  type: string;
  attrs?: Record<string, unknown>;
  content?: NoteDoc[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

/** A listed page, its title opened. `locked` when its key could not be opened. */
export interface NotePageItem {
  wire: PageSummaryWire;
  title: NoteTitle;
  locked: boolean;
}

export const EMPTY_BODY: NoteBody = {
  v: 1,
  doc: { type: 'doc', content: [{ type: 'paragraph' }] },
};
