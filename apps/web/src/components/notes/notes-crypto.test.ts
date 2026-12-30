import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  generateEncryptionKeyPair,
  generateNoteKey,
  wrapPageKey,
} from '@xecret/core/crypto/client';
import { uuidv7 } from '@xecret/core/ids';
import {
  holdVaultKeys,
  releaseVaultKeys,
  setMirrorStorage,
  VaultLockedError,
} from '@/components/vault/key-store';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import {
  fileIdsIn,
  forgetAllKeys,
  newNotebook,
  pageKey,
  rememberPageKey,
  withoutFiles,
} from './notes-crypto';
import type { NotebookWire, NoteDoc } from './types';

/**
 * The key cache's promise to the page on screen: a key handed out is the
 * caller's own copy, so emptying the cache — a vault handoff, a re-key resumed
 * in the settings — never turns a key an open page is saving under into zeros.
 * Once that happened, the next autosave encrypted under an all-zero key.
 */

function vault(): VaultKeyMaterial {
  const enc = generateEncryptionKeyPair();
  return {
    userId: uuidv7(),
    userKey: generateNoteKey(),
    encPrivateKey: enc.privateKey,
    encPublicKey: enc.publicKey,
    signPrivateKey: generateNoteKey(),
    signPublicKey: generateNoteKey(),
  };
}

async function personalPage(keys: VaultKeyMaterial) {
  const made = await newNotebook(keys, 1);
  const notebook = { keyVersion: 1, sealedKey: made.sealedKey, previous: null } as NotebookWire;
  const key = generateNoteKey();
  const id = uuidv7();
  const page = {
    id,
    keyVersion: 1,
    notebookKeyVersion: 1,
    wrappedKey: await wrapPageKey({
      notebookKey: made.key,
      notebookKeyVersion: 1,
      page: { pageId: id, keyVersion: 1 },
      pageKey: key,
    }),
    grant: null,
  };
  return { notebook, page, key };
}

beforeEach(() => {
  const entries = new Map<string, string>();
  setMirrorStorage({
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => void entries.set(name, value),
    removeItem: (name) => void entries.delete(name),
  });
});

afterEach(() => {
  forgetAllKeys();
  releaseVaultKeys();
  setMirrorStorage(null);
});

describe('the page-key cache', () => {
  it('hands out copies, so emptying the cache leaves a held key whole', async () => {
    const keys = vault();
    holdVaultKeys(keys);
    const { notebook, page, key } = await personalPage(keys);

    const held = await pageKey(keys, page, notebook);
    expect(held).toEqual(key);
    forgetAllKeys();
    expect(held).toEqual(key);
    expect(held.some((byte) => byte !== 0)).toBe(true);

    // Cached again, and a hit is a fresh array too.
    const first = await pageKey(keys, page, notebook);
    const second = await pageKey(keys, page, notebook);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it('keeps its own copy of a key it is given', async () => {
    const keys = vault();
    holdVaultKeys(keys);
    const { notebook, page, key } = await personalPage(keys);
    const given = new Uint8Array(key);
    rememberPageKey(keys, page.id, page.keyVersion, given);
    given.fill(0);
    expect(await pageKey(keys, page, notebook)).toEqual(key);
  });

  it('opens nothing with a vault that is no longer held', async () => {
    const keys = vault();
    holdVaultKeys(keys);
    const { notebook, page } = await personalPage(keys);
    releaseVaultKeys();
    await expect(pageKey(keys, page, notebook)).rejects.toBeInstanceOf(VaultLockedError);
  });
});

describe('a copy of a page', () => {
  const picture = (fileId: string): NoteDoc => ({
    type: 'secureImage',
    attrs: { fileId, key: 'k' },
  });

  it('leaves its pictures and files behind, and stays a valid document', () => {
    const doc: NoteDoc = {
      type: 'doc',
      content: [
        picture('a'),
        { type: 'paragraph', content: [{ type: 'text', text: 'kept' }] },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [{ type: 'tableCell', content: [picture('b')] }],
            },
          ],
        },
        { type: 'attachment', attrs: { fileId: 'c', key: 'k' } },
      ],
    };
    expect(fileIdsIn(doc).sort()).toEqual(['a', 'b', 'c']);

    const { doc: copy, removed } = withoutFiles(doc);
    expect(removed).toBe(3);
    expect(fileIdsIn(copy)).toEqual([]);
    // A cell that held only a picture keeps an empty paragraph, as the schema needs.
    const cell = copy.content?.[1]?.content?.[0]?.content?.[0];
    expect(cell).toEqual({ type: 'tableCell', content: [{ type: 'paragraph' }] });
  });

  it('gives a document of nothing but files an empty paragraph', () => {
    const { doc } = withoutFiles({ type: 'doc', content: [picture('a')] });
    expect(doc).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });
});
