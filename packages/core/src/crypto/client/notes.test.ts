import { describe, expect, it } from 'vitest';
import { uuidv7 } from '../../ids/uuid-v7';
import { randomBytes } from '../encoding';
import { DecryptionError } from '../types';
import { BlobFormatError } from './blob';
import { encryptionPublicKey, generateEncryptionKeyPair } from './keypair';
import {
  decryptNoteField,
  decryptNoteFile,
  decryptSharePayload,
  deriveShareSecrets,
  encryptNoteField,
  encryptNoteFile,
  encryptSharePayload,
  generateNoteKey,
  looksLikeNoteFile,
  MAX_NOTE_BODY_BLOB_LENGTH,
  MAX_NOTE_BODY_BYTES,
  MAX_NOTE_TITLE_BYTES,
  NOTE_FILE_OVERHEAD_BYTES,
  NOTE_WRAPPED_KEY_BLOB_LENGTH,
  NoteTooLargeError,
  openNotebookKey,
  openPageGrant,
  sealNotebookKey,
  sealPageGrant,
  unpackFile,
  unwrapPageKey,
  wrapPageKey,
} from './notes';

/**
 * Secret Notes cryptography (spec §2.2 types 14–20): every key opens only in
 * the context it was sealed for, and every limit is enforced on the plaintext
 * before anything is encrypted.
 */

