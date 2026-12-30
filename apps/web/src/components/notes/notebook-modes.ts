'use client';

import {
  openNotebookKey,
  toBase64Url,
  unwrapPageKey,
  wrapPageKey,
  generateNoteKey,
  zeroize,
} from '@xecret/core/crypto/client';
import type { Bytes } from '@xecret/core/crypto/client';
import { withVaultKeys } from '@/components/vault/key-store';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import * as notesApi from './notes-api';
import {
  decryptBody,
  decryptTitle,
  encryptBody,
  encryptTitle,
  forgetAllKeys,
  newNotebook,
  notebookKey,
  sealNotebookTo,
  sealPageFor,
} from './notes-crypto';
import type {
  GrantWire,
  NotebookWire,
  PageSummaryWire,
  PageWire,
  PersonalListResponse,
  RecoveryMode,
} from './types';

/**
 * Choosing, and changing, how a notebook is protected — the two modes a person
 * can switch between at any time.
 *
 * ── Recoverable → private ──
 * The server held a copy of the notebook key, so it could in principle have
 * opened every page key under it. Deleting the copy is not enough on its own:
 * every page is given a new key, under a new notebook key, and its title and
 * body re-encrypted, all here in the browser. The server deletes its copy in
 * the same request that starts this, and the old generation stays sealed to
 * the owner until the last page has moved, so a tab closed half-way resumes
 * where it stopped. Pictures keep their own keys: their bytes never change, so
 * re-encrypting them would protect nothing the old copy had not already seen.
 *
 * ── Private → recoverable ──
 * The browser hands the current notebook key to the server to escrow. Nothing
 * is re-encrypted.
 */

/** Creates a person's notebook, in the mode they chose. */
export async function createNotebook(vault: VaultKeyMaterial, mode: RecoveryMode): Promise<void> {
  const made = await newNotebook(vault, 1);
  try {
    await notesApi.createNotebook({
      recoveryMode: mode,
      sealedKey: made.sealedKey,
      sealedTo: made.sealedTo,
      ...(mode === 'recoverable' ? { notebookKey: toBase64Url(made.key) } : {}),
    });
  } finally {
    zeroize(made.key);
  }
}

/** Private → recoverable: the current notebook key goes to the server, to escrow. */
export async function switchToRecoverable(
  vault: VaultKeyMaterial,
  notebook: NotebookWire,
): Promise<void> {
  const key = await notebookKey(vault, notebook.sealedKey, notebook.keyVersion);
  try {
    await notesApi.makeRecoverable({
      keyVersion: notebook.keyVersion,
      notebookKey: toBase64Url(key),
    });
  } finally {
    zeroize(key);
  }
}

/** Progress through a re-key: pages moved out of pages to move. */
export type RekeyProgress = (done: number, total: number) => void;

/**
 * Recoverable → private, or the resumption of one interrupted: starts the
 * re-key when it has not started, then moves every page still under the old
 * generation, then drops the old generation.
 */
export async function switchToPrivate(
  vault: VaultKeyMaterial,
  notebook: NotebookWire,
  onProgress: RekeyProgress,
): Promise<void> {
  let current = notebook;
  if (current.previous === null) {
    const made = await newNotebook(vault, current.keyVersion + 1);
    try {
      const answer = await notesApi.beginPrivateRekey({
        fromKeyVersion: current.keyVersion,
        sealedKey: made.sealedKey,
        sealedTo: made.sealedTo,
      });
      if (!answer.notebook) throw new Error('The notebook disappeared. Reload and try again.');
      current = answer.notebook;
    } finally {
      zeroize(made.key);
    }
  }
  await moveRemainingPages(vault, current, onProgress);
  await notesApi.finishRekey();
  forgetAllKeys();
}

async function moveRemainingPages(
  vault: VaultKeyMaterial,
  notebook: NotebookWire,
  onProgress: RekeyProgress,
): Promise<void> {
  const previous = notebook.previous;
  if (previous === null) return;

  const [live, trash] = await Promise.all([
    notesApi.listAll<PersonalListResponse>({ kind: 'personal' }, false),
    notesApi.listAll<PersonalListResponse>({ kind: 'personal' }, true),
  ]);
  const waiting = [...live.pages, ...trash.pages].filter(
    (page) => page.notebookKeyVersion === previous.keyVersion,
  );
  if (waiting.length === 0) return;

  // Opened under a lease: it reads the vault's private key across an await.
  const oldKey = await withVaultKeys(vault, () =>
    openNotebookKey({
      ownerPrivateKey: vault.encPrivateKey,
      userId: vault.userId,
      keyVersion: previous.keyVersion,
      blob: previous.sealedKey,
    }),
  );
  const newKey = await notebookKey(vault, notebook.sealedKey, notebook.keyVersion);

  try {
    let done = 0;
    onProgress(done, waiting.length);
    for (const summary of waiting) {
      await rekeyOnePage(summary, oldKey, previous.keyVersion, newKey, notebook.keyVersion);
      done += 1;
      onProgress(done, waiting.length);
    }
  } finally {
    zeroize(oldKey);
    zeroize(newKey);
  }
}

