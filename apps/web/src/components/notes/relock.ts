'use client';

import { readVaultKeys, subscribeVaultKeys } from '@/components/vault/key-store';

/**
 * Pages marked "ask for my passphrase again" that were opened with it in this
 * tab — shared by the page gate, the search inside pages and the export, so
 * none of them decrypts such a page before the passphrase was asked for.
 * Forgotten the moment the vault locks.
 */
const passed = new Set<string>();

if (typeof window !== 'undefined') {
  subscribeVaultKeys(() => {
    if (readVaultKeys() === null) passed.clear();
  });
}

/** Whether this page was opened with the passphrase since the vault last unlocked. */
export function relockPassed(pageId: string): boolean {
  return passed.has(pageId);
}

/** Records that the passphrase was asked for, for one page or several. */
export function markRelockPassed(...pageIds: string[]): void {
  for (const id of pageIds) passed.add(id);
}
