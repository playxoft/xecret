'use client';

import {
  DEVICE_PIN_KDF_PARAMS,
  derivePassphraseWrapKey,
  deriveStretchedKey,
  fromBase64Url,
  unwrapUserKey,
  zeroize,
} from '@xecret/core/crypto/client';
import type { Bytes } from '@xecret/core/crypto/client';
import { argon2idProvider } from '@/components/vault/argon2';
import { fetchVault } from '@/components/vault/vault-client';

/**
 * Two small pieces of Secret Notes' second line of defence.
 *
 * `verifyPassphrase` is the gate in front of a page marked "ask for my
 * passphrase again": it proves the person at the keyboard knows the passphrase
 * *now*, entirely in this browser — the passphrase opens the vault's own wrap,
 * or it does not — so the check sends nothing and spends none of the
 * account's rate-limited unlock attempts.
 *
 * `passcodeKey` stretches a one-time link's passcode, so a link that leaks on
 * its own is useless without the word said aloud, and guessing words against a
 * captured payload costs an Argon2id each.
 */

export async function verifyPassphrase(userId: string, passphrase: string): Promise<boolean> {
  const { material } = await fetchVault();
  if (!material) return false;
  const stretched = await deriveStretchedKey({
    passphrase,
    salt: fromBase64Url(material.kdfSalt),
    params: material.kdfParams,
    argon2id: argon2idProvider,
  });
  const wrapKey = await derivePassphraseWrapKey(stretched);
  zeroize(stretched);
  try {
    const userKey = await unwrapUserKey({
      wrapKey,
      blob: material.passphraseWrap,
      context: { userId, wrapKind: 'passphrase' },
    });
    zeroize(userKey);
    return true;
  } catch {
    return false;
  } finally {
    zeroize(wrapKey);
  }
}

/** The 32-byte Argon2id output of a link's passcode, under the link's own salt. */
export async function passcodeKey(passcode: string, salt: Bytes): Promise<Bytes> {
  return deriveStretchedKey({
    passphrase: passcode.normalize('NFC'),
    salt,
    params: DEVICE_PIN_KDF_PARAMS,
    argon2id: argon2idProvider,
  });
}