async function rekeyOnePage(
  summary: PageSummaryWire,
  oldNotebookKey: Bytes,
  fromVersion: number,
  newNotebookKey: Bytes,
  toVersion: number,
): Promise<void> {
  const { page } = await notesApi.getPage({ kind: 'personal' }, summary.id);
  const oldPage = { pageId: page.id, keyVersion: page.keyVersion };
  const oldPageKey = await unwrapPageKey({
    notebookKey: oldNotebookKey,
    notebookKeyVersion: fromVersion,
    page: oldPage,
    blob: page.wrappedKey!,
  });
  const freshKey = generateNoteKey();
  try {
    const title = await decryptTitle(oldPageKey, oldPage, page.encTitle);
    const body = await decryptBody(oldPageKey, oldPage, page.encBody);
    const nextPage = { pageId: page.id, keyVersion: page.keyVersion + 1 };
    await notesApi.rekeyPersonalPage(page.id, {
      fromNotebookKeyVersion: fromVersion,
      toNotebookKeyVersion: toVersion,
      // The revision just read: a save made meanwhile in another tab is
      // refused here, not overwritten, and the page is moved on the next pass.
      expectedRevision: page.revision,
      wrappedKey: await wrapPageKey({
        notebookKey: newNotebookKey,
        notebookKeyVersion: toVersion,
        page: nextPage,
        pageKey: freshKey,
      }),
      encTitle: await encryptTitle(freshKey, nextPage, title),
      encBody: await encryptBody(freshKey, nextPage, body),
    });
  } finally {
    zeroize(oldPageKey);
    zeroize(freshKey);
  }
}

/**
 * After a vault reset, inside the retained vault's seven days: the old private
 * key opens the notebook key (and the generation being retired, mid re-key),
 * which is sealed again to the current vault. Answers whether anything was
 * resealed; a person with no notebook, or one already sealed to this vault,
 * gets `false`.
 */
export async function resealNotebookWithOldKey(
  oldPrivateKey: Bytes,
  current: VaultKeyMaterial,
): Promise<boolean> {
  const listing = await notesApi.listAll<PersonalListResponse>({ kind: 'personal' }, false);
  const notebook = listing.notebook;
  if (notebook === null || notebook.sealedToCurrent) return false;

  const open = (blob: string, keyVersion: number) =>
    openNotebookKey({ ownerPrivateKey: oldPrivateKey, userId: current.userId, keyVersion, blob });

  const key = await open(notebook.sealedKey, notebook.keyVersion);
  let previousKey: Bytes | null = null;
  try {
    if (notebook.previous !== null) {
      previousKey = await open(notebook.previous.sealedKey, notebook.previous.keyVersion);
    }
    await notesApi.resealNotebook({
      keyVersion: notebook.keyVersion,
      sealedKey: await sealNotebookTo(current, key, notebook.keyVersion),
      sealedTo: toBase64Url(current.encPublicKey),
      ...(notebook.previous !== null && previousKey !== null
        ? {
            previous: {
              keyVersion: notebook.previous.keyVersion,
              sealedKey: await sealNotebookTo(current, previousKey, notebook.previous.keyVersion),
              sealedTo: toBase64Url(current.encPublicKey),
            },
          }
        : {}),
    });
    return true;
  } finally {
    zeroize(key);
    if (previousKey !== null) zeroize(previousKey);
  }
}

/* ── Organisation pages ────────────────────────────────────────────────────── */

/**
 * Gives an organisation page a new key and seals it to everybody it is shared
 * with: after somebody lost access, or after the organisation went private.
 * Needs every member's current public key; a member without a vault yet cannot
 * be sealed to, and the re-key waits until they have one.
 */
export async function rekeyOrgPage(params: {
  vault: VaultKeyMaterial;
  orgId: string;
  page: PageWire;
  oldKey: Bytes;
  escrow: boolean;
}): Promise<Bytes> {
  const { grants } = await notesApi.listGrants(params.orgId, params.page.id);
  const unreachable = grants.filter((grant: GrantWire) => grant.publicKey === null);
  if (unreachable.length > 0) {
    throw new Error(
      `${unreachable.map((grant) => grant.email).join(', ')} must set up their vault before this page can be given a new key.`,
    );
  }

  const oldPage = { pageId: params.page.id, keyVersion: params.page.keyVersion };
  const title = await decryptTitle(params.oldKey, oldPage, params.page.encTitle);
  const body = await decryptBody(params.oldKey, oldPage, params.page.encBody);
  const freshKey = generateNoteKey();
  const nextVersion = params.page.keyVersion + 1;
  const nextPage = { pageId: params.page.id, keyVersion: nextVersion };

  const sealed = await Promise.all(
    grants.map(async (grant) => ({
      userId: grant.userId,
      sealedKey: await sealPageFor(params.page.id, nextVersion, freshKey, {
        userId: grant.userId,
        publicKey: grant.publicKey!,
      }),
      sealedTo: grant.publicKey!,
    })),
  );

  await notesApi.rekeyOrgPage(params.orgId, params.page.id, {
    fromKeyVersion: params.page.keyVersion,
    // The revision the title and body were read at: a save made since is
    // refused rather than lost under the new key.
    expectedRevision: params.page.revision,
    encTitle: await encryptTitle(freshKey, nextPage, title),
    encBody: await encryptBody(freshKey, nextPage, body),
    grants: sealed,
    ...(params.escrow ? { pageKey: toBase64Url(freshKey) } : {}),
  });
  return freshKey;
}
