import { fromBase64Url, toBase64Url } from '@xecret/core/crypto';
import { uuidv7 } from '@xecret/core/ids';
import { checkLimit, PLANS } from '@xecret/core/entitlements';
import type { Entitlements } from '@xecret/core/entitlements';
import { MAX_NOTE_FOLDERS, sealNotebookKey, sealPageGrant } from '@xecret/core/crypto/client';
import {
  findNotebook,
  findVaultKeys,
  insertNoteVersion,
  latestNoteVersionAt,
  loadOrgKeyForSealing,
  loadOrgKeyVersion,
  lockNoteSpace,
  countLiveNoteFolders,
  countLiveNotePages,
  noteObjectKey,
  noteStorageBytes,
  orgPagesToReseal,
  ownedOrganizationEntitlementRows,
  pruneNoteVersions,
  referencedNoteFileIds,
  resealNotebook,
  resealNotePageGrant,
  entitlementsFromRow,
  findNoteOrgSettings,
  toBytes,
} from '@xecret/db/repositories';
import type {
  EscrowColumns,
  Executor,
  NotePageRecord,
  NoteSpace,
  NoteOrgSettingsRecord,
} from '@xecret/db/repositories';
import type { Principal } from './actor';
import { requireBinding } from './bindings';
import type { ServiceContext } from './context';
import { requireCapacity } from './entitlements';
import { errors } from './errors';
import { encodeBlob } from './schemas/vault';
import { authorize, resolveOrg } from './tenancy';
import type { OrgScope } from './tenancy';

/**
 * Secret Notes, the server half: who may reach which notebook, which plan's
 * ceilings apply to it, the R2 objects, the history, and the escrow copies.
 *
 * ── What this server can and cannot do here ──
 * It stores ciphertext and decides who may fetch it. It cannot read a title, a
 * body, a picture or a share link's payload — those keys never reach it. The
 * one thing it can open is an escrow copy, and only of a notebook or an
 * organisation that chose to be recoverable: the copy exists so that this
 * server can seal the key again to a person's new vault after they lost every
 * way into the old one. It never decrypts a page with it.
 */

/* ── Who ───────────────────────────────────────────────────────────────────── */

/**
 * The person a notes request is for. Secret Notes is a dashboard feature: a CLI
 * login and a service token are refused outright, so no machine credential —
 * however it was scoped — can list, read or write anybody's notebook.
 */
export function notesUserId(principal: Principal): string {
  if (principal.kind !== 'user') {
    throw errors.forbidden('Secret Notes are opened from the dashboard, signed in as yourself.');
  }
  return principal.user.id;
}

/** A space's plan ceilings, resolved once per request. */
export interface NoteLimits {
  /** The entitlements a refusal names — the plan the ceiling came from. */
  entitlements: Entitlements;
  pages: number | null;
  storageBytes: number | null;
  versionsRetained: number;
}

function limitsOf(entitlements: Entitlements): NoteLimits {
  const megabytes = entitlements.limits.noteStorageMb;
  return {
    entitlements,
    pages: entitlements.limits.notePages,
    storageBytes: megabytes === null ? null : megabytes * 1024 * 1024,
    versionsRetained: entitlements.limits.noteVersionsRetained,
  };
}

/** Larger-is-better, with `null` (no ceiling) the largest of all. */
function wider(a: number | null, b: number | null): boolean {
  if (a === null) return b !== null;
  if (b === null) return false;
  return a > b;
}

/**
 * The plan a person's own notebook takes: the best of every live organisation
 * they own. Owning a Pro organisation is paying for Pro, and a notebook is the
 * owner's; being a member of somebody else's Team organisation is not, and a
 * notebook must not change size because an employer's plan did.
 *
 * An account that owns no organisation — every member of a company that
 * provisioned them — reads as Free.
 */
export async function personalNoteLimits(exec: Executor, userId: string): Promise<NoteLimits> {
  const rows = await ownedOrganizationEntitlementRows(exec, userId);
  let best = entitlementsFromRow(null);
  for (const row of rows) {
    // A Free organisation waiting for a paid plan is Free for this purpose:
    // its ceilings are Free's, which `entitlementsFromRow` already resolves.
    const candidate = entitlementsFromRow(row);
    if (wider(candidate.limits.notePages, best.limits.notePages)) best = candidate;
  }
  return limitsOf(best);
}

/** A person's notebook, ready for a handler. */
export interface PersonalNotes {
  kind: 'personal';
  userId: string;
  space: Extract<NoteSpace, { kind: 'personal' }>;
}

export function personalNotes(principal: Principal): PersonalNotes {
  const userId = notesUserId(principal);
  return { kind: 'personal', userId, space: { kind: 'personal', userId } };
}

