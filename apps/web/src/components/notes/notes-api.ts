'use client';

import { api } from '@/lib/api';
import { apiPath } from '@/app/(dashboard)/_lib/paths';
import type {
  GrantWire,
  NotePageRole,
  NotesTarget,
  OrgListResponse,
  OrgSettings,
  PageSummaryWire,
  PageWire,
  PersonalListResponse,
  RecoveryMode,
  ShareCandidate,
  ShareLinkWire,
  VersionContentWire,
  VersionWire,
} from './types';

/**
 * Every Secret Notes request the dashboard makes, in one place, for either
 * notebook. Nothing here encrypts or decrypts: what goes out was sealed by
 * `notes-crypto.ts` before it got here, and what comes back is opened there.
 */

const segment = encodeURIComponent;

/** The notebook's API root: `/api/notes` or `/api/orgs/{org}/notes`. */
export function notesBase(target: NotesTarget): string {
  return target.kind === 'personal' ? apiPath.notes() : apiPath.orgNotes(target.orgId);
}

export function pagePath(target: NotesTarget, pageId: string): string {
  return `${notesBase(target)}/pages/${segment(pageId)}`;
}

/* ── Listing ───────────────────────────────────────────────────────────────── */

/** Every page of a listing, following `nextAfter` until the notebook is read whole. */
export async function listAll<T extends PersonalListResponse | OrgListResponse>(
  target: NotesTarget,
  trash: boolean,
): Promise<T> {
  const first = await api.get<T>(notesBase(target), { query: { trash: trash ? '1' : undefined } });
  let pages: PageSummaryWire[] = first.pages;
  let after = first.nextAfter;
  while (after !== null) {
    const next = await api.get<T>(notesBase(target), {
      query: { trash: trash ? '1' : undefined, after },
    });
    pages = [...pages, ...next.pages];
    after = next.nextAfter;
  }
  return { ...first, pages, nextAfter: null };
}

/* ── The personal notebook ─────────────────────────────────────────────────── */

export function createNotebook(body: {
  recoveryMode: RecoveryMode;
  sealedKey: string;
  sealedTo: string;
  notebookKey?: string;
}) {
  return api.post<{ notebook: PersonalListResponse['notebook'] }>(apiPath.notebook(), body);
}

export function makeRecoverable(body: { keyVersion: number; notebookKey: string }) {
  return api.patch<{ notebook: PersonalListResponse['notebook'] }>(apiPath.notebook(), {
    recoveryMode: 'recoverable',
    ...body,
  });
}

export function beginPrivateRekey(body: {
  fromKeyVersion: number;
  sealedKey: string;
  sealedTo: string;
}) {
  return api.patch<{ notebook: PersonalListResponse['notebook'] }>(apiPath.notebook(), {
    recoveryMode: 'private',
    ...body,
  });
}

export function finishRekey() {
  return api.post<{ notebook: PersonalListResponse['notebook'] }>(apiPath.notebookFinishRekey());
}

export function recoverNotebook() {
  return api.post<{ outcome: 'resealed' | 'current' }>(apiPath.notebookRecover());
}

export function resealNotebook(body: {
  keyVersion: number;
  sealedKey: string;
  sealedTo: string;
  previous?: { keyVersion: number; sealedKey: string; sealedTo: string };
}) {
  return api.post(apiPath.notebookReseal(), body);
}

export const NOTEBOOK_DELETE_CONFIRMATION = 'delete my notes';

export function deleteNotebook() {
  return api.delete<{ deleted: number }>(apiPath.notebook(), {
    confirm: NOTEBOOK_DELETE_CONFIRMATION,
  });
}

/* ── Organisation settings ─────────────────────────────────────────────────── */

export function saveOrgSettings(orgId: string, settings: OrgSettings) {
  return api.put<{ settings: OrgSettings; becamePrivate: boolean }>(
    `${apiPath.orgNotes(orgId)}/settings`,
    settings,
  );
}

export function recoverOrgGrants(orgId: string) {
  return api.post<{ resealed: number }>(`${apiPath.orgNotes(orgId)}/recover`);
}

/* ── Pages ─────────────────────────────────────────────────────────────────── */

export function createPage(target: NotesTarget, body: Record<string, unknown>) {
  return api.post<{ page: { id: string; revision: number } }>(`${notesBase(target)}/pages`, body);
}

export function getPage(target: NotesTarget, pageId: string) {
  return api.get<{ page: PageWire }>(pagePath(target, pageId));
}

export function savePage(
  target: NotesTarget,
  pageId: string,
  body: {
    expectedRevision: number;
    /** The page-key generation the blobs are encrypted under; a re-key since is refused. */
    keyVersion: number;
    encTitle?: string;
    encBody?: string;
    fileIds?: string[];
    /** Keep what the page says now in its history first, however recent the last version. */
    keepVersion?: true;
  },
) {
  return api.patch<{ revision: number; updatedAt: string }>(pagePath(target, pageId), body);
}