describe('the notebook key', () => {
  it('opens for its owner, at its generation', async () => {
    const owner = generateEncryptionKeyPair();
    const userId = uuidv7();
    const notebookKey = generateNoteKey();

    const blob = await sealNotebookKey({
      ownerPublicKey: owner.publicKey,
      userId,
      keyVersion: 1,
      notebookKey,
    });
    expect(blob.startsWith('xk2.x25519.')).toBe(true);

    const opened = await openNotebookKey({
      ownerPrivateKey: owner.privateKey,
      userId,
      keyVersion: 1,
      blob,
    });
    expect(opened).toEqual(notebookKey);
  });

  it('refuses another generation, another person, or another key', async () => {
    const owner = generateEncryptionKeyPair();
    const stranger = generateEncryptionKeyPair();
    const userId = uuidv7();
    const blob = await sealNotebookKey({
      ownerPublicKey: owner.publicKey,
      userId,
      keyVersion: 2,
      notebookKey: generateNoteKey(),
    });

    await expect(
      openNotebookKey({ ownerPrivateKey: owner.privateKey, userId, keyVersion: 1, blob }),
    ).rejects.toBeInstanceOf(DecryptionError);
    await expect(
      openNotebookKey({ ownerPrivateKey: owner.privateKey, userId: uuidv7(), keyVersion: 2, blob }),
    ).rejects.toBeInstanceOf(DecryptionError);
    await expect(
      openNotebookKey({ ownerPrivateKey: stranger.privateKey, userId, keyVersion: 2, blob }),
    ).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuses a key that is not 32 bytes', async () => {
    const owner = generateEncryptionKeyPair();
    await expect(
      sealNotebookKey({
        ownerPublicKey: owner.publicKey,
        userId: uuidv7(),
        keyVersion: 1,
        notebookKey: randomBytes(16),
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe('a page key', () => {
  it('wraps under the notebook key and fits the stored bound', async () => {
    const notebookKey = generateNoteKey();
    const pageKey = generateNoteKey();
    const page = { pageId: uuidv7(), keyVersion: 1 };

    const blob = await wrapPageKey({ notebookKey, notebookKeyVersion: 3, page, pageKey });
    expect(blob.length).toBeLessThanOrEqual(NOTE_WRAPPED_KEY_BLOB_LENGTH);
    expect(await unwrapPageKey({ notebookKey, notebookKeyVersion: 3, page, blob })).toEqual(
      pageKey,
    );
  });

  it('is bound to the page and both generations', async () => {
    const notebookKey = generateNoteKey();
    const page = { pageId: uuidv7(), keyVersion: 1 };
    const blob = await wrapPageKey({
      notebookKey,
      notebookKeyVersion: 1,
      page,
      pageKey: generateNoteKey(),
    });

    for (const wrong of [
      { notebookKeyVersion: 2, page },
      { notebookKeyVersion: 1, page: { ...page, keyVersion: 2 } },
      { notebookKeyVersion: 1, page: { ...page, pageId: uuidv7() } },
    ]) {
      await expect(unwrapPageKey({ notebookKey, blob, ...wrong })).rejects.toBeInstanceOf(
        DecryptionError,
      );
    }
  });

  it('seals to a member, and only that member opens it', async () => {
    const member = generateEncryptionKeyPair();
    const other = generateEncryptionKeyPair();
    const memberId = uuidv7();
    const page = { pageId: uuidv7(), keyVersion: 4 };
    const pageKey = generateNoteKey();

    const blob = await sealPageGrant({
      recipientPublicKey: encryptionPublicKey(member.privateKey),
      recipientUserId: memberId,
      page,
      pageKey,
    });

    expect(
      await openPageGrant({
        recipientPrivateKey: member.privateKey,
        recipientUserId: memberId,
        page,
        blob,
      }),
    ).toEqual(pageKey);
    await expect(
      openPageGrant({
        recipientPrivateKey: other.privateKey,
        recipientUserId: memberId,
        page,
        blob,
      }),
    ).rejects.toBeInstanceOf(DecryptionError);
    await expect(
      openPageGrant({
        recipientPrivateKey: member.privateKey,
        recipientUserId: uuidv7(),
        page,
        blob,
      }),
    ).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe('a title and a body', () => {
  const pageKey = generateNoteKey();
  const page = { pageId: uuidv7(), keyVersion: 1 };

  it('round-trip, normalised', async () => {
    const text = JSON.stringify({ title: 'Café backup codes', icon: '🔐' });
    const blob = await encryptNoteField({ pageKey, page, field: 'title', text });
    const opened = await decryptNoteField({ pageKey, page, field: 'title', blob });
    expect(opened).toBe(text.normalize('NFC'));
  });

  it('cannot be served as each other', async () => {
    const blob = await encryptNoteField({ pageKey, page, field: 'title', text: 'Bank' });
    await expect(decryptNoteField({ pageKey, page, field: 'body', blob })).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  it('are refused before encryption when too large', async () => {
    await expect(
      encryptNoteField({
        pageKey,
        page,
        field: 'title',
        text: 'x'.repeat(MAX_NOTE_TITLE_BYTES + 1),
      }),
    ).rejects.toBeInstanceOf(NoteTooLargeError);
    await expect(
      encryptNoteField({ pageKey, page, field: 'body', text: 'x'.repeat(MAX_NOTE_BODY_BYTES + 1) }),
    ).rejects.toBeInstanceOf(NoteTooLargeError);
  });

  it('the largest body fits its published blob bound', async () => {
    const blob = await encryptNoteField({
      pageKey,
      page,
      field: 'body',
      text: 'x'.repeat(MAX_NOTE_BODY_BYTES),
    });
    expect(blob.length).toBeLessThanOrEqual(MAX_NOTE_BODY_BLOB_LENGTH);
    // With the title beside it, still under the API's 1 MiB JSON body limit.
    expect(blob.length + 4 * 1024).toBeLessThan(1024 * 1024);
  });
});

describe('a file', () => {
  it('round-trips as an xkf2 object with a fixed overhead', async () => {
    const fileKey = generateNoteKey();
    const fileId = uuidv7();
    const bytes = randomBytes(5000);

    const object = await encryptNoteFile({ fileKey, fileId, bytes });
    expect(object.length).toBe(bytes.length + NOTE_FILE_OVERHEAD_BYTES);
    expect(looksLikeNoteFile(object)).toBe(true);
    expect(await decryptNoteFile({ fileKey, fileId, object })).toEqual(bytes);
  });

  it('is bound to its id', async () => {
    const fileKey = generateNoteKey();
    const object = await encryptNoteFile({ fileKey, fileId: uuidv7(), bytes: randomBytes(10) });
    await expect(decryptNoteFile({ fileKey, fileId: uuidv7(), object })).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  it('refuses bytes that are not an encrypted file', () => {
    expect(() => unpackFile(randomBytes(4))).toThrow(BlobFormatError);
    const notOurs = randomBytes(64);
    notOurs[0] = 0x00;
    expect(looksLikeNoteFile(notOurs)).toBe(false);
    expect(() => unpackFile(notOurs)).toThrow(BlobFormatError);
  });

  it('refuses a file over its limit before encrypting it', async () => {
    await expect(
      encryptNoteFile({
        fileKey: generateNoteKey(),
        fileId: uuidv7(),
        bytes: randomBytes(11),
        limit: 10,
      }),
    ).rejects.toBeInstanceOf(NoteTooLargeError);
  });
});

describe('a share link', () => {
  it('opens with the fragment secret alone', async () => {
    const secret = generateNoteKey();
    const shareId = uuidv7();
    const { key: shareKey } = await deriveShareSecrets({ secret });
    const object = await encryptSharePayload({ shareKey, shareId, bytes: randomBytes(100) });

    const again = await deriveShareSecrets({ secret });
    expect((await decryptSharePayload({ shareKey: again.key, shareId, object })).length).toBe(100);
  });

  it('gives a link verifier from the fragment alone, and a passcode verifier only with one', async () => {
    const secret = generateNoteKey();
    const plain = await deriveShareSecrets({ secret });
    const guarded = await deriveShareSecrets({ secret, passcodeKey: randomBytes(32) });
    expect(plain.verifier).not.toEqual(plain.key);
    expect(plain.passcodeVerifier).toBeNull();
    // The link verifier does not depend on the passcode: holding the whole link
    // is proved before a passcode is ever asked about.
    expect(guarded.verifier).toEqual(plain.verifier);
    expect(guarded.passcodeVerifier).not.toBeNull();
    expect(guarded.passcodeVerifier).not.toEqual(guarded.verifier);
    expect(guarded.key).not.toEqual(plain.key);
  });

  it('needs the passcode when it has one', async () => {
    const secret = generateNoteKey();
    const shareId = uuidv7();
    const passcodeKey = randomBytes(32);
    const { key: shareKey } = await deriveShareSecrets({ secret, passcodeKey });
    const object = await encryptSharePayload({ shareKey, shareId, bytes: randomBytes(10) });

    const withoutPasscode = await deriveShareSecrets({ secret });
    await expect(
      decryptSharePayload({ shareKey: withoutPasscode.key, shareId, object }),
    ).rejects.toBeInstanceOf(DecryptionError);

    const wrongPasscode = await deriveShareSecrets({ secret, passcodeKey: randomBytes(32) });
    await expect(
      decryptSharePayload({ shareKey: wrongPasscode.key, shareId, object }),
    ).rejects.toBeInstanceOf(DecryptionError);
  });
});