/** An organisation's shared notebook, ready for a handler. */
export interface OrgNotes {
  kind: 'org';
  userId: string;
  scope: OrgScope;
  space: Extract<NoteSpace, { kind: 'org' }>;
  settings: NoteOrgSettingsRecord | null;
  limits: NoteLimits;
  /** Whether the caller may change the organisation's notes settings. */
  canManageSettings: boolean;
}

/**
 * Resolves an organisation for a notes request. Any member may use the shared
 * notebook — what they can open is decided page by page, by grants — and the
 * route is exempt from a closed control plane: notes are data, and a lapsed
 * subscription never locks anybody out of their data.
 */
export async function orgNotes(
  services: ServiceContext,
  principal: Principal,
  orgSegment: string,
): Promise<OrgNotes> {
  const userId = notesUserId(principal);
  const scope = await resolveOrg(principal, orgSegment, services, { controlPlane: 'exempt' });
  const settings = await findNoteOrgSettings(services.db, scope.organization.id);
  let canManageSettings = true;
  try {
    authorize(scope, 'org.update');
  } catch {
    canManageSettings = false;
  }
  return {
    kind: 'org',
    userId,
    scope,
    space: { kind: 'org', orgId: scope.organization.id, userId },
    settings,
    limits: limitsOf(scope.entitlements),
    canManageSettings,
  };
}

/** The shared notebook must be set up (its mode chosen) before a page is made in it. */
export function requireOrgNotesSetUp(notes: OrgNotes): NoteOrgSettingsRecord {
  if (notes.settings === null) {
    throw errors.conflict(
      'notes_not_set_up: an owner or admin must choose how this organisation’s notes are protected first.',
    );
  }
  return notes.settings;
}

/* ── Capacity ──────────────────────────────────────────────────────────────── */

/**
 * The `notePages` ceiling, counted under the space's lock so two tabs at the
 * ceiling cannot both pass. Call inside the transaction that creates or
 * restores.
 */
export async function requirePageCapacity(
  tx: Executor,
  space: NoteSpace,
  limits: NoteLimits,
  adding: number,
): Promise<void> {
  // Locked first, unlimited or not: what is created under it — and the
  // organisation's recovery mode it reads — must not change underneath.
  await lockNoteSpace(tx, space);
  if (limits.pages === null && limits.entitlements.plan === 'enterprise') return;
  const current = await countLiveNotePages(tx, space);
  requireCapacity(limits.entitlements, 'notePages', current, {
    adding,
    remedy: 'Delete a page, empty pages from the Trash, or upgrade for more.',
  });
}

/**
 * The folder ceiling, `MAX_NOTE_FOLDERS` on every plan: folders do not count
 * towards the plan's pages, and this keeps them finite. Under the space's lock.
 */
export async function requireFolderCapacity(
  tx: Executor,
  space: NoteSpace,
  adding: number,
): Promise<void> {
  if (adding === 0) return;
  await lockNoteSpace(tx, space);
  const current = await countLiveNoteFolders(tx, space);
  if (current + adding > MAX_NOTE_FOLDERS) {
    throw errors.conflict(
      `A notebook holds up to ${MAX_NOTE_FOLDERS} folders. Delete or merge some first.`,
    );
  }
}

/**
 * The `noteStorageMb` ceiling for an upload of `adding` bytes, under the same
 * lock. Megabytes are what the plan publishes; the comparison is done in bytes
 * and rounded up, so a file is never let through by rounding.
 */
export async function requireStorageCapacity(
  tx: Executor,
  space: NoteSpace,
  limits: NoteLimits,
  adding: number,
): Promise<void> {
  await lockNoteSpace(tx, space);
  if (limits.storageBytes === null) return;
  const used = await noteStorageBytes(tx, space);
  const usedMb = Math.ceil(used / (1024 * 1024));
  const addingMb = Math.max(1, Math.ceil((used + adding) / (1024 * 1024)) - usedMb);
  if (used + adding <= limits.storageBytes) return;
  requireCapacity(limits.entitlements, 'noteStorageMb', usedMb, {
    adding: addingMb,
    remedy: 'Remove pictures or files you no longer need, or upgrade for more space.',
  });
}

/** What a listing tells a client about how full the notebook is. */
export async function noteUsage(exec: Executor, space: NoteSpace, limits: NoteLimits) {
  const [pages, storageBytes] = await Promise.all([
    countLiveNotePages(exec, space),
    noteStorageBytes(exec, space),
  ]);
  const verdict = checkLimit(limits.entitlements, 'notePages', pages);
  return {
    plan: limits.entitlements.plan,
    planName: PLANS[limits.entitlements.plan].name,
    pages: { used: pages, limit: limits.pages, warn: verdict.kind !== 'ok' },
    storage: { usedBytes: storageBytes, limitBytes: limits.storageBytes },
    versionsRetained: limits.versionsRetained,
  };
}

