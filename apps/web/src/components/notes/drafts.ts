'use client';

/**
 * Writing that has not reached the server yet, kept on this device so that
 * nothing typed is lost to a failed save: a lost connection, leaving the page,
 * the vault locking, a conflict left unresolved. The page offers it back the
 * next time it is opened.
 *
 * What is kept is exactly what a save sends — the title and body already
 * encrypted under the page key, bound to the page and its key generation — so
 * this device holds nothing the server would not: without the page key, a
 * draft opens for nobody. Written just before every save goes out and cleared
 * once the server has it; kept for two weeks at most.
 */

/** Followed by the page's id. */
const DRAFT_KEY = 'xecret.notes.draft.v1.';
const MAX_AGE_MS = 14 * 24 * 3_600_000;

export interface PageDraft {
  keyVersion: number;
  /** The revision the writing was made from. */
  revision: number;
  encTitle: string;
  encBody: string;
  savedAt: string;
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function writeDraft(pageId: string, draft: PageDraft): void {
  try {
    storage()?.setItem(DRAFT_KEY + pageId, JSON.stringify(draft));
  } catch {
    // Full, or blocked: the save itself still goes out.
  }
}

export function readDraft(pageId: string): PageDraft | null {
  try {
    const raw = storage()?.getItem(DRAFT_KEY + pageId) ?? null;
    if (raw === null) return null;
    const draft = JSON.parse(raw) as Partial<PageDraft>;
    if (
      typeof draft.keyVersion !== 'number' ||
      typeof draft.revision !== 'number' ||
      typeof draft.encTitle !== 'string' ||
      typeof draft.encBody !== 'string' ||
      typeof draft.savedAt !== 'string' ||
      Date.now() - Date.parse(draft.savedAt) > MAX_AGE_MS
    ) {
      clearDraft(pageId);
      return null;
    }
    return draft as PageDraft;
  } catch {
    return null;
  }
}

export function clearDraft(pageId: string): void {
  try {
    storage()?.removeItem(DRAFT_KEY + pageId);
  } catch {
    // Nothing to clear, or nothing allowed.
  }
}