export function movePage(
  target: NotesTarget,
  pageId: string,
  body: { parentId: string | null; position: number },
) {
  return api.patch(pagePath(target, pageId), body);
}

export function flagPage(
  target: NotesTarget,
  pageId: string,
  flags: { pinned?: boolean; relock?: boolean },
) {
  return api.patch(pagePath(target, pageId), flags);
}

export function trashPage(target: NotesTarget, pageId: string) {
  return api.delete<{ trashed: number }>(pagePath(target, pageId));
}

export function purgePage(target: NotesTarget, pageId: string) {
  return api.delete<{ deleted: number }>(pagePath(target, pageId), undefined, {
    query: { permanent: '1' },
  });
}

export function restorePage(target: NotesTarget, pageId: string) {
  return api.post<{ restored: number }>(`${pagePath(target, pageId)}/restore`);
}

export function rekeyPersonalPage(pageId: string, body: Record<string, unknown>) {
  return api.post(`${pagePath({ kind: 'personal' }, pageId)}/rekey`, body);
}

export function rekeyOrgPage(orgId: string, pageId: string, body: Record<string, unknown>) {
  return api.post<{ keyVersion: number }>(
    `${pagePath({ kind: 'org', orgId }, pageId)}/rekey`,
    body,
  );
}

export function escrowOrgPage(
  orgId: string,
  pageId: string,
  body: { keyVersion: number; pageKey: string },
) {
  return api.post(`${pagePath({ kind: 'org', orgId }, pageId)}/escrow`, body);
}

/* ── Files ─────────────────────────────────────────────────────────────────── */

export function uploadFile(
  target: NotesTarget,
  pageId: string,
  fileId: string,
  kind: 'image' | 'attachment',
  bytes: Uint8Array,
) {
  return api.put<{ file: { id: string; sizeBytes: number } }>(
    `${pagePath(target, pageId)}/files/${segment(fileId)}`,
    bytes,
    { query: { kind } },
  );
}

export function downloadFile(target: NotesTarget, pageId: string, fileId: string) {
  return api.get<Uint8Array<ArrayBuffer>>(`${pagePath(target, pageId)}/files/${segment(fileId)}`, {
    bytes: true,
  });
}

/* ── History ───────────────────────────────────────────────────────────────── */

export function listVersions(target: NotesTarget, pageId: string) {
  return api.get<{ versions: VersionWire[] }>(`${pagePath(target, pageId)}/versions`);
}

export function getVersion(target: NotesTarget, pageId: string, versionId: string) {
  return api.get<{ version: VersionContentWire }>(
    `${pagePath(target, pageId)}/versions/${segment(versionId)}`,
  );
}

/* ── Sharing with members ──────────────────────────────────────────────────── */

export function listGrants(orgId: string, pageId: string) {
  return api.get<{ grants: GrantWire[]; candidates: ShareCandidate[] }>(
    `${pagePath({ kind: 'org', orgId }, pageId)}/grants`,
  );
}

export function writeGrants(
  orgId: string,
  pageId: string,
  grants: {
    userId: string;
    role: NotePageRole;
    keyVersion: number;
    sealedKey: string;
    sealedTo: string;
  }[],
) {
  return api.put<{ shared: number }>(`${pagePath({ kind: 'org', orgId }, pageId)}/grants`, {
    grants,
  });
}

export function setGrantRole(orgId: string, pageId: string, userId: string, role: NotePageRole) {
  return api.patch(`${pagePath({ kind: 'org', orgId }, pageId)}/grants/${segment(userId)}`, {
    role,
  });
}

export function removeGrant(orgId: string, pageId: string, userId: string) {
  return api.delete(`${pagePath({ kind: 'org', orgId }, pageId)}/grants/${segment(userId)}`);
}

/* ── One-time links ────────────────────────────────────────────────────────── */

export function listShareLinks() {
  return api.get<{ links: ShareLinkWire[] }>(apiPath.noteShares());
}

export function createShareLink(
  shareId: string,
  payload: Uint8Array,
  query: {
    expiresInHours: number;
    maxViews: number;
    /** SHA-256 of the link verifier, from the link's secret alone. */
    verifierHash: string;
    /** SHA-256 of the passcode verifier, when the link has a passcode. */
    passcodeVerifierHash?: string;
    pageId?: string;
    orgId?: string;
    passcodeSalt?: string;
  },
) {
  return api.put<{ link: { id: string } }>(apiPath.noteShare(shareId), payload, {
    query: {
      expiresInHours: String(query.expiresInHours),
      maxViews: String(query.maxViews),
      verifierHash: query.verifierHash,
      passcodeVerifierHash: query.passcodeVerifierHash,
      pageId: query.pageId,
      orgId: query.orgId,
      passcodeSalt: query.passcodeSalt,
    },
  });
}

export function revokeShareLink(shareId: string) {
  return api.delete<{ revoked: true }>(apiPath.noteShare(shareId));
}