/* ── R2 ────────────────────────────────────────────────────────────────────── */

function bucket(services: ServiceContext): R2Bucket {
  return requireBinding(services.env, 'NOTES_BUCKET');
}

export async function putNoteObject(
  services: ServiceContext,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  await bucket(services).put(key, bytes, {
    httpMetadata: { contentType: 'application/octet-stream' },
  });
}

export async function getNoteObject(
  services: ServiceContext,
  key: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const object = await bucket(services).get(key);
  if (object === null) return null;
  return new Uint8Array(await object.arrayBuffer());
}

export async function deleteNoteObjects(
  services: ServiceContext,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  // R2 deletes up to a thousand keys a call, and a missing key is not an error.
  for (let start = 0; start < keys.length; start += 1000) {
    await bucket(services).delete([...keys.slice(start, start + 1000)]);
  }
}

/** An encrypted object as a response: bytes the browser decrypts, never cached. */
export function objectResponse(bytes: Uint8Array<ArrayBuffer>): Response {
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(bytes.byteLength),
    },
  });
}

/* ── History ───────────────────────────────────────────────────────────────── */

/**
 * How often a page's history takes a new version while somebody keeps typing.
 * Autosave writes every few seconds; history every save would be thousands of
 * versions of one afternoon. One per quarter of an hour of editing, plus the
 * pruning below, keeps a history a person can actually scroll.
 */
export const NOTE_VERSION_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Before a save overwrites a page, keeps what it is about to overwrite as a
 * version — if the last version is older than the interval — and prunes the
 * history to the plan's length. The version is the stored ciphertext copied
 * as it is: the server never needs, and never has, the key to it.
 */
export async function keepVersionIfDue(
  services: ServiceContext,
  tx: Executor,
  page: NotePageRecord,
  limits: NoteLimits,
  userId: string,
  options: { force?: boolean } = {},
): Promise<string | null> {
  const last = await latestNoteVersionAt(tx, page.id);
  const recent = last !== null && Date.now() - last.getTime() < NOTE_VERSION_INTERVAL_MS;
  if (recent && !options.force) return null;

  const id = uuidv7();
  const snapshot = new TextEncoder().encode(
    JSON.stringify({
      keyVersion: page.keyVersion,
      encTitle: new TextDecoder().decode(page.encTitle),
      encBody: new TextDecoder().decode(page.encBody),
    }),
  );
  const key = noteObjectKey('version', id);
  await putNoteObject(services, key, snapshot);
  try {
    await insertNoteVersion(tx, {
      id,
      pageId: page.id,
      keyVersion: page.keyVersion,
      revision: page.revision,
      sizeBytes: snapshot.byteLength,
      createdBy: userId,
      // The pictures this version shows stay while it does, so restoring it
      // brings them back rather than a page of broken images.
      fileIds: await referencedNoteFileIds(tx, page.id),
    });
    await pruneNoteVersions(tx, page.id, limits.versionsRetained);
  } catch (cause) {
    // The object is stored and nothing will ever name it: delete it now,
    // since the caller never learns its key.
    await deleteNoteObjects(services, [key]).catch(() => undefined);
    throw cause;
  }
  // Answered so the caller can delete the object if its transaction rolls back
  // — otherwise an object nothing points at stays in the bucket for ever.
  return key;
}

/* ── Escrow ────────────────────────────────────────────────────────────────── */

function decodeKey(base64: string): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64Url(base64);
  if (bytes.length !== 32) throw errors.badRequest('A key is 32 bytes.');
  return bytes;
}

/** Escrows a recoverable notebook's key under the Root KEK. */
export async function escrowNotebookKey(
  services: ServiceContext,
  userId: string,
  keyVersion: number,
  notebookKeyBase64: string,
): Promise<EscrowColumns> {
  const keyBytes = decodeKey(notebookKeyBase64);
  try {
    const wrapped = await services.envelope.escrowUserKey({
      userId,
      purpose: 'notebook-key',
      keyVersion,
      keyBytes,
    });
    return { ciphertext: wrapped.ciphertext, iv: wrapped.iv, keyVersion: wrapped.rootKeyVersion };
  } finally {
    keyBytes.fill(0);
  }
}

