import { describe, expect, it } from 'vitest';
import { uuidv7 } from '../ids/uuid-v7';
import {
  noteContentAad,
  noteFileAad,
  notePageGrantAad,
  notePageKeyAad,
  noteShareAad,
  notebookKeyAad,
  orgValueAad,
  userEscrowAad,
} from './aad';
import { toBase64Url } from './encoding';
import { EnvelopeService } from './envelope-service';
import { InMemoryKeyProvider, parseRootKeyMaterial } from './key-provider';
import { generateKeyBytes, rewrapUserEscrowKey } from './keys';
import { DecryptionError } from './types';

/**
 * The escrow copy a recoverable notebook keeps under the Root KEK, and the AAD
 * purposes Secret Notes adds: what is bound, and that a copy made for one
 * person, purpose or generation opens as no other.
 */

function service(versions: Record<string, Uint8Array>, current: number) {
  const material = JSON.stringify(
    Object.fromEntries(
      Object.entries(versions).map(([v, k]) => [v, toBase64Url(k as Uint8Array<ArrayBuffer>)]),
    ),
  );
  return new EnvelopeService(new InMemoryKeyProvider(parseRootKeyMaterial(material, current)));
}

describe('a notebook key held in escrow', () => {
  const root = generateKeyBytes();
  const envelope = service({ '1': root }, 1);

  it('opens for its owner, its purpose and its generation', async () => {
    const userId = uuidv7();
    const keyBytes = generateKeyBytes();
    const wrapped = await envelope.escrowUserKey({
      userId,
      purpose: 'notebook-key',
      keyVersion: 3,
      keyBytes,
    });
    expect(wrapped).toMatchObject({ version: 3, rootKeyVersion: 1 });

    const opened = await envelope.openUserEscrow({ userId, purpose: 'notebook-key', wrapped });
    expect(opened).toEqual(keyBytes);
  });

  it('refuses another person or another generation', async () => {
    const wrapped = await envelope.escrowUserKey({
      userId: uuidv7(),
      purpose: 'notebook-key',
      keyVersion: 1,
      keyBytes: generateKeyBytes(),
    });
    await expect(
      envelope.openUserEscrow({ userId: uuidv7(), purpose: 'notebook-key', wrapped }),
    ).rejects.toBeInstanceOf(DecryptionError);
    await expect(
      envelope.openUserEscrow({
        userId: uuidv7(),
        purpose: 'notebook-key',
        wrapped: { ...wrapped, version: 2 },
      }),
    ).rejects.toBeInstanceOf(DecryptionError);
  });

  it('survives a root rotation unchanged in what it holds', async () => {
    const next = generateKeyBytes();
    const both = service({ '1': root, '2': next }, 2);
    const userId = uuidv7();
    const keyBytes = generateKeyBytes();
    const wrapped = await envelope.escrowUserKey({
      userId,
      purpose: 'notebook-key',
      keyVersion: 1,
      keyBytes,
    });

    const provider = new InMemoryKeyProvider(
      parseRootKeyMaterial(JSON.stringify({ '1': toBase64Url(root), '2': toBase64Url(next) }), 2),
    );
    const rotated = await rewrapUserEscrowKey({
      oldRootKey: await provider.getRootKey(1),
      newRootKey: await provider.getRootKey(2),
      newRootKeyVersion: 2,
      userId,
      purpose: 'notebook-key',
      wrapped,
    });
    expect(rotated.rootKeyVersion).toBe(2);
    expect(
      await both.openUserEscrow({ userId, purpose: 'notebook-key', wrapped: rotated }),
    ).toEqual(keyBytes);
  });

  it('refuses a key that is not 32 bytes', async () => {
    await expect(
      envelope.escrowUserKey({
        userId: uuidv7(),
        purpose: 'notebook-key',
        keyVersion: 1,
        keyBytes: new Uint8Array(16),
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe('the Secret Notes AAD purposes', () => {
  const id = uuidv7();

  it('are distinct per purpose and carry every component', () => {
    const all = [
      notebookKeyAad({ userId: id, keyVersion: 1 }),
      notePageKeyAad({ pageId: id, keyVersion: 1, notebookKeyVersion: 1 }),
      notePageGrantAad({ pageId: id, keyVersion: 1, userId: id }),
      noteContentAad({ pageId: id, keyVersion: 1, field: 'title' }),
      noteContentAad({ pageId: id, keyVersion: 1, field: 'body' }),
      noteFileAad({ fileId: id }),
      noteShareAad({ shareId: id }),
    ];
    expect(new Set(all).size).toBe(all.length);
    for (const aad of all) expect(aad).toContain(id);
  });

  it('refuse a component that is not what it claims', () => {
    expect(() => notebookKeyAad({ userId: 'not-a-uuid', keyVersion: 1 })).toThrow(TypeError);
    expect(() => notePageKeyAad({ pageId: id, keyVersion: -1, notebookKeyVersion: 1 })).toThrow(
      TypeError,
    );
    expect(() =>
      noteContentAad({ pageId: id, keyVersion: 1, field: 'note' as unknown as 'title' }),
    ).toThrow(TypeError);
    expect(() =>
      userEscrowAad({ userId: id, purpose: 'other' as unknown as 'notebook-key', keyVersion: 1 }),
    ).toThrow(TypeError);
  });

  it('admit a page key as an organisation value of its own purpose', () => {
    const aad = new TextDecoder().decode(
      orgValueAad({ orgId: id, purpose: 'note-page-key', resourceId: id, orgKeyVersion: 1 }),
    );
    expect(aad).toContain('note-page-key');
  });
});