/** Escrows an organisation page's key under the organisation's master key. */
export async function escrowOrgPageKey(
  services: ServiceContext,
  orgId: string,
  pageId: string,
  pageKeyBase64: string,
): Promise<EscrowColumns> {
  const keyBytes = decodeKey(pageKeyBase64);
  try {
    const orgKey = await loadOrgKeyForSealing(services.db, orgId);
    if (!orgKey) throw errors.unavailable('organisation has no active master key');
    const sealed = await services.envelope.sealOrgValue({
      orgId,
      orgKey,
      purpose: 'note-page-key',
      resourceId: pageId,
      plaintext: toBase64Url(keyBytes),
    });
    return { ciphertext: sealed.ciphertext, iv: sealed.iv, keyVersion: sealed.keyVersion };
  } finally {
    keyBytes.fill(0);
  }
}

/**
 * Seals a recoverable notebook's key again, from escrow, to the account's
 * current public key — what recoverable *means*. Refused for a private
 * notebook (there is nothing to seal from), for an account with no vault yet
 * (there is nothing to seal to), and quietly a no-op when the box is already
 * sealed to the current key.
 */
export async function recoverNotebookFromEscrow(
  services: ServiceContext,
  userId: string,
): Promise<'resealed' | 'current'> {
  const notebook = await findNotebook(services.db, userId);
  if (!notebook) throw errors.notFound('no notebook');
  const vault = await findVaultKeys(services.db, userId);
  if (!vault) throw errors.conflict('vault_required: set up your vault first.');
  const publicKey = toBytes(vault.encPublicKey);
  if (bytesEqual(notebook.sealedTo, publicKey)) return 'current';
  if (
    notebook.recoveryMode !== 'recoverable' ||
    notebook.escrowCiphertext === null ||
    notebook.escrowIv === null ||
    notebook.escrowRootKeyVersion === null
  ) {
    throw errors.conflict(
      'not_recoverable: this notebook is private, and only its old vault can open it.',
    );
  }

  const notebookKey = await services.envelope.openUserEscrow({
    userId,
    purpose: 'notebook-key',
    wrapped: {
      ciphertext: toBytes(notebook.escrowCiphertext),
      iv: toBytes(notebook.escrowIv),
      algorithm: 'AES-256-GCM',
      version: notebook.keyVersion,
      rootKeyVersion: notebook.escrowRootKeyVersion,
    },
  });
  try {
    const sealedKey = await sealNotebookKey({
      ownerPublicKey: publicKey,
      userId,
      keyVersion: notebook.keyVersion,
      notebookKey,
    });
    await resealNotebook(services.db, userId, {
      keyVersion: notebook.keyVersion,
      sealedKey: encodeBlob(sealedKey),
      sealedTo: publicKey,
    });
    return 'resealed';
  } finally {
    notebookKey.fill(0);
  }
}

/**
 * Seals again, from escrow, every organisation page key the caller holds a
 * grant on but cannot open — after their vault was reset. Pages the
 * organisation never escrowed (it is private) are left for a member who can
 * open them to share again. Answers how many were resealed.
 */
export async function recoverOrgGrantsFromEscrow(
  services: ServiceContext,
  orgId: string,
  userId: string,
): Promise<number> {
  const vault = await findVaultKeys(services.db, userId);
  if (!vault) throw errors.conflict('vault_required: set up your vault first.');
  const publicKey = toBytes(vault.encPublicKey);
  const pending = await orgPagesToReseal(services.db, orgId, userId, publicKey);
  let resealed = 0;
  for (const page of pending) {
    const orgKey = await loadOrgKeyVersion(services.db, orgId, page.escrowKeyVersion);
    if (!orgKey) continue;
    const opened = await services.envelope.openOrgValue({
      orgId,
      orgKey,
      purpose: 'note-page-key',
      resourceId: page.pageId,
      sealed: {
        ciphertext: toBytes(page.escrowCiphertext),
        iv: toBytes(page.escrowIv),
        keyVersion: page.escrowKeyVersion,
      },
    });
    const pageKey = fromBase64Url(opened);
    try {
      const sealedKey = await sealPageGrant({
        recipientPublicKey: publicKey,
        recipientUserId: userId,
        page: { pageId: page.pageId, keyVersion: page.keyVersion },
        pageKey,
      });
      await resealNotePageGrant(services.db, page.pageId, userId, {
        keyVersion: page.keyVersion,
        sealedKey: encodeBlob(sealedKey),
        sealedTo: publicKey,
      });
      resealed += 1;
    } finally {
      pageKey.fill(0);
    }
  }
  return resealed;
}

/** The account's current X25519 public key, or null without a vault. */
export async function currentPublicKey(exec: Executor, userId: string): Promise<Uint8Array | null> {
  const vault = await findVaultKeys(exec, userId);
  return vault?.encPublicKey ?? null;
}

export function decodePublicKey(base64: string): Uint8Array {
  const bytes = fromBase64Url(base64);
  if (bytes.length !== 32) throw errors.badRequest('A public key is 32 bytes.');
  return bytes;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}

export { bytesEqual };
