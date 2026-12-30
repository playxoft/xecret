# xecret E2EE Crypto Format Specification

**Version:** 2.2 · **Date:** 2026-10-20 · **Status:** normative
**Implements:** [ADR 0009](../adr/0009-zero-knowledge-encryption.md)

This document defines every cryptographic artifact xecret stores or transmits under the
zero-knowledge model, at the byte level. It is written to be sufficient for an independent
implementation (the Go CLI is one such implementation and is developed against this text,
not against the TypeScript source) and for a third-party audit.

**Conformance language.** MUST, MUST NOT, SHOULD, and MAY are used in the RFC 2119 sense.
Where this document and any implementation disagree, this document is wrong or the
implementation is; resolve it here first and then in code, never the other way round.

**Scope.** Everything under the `xk2.` blob version and the `xecret.aad.v2.` AAD version.
The v1 server-side envelope (`crypto/keys.ts`, `crypto/secrets.ts`, `xecret.aad.v1.`) is
unchanged by this document and is retired at the end of the migration, not by this spec.

---

## 1. Conventions

### 1.1 Primitives

| Name | Definition |
|---|---|
| `AES-256-GCM` | AES in Galois/Counter Mode, 256-bit key, **12-byte IV**, **128-bit tag**. The tag is appended to the ciphertext, as Web Crypto does. This is `crypto/aead.ts` unchanged. |
| `HKDF-SHA256` | HKDF (RFC 5869) with SHA-256. Always written `HKDF(ikm, salt, info, L)`. |
| `HMAC-SHA256` | RFC 2104 with SHA-256. |
| `SHA-256` | FIPS 180-4. |
| `X25519` | RFC 7748 Diffie-Hellman. Public and private keys are 32 bytes. |
| `Ed25519` | RFC 8032 PureEdDSA (no pre-hash). Public keys 32 bytes, private seeds 32 bytes, signatures 64 bytes. |
| `Argon2id` | RFC 9106, version 0x13 (19). |

**IV generation.** Every AES-256-GCM IV in this specification is 12 fresh bytes from a
cryptographically secure random source, generated at the moment of encryption. **No exported
function MAY accept an IV as a parameter**, and no implementation may derive one from a
counter or reuse one. IV reuse under one key breaks GCM completely (it leaks the XOR of the
two plaintexts and enables forgery), which is why `crypto/aead.ts` generates it internally and
offers no way to supply one.

The single exception is the test-vector suite, which must pin randomness to be reproducible.
It reaches an *unexported* entry point from inside the module's own package; that entry point
must never be re-exported. See the vectors README for why this distinction is the whole of the
protection.

**Randomness.** All random values MUST come from a CSPRNG: `crypto.getRandomValues` in the
browser and Workers, `crypto/rand.Read` in Go.

**Zeroization.** Implementations SHOULD overwrite buffers holding key material once they are
no longer needed. As `crypto/encoding.ts` already documents, this narrows the window in which
a heap snapshot yields a usable key; it does not close it, and it is not a control to rely on.

### 1.2 Notation

- `a ‖ b`: byte concatenation.
- `u32be(n)`: `n` as a 4-byte unsigned big-endian integer.
- `utf8(s)`: the UTF-8 bytes of string `s`, with no BOM and no terminator.
- `b64url(x)`: base64url per RFC 4648 §5, **without padding**. This is `toBase64Url` in
  `crypto/encoding.ts`. Decoders MUST reject any input containing a character outside
  `[A-Za-z0-9_-]`, and MUST reject padding characters.
- `random(n)`: `n` CSPRNG bytes.
- UUIDs are always written in **canonical lowercase 36-character text form**
  (`8-4-4-12` hexadecimal with hyphens), never as 16 raw bytes. This is deliberate: the text
  form has no byte-order question, which removes an entire class of TypeScript/Go
  disagreement, and it matches what `crypto/aad.ts` already does.

### 1.3 Encoding of text inputs

Any human-supplied string entering a KDF (the master passphrase above all) MUST be
**Unicode NFC-normalised and then encoded as UTF-8** before use.

This is not decoration. A passphrase containing `é` is two code points on macOS (NFD) and one
on Windows (NFC); without normalisation, the same passphrase typed on two machines derives two
different keys and the second machine reports "wrong passphrase" forever. TypeScript:
`s.normalize('NFC')`. Go: `golang.org/x/text/unicode/norm.NFC.String(s)`.

---

## 2. Blob format

Every stored cryptographic artifact is a single ASCII string:

```
xk2.<algo>.<b64url payload>
```

Three dot-separated fields. Neither the version nor the algorithm tag can contain a dot, and
the base64url alphabet excludes it, so the encoding is unambiguous without escaping or length
prefixes (the same reasoning as the `xecret-share-v1.` format in `crypto/escrow.ts`).

**Parsers MUST reject anything they do not recognise, loudly.** An unknown version prefix, an
unknown algorithm tag, a payload shorter than the minimum for its type, or a payload that is
not valid unpadded base64url is a hard error, never a fallback and never a guess. A blob
written by a future version must fail to parse rather than be misread as this one.

### 2.1 Algorithm tag registry

The tag names the *construction*, not the purpose. Purpose is carried by the AAD (§4) and by
the column the blob lives in; a blob moved to the wrong column fails to decrypt because its
AAD no longer matches.

| Tag | Construction | Payload layout | Min bytes |
|---|---|---|---|
| `gcm` | AES-256-GCM under a key the reader already holds | `iv(12) ‖ ciphertext‖tag` | 28 |
| `x25519` | Sealed box to an X25519 public key (§5) | `ephemeralPub(32) ‖ iv(12) ‖ ciphertext‖tag` | 60 |
| `ed25519` | Detached Ed25519 signature (§6) | `signature(64)` | 64 |

No other tag is defined at `xk2`. Adding one is a spec change.

### 2.2 Blob types

Every artifact xecret stores, with its prefix, its key, and its AAD. `AAD` values are defined
in §4; `HKDF` info strings in §3.

| # | Artifact | Storage | Prefix | Encryption key | AAD |
|---|---|---|---|---|---|
| 1 | Passphrase UK wrap | `user_key_wraps.wrap` (kind `passphrase`) | `xk2.gcm.` | `HKDF(SK, "", "xecret.v2.uk-wrap", 32)` | `uk-wrap` / passphrase |
| 2 | Recovery UK wrap (×5) | `user_key_wraps.wrap` (kind `recovery`) | `xk2.gcm.` | `RCK` = `HKDF(codeBytes, "", "xecret.v2.recovery-wrap", 32)` | `uk-wrap` / recovery |
| 3 | Passkey PRF UK wrap | `user_key_wraps.wrap` (kind `prf`) | `xk2.gcm.` | `PK` = `HKDF(prfOutput, "", "xecret.v2.prf-wrap", 32)` | `uk-wrap` / prf |
| 4 | Encrypted X25519 private key | `user_keys.encPrivateKeyEnc` | `xk2.gcm.` | `UK` | `privkey-enc` |
| 5 | Encrypted Ed25519 private key | `user_keys.signPrivateKeyEnc` | `xk2.gcm.` | `UK` | `privkey-sign` |
| 6 | EDK sealed to a principal | `env_key_grants.edkSealed` | `xk2.x25519.` | sealed box to the principal's X25519 public key | `edk-grant` |
| 7 | EHK sealed to a principal | `env_key_grants.ehkSealed` | `xk2.x25519.` | sealed box to the principal's X25519 public key | `ehk-grant` |
| 8 | Grant signature | `env_key_grants.signature` | `xk2.ed25519.` | Ed25519 by the creator's signing key | n/a (§6) |
| 9 | Secret value ciphertext | `secret_versions.ciphertext` | `xk2.gcm.` | `EDK` | `secret-value` |
| 10 | Secret note ciphertext | `secrets.encNote` | `xk2.gcm.` | `EDK` | `secret-note` |
| 11 | CLI hand-off UK wrap | **nowhere**: loopback URL only (§13.2) | `xk2.x25519.` | sealed box to the CLI's ephemeral X25519 public key | `cli-handoff` |
| 12 | Device PIN UK wrap | **one browser's `localStorage`** only (§13.3), never this server | `xk2.gcm.` | `HKDF(pinKey ‖ pepper, "xecret.v2.pin-wrap", 32)` | `pin-wrap` |
| 13 | Personal override value | `personal_overrides.ciphertext` | `xk2.gcm.` | `HKDF(ownerX25519PrivateKey, "xecret.v2.override-key", 32)`, the **owner's own** override key | `override-value` |
| 14 | Notebook key (NK) | `note_notebooks.sealed_key` (and `previous_sealed_key` during a re-key) | `xk2.x25519.` | sealed box to the owner's X25519 public key | `notebook-key` |
| 15 | Personal page key, under the NK | `note_pages.wrapped_key` | `xk2.gcm.` | `NK` | `note-page-key` |
| 16 | Shared page key, sealed to one member | `note_page_grants.sealed_key` | `xk2.x25519.` | sealed box to the member's X25519 public key | `note-page-grant` |
| 17 | Page title (`{ title, icon }` as JSON) | `note_pages.enc_title` | `xk2.gcm.` | the page key | `note-title` |
| 18 | Page body (the editor's JSON) | `note_pages.enc_body` | `xk2.gcm.` | the page key | `note-body` |
| 19 | Picture or attachment | R2 `files/<fileId>` | `xkf2` bytes (below) | the file's own key, carried in the page body | `note-file` |
| 20 | One-time link payload | R2 `shares/<shareId>` | `xkf2` bytes (below) | `HKDF(secret [‖ passcodeKey], "xecret.v2.share-link-key", 32)` | `note-share` |

Types 6 and 7 are the same construction to the same public key with different AAD and
different plaintext. They are stored in separate columns rather than as one sealed pair
because the EHK is re-sealed unchanged across an EDK rotation while the EDK is replaced.

**Plaintexts.** Types 1–3 encrypt the 32-byte UK. Types 4–5 encrypt the 32-byte private key
(the X25519 scalar, and the Ed25519 32-byte seed respectively, not the 64-byte expanded
form). Type 6 encrypts the 32-byte EDK, type 7 the 32-byte EHK. Types 9–10 encrypt the
NFC-normalised UTF-8 bytes of the value or note. Type 11 encrypts the 32-byte UK, like types
1–3, but asymmetrically and to a key that exists for one login and is then discarded. Type 12
encrypts the 32-byte UK as well, and is the only blob in this table that is never transmitted to
or stored by the server at all. Type 13 encrypts the NFC-normalised UTF-8 bytes of a value, like
type 9, and is subject to the same UTF-8 rule below.

**Type 13 is made by the person it belongs to, for them, and for nobody else** (P19 §2). A
personal override replaces one value on one person's machine, and it is deliberately *not* under
the environment's EDK: every reader of the environment holds the EDK, and an override must not be
readable by another member, as a property of the ciphertext and not only of the route that refuses
to serve it. It is AES-256-GCM under the owner's **override key**, HKDF-SHA256 of their own X25519
private scalar with info `xecret.v2.override-key` (§3.3) and an empty salt.

The key is symmetric on purpose. The first draft of this type was a §5 sealed box to the owner's
public key, which hides the value and proves nothing about who made it: the public key is
published, so the server could have sealed a box the owner's own CLI would open and inject into a
process (`NODE_OPTIONS`, a different `DATABASE_URL`). A key only the owner can derive makes GCM's
tag a proof of authorship as well as integrity, and the only party that ever needs to *write* an
override is the one that reads it. A client MUST derive the key from its own private key and MUST
NOT open an override under any other construction.

An EDK rotation never touches a type 13 blob. A vault reset does: the account gets a new keypair,
and every override made under the old one stops opening. A client MUST report such an override as
one it cannot open and MUST NOT fall back silently to the shared value, because the person set the
override precisely so as not to get that value. The server bounds the blob as
`MAX_OVERRIDE_BLOB_LENGTH = MAX_SECRET_BLOB_LENGTH` (below): the same construction over the same
plaintext bound.

**Types 14–20 are Secret Notes.** A person's notebook key (14) is a random 32-byte key sealed
to their own public key, so a vault reset can be followed by a reseal from whoever still holds
it; each personal page has a random page key wrapped under it (15), and each shared page a page
key sealed to every member it is shared with (16). A page's title and body (17–18) are
NFC-normalised UTF-8 JSON under the page key, bounded at `MAX_NOTE_TITLE_BYTES` (2 KiB) and
`MAX_NOTE_BODY_BYTES` (640 KiB) of plaintext, which `crypto/client/notes.ts` exports with the
blob bounds derived from them exactly as `MAX_SECRET_BLOB_LENGTH` is. A page's earlier versions
are the stored title and body ciphertext copied as they were, so they need no type of their own:
they open under the page key of their `keyVersion`, and a re-key deletes them. Each version
records the file ids its body named (`note_versions.file_ids`), and a file a retained version
still names is kept, so restoring a version never brings back a broken picture. A save names the
`keyVersion` its blobs are under, and the server refuses one that is not the page's current
generation: a body under a retired key is one nobody can open.

A **folder** is a page row of kind `folder`, with a page key of its own wrapped or sealed exactly
as a page's is. Its name and colour are its title (type 17, the JSON gaining a `color` field), so
the server knows a folder exists and what is inside it, never what it is called; its body is an
empty document. Pages and folders go only inside folders, at most `MAX_NOTE_FOLDER_DEPTH` (5)
levels deep, which the server enforces on every create and move.

Types 19 and 20 are the only artifacts in this specification stored as **bytes rather than an
`xk2.` string**, because they are measured in megabytes against a paid quota and base64url would
add a third. Their container is the four ASCII bytes `xkf2` (`78 6b 66 32`) followed by the
`gcm` payload exactly, `iv(12) ‖ ciphertext‖tag`; a parser MUST refuse anything without the
magic or shorter than 32 bytes. A file's key is a fresh random 32 bytes per file, carried with
the file's id in the page body that shows it, so re-keying a page never touches its pictures.
A one-time link's key is derived from a 32-byte secret that travels only in the link's URL
fragment, followed, when the link has a passcode, by the passcode's 32-byte Argon2id output at
`DEVICE_PIN_KDF_PARAMS` under a 16-byte salt stored with the link. Two verifiers come from the
sibling branch `xecret.v2.share-link-verifier`, and the server stores only the SHA-256 of each
(§3.3):

- the **link verifier**, `HKDF(secret, "xecret.v2.share-link-verifier")`, from the fragment's
  secret alone. It proves the opener holds the whole link. A wrong one is refused and **not
  counted**: somebody holding a link's id without its fragment can neither open it nor use it up.
- the **passcode verifier**, `HKDF(secret ‖ passcodeKey, "xecret.v2.share-link-verifier")`, for a
  link with a passcode. Only somebody who already presented the right link verifier can be wrong
  about it, so the server counts its failures, and the fifth deletes the payload.

The two are distinct values of one branch because their inputs differ in length and content;
neither says anything about the payload key, whose info string is different.

**A recoverable notebook** additionally has its NK escrowed under the Root KEK — v1, not v2:
`AES-256-GCM(rootKey, NK)` with AAD `xecret.aad.v1.user-escrow|notebook-key|<userId>|<keyVersion>`
in `note_notebooks.escrow_*` — and **a recoverable organisation** escrows each shared page key as
an org value (`orgValueAad`, purpose `note-page-key`, resource the page id). These are the only
v2 keys this server can open, and only because the person or the organisation chose it; a
private notebook has neither, and switching to private deletes the escrow in the statement that
starts re-keying every page under a fresh NK.

**A plaintext that authenticates and is not valid UTF-8 is a format error.** Types 9–10 are
defined as UTF-8, so a decryptor MUST validate the recovered bytes and MUST NOT substitute
U+FFFD for what it cannot decode. The failure is classed with the format errors of §5.2 rather
than the decryption ones, and the distinction is the same one drawn there: the tag verified, so
the key *was* right and the bytes are exactly what the writer sealed. Reporting it as a
decryption failure would send a user to re-enter a passphrase that has nothing wrong with it.
Returning replacement characters is worse than either, because the next save writes the
mojibake back over a value that was still recoverable. TypeScript: `BlobFormatError`, via a
`TextDecoder` constructed with `{ fatal: true }`. Go: `ErrFormat`, via `utf8.Valid`.

**Size limit.** `MAX_SECRET_VALUE_BYTES` (64 KiB, `crypto/secrets.ts`) applies to the
*plaintext* on the client and to the *ciphertext* on the server, which can no longer see the
plaintext. The server therefore enforces a slightly larger ciphertext bound; a client MUST
still refuse an oversized plaintext before encrypting it.

That larger bound is derived, not chosen, so the two limits cannot drift apart. The longest
conforming blob is the prefix plus the base64url of an IV, the maximum plaintext, and the tag:

```
MAX_SECRET_BLOB_LENGTH = len("xk2.gcm.") + ceil((12 + MAX_SECRET_VALUE_BYTES + 16) / 3) * 4
                       = 8 + 87_420 = 87_428 characters
```

Exported as `MAX_SECRET_BLOB_LENGTH` from `crypto/client`. A server validating a request body
compares against this; a client refuses the oversized plaintext long before it gets there.

---

## 3. Key derivation

### 3.1 Argon2id: passphrase to Stretched Key

```
SK = Argon2id(
        password = utf8(NFC(passphrase)),
        salt     = kdfSalt,          // 16 bytes, random per user, stored plaintext
        m        = kdfParams.m,      // KiB
        t        = kdfParams.t,
        p        = kdfParams.p,
        version  = 0x13,
        dkLen    = 32,
        secret   = <empty>,          // no pepper
        ad       = <empty>)
```

`SK` is 32 bytes and never leaves the client. It is not itself a key: it is HKDF input
keying material for exactly two branches (§3.3), and it MUST NOT be used to encrypt anything
directly.

**Current parameters.** `m = 65536` (64 MiB), `t = 3`, `p = 1`, `dkLen = 32`, 16-byte salt.

**Stored form.** `user_keys.kdfSalt` holds the 16 raw salt bytes. `user_keys.kdfParams` holds
a JSON object with exactly these keys and no others:

```json
{ "alg": "argon2id", "v": 19, "m": 65536, "t": 3, "p": 1, "len": 32 }
```

| Field | Type | Meaning |
|---|---|---|
| `alg` | string | MUST be `"argon2id"`. Argon2i and Argon2d are not accepted. |
| `v` | integer | Argon2 version. MUST be `19` (0x13). |
| `m` | integer | Memory cost in **KiB**, matching the RFC 9106 reference convention. |
| `t` | integer | Time cost (passes). |
| `p` | integer | Parallelism (lanes). |
| `len` | integer | Output length in bytes. |

**Parameter validation is mandatory and is a client-side security control.** These parameters
arrive from the server, and a client that runs a KDF with unvalidated server-supplied cost
parameters can be made to allocate arbitrary memory by a hostile or compromised server. Before
invoking Argon2id, a client MUST reject anything outside:

| Field | Accepted range |
|---|---|
| `alg` | exactly `"argon2id"` |
| `v` | exactly `19` |
| `m` | `19456` … `1048576` (19 MiB … 1 GiB) |
| `t` | `1` … `10` |
| `p` | exactly `1` |
| `len` | exactly `32` |

The lower bound on `m` is the OWASP 2025 floor; a record below it is either corrupt or
hostile, and in both cases refusing is correct.

**Upgrade path.** A stored `kdfParams` that differs from the current defaults in **any**
field marks the record as needing an upgrade. On the next successful unlock the client
re-derives `SK` at the current parameters with a fresh salt and re-wraps the UK. `!==`, not
`<`, deliberately, by the same reasoning the retired `pinNeedsRehash` had: an upgrade must
also be able to *lower* a cost, if a parameter was ever set to a value some platform cannot
reach.

### 3.2 HKDF calling convention

All derivations use HKDF-SHA256 with an **empty salt** unless stated otherwise, because every
input keying material in this specification is already a uniformly-random 32-byte value or a
KDF output (none is a password or otherwise low-entropy). The one exception is the sealed box
(§5), which puts the two public keys in the salt.

Output length `L` is 32 bytes throughout.

### 3.3 The complete info-string table

This table is exhaustive. **An implementation MUST NOT introduce an info string that does not
appear here**, and every string is written exactly as shown, ASCII, no trailing whitespace.

| Info string | IKM | Salt | L | Produces |
|---|---|---|---|---|
| `xecret.v2.uk-wrap` | `SK` (32B, §3.1) | empty | 32 | AES-256-GCM key wrapping the UK in the **passphrase** wrap (blob type 1) |
| `xecret.v2.unlock-verifier` | `SK` (32B, §3.1) | empty | 32 | `unlockVerifier`, sent to the server at setup and at every unlock (§8) |
| `xecret.v2.uk-unlock-verifier` | `UK` (32B) | empty | 32 | `ukUnlockVerifier`, sent to the server by an unlock that opened the UK without a passphrase (§8.2) |
| `xecret.v2.recovery-wrap` | `codeBytes` (16B, §7) | empty | 32 | `RCK`, the AES-256-GCM key wrapping the UK in one **recovery** wrap (blob type 2) |
| `xecret.v2.prf-wrap` | WebAuthn PRF output (32B) | empty | 32 | `PK`, the AES-256-GCM key wrapping the UK in the **passkey** wrap (blob type 3) |
| `xecret.v2.pin-verifier` | `pinKey` (32B, §13.3) | empty | 32 | `pinVerifier`, sent to the server at PIN enrolment and at every PIN attempt (§13.3) |
| `xecret.v2.pin-wrap` | `pinKey ‖ pepper` (64B, §13.3) | empty | 32 | The AES-256-GCM key wrapping the UK in a **device PIN** wrap (blob type 12) |
| `xecret.v2.value-hmac` | `EHK` (32B) | empty | 32 | HMAC-SHA256 key for `valueHmac` (§9) |
| `xecret.v2.invite-key` | invite fragment seed (16B, §10) | empty | 32 | The invite keypair's X25519 private scalar |
| `xecret.v2.override-key` | the member's own X25519 private scalar (32B) | empty | 32 | The AES-256-GCM key of that member's **personal overrides** (blob type 13) |
| `xecret.v2.share-link-key` | a link's 32-byte fragment secret, then the passcode's 32-byte Argon2id output when it has one (32B or 64B) | empty | 32 | The AES-256-GCM key of a one-time link's payload (blob type 20) |
| `xecret.v2.share-link-verifier` | the link's 32-byte fragment secret alone (the link verifier); and, for a link with a passcode, the same input as `share-link-key` (the passcode verifier) | empty | 32 | The two verifiers a recipient presents to open a link (§2.2); the server stores the SHA-256 of each, and counts failures of the passcode verifier only |
| *(the blob's full AAD string)* | X25519 shared secret (32B) | `ephemeralPub ‖ recipientPub` (64B) | 32 | AES-256-GCM key for one sealed box (§5) |

Two branches from `SK` (the wrap key and the verifier) is the reason `SK` is HKDF input
rather than a key. The verifier is handed to the server; if it were the wrap key, or derived
from it by anything invertible, a server holding verifiers would hold wrap keys. It is a
sibling branch, and HKDF's guarantee is that one branch reveals nothing about another.

The UK has two uses: it is an AES-256-GCM key for blob types 4 and 5, with distinct AAD for
each, and it is the IKM for exactly one HKDF branch, `xecret.v2.uk-unlock-verifier`. That
branch exists because **an unlock does not always involve a passphrase.** A passkey unlock
opens blob type 3, and blob type 3 holds the UK; there is no derivation from the UK back to
`SK`, by construction, because that one-way relationship is what makes a passphrase change a
single re-wrap. So a client that has genuinely opened the vault with a passkey holds no value
the `xecret.v2.unlock-verifier` branch could produce, and without a second branch it could
decrypt everything and still not be able to tell the server it had unlocked.

**Deriving an unlock proof from the UK gives away nothing**, and this is the point worth being
precise about rather than taking on trust. The server's own gate is not what protects a secret
under this model; the wraps are. Anyone who can produce `HKDF(UK, "", "xecret.v2.uk-unlock-verifier", 32)`
already holds the UK, and therefore already holds every private key and every environment key
the account can reach. The proof is strictly weaker than the capability it attests to, so a
server storing its digest learns nothing it could use, and a client presenting it claims
nothing it cannot already do.

The branch is kept **separate from the `SK` one** rather than reusing
`xecret.v2.unlock-verifier` with different IKM, for the reason the registry exists at all: two
derivations that produce interchangeable 32-byte blobs are two things a server cannot tell
apart. Distinct info strings mean the two verifiers hash to distinct stored columns
(`unlock_verifier_hash` and `uk_unlock_verifier_hash`), so a value captured from one path can
never be replayed down the other, and an implementation that confuses them fails closed at the
comparison rather than silently accepting the wrong proof.

`xecret.v2.pin-wrap` is the only branch in this table whose input keying material is a
**concatenation**, and the only one whose two halves are held by different parties. It needs no
length prefix because both operands are fixed at 32 bytes: `pinKey` is an Argon2id output of
`len = 32` and `pepper` is 32 random bytes, so no other split of the 64-byte input is reachable.
Its sibling `xecret.v2.pin-verifier` takes `pinKey` alone, and the separation carries the same
weight it does for `SK`: the verifier is handed to the server, which also holds the pepper, so a
verifier from which the wrap key could be derived would hand that server both halves at once.

The UK is otherwise never HKDF input. Any further use would need a new registered branch and a
change to this table.

---

## 4. Additional Authenticated Data

### 4.1 Format

```
xecret.aad.v2.<purpose>|<component>|<component>|…
```

The AAD is the **UTF-8 bytes of that string**, with no terminator. It is passed as
`additionalData` to AES-256-GCM, which authenticates it without encrypting it, so a ciphertext
moved to a different row fails to decrypt rather than silently succeeding. This is the v1
mechanism from `crypto/aad.ts`, with v2 purposes and the same rationale. See that file's
header for the concrete attack it defeats.

**The delimiter invariant is load-bearing.** Every interpolated component MUST match
`^[0-9a-zA-Z_-]+$`. `|` cannot appear inside a component, so the encoding is unambiguous and
needs no length prefixes. An implementation MUST assert this on every component before
constructing the AAD, and MUST throw without including the offending value in the message:
these paths handle secret identifiers and error messages reach logs. UUIDs satisfy it
(`[0-9a-f-]`), as do lowercase-hex hashes, base64url strings, and the fixed enum words below.

**Enumerated component values**, all lowercase ASCII:

- `recipientKind` ∈ { `member`, `token`, `invite` }, corresponding to
  `env_key_grants.memberUserId`, `.serviceTokenId`, `.invitationId`.
- `wrapKind` ∈ { `passphrase`, `recovery`, `prf` } (`user_key_wraps.kind`).

Integers (`version`, `edkVersion`) are rendered as base-10 ASCII with no sign, no padding, and
no separators, and MUST be non-negative.

### 4.2 The complete purpose table

| Purpose | AAD string | Used by blob type |
|---|---|---|
| `secret-value` | `xecret.aad.v2.secret-value\|<orgId>\|<environmentId>\|<secretId>\|<version>` | 9 |
| `secret-note` | `xecret.aad.v2.secret-note\|<orgId>\|<environmentId>\|<secretId>` | 10 |
| `edk-grant` | `xecret.aad.v2.edk-grant\|<environmentId>\|<edkVersion>\|<recipientKind>\|<recipientId>` | 6 |
| `ehk-grant` | `xecret.aad.v2.ehk-grant\|<environmentId>\|<recipientKind>\|<recipientId>` | 7 |
| `uk-wrap` (passphrase) | `xecret.aad.v2.uk-wrap\|<userId>\|passphrase` | 1 |
| `uk-wrap` (recovery) | `xecret.aad.v2.uk-wrap\|<userId>\|recovery\|<lookupHashHex>` | 2 |
| `uk-wrap` (prf) | `xecret.aad.v2.uk-wrap\|<userId>\|prf\|<credentialIdB64Url>` | 3 |
| `privkey-enc` | `xecret.aad.v2.privkey-enc\|<userId>` | 4 |
| `privkey-sign` | `xecret.aad.v2.privkey-sign\|<userId>` | 5 |
| `cli-handoff` | `xecret.aad.v2.cli-handoff\|<codeChallengeB64Url>\|<handoffPublicKeyB64Url>` | 11 |
| `pin-wrap` | `xecret.aad.v2.pin-wrap\|<userId>\|<deviceId>` | 12 |
| `override-value` | `xecret.aad.v2.override-value\|<orgId>\|<environmentId>\|<userId>\|<name>` | 13 |
| `notebook-key` | `xecret.aad.v2.notebook-key\|<userId>\|<keyVersion>` | 14 |
| `note-page-key` | `xecret.aad.v2.note-page-key\|<pageId>\|<keyVersion>\|<notebookKeyVersion>` | 15 |
| `note-page-grant` | `xecret.aad.v2.note-page-grant\|<pageId>\|<keyVersion>\|<userId>` | 16 |
| `note-title` | `xecret.aad.v2.note-title\|<pageId>\|<keyVersion>` | 17 |
| `note-body` | `xecret.aad.v2.note-body\|<pageId>\|<keyVersion>` | 18 |
| `note-file` | `xecret.aad.v2.note-file\|<fileId>` | 19 |
| `note-share` | `xecret.aad.v2.note-share\|<shareId>` | 20 |

Notes on the less obvious choices:

- **`secret-note` carries no version.** Notes live on the `secrets` row, not on the
  append-only `secret_versions` row. Binding a version that does not exist would be a
  fabricated component that the two implementations would eventually disagree about.
- **`ehk-grant` carries no version.** The EHK is not versioned; it is created once per
  environment and never rotated by default (ADR 0009, trade-off 4). If an org ever elects to
  rotate it, that is a delete-and-recreate ceremony, not a version bump.
- **`edk-grant` carries `edkVersion`.** Rotation produces a new `env_data_keys` row with an
  incremented version, and a grant for version 3 must not open as a grant for version 4.
- **Recovery wraps are bound to their own code** via `lookupHashHex` (lowercase hex, §7). All
  five recovery wraps hold the same UK, so without this a row swap would go undetected; with
  it, a swapped row fails loudly. `credentialIdB64Url` plays the same role for passkey wraps.
- **`pin-wrap` is not a `wrapKind` of `uk-wrap`.** That purpose names rows of `user_key_wraps`,
  and a device PIN wrap is never stored on the server at all; giving it a kind there would put a
  fourth value into a column CHECK for a ciphertext that column will never hold. Its `deviceId`
  is what stops a wrap being copied between two enrolments of the *same* account, where the PIN
  may well be identical. `userId` alone would not catch that.
- **The `orgId` in `secret-value` and `secret-note`** is redundant given `environmentId`, and
  is included anyway to match `xecret.aad.v1.secret` exactly. The v1 AAD binds the org, and
  dropping it in v2 would make the migration's before/after comparison harder to reason about
  for no gain.
- **`override-value` binds the row's whole unique key** (organisation, environment, owner and
  name) and no version, because an override is replaced in place rather than versioned. `name`
  is a secret name (`[A-Za-z_][A-Za-z0-9_]*`), which the component pattern admits. It is the
  first purpose whose last component is not an identifier minted by this system, and that is
  deliberate: the name is what the override *means*, so a box moved to another name must fail.
- **Secret Notes bind generations, not revisions.** `keyVersion` (the page key's) and
  `notebookKeyVersion` move on a re-key, so a box from one generation never opens as another;
  a page body is replaced in place, like an override, so a server could serve an earlier body
  again, the residual risk the threat model states. A file is bound to its id alone: its key
  is its own and is never reused.


### 4.3 The client-write contract

An AAD component chosen by a client is a promise about bytes that already exist. Two of them
(`secretId` and `version` on `secret-value`) name a database row the client has not written
yet, and the server decides where that row actually lands. When the two disagree, AES-GCM does
its job perfectly and the outcome is still total loss: the row commits, the response is `200`,
and the ciphertext authenticates against an AAD nobody will ever reconstruct.

That failure has no repair. On a `server`-mode environment an operator holds the key and can
re-encrypt from a backup. Here nobody does: the plaintext existed only inside a client that
has moved on, so the loss is permanent at the instant of the write, and silent.

It is also easy to reach without an attacker. Two clients writing one secret; one client whose
listing is a page old; one screen holding a snapshot across its own earlier write.

Therefore:

> **Every client-encrypted write MUST state the AAD components it sealed against, and the server
> MUST refuse the write when its own derivation of them differs.**

| Write | States | Server derives it from |
|---|---|---|
| create | the `secretId` it minted; target version is 1 by definition | n/a |
| update | `expectedVersion` | `MAX(version) + 1` of the stored secret |
| restore | `expectedVersion`, distinct from the `version` being restored *from* | the same |
| import (per entry) | the entry's `id` **and** its `expectedVersion` | the row the entry's name resolves to |

The refusal is a `409`, not a validation error: the body was well formed and was correct when it
was built. The remedy is to re-read and encrypt again, which is a retry rather than a fix.

Three rules make it exact:

- **The server never substitutes.** An import entry that planned a create for a name that turns
  out to exist is refused, not stored under the row's own id. Substituting produces exactly the
  undecryptable row this section exists to prevent, and does it while reporting a successful
  import.
- **A no-op is exempt.** When the write's `valueHmac` (§9) equals the stored one, no ciphertext
  is stored, so nothing can be bound wrongly. Refusing there would turn a harmless
  re-submission into an error.
- **The plan is built against the whole listing.** A client that pages through names MUST read
  every page before planning an import. The `409` is a backstop against a race; a plan built
  against the first page is not a race, it is a guaranteed collision for every name past the
  page boundary.

---

## 5. Sealed box

The construction used to seal the EDK and the EHK to a member, a service token, or an
invitation. It is anonymous: the recipient learns nothing about who sealed it from the box
itself, which is what the grant signature (§6) is for.

### 5.1 Seal

```
seal(recipientPub, plaintext, aad):
    require len(recipientPub) == 32

    (ephPriv, ephPub) = X25519.generateKeyPair()
    shared            = X25519(ephPriv, recipientPub)          // 32 bytes
    require shared is not all-zero                             // §5.3

    key = HKDF(ikm  = shared,
               salt = ephPub ‖ recipientPub,                   // 64 bytes
               info = aad,                                     // the §4 AAD, UTF-8
               L    = 32)

    iv = random(12)
    ct = AES-256-GCM.encrypt(key, iv, plaintext, aad)          // tag appended

    zeroize(ephPriv); zeroize(shared); zeroize(key)
    return "xk2.x25519." + b64url(ephPub ‖ iv ‖ ct)
```

### 5.2 Open

```
open(recipientPriv, blob, aad):
    (version, tag, payload) = parse(blob)
    require version == "xk2" and tag == "x25519"
    require len(payload) >= 60

    ephPub = payload[0:32]
    iv     = payload[32:44]
    ct     = payload[44:]

    recipientPub = X25519.publicKeyOf(recipientPriv)
    shared       = X25519(recipientPriv, ephPub)
    require shared is not all-zero

    key = HKDF(shared, ephPub ‖ recipientPub, aad, 32)
    return AES-256-GCM.decrypt(key, iv, ct, aad)               // uniform failure
```

Every failure that **depends on key material** (wrong recipient, wrong AAD, flipped bit,
forged tag, an ephemeral key yielding an all-zero shared secret) MUST surface as one
indistinguishable error carrying no detail, exactly as `DecryptionError` does in
`crypto/types.ts`. Distinguishing them tells an attacker probing the API which part of their
guess was wrong.

Failures of **format** are the one exception, and they are a separate class: a string that is
not a well-formed `xk2.x25519` blob (unknown version, unknown algorithm tag, payload below
the minimum, invalid base64url) is rejected by the parser of §2 before any key is touched,
loudly and with a distinct error type. Nothing is learned from that rejection: it is a fact
about a string the attacker already holds, derivable by reading §2. Collapsing it into the
uniform decryption error would trade a real diagnostic (the one that tells an operator a
column holds the wrong kind of value) for no security at all, and would sit badly with §2's
requirement that a parser reject what it does not recognise *loudly*. The vector schema records
the distinction as `expected.errorClass`, `format` or `decryption`.

### 5.3 Rationale, and two requirements that are easy to skip

**The public keys go in the HKDF salt.** A plain `HKDF(shared, "", info, 32)` would derive the
same key for any pair producing the same shared secret, and would leave the transmitted
`ephPub` outside the KDF's view. Binding `ephPub ‖ recipientPub` into the salt makes the
derived key specific to the exact ephemeral/recipient pair, the same property libsodium's
`crypto_box_seal` gets by hashing both keys into its nonce, and the same one HPKE gets through
its KEM context. The order is fixed as **ephemeral first, recipient second**; reversing it
produces a different, non-interoperable key.

**The AAD is used twice, deliberately**: as the HKDF `info` and as the GCM `additionalData`.
The first binds the *key* to the context, so a relocated blob derives the wrong key. The
second binds the *ciphertext*, so a relocated blob also fails authentication. Either alone
would be sufficient; both cost nothing and mean an implementation that drops one still fails
closed.

**All-zero shared secrets MUST be rejected.** X25519 returns all zeros for low-order input
points, and continuing past that would derive a key an attacker chose. Go's `crypto/ecdh`
returns an error for this case; `@noble/curves` throws. An implementation MUST NOT catch and
ignore it.

**Ephemeral keys are single-use.** A fresh keypair per `seal` call, never cached, never reused
across recipients or across the EDK and EHK of the same grant. Two boxes sealed under one
ephemeral key to one recipient would derive one AES key, and the IVs alone would then be
carrying the whole separation.

---

## 6. Grant signatures

Every `env_key_grants` row is signed by its creator at creation. Verification is deferred
(ADR 0009, trade-off 3); **creation is not**. A row written by the new code path without a
signature is a defect.

### 6.1 Canonical signing payload

Ed25519 signs a message, so the message must be a canonical byte string that two
implementations cannot disagree about. Every field is length-prefixed, including the
fixed-width ones:

```
lp(x) := u32be(len(x)) ‖ x
```

```
signingPayload :=
      lp(utf8("xecret.v2.grant-sig"))     // 19 bytes, domain separation tag
    ‖ lp(utf8(environmentId))             // 36 bytes, canonical lowercase UUID text
    ‖ lp(u32be(edkVersion))               // 4 bytes
    ‖ lp(utf8(recipientKind))             // "member" | "token" | "invite"
    ‖ lp(utf8(recipientId))               // 36 bytes, canonical lowercase UUID text
    ‖ lp(recipientPublicKey)              // 32 raw bytes, the X25519 u-coordinate
    ‖ lp(utf8(edkSealedBlob))             // the full "xk2.x25519.…" ASCII string
    ‖ lp(utf8(ehkSealedBlob))             // the full "xk2.x25519.…" ASCII string

signature := Ed25519.sign(signerPrivateSeed, signingPayload)     // 64 bytes
stored    := "xk2.ed25519." + b64url(signature)
```

Verification recomputes `signingPayload` from the row's own columns and checks the signature
against `user_keys.signPublicKey` for `env_key_grants.signedByUserId`.

**`recipientPublicKey` is stored on the row**, in `env_key_grants.recipient_public_key`, exactly
as the client stated it. It is the only field of the payload that is not otherwise a column, and
recording it is what makes "from the row's own columns" true rather than aspirational. The
alternative, reading the key from the principal's own table at verification time, fails twice
over. It is *wrong*: `user_keys.enc_public_key` is replaced by a vault reset and an invitation's
key is deleted at acceptance, so honest grants written before either event would recompute to a
different payload and verify as forged. And it is *backwards*: the reason this field is in the
payload at all is that a server must not be able to move a grant between two principals, and a
verifier that takes the key from a table the server writes has handed that back.

A verifier MAY additionally compare the recorded key against the principal's current one. That
is a separate question with a separate answer ("this grant was sealed to a key this account no
longer has" is not "this grant's signature does not verify"), and the two MUST NOT be collapsed
into one result.

### 6.2 Why it is shaped this way

**Uniform `u32be` length prefixes, even on fixed-width fields.** The alternative, prefixing
only the variable-length fields, requires every implementation to agree on which fields are
fixed, and that agreement is exactly the sort of thing that holds until someone changes a UUID
representation. Four redundant bytes per field removes the question. The payload is
unambiguously parseable, which also means it is unambiguously *constructible*, which is the
property that matters.

**UUIDs as canonical text, not 16 raw bytes.** Go's `uuid.UUID` is `[16]byte` and TypeScript's
is a string; converting one to the other introduces a byte-order convention that RFC 9562
specifies but that implementations get wrong often enough to be a known class of bug. The
36-character text form has no such convention. It also matches `crypto/aad.ts`, so there is
one representation of a UUID in xecret's cryptographic inputs rather than two.

**Signing the full blob strings, prefix included.** Not the decoded payload bytes. This covers
the `xk2.x25519.` version prefix, so a downgrade to a future weaker algorithm cannot reuse a
signature; and it means a verifier does not have to re-encode anything, which is one fewer
place for the two implementations to differ.

**Both sealed blobs, not one.** ADR 0009's source design named "the sealed blob" singular, but
the row carries two: `edkSealed` and `ehkSealed`. Signing only the EDK would leave the EHK
unauthenticated in a row that claims to be authenticated, which is worse than not signing at
all.

**`recipientKind` and `recipientId`, beyond the recipient's public key.** The public key alone
does not pin *which principal row* the grant belongs to. Including the kind and the id means a
server cannot relabel a service-token grant as a member grant, or move a valid grant between
two principals that share a public key, without invalidating the signature. This is a
deliberate strengthening of the field list.

**A domain-separation tag.** The same Ed25519 key will eventually sign other things. Without a
tag naming this structure, a signature produced for one purpose could be presented as a
signature for another whose canonical encoding happened to collide.

---

## 7. Recovery codes

Five codes are generated at vault setup. Each independently wraps the UK, each is single-use,
and using any one invalidates the whole set (a fresh set of five is issued immediately).

### 7.1 Alphabet

**Crockford base32**, 32 symbols, excluding `I`, `L`, `O`, and `U`:

```
0123456789ABCDEFGHJKMNPQRSTVWXYZ
```

Symbol value is the zero-based index into that string.

**Decoding is forgiving in exactly the ways Crockford specifies, and no others.** A parser
MUST, in this order: strip all hyphens and Unicode whitespace; upper-case; then map `I` → `1`,
`L` → `1`, `O` → `0`. Any remaining character outside the alphabet (including `U`, which is
excluded precisely because it is confusable and is never valid in any position) is a parse
error.

**"Unicode whitespace" means Unicode's `White_Space` property plus U+FEFF.** Naming the set
matters because no platform's built-in whitespace class *is* it, and the two this specification
is implemented on miss opposite halves: JavaScript's `\s` matches U+FEFF (ZERO WIDTH NO-BREAK
SPACE) but not U+0085 (NEXT LINE), while Go's `unicode.IsSpace` matches U+0085 but not U+FEFF.
An implementation MUST therefore extend its primitive rather than rely on it. In full, the
characters a parser MUST strip alongside `-` are:

```
U+0009–U+000D, U+0020, U+0085, U+00A0, U+1680, U+2000–U+200A,
U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF
```

A code is printed by one implementation and typed into whichever the user reaches for on the
day they need it, so a character one side strips and the other keeps is a code that looks right
on the printed sheet and is refused by the client in front of them, with nothing on screen to
explain why. U+2007 (FIGURE SPACE) is the one this rule most plausibly meets (a typesetter
puts it between digit groups), and it is invisible to whoever copies the code off the page.

`U` is rejected rather than aliased. Crockford reserves it as part of the mod-37 check-symbol
set, which this specification does not use (§7.4), so it has no meaning here at all.

### 7.2 Generation and layout

```
generateRecoveryCode():
    b    = random(16)
    b[0] = b[0] & 0x1F                      // clear the top 3 bits → 125 significant bits
    n    = big-endian integer of b          // 0 ≤ n < 2^125
    data = Crockford-base32(n) as exactly 25 characters, left-padded with '0'
    check= luhnMod32(data)                  // §7.3, one character
    return data ‖ check
```

`codeBytes` is `b`: the full 16 bytes, top three bits zero. That is the canonical byte form
of a code, and it is what §3.3 and §7.5 take as input.

**125 bits, not 128.** Twenty-five base32 characters carry exactly 125 bits, and 25 characters
is what the five-group display holds. Rather than pad to 26 characters and introduce two
meaningless bits that two implementations could encode differently, the code is defined as a
125-bit value. 125 bits is not a meaningful reduction from 128 for any adversary that exists:
both are far past any brute-force horizon. Most of the time the code's exposure is a
rate-limited, audited server lookup; the vault escape archive (§14) also puts every unused
recovery wrap in a file anyone holding it can attack offline, and 125 bits keeps that out of
reach too.

**Canonical display form**, and the only form the UI, the Emergency Kit `.txt`, and the print
sheet may render:

```
XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-C
```

Five groups of five data characters, then a single-character group holding the check
character. Thirty-one characters including hyphens. The check character is given its own group
on purpose: it is not part of the secret, and a user comparing two codes should be able to see
where the entropy stops.

Input is normalised per §7.1 before anything else looks at it, so a user may type it in lower
case, without hyphens, or grouped differently, and it will be accepted.

### 7.3 The check character: Luhn mod 32

The check character detects transcription errors so a mistyped code produces *"that code has a
typo"* rather than *"invalid recovery code"*. It is a **usability control, not a security
control**: a code that passes the check is still verified by the server's lookup hash and
then by GCM authentication, and the check character adds nothing to either.

Let `v(c)` be the symbol value of character `c` (0–31), and `s(k)` the symbol for value `k`.

**Computing the check character** over the 25 data characters `d[0..24]`:

```
factor = 2
sum    = 0
for i = 24 down to 0:
    addend = factor * v(d[i])
    factor = (factor == 2) ? 1 : 2
    addend = (addend / 32) + (addend mod 32)      // integer division
    sum    = sum + addend
check  = (32 - (sum mod 32)) mod 32
return s(check)
```

**Validating a full 26-character code** `f[0..25]` (data plus check):

```
factor = 1
sum    = 0
for i = 25 down to 0:
    addend = factor * v(f[i])
    factor = (factor == 2) ? 1 : 2
    addend = (addend / 32) + (addend mod 32)
    sum    = sum + addend
valid  = (sum mod 32) == 0
```

This is the standard Luhn mod N algorithm at N = 32. It detects every single-character
substitution and the large majority of adjacent transpositions.

### 7.4 Why Luhn mod 32 and not Crockford's own mod-37

Crockford base32 specifies a check *symbol* computed mod 37, using five additional symbols
(`*`, `~`, `$`, `=`, and `U`) beyond the 32 data symbols. Mod 37 is arithmetically the
stronger choice: 37 is prime, so it catches all transpositions rather than most.

It is rejected here because of what it drags in. The alphabet was chosen so a human can
transcribe a code from a printed sheet without ambiguity, and four of those five extra symbols
are punctuation that is awkward to type on a phone keyboard, easy to lose to a copy-paste that
trims trailing characters, and prone to mangling by the chat and email clients an Emergency
Kit passes through. The fifth is `U`, which the data alphabet excludes for being confusable
with `V`. A single alphabet, typed on a single keyboard, with a single normalisation rule
covering every character including the check, is worth more than the transposition cases mod
37 additionally catches, especially for a control whose job is a better error message.

### 7.5 Server-side storage

For each code the server stores:

| Column | Value |
|---|---|
| `lookupHash` | `SHA-256(utf8("xecret.v2.recovery-lookup") ‖ codeBytes)`, 32 bytes |
| `wrap` | blob type 2 (§2.2) |
| `usedAt` | null until redeemed |

**A fast hash is correct here**, for the same reason `auth/tokens.ts` gives for storing token
hashes as plain SHA-256: the input is a 125-bit uniformly random value with no structure to
attack, so there is nothing a slow KDF would buy, and the lookup stays a single indexed query.
The domain-separation prefix ensures this digest can never collide with another SHA-256 use
over the same bytes.

Lookups MUST be rate-limited and audited. Use the `nextUnlockFailure` backoff from
`auth/vault.ts` (five free attempts, then exponential 60 s → 60 min) against a counter kept
**separate** from the passphrase one, so a mistyped code cannot spend the budget protecting the
passphrase. Emit
`vault.recovery_used` on success.

### 7.6 RCK derivation

```
RCK = HKDF(ikm = codeBytes, salt = "", info = "xecret.v2.recovery-wrap", L = 32)
```

`RCK` is the AES-256-GCM key for that code's UK wrap (blob type 2). Argon2 is deliberately not
used: the input is 125 bits of uniform randomness, not a passphrase, and a memory-hard KDF
over it would cost the user a second and an attacker nothing.

---

## 8. The unlock verifiers

### 8.1 The passphrase verifier

```
unlockVerifier = HKDF(ikm = SK, salt = "", info = "xecret.v2.unlock-verifier", L = 32)
```

The client sends `unlockVerifier` at vault setup and on every unlock that derived `SK`. The
server stores `SHA-256(unlockVerifier)` and compares in constant time (`timingSafeEqual`).

### 8.2 The User Key verifier

```
ukUnlockVerifier = HKDF(ikm = UK, salt = "", info = "xecret.v2.uk-unlock-verifier", L = 32)
```

Sent by an unlock that opened the User Key **without deriving `SK`**: today, a passkey
unlock (blob type 3). The client sends it at vault setup as well, alongside the passphrase
verifier, so both are recorded from the same ceremony; the server stores
`SHA-256(ukUnlockVerifier)` in its own column and compares it the same way.

Both verifiers attest to the same thing (*this client can open this vault*), so a server
MUST apply **one** attempt counter and one lockout across both. Counting them separately would
hand an attacker two budgets against one gate.

The two are **never interchangeable**. A `ukUnlockVerifier` presented where an
`unlockVerifier` is expected fails the comparison, because the stored digests are of different
HKDF branches; §3.3 explains why that separation is deliberate rather than incidental.

A `ukUnlockVerifier` survives a passphrase change and a recovery, and this follows from the
hierarchy rather than being a special case: both re-wrap the UK and neither replaces it, so the
value the branch derives from is unchanged. A client MUST NOT send a new one on those paths,
and a server MUST NOT expect one.

### 8.3 What a verifier is, and is not

**Why a plain SHA-256 is enough on the server side.** The input is already a 32-byte KDF
output (an Argon2id derivation for §8.1, a random 32-byte key for §8.2), uniformly random from
the server's point of view, with no structure to attack. An attacker holding the stored hashes
gains nothing usable against the wraps, because each verifier is a *sibling* HKDF branch of the
wrap key rather than a parent of it: HKDF's guarantee is that learning one branch reveals
nothing about another.

**What they are and are not for.** Neither is the thing that decrypts anything, and possessing
either opens no vault. Unlock is fundamentally a client-side question (*can I unwrap the UK?*),
and the answer never leaves the browser. A verifier exists so the server can maintain
`vaultUnlockedAt` for API gating, apply the `nextUnlockFailure` backoff to unlock attempts, and
record an audit trail. That is defence in depth and audit fidelity, exactly as `isUnlocked()`
does today, and nothing more.

**A client MUST NOT send `SK`, the UK, any wrap key, or any private key to the server**, under
any circumstance, including diagnostics and error reports.

---

## 9. valueHmac

```
hmacKey  = HKDF(ikm = EHK, salt = "", info = "xecret.v2.value-hmac", L = 32)
valueHmac = HMAC-SHA256(hmacKey, utf8(NFC(plaintext)))          // 32 bytes
```

Computed on the client and sent alongside the ciphertext. The server compares it against the
previous version's `valueHmac` to detect a no-op write, exactly as it does today, and never
learns the plaintext.

**Keyed, not a bare digest.** A plain `SHA-256(plaintext)` would be an offline brute-force
oracle: most secrets are structured or low-entropy enough (short API keys, connection strings
with dictionary passwords) that an attacker holding a database dump could confirm guesses at
high speed. Keying it makes the tag useless without the key hierarchy while still answering
*"is this the same value?"* server-side.

**Keyed from the EHK, not the EDK.** This is the entire reason the EHK exists. The EDK rotates
whenever a principal is revoked; if the HMAC key rotated with it, the first write to every
secret after a rotation would be recorded as a change when nothing changed. The EHK is
long-lived, so `valueHmac` is stable across rotations and no-op detection keeps working.

**No `environmentId` in the info string.** The v1 derivation
(`xecret.hkdf.v1.value-hmac|<environmentId>`) bound the environment so that the same value in
two environments produced different tags. That property is preserved here by the EHK itself:
it is a per-environment random key, so two environments already derive unrelated HMAC keys.
Binding the id as well would add a component two implementations could disagree about, for a
property that is already guaranteed.

---

## 10. The invite key fragment

Invitations are split across two channels (ADR 0009 and the invitation flow): the emailed link
carries only the `xin_…` token, and the **key fragment** travels separately, copied from the
UI and sent over a different medium. A leaked email alone decrypts nothing.

The fragment is generated by the inviter's client and **never reaches the server**. It is
entered client-side on the accept page, or carried in the URL `#fragment`, which browsers do
not transmit.

```
generateInviteFragment():
    seed  = random(16)                        // 128 bits, all of them (no bit clearing)
    data  = Crockford-base32(seed) as exactly 26 characters, left-padded with '0'
    check = luhnMod32(data)                   // §7.3, over the 26 data characters
    return data ‖ check

deriveInviteKey(seed):
    invitePrivateKey = HKDF(ikm  = seed,
                            salt = "",
                            info = "xecret.v2.invite-key",
                            L    = 32)        // the X25519 private scalar
    invitePublicKey  = X25519.publicKeyOf(invitePrivateKey)
```

The display form is six groups: `XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XC`. Normalisation on input is
exactly §7.1: strip hyphens and whitespace, upper-case, alias `I`/`L` → `1` and `O` → `0`,
reject anything else including `U`.

The inviter uploads `invitePublicKey` with the invitation and seals the relevant EDK and EHK
grants to it, with `recipientKind = "invite"` and `recipientId = invitationId`. The invitee
signs in, completes vault setup, derives the same private key from the fragment, opens the
grants, re-seals each EDK and EHK to their own public key, and uploads.

**An invite grant is destroyed by the write that replaces it, and not before.** Acceptance
served these grants once and deleted them as they left, which bounded the window in which a
leaked fragment was useful to the acceptance itself. That is the right instinct and it
destroyed the flow: the primary population of an invitation link is somebody who has no vault
yet, has no key of their own to re-seal to, and cannot obtain one before the response that
showed them the grants has already deleted the rows. So consumption moved to the act that makes
each row redundant: `POST …/keys/grants` carries the invitation it is claiming, and the server
deletes that invitation's grants **for that one environment** in the same transaction as the
insert. Per environment, so an invitee whose second environment fails to re-seal keeps its row
and can claim it later; in one transaction, so a failure after the insert cannot destroy the
only copy of a key the invitee can reach; and idempotently, so a retry after a successful claim
finds nothing to do.

The residual is stated rather than argued away: between acceptance and the claim, a grant
openable by the fragment remains in the database. It is bounded by the invitee claiming
(normally seconds later), by any rotation of the environment, which retires the key the grant
carries, and by the fact that the fragment was always the weaker half of a two-channel scheme.
An unclaimed grant is re-served to the account that accepted the invitation, and to nobody
else, so the code can be entered from a later session; the blob is sealed to a key the server
has never held, on the same terms `myGrant` is served under.

**"The relevant grants" is enforced, not assumed.** Every route that writes an `invite` grant
(`POST …/keys/grants` and `POST …/keys/rotate` alike) refuses one unless the invitation is this
organisation's, still open, **and** its `initial_grants` (or, where none were selected, its
invited role's defaults) will actually confer read access to that environment once accepted.
Without the last condition any member holding an environment's key could seal it to any open
invitation, and the invitee would arrive holding key bytes for an environment their role and
selection never entitled them to, denied by every route that reads secrets while holding the
one thing a route cannot take back. Acceptance is deterministic, so the check runs the same
`can()` the invitee will meet on their first request rather than a second rule that could drift.

Every read and every deletion of these rows is tenant-scoped through `projects`, never keyed on
the invitation id alone: sealing to a foreign invitation id needs nothing more than knowing it,
and an unscoped statement would let one organisation's flow reach another's rows. A claim
carries the further requirement that the invitation was accepted **by the account making the
request**, so a member holding an environment's key cannot name a colleague's invitation and
destroy grants they had not claimed yet.

**On 128 bits for a key-exchange key.** This is lower than the 256-bit security level of the
rest of the system, and it is bounded deliberately rather than accidentally: an invitation
expires, is single-use, and its token half is independently rate-limited server-side. An
attacker needs the token *and* the fragment, and the fragment's window is the invitation's
lifetime. Raising it would lengthen a string a human copies into a chat message, which is the
one part of this flow where friction translates directly into people sending both halves down
the same channel, the failure this design exists to prevent.

The fragment uses the same alphabet, grouping, and check character as a recovery code so that
one normalisation routine and one "you mistyped this" message serve both. Its `seed` uses all
128 bits, unlike a recovery code's 125: it is 26 base32 characters rather than 25, because
there is no five-group display convention to fit.

---

## 11. Package layout

The E2EE primitives live in a new browser-safe subtree:

```
packages/core/src/crypto/client/
```

**Rules for everything under that directory:**

- **No Node-only APIs.** No `node:crypto`, no `Buffer`, no `fs`, no `process`. Web Crypto,
  `@noble/hashes`, `@noble/curves`, and plain JavaScript only (the same discipline
  `crypto/encoding.ts` already documents, now enforced by directory).
- **Tree-shakeable.** This code ships to browsers. Named exports, no side effects at module
  scope, no barrel that pulls in the whole subtree for one function.
- **The server-side envelope code stays untouched beside it.** `keys.ts`, `secrets.ts`,
  `envelope-service.ts`, and `key-provider.ts` continue to serve `server`-mode environments
  until the migration completes, and are removed then, not now.

**Subpath export.** `packages/core/package.json` exposes each area as its own subpath
(`"./crypto"`, `"./authz"`, `"./audit"`, …). The client subtree gets one more, in the same
style:

```json
"./crypto/client": "./src/crypto/client/index.ts"
```

A separate subpath rather than a re-export from `"./crypto"`, so that importing the client
primitives cannot drag the server envelope (and its `KeyProvider` and Secrets Store binding
types) into a browser bundle.

**This change is Phase 1, not Phase 0.** `package.json` is deliberately not modified by the
commit that introduces this specification; the export is added alongside the first module it
exports.

---

## 12. Test vectors

Cross-implementation test vectors live in
[`packages/core/src/crypto/client/vectors/`](../../packages/core/src/crypto/client/vectors/)
and are consumed by both the TypeScript and Go test suites. The schema, the file layout, and
the generation procedure are described in the README there.

The vectors are the mechanism by which this document is enforced rather than merely written.
Every construction defined above has a corresponding vector kind, and both implementations
MUST pass all of them before either ships.

**One carve-out, recorded here so the file and this document do not appear to disagree.** The
`argon2id` vectors run at parameters *below* the §3.1 floor (`m = 8 MiB` and `m = 16 MiB`)
because a pure-JS derivation at the production parameters costs about a second, and a suite
that spends several of those is a suite people skip. The parameters are an input to Argon2id,
not part of its definition, so the vectors still exercise the same function, encoding, and
normalisation. The floor of §3.1 is a client-side policy control over server-supplied values;
it is enforced by the parameter validator, tested there, and the vector generator deliberately
reaches the Argon2id primitive *beneath* that validator. The vector schema marks the exception
explicitly, with a memory range disjoint from the production one, and the README in that
directory explains it at length. **No implementation may accept these parameters from a
server.**

---

## 13. Credential formats

Two strings that are not blobs, and are specified here because both carry key material
between an unlocked client and a headless one, and neither may be reconstructed by guessing.

### 13.1 The service token

A service token is the only principal in this system that holds an environment's keys without
a person behind it. It therefore carries its own X25519 private key, and the only place that
key can live is in the token string itself: a CI runner has no vault, no passphrase, and
nowhere to keep a secret that the token string is not already keeping.

```
xst_<live|test>_<authHalf>k<keyHalf>

authHalf := b64url(random(32))        // exactly 43 characters
keyHalf  := b64url(random(32))        // exactly 43 characters
```

Eighty-seven characters after the environment segment: 43, one `k`, 43.

**Parsing is by offset, never by search.** `k` is a member of the base64url alphabet, so both
halves routinely contain one, and `indexOf('k')` finds the wrong separator roughly half the
time. A parser MUST take the separator at index 43 of the secret segment, MUST require exactly
one character there, MUST require it to be `k`, and MUST require the total secret segment to be
exactly 87 characters. Anything else is not a v2 service token.

The separator is a character rather than a third `_` because `_` is also in the alphabet and the
existing `isWellFormedToken` splits on the first two underscores; a third would have changed how
every other token kind parses. A fixed offset with a fixed sentinel is checkable in one
comparison and cannot be made ambiguous by any value of either half.

**The two halves are independent 32-byte CSPRNG values.** Neither is derived from the other,
so a server that holds `SHA-256(authHalf)` learns nothing about `keyHalf`, and this is the
whole design:

| Half | Where it goes | What the server stores |
|---|---|---|
| `authHalf` | The `Authorization: Bearer` header, hashed on arrival | `SHA-256("xst_<env>_" + authHalf)` in `service_tokens.token_hash` |
| `keyHalf` | **Nowhere.** It never leaves the client, is never transmitted, never logged, and never written to disk by the server | nothing |

A client MUST split the token exactly once, at the point where it builds its HTTP client, and
MUST carry only `xst_<env>_<authHalf>` in whatever credential the rest of the process passes
around; the key half reaches the key machinery by a path that is not the request path. A client
transmits `xst_<env>_<authHalf>` and nothing else. The full string is a credential
*and* a key; the half that authenticates is the only half any endpoint ever sees. An
implementation that sends the whole token in an `Authorization` header has handed the server
every secret in the environment and defeated the entire model. This is the single most
important sentence in this section.

**The key half is the X25519 private scalar directly**, not a seed run through a KDF. X25519
clamps internally, so any 32 bytes are a valid scalar; this is exactly what
`generateEncryptionKeyPair` does with `random(32)`. Deriving instead would require a new
registered HKDF branch, which §3.3 forbids without a change to that table, and would buy
nothing: the input is already 32 uniformly random bytes with no other use.

**Token creation.** The creator's browser holds an unlocked vault, so it, not the server,
mints the token string, derives `publicKey = X25519.publicKeyOf(keyHalf)`, uploads
`publicKey` and `keyAlgorithm = "X25519"` alongside the token record, and seals and signs an
EDK+EHK grant to that public key through the ordinary §5/§6 machinery with
`recipientKind = "token"`. For a `server`-mode environment none of that happens and the token
carries no key half, which is what keeps the legacy shape working.

**The legacy shape stays valid.** A token minted before this section (`xst_<env>_<43>`, with
no separator and no key half) is still a well-formed service token and still authenticates. It
simply has no `public_key`, so no grant can be sealed to it, and it cannot read an e2ee
environment. Rotation excludes such tokens from its required set deliberately: a credential
nobody can re-key must not block a rotation for ever.

### 13.2 The CLI hand-off wrap

`xecret login` ends with a CLI process that holds a bearer token and no key material. Under
this model that is not enough: a CLI token acts as its user, and its user's grants are sealed
to a public key whose private half is wrapped under the User Key. The UK has to cross from the
browser, which has just unlocked it, to the CLI process, which cannot.

It crosses sealed, over the loopback redirect that already carries the authorization code, and
**never through the server**:

1. The CLI generates an ephemeral X25519 keypair and puts the public half in the authorize URL
   as `handoff=<b64url(32)>`, alongside the existing `challenge`, `port`, `device`, and `state`.
2. The consent screen, with the vault unlocked, seals the 32-byte UK to that public key
   (an ordinary §5 sealed box) under
   `xecret.aad.v2.cli-handoff|<codeChallenge>|<handoffPublicKey>`.
3. The resulting `xk2.x25519.` blob rides the loopback redirect as a `handoff` query parameter:
   `http://127.0.0.1:<port>/callback?code=…&state=…&handoff=xk2.x25519.…`
4. The CLI opens it with the ephemeral private key it never wrote down, stores the UK in the OS
   keyring, and discards the ephemeral pair.

**A query parameter, not a fragment.** Fragments are not transmitted, which is exactly why the
browser uses them and exactly why one cannot be used here: the loopback listener is an HTTP
server, and a fragment would never reach it. The destination is `127.0.0.1`, the request never
leaves the machine, and the value is a sealed box that is useless without a private key held
only by the process listening on that port.

**The AAD binds the two things that identify this login.** The PKCE code challenge names the
authorization attempt (only the process holding the verifier can complete it), and the
hand-off public key names the recipient. A wrap captured from one login cannot be replayed into
another, and a hostile page cannot substitute a wrap sealed to a key it chose, because it would
have to know a challenge it never saw. Neither component is a UUID, so both are carried as
base64url, which §4.1's component pattern already admits.

**The server never sees the wrap, sealed or otherwise.** It is produced in the browser and
consumed on `127.0.0.1`. `POST /api/cli/authorize` returns only the authorization code, exactly
as before, and no request in this flow carries the UK in any form. §8's prohibition is
unchanged and unweakened: a client MUST NOT send `SK`, the UK, any wrap key, or any private key
to the server.

**What the AAD does not bind, and what is done about it.** The two components name an
authorization attempt and a recipient key. Neither names *which process* generated that key, and
neither could: both exist before anybody has authenticated. So an unprivileged process running
as the same user can start its own flow, put its own hand-off public key in an authorize URL,
and open a browser at it; a person who approves that consent screen because they had just typed
`xecret login` seals the UK to the impostor and posts it to the impostor's loopback port. The
cryptography is not defeated; the consent is. The CLI therefore prints the fingerprint of its
own hand-off public key before opening the browser, and the consent screen renders the
fingerprint of the key it is about to seal to; they match exactly when the page is sealing to
the process the user started.

The fingerprint format is `SHA-256(publicKey) → Crockford base32 → first 8 characters →
"XXXX-XXXX"`. Those are the first 40 bits of the digest, which is exactly five bytes, so neither
implementation has a padding decision to get wrong. Forty bits is a comparison aid and not a
commitment; no implementation makes a decision from it. `KeyFingerprint` in `cli/internal/e2ee`
and `fingerprint` in `apps/web/src/components/envkeys/pins.ts` are pinned against each other by
a shared value: the 32 bytes `0x00…0x1f` render as `CC6W-TAB6`.

**The sealed blob outlives the login.** It rides the redirect as a query parameter, so a copy
lands in the browser's history and in anything that syncs it. It is useless without the
ephemeral private key, which is wiped when the login ends and never written down, so what
persists is ciphertext to an attacker who would also have needed memory access to a process that
has since exited. It is stated because "the User Key never touches disk" is a claim people make
about this flow, and this is the footnote on it.

**What the CLI keeps afterwards.** Step 4 stores the UK in the OS keyring. It stores
`encPrivateKeyEnc` and `signPrivateKeyEnc` beside it as well (the wraps from
`GET /api/auth/vault`, verbatim and already sealed under the UK), because a CLI that fetches
them on every command is a CLI whose `--offline` flag makes a network request, and that flag's
entire promise is that it does not. Nothing else from `material` is kept: `passphraseWrap`,
`kdfSalt` and `kdfParams` are the UK under a *human* secret, and storing them would put an
offline guessing target on disk for material that is not needed to go from the UK to a private
key. Deleting the UK entry deletes both, so cryptographic erasure stays a single act. §8's
prohibition is untouched: nothing is *sent* anywhere.

**A hand-off is optional.** A CLI that omits `handoff` gets the old behaviour and can still read
`server`-mode environments; it simply cannot open a member grant. The consent screen omits the
parameter when the CLI did not ask for one, and never treats its absence as an error.

### 13.3 The device PIN

A six-digit PIN that opens the vault on **one browser**, opt-in per browser, and the only
credential in this specification whose security depends on the server behaving. Everything below
follows from a single arithmetic fact: 10^6 candidates is not a secret. It is enumerable offline
at any Argon2id cost anybody would accept typing several times a day, so the PIN is never given a
wrap of its own to protect. It is given *half* of one.

**Enrolment**, from a client that currently holds the UK:

```
deviceId = uuid                                   // minted by the browser, once
salt     = 16 random bytes                        // stored beside the wrap, in the clear
pinKey   = Argon2id(pin, salt, m = 19456 KiB, t = 2, p = 1, len = 32)
pinVerifier = HKDF(ikm = pinKey, salt = "", info = "xecret.v2.pin-verifier", L = 32)

→ server: { deviceId, pinVerifier }
← server: { pepper }                              // 32 random bytes, minted server-side

wrapKey  = HKDF(ikm = pinKey ‖ pepper, salt = "", info = "xecret.v2.pin-wrap", L = 32)
blob     = xk2.gcm of UK under wrapKey, AAD = pin-wrap|<userId>|<deviceId>
```

The server stores `{ userId, deviceId, pepper, SHA-256(pinVerifier), attempts, createdAt,
lastUsedAt }` and nothing else. The browser stores `{ version, deviceId, salt, blob }` in
`localStorage` and nothing else. **The pepper is never persisted by the client, and the blob is
never transmitted to the server.**

**Unlock:**

```
pinKey      = Argon2id(pin, salt, …)              // salt from localStorage
pinVerifier = HKDF(pinKey, "xecret.v2.pin-verifier")

→ server: { deviceId, pinVerifier }
    SHA-256(pinVerifier) == stored ?  attempts := 0, lastUsedAt := now,
                                      nextPepper := 32 random bytes,
                                      return { pepper, nextPepper },
                                      pepper := nextPepper      // same transaction
                            else   :  attempts := attempts + 1
                                      if attempts == 5: DELETE the row
← client: { pepper, nextPepper }, or a countable refusal

UK   = open(blob) under HKDF(pinKey ‖ pepper, "xecret.v2.pin-wrap"), AAD as above
blob := xk2.gcm of UK under HKDF(pinKey ‖ nextPepper, "xecret.v2.pin-wrap")
```

The re-wrap is not optional and it is not deferred: the pepper the browser just used is already
dead on the row, so the blob beside it is dead too until it is replaced. The client holds the UK
at exactly that moment, which is the only moment it can do this. If the write fails, the client
MUST erase the record rather than keep it: a wrap nothing can open is worse than no wrap,
because it goes on offering a PIN box that can only fail. `salt`, `deviceId` and the verifier are
untouched, so the same six digits keep working and the enrolment keeps its identity.

**The five-attempt limit is the entire security budget**, and it is spent rather than paused. At
five the pepper row is deleted, which leaves the blob in that browser unopenable by anyone who
never saw the pepper it was built under (the holder of the correct PIN included), and leaves the
master passphrase as the only way in. The qualification is load-bearing: a pepper is released to
the client on every successful unlock, so the server MUST replace it in the same transaction and
the client MUST re-wrap the User Key under the replacement before reporting success. Without that
rotation, a single interception of a pepper, paired with a copy of the browser's `localStorage`,
would survive both the five-attempt burn and an explicit revocation. A timed lockout would be the wrong control here: it implies the credential becomes usable
again, and "wait an hour and keep guessing" is not a budget for six digits. Compare §8, where the
escalating backoff guards a credential with real entropy and only has to make guessing slow.

The compare and the increment MUST happen in one transaction under a row lock. A read-then-write
gives a scripted attacker as many guesses per round trip as they care to open connections, which
is the one failure a six-digit credential cannot survive.

**What this concedes, stated plainly.** A server that colludes with whoever holds the device can
enumerate the six digits: it has the pepper, they have the blob, and only the Argon2id cost stands
in the way. Every other credential in this specification is safe against a compromised server by
construction; this one is not. That is why it is opt-in per browser, why the passphrase wrap
always exists and cannot be removed, why nothing enables it by default, and why the settings UI
states the trade in the same words. What it does *not* concede is anything to a server acting
alone (the blob never reaches it) or to anyone holding the device alone, for whom the blob is a
ciphertext with nothing to attack.

**Revocation.** A passphrase change, a recovery and a vault reset each destroy every pepper row
for the account, in the same transaction as the rotation. A reset replaces the UK outright, so
every PIN blob becomes a ciphertext of a key that no longer exists; the server cannot delete those
blobs, and removing the pepper is the only act available that makes them unopenable. For a
passphrase change and a recovery the UK is unchanged and the blobs would still open. The
revocation there is policy, on the grounds that both acts are somebody re-deciding who may reach
the account.

---

## 14. The vault escape archive

A vault reset (ADR 0009, trade-off 6) retires a User Key, and with it every environment key the
account held. The escape archive is what the account keeps afterwards: every ciphertext and wrap
the server already stores for that vault, **still sealed**, in one file that the passphrase or
one of the recovery codes opens offline, with no xecret account, no network, and no version of
this service still running. The server assembles it from rows it holds and never opens any of
it; it holds no key that could.

This section is normative for the file's bytes and for how a reader opens it. Where and when an
archive is produced is product behaviour (the reset route, `docs/security/threat-model.md` T11
and T12), not format.

### 14.1 Container

An archive file is a **ZIP file** (PKWARE APPNOTE 6.3.10) holding exactly two entries, in this
order:

| Entry | Contents |
|---|---|
| `README.txt` | Plain-language text for a person (§14.3). Never parsed. |
| `archive.json` | The archive document (§14.4). |

**A writer MUST produce exactly this**, so that two writers given the same document produce the
same bytes and a vector can pin them:

- compression method `0` (stored) for both entries; general-purpose bit flag `0`; no extra
  fields, no file comments, no archive comment, no data descriptors, no ZIP64 records, no
  encryption;
- `version needed to extract` = `10`; in the central directory, `version made by` = `20`
  (`0x0014`, MS-DOS host);
- last-modified time and date = the DOS encoding of the document's `createdAt` in UTC
  (`time = hour<<11 | minute<<5 | second>>1`, `date = (year−1980)<<9 | month<<5 | day`);
- internal and external file attributes `0`; disk numbers `0`;
- CRC-32 is the ISO 3309 / ITU-T V.42 polynomial `0xEDB88320`, as zlib computes it.

**A reader is liberal about the container and strict about the document.** A person may unzip
an archive and zip it again with a desktop tool, which deflates and adds entries of its own.
So a reader:

- MUST accept a **bare `archive.json`** as well as a ZIP: if the first byte of the file is
  `{` (`0x7B`), the whole file is the document. Otherwise the file MUST begin with the local
  file header signature `PK\x03\x04`, or it is a format error;
- MUST locate entries through the end-of-central-directory record and the central directory,
  and MUST reject a multi-disk archive, a ZIP64 archive, and an entry count that disagrees
  with the directory;
- MUST find **exactly one** entry named `archive.json` (byte-exact, at the root,
  case-sensitive). None, or more than one, is a format error;
- MUST accept method `0` or `8` (deflate) for that entry and reject any other; MUST reject it
  when bit 0 of its flags (encrypted) is set; MUST reject an uncompressed size above
  **64 MiB** (67 108 864 bytes) before inflating; and MUST check, after inflating, that both
  the size and the CRC-32 match the directory;
- MUST ignore every other entry, `README.txt` included.

Every failure above is a **format error** (§5.2's class): a statement about a file the reader
already holds, with nothing learned from it.

The reference writer names the file `xecret-vault-archive-YYYY-MM-DD.zip`, or
`xecret-vault-archive-YYYY-MM-DD-part-K-of-N.zip` for a split archive (§14.6). Names carry no
meaning; a reader MUST NOT depend on one.

### 14.2 What the server puts in an archive, and what it never does

An archive holds **the latest version of every live secret in every end-to-end-encrypted
environment the account held a key grant for and could still read** at the moment it was made,
plus exactly the wraps and keys that open them:

- the passphrase wrap and every **unused** recovery wrap of the User Key (blob types 1 and 2),
  with the Argon2id salt and parameters (§3.1);
- the X25519 public key and the **encrypted X25519 private key** (blob type 4);
- per environment, every EDK/EHK grant addressed to the account as a `member`, at every key
  version it holds (blob types 6 and 7);
- per secret, the value blob (type 9) and the note blob (type 10), with the plaintext metadata
  §14.4 lists: organisation, project, environment and secret **names**, slugs, ids, versions,
  value types and timestamps. Names are not values, and an archive that cannot say which blob
  is `DATABASE_URL` is an archive nobody can use.

It **never** holds, and a writer MUST NOT add:

| Excluded | Why |
|---|---|
| Any plaintext value or note, in any encoding | The archive's whole claim. The server cannot produce one, and a test sweeps every built archive for every encoding of every plaintext it was built from. |
| Any key in the clear (`SK`, the UK, a wrap key, an EDK, an EHK, a private key) | The same claim, one level up. |
| The encrypted **Ed25519** private key (blob type 5) | Not needed to read anything. Whoever cracks the passphrase would otherwise also be able to sign grants as the retired identity. |
| `unlock_verifier_hash`, `uk_unlock_verifier_hash` | Not needed to open anything, and each is one more offline-checkable value. |
| Passkey PRF wraps (blob type 3) | A PRF output needs the authenticator and the relying party; no offline reader can produce one. |
| Superseded passphrase wraps; redeemed recovery codes | Old credentials of a retired key, each one more thing to attack. |
| `server`-mode environments | A reset does not touch them (the server's envelope still opens them), and including them would mean plaintext. |
| Grants to anyone else (tokens, invitations, other members) | Not the account's. |
| Deleted secrets, environments and projects; versions before the latest | An escape hatch, not a backup. Size grows with history; the latest value is what a person needs back. |

**A writer writes only what every reader accepts (§14.4).** The rows an archive is assembled
from were validated when they were written, but under the rules of their day. So the reference
writer cleans each display name (removes the characters §14.4 refuses, replaces a lone
surrogate with U+FFFD, clamps to 256 code points, and writes `-` for one left empty); keeps a
slug that is in the product's grammar and otherwise writes `x-` followed by the entity's id
without its hyphens (34 characters, valid in both grammars, and as unique as the id, so a
replaced slug cannot make two environments share a path); leaves out a secret whose name or
value type a reader would refuse; and carries at most the newest 1 000 key versions of an
environment. A secret under a key version left out opens as `no-key`, which it would be anyway.

### 14.3 `README.txt`

UTF-8, LF line endings. Its wording is not normative and a reader MUST NOT parse it, but a
writer MUST say, in plain language:

1. what the file is, for which account (by `userId`), made when, and (for a split archive)
   which part of how many;
2. that every value inside is encrypted and opens only with **that vault's master passphrase or
   one of its unused recovery codes**, and that nobody, not xecret, can open it otherwise;
3. **the offline-attack warning**, in these terms or stronger: anyone who obtains this file can
   try passphrases against it on their own hardware for as long as they like, with no rate
   limit and no lockout, and no deletion or revocation will ever take that ability away; a
   strong passphrase holds, a weak one does not;
4. how to open it: `xecret vault open-archive <file>` (works offline, needs no account) and the
   **Import archive** action on a project;
5. that the format is specified in this section of this document.

### 14.4 `archive.json`

UTF-8 JSON (RFC 8259), no byte-order mark. The writer emits fields in the order below with
two-space indentation; a reader MUST accept any valid JSON regardless of order and whitespace,
and MUST reject a document with a missing field, a field of the wrong type, or **a field this
section does not define**, at every level. A document written by a future format version must
fail to parse rather than be half-read as this one. Duplicate keys MUST NOT be written; both
reference readers take the last occurrence.

An **integer** field is a JSON number with an integral value in its stated range: `1`, `1.0`
and `1e0` are the same integer, and both reference readers accept all three. A string MUST
NOT contain a **lone surrogate**: an escape in the range `\uD800`–`\uDFFF` that is not one
half of a high-then-low pair is a format error, wherever it appears, because one reader's JSON
library keeps it and the other's silently replaces it with U+FFFD. (Raw surrogates cannot occur
in valid UTF-8.)

Encodings follow §1.2 and the vector conventions: `…Blob` is a full `xk2.<algo>.<b64url>`
string exactly as stored; `…B64Url` is unpadded base64url; `…Hex` is lowercase hex; UUIDs are
canonical lowercase text; timestamps are RFC 3339 in UTC with milliseconds
(`2026-10-12T09:30:00.000Z`).

**The document**

| Field | Type | Rule |
|---|---|---|
| `format` | string | Exactly `"xecret.vault-archive"`. |
| `formatVersion` | integer | Exactly `1`. Any other value is a format error that names the version found. |
| `archiveId` | UUID | One per archive; the same in every part of a split one. |
| `part` | integer | `1` ≤ `part` ≤ `parts`. |
| `parts` | integer | `1` … `64`. |
| `createdAt` | timestamp | When the archive was made. |
| `reason` | string | Exactly `"vault-reset"`. |
| `account` | object | `{ "userId": UUID }`: the account the wraps and grants are bound to. Every AAD below that names a user names this one. |
| `vault` | object | Below. |
| `environments` | array | Below. May be empty. |

**`vault`**

| Field | Type | Rule |
|---|---|---|
| `createdAt` | timestamp | When this vault was set up. |
| `kdfSaltB64Url` | base64url | Exactly 16 bytes. |
| `kdfParams` | object | The §3.1 stored form, exactly its six keys. **Validated against §3.1's ranges before Argon2id runs**: an archive is untrusted input exactly as a server response is, and an unvalidated `m` is a memory allocation chosen by whoever wrote the file. Out of range is a format error. |
| `passphraseWrapBlob` | blob | `xk2.gcm.`, type 1. |
| `recoveryWraps` | array | 0 … 16 entries of `{ "lookupHashHex": 64 hex chars, "wrapBlob": "xk2.gcm.…" }` (type 2), the account's unused codes. `lookupHashHex` values are unique. |
| `encPublicKeyB64Url` | base64url | Exactly 32 bytes: the X25519 public key every grant below was sealed to. |
| `encPrivateKeyBlob` | blob | `xk2.gcm.`, type 4. |

**Each `environments[]` entry**

| Field | Type | Rule |
|---|---|---|
| `orgId`, `projectId`, `environmentId` | UUID | AAD components (§4.2). |
| `orgName`, `projectName`, `environmentName` | string | 1 … 256 Unicode code points (not UTF-16 units, not bytes), containing no C0 or C1 control character (U+0000–U+001F, U+007F–U+009F) and neither U+2028 nor U+2029. Display only; never an AAD component. A reader prints these, and a name that could carry a newline or an escape sequence could draw its own lines in a terminal. |
| `orgSlug`, `projectSlug` | string | The product's slug grammar: `^[a-z0-9]+(?:-[a-z0-9]+)*$`, at most 63 characters. |
| `environmentSlug` | string | The product's environment-slug grammar: `^[a-z0-9]+(?:[-_][a-z0-9]+)*$`, at most 63 characters. Slugs are what a reader prints as a path and writes files under. |
| `isProduction` | boolean | Display only. |
| `keys` | array | ≥ 1 entry of `{ "envDataKeyId": UUID, "edkVersion": integer ≥ 1, "edkSealedBlob": "xk2.x25519.…", "ehkSealedBlob": "xk2.x25519.…" }` (types 6 and 7), at most **1000**. `envDataKeyId` values are unique, and so are `edkVersion` values. A writer whose account holds more keys for one environment keeps the newest 1000; values written under the others then open as `no-key`. |
| `secrets` | array | Entries below. `secretId` values are unique, and so are `name` values. |

**Each `secrets[]` entry**

| Field | Type | Rule |
|---|---|---|
| `secretId` | UUID | AAD component. |
| `name` | string | Matches `^[A-Za-z_][A-Za-z0-9_]*$`, at most 256 characters. |
| `valueType` | string | 1 … 32 characters of `[a-z0-9]`. A hint for an importer; never checked against the value. |
| `version` | integer | ≥ 1. AAD component: the version this ciphertext is bound to. |
| `envDataKeyId` | UUID | The key the value was written under. It MAY name a key absent from `keys`: the account was never given that version (it joined after the write, say). That is not a format error; §14.5 reports the value as `no-key`. |
| `valueBlob` | blob | `xk2.gcm.`, type 9, at most `MAX_SECRET_BLOB_LENGTH` (§2.2) characters. |
| `noteBlob` | blob or `null` | `xk2.gcm.`, type 10, same bound, or `null` for no note. Notes carry no key reference on the server either; §14.5 says how one is found. |
| `updatedAt` | timestamp | When this version was written. |

`environmentId` values are unique across the document, and so are the
`<orgSlug>/<projectSlug>/<environmentSlug>` paths: two entries for one environment would let
one shadow the other wherever a reader prints or files them.

A field that fails §2's blob parse (unknown version, unknown algorithm, short payload, bad
base64url) is a format error of the whole document, raised before any key is derived.

### 14.5 Opening an archive

Given the document and **one credential**, a reader:

1. **Opens the User Key.**
   - *With the passphrase*: validates `kdfParams` (§3.1), derives
     `SK = Argon2id(utf8(NFC(passphrase)), kdfSalt, kdfParams)`, then
     `wrapKey = HKDF(SK, "", "xecret.v2.uk-wrap", 32)`, and opens `passphraseWrapBlob` under the
     AAD `uk-wrap|<userId>|passphrase`.
   - *With a recovery code*: parses it (§7.1–7.3; a bad check character is reported as a typo,
     not as a wrong code), computes `lookupHashHex` (§7.5), finds the `recoveryWraps` entry with
     that value, derives `RCK` (§7.6), and opens its `wrapBlob` under
     `uk-wrap|<userId>|recovery|<lookupHashHex>`. **A code with no matching entry is the same
     outcome as a code that fails to open one** (the uniform decryption error, carrying no
     detail), exactly as the server answers a recovery lookup.

   A wrong passphrase and a wrong code are the uniform `DecryptionError` of §5.2. Nothing is
   learned about which part was wrong.

2. **Opens the private key**: `encPriv = open(encPrivateKeyBlob, UK, privkey-enc|<userId>)`,
   then **requires** `X25519.publicKeyOf(encPriv) = encPublicKey`. A mismatch is a format
   error: the file is internally inconsistent, and continuing would report every grant as
   damaged for a reason that has nothing to do with them. An `encPrivateKeyBlob` that does not
   open (tampered, or from another vault) is reported as the **uniform decryption failure**
   of step 1: it is opened under the User Key, so from the outside it is indistinguishable from
   a credential that opened the wrong thing, and a reader does not pretend otherwise.

3. **Opens each key**: for every `keys[]` entry, `(EDK, EHK) = openGrant(...)` with
   `recipientKind = member`, `recipientId = userId`, and that entry's `environmentId` and
   `edkVersion` (§5.2, AADs from §4.2). A grant that fails to open makes its key **damaged**;
   it is not fatal to the archive.

4. **Opens each value** under the key its `envDataKeyId` names, with the AAD
   `secret-value|<orgId>|<environmentId>|<secretId>|<version>`, and requires the plaintext to
   be valid UTF-8 (§2.2). The outcome per secret is exactly one of:

   | Outcome | When |
   |---|---|
   | `ok` | The value opened. |
   | `no-key` | `envDataKeyId` is not among the environment's `keys`. |
   | `damaged` | The key is present but damaged, or the value failed to authenticate, or it is not UTF-8. |

5. **Finds each note** by trying, under the AAD `secret-note|<orgId>|<environmentId>|<secretId>`,
   the opened key its value was written under first and then the environment's other opened
   keys **highest `edkVersion` first** (**at most 16 keys in all**) and taking the first that
   authenticates. The cap is what stops a file with many keys and many notes from costing keys ×
   notes decryptions. A note none of them opens is *unavailable*, which is reported and is not
   an error: the value is what matters, and a note written under a key the account never held
   is not damage.

Steps 3–5 never stop at the first failure. A reader reports what opened and what did not; a
command-line reader exits non-zero when anything was `damaged`, and zero when the only gaps are
`no-key` and unavailable notes. Every key, the UK and the private key are zeroised (§1.1) once
the outcome is produced.

A split archive (§14.6) opens part by part, each with the same credential; no part depends on
another.

### 14.6 Split archives

The reset route emails an archive as an attachment, and one message may not carry it whole.
So a writer MAY split one archive into `parts` files, each of which is a **complete archive in
its own right**:

- `format`, `formatVersion`, `archiveId`, `parts`, `createdAt`, `reason`, `account` and `vault`
  are identical in every part; `part` numbers them `1 … parts`;
- every environment appears in at least one part, and its metadata and `keys` are repeated in
  every part that carries any of its secrets;
- the secrets are partitioned: each appears in exactly one part.

The reference writer keeps each part's ZIP file at or below **5 MiB** (5 242 880 bytes) and
splits only when it must. Five mebibytes is a delivery choice, not a format limit: one part,
base64-encoded (about 7 MB) into a message, stays under the 15 MB the sending provider allows
and under the 10 MB many receiving mail gateways still enforce. It refuses to produce more than
64 parts. The product's own reset sends at most **two**, and never emails an archive whose
documents it estimates at over **8 MiB**, sized in SQL before anything is loaded, from a
measured live peak of about 70 MiB of heap for 8 MiB of ciphertext in a Worker's 128 MB
(`apps/web/src/server/vault-archive-service.ts`). Such a vault is reset only when the person
explicitly chooses to go without the archive (owner decision, PR #121 round 1).

### 14.7 Security considerations

**The archive is an offline target, permanently.** Online, the passphrase is defended by the
server's backoff and lockout (§7.5, §8). An archive has neither: whoever holds the file can
run Argon2id at the vault's own parameters (64 MiB and three passes per guess at the current
ones) on their own hardware, for as long as they like. That cost makes a strong passphrase
(the setup ceremony enforces at least twelve characters and a zxcvbn score of 4) infeasible to
guess and a weak one a matter of time. No revocation reaches a copy of a file. This is the risk
the product owner accepted when deciding to **email** the archive (2026-10-12); it is stated in
the email, in `README.txt`, and in the threat model (T12), and nowhere softened.

**What it adds to a stolen session, and to a stolen inbox.** A *locked* session already receives
the passphrase wrap, salt and parameters (`GET /api/auth/vault`), because the lock screen needs
them, so an offline attack on the passphrase was always open to it; what it cannot reach is the
ciphertext, which only an *unlocked* session reads. An unlocked session reads the ciphertext and,
during the seven-day window, a reset vault's wraps too (`GET /api/auth/vault/retained/{id}`).
The archive puts both together, permanently, in a mailbox. And whoever controls that mailbox
even briefly, with the sign-in that comes with it (threat model T11), can trigger a reset and
receive the archive themselves.

**What a cracked passphrase yields is the environment keys themselves.** Opening the archive
opens each environment's data key (EDK), not merely an account's access: those keys decrypt every
value written under them (what the archive holds, and anything written later under the same key
version, wherever that ciphertext is found). So **if an archive may have been exposed, rotate the
environment keys of every environment it covers**: rotation replaces the key that encrypts what
is written next. It cannot take back what the archive already holds.

**Recovery codes add no offline exposure.** Each is 125 bits of uniform randomness (§7.2); no
amount of offline work recovers one. Including their wraps lets a person who kept the kit but
lost the passphrase open the archive.

**An archive is confidential, not authenticated.** Nothing in it is signed by a key the reader
could check, and nothing could be: the server writes it, and the server holds no key of the
account's. Anyone able to alter the file before it is opened (and the account's X25519 public
key is in it) can add an environment whose grant is sealed to that key and whose values say
whatever they like, and a reader will open them. This is ADR 0009's trade-off 3 (grant
signatures are created but not yet verified) seen from a file rather than from the API, and the
mitigation is the same: treat what an archive yields as what it is (a copy, received over
email) and review it before importing it anywhere that matters. The import screen offers its
Import only after a preview that lists every name and value it would write, each value masked
until revealed.

**An archive is an end-to-end-encrypted source.** Every value in it came out of an `e2ee`
environment, so an importer MUST NOT write it anywhere the values would reach a server readable:
the reference import refuses a `server`-mode target outright (shown with its mode, never
confirmed past) and refuses a target whose mode the browser saw as `e2ee` and the server now
calls `server`, as every write does. An archive environment is preselected only for the
environment with the **same id**, never by matching slugs, which repeat across projects.

**The names are plaintext.** Organisation, project, environment and secret names travel in the
clear, in the archive and therefore in the mailbox. The product treats names as non-secret
everywhere else (audit records, listings); the archive does not change that.

### 14.8 Test vectors

`packages/core/src/vault-archive/vectors/vault-archive-vectors.json`, generated by
`npm run -w @xecret/core archive-vectors:generate` from the TypeScript writer with pinned
randomness, and read by both suites (the same discipline as §12). They pin the **bytes of the
ZIP file** (so a writer that drifts fails), the document, and the outcome of opening it with the
passphrase and with a recovery code: every value, every note, every `no-key` and `damaged`
case. Negative vectors pin rejection of an unknown `formatVersion`, an unknown field,
`kdfParams` out of range, a ZIP with two `archive.json` entries, a CRC mismatch, a wrong
passphrase, and an unknown recovery code; and (because two readers can only be held to the
same container rules by the same bytes) a ZIP64 end record, a multi-disk end record, a size
mismatch, a deflate stream that inflates past its declared size, a newline in a slug, a slug one
character too long, control and line-separator characters in names, a lone surrogate escape, and
duplicate environments by id and by slug path. A deflated re-zip with an extra entry is a positive
vector, and so is the document with its integers written as `1.0`, `1e0` and `6.5536e4`,
inside `kdfParams` too, where a strict integer decoder would otherwise refuse what the other
reader accepts. Its deflate streams use stored blocks, so the bytes do not depend on a compressor. The
Argon2id parameters are the §3.1 floor
(`m = 19456`, `t = 2`): inside the production range, so the reader under test runs its real
validator, and cheap enough that the suite does not get skipped.

---

## 15. Review log

| Date | Change |
|---|---|
| 2026-09-08 | Initial version. Phase 0 of the zero-knowledge migration; normative for ADR 0009. |
| 2026-09-08 | Phase 1 (TypeScript implementation). Three clarifications, all found by writing the code against this text: §2.2 now derives the server's ciphertext bound rather than calling it "slightly larger"; §5.2 separates format failures from key-dependent ones, which the vector schema's `errorClass` already assumed and the prose did not; §12 records the Argon2 parameter carve-out the vector file uses. No format, no derivation, and no byte layout changed. |
| 2026-09-08 | Phase 2a (server side of the user vault). The two references to `nextPinFailure` in `auth/pin.ts` now name `nextUnlockFailure` in `auth/vault.ts`, which replaced it when the PIN was retired, and §7.5 records that the recovery counter is kept separate from the passphrase one. No format, no derivation, and no byte layout changed. |
| 2026-09-08 | Phase 2b (passkey unlock). Adds `xecret.v2.uk-unlock-verifier` to §3.3 (the first and only HKDF branch taking the UK as input keying material) and splits §8 into the two verifiers, with one shared attempt counter across both. Closes a gap the client half surfaced: a passkey unlock opens blob type 3 and therefore holds the UK, never `SK`, so it could decrypt everything and still not prove an unlock. No existing format, derivation, or byte layout changed; the new branch is additive. |
| 2026-09-08 | Phase 4 (Go CLI and service-token E2EE). Adds §13, which specifies two strings the earlier phases had no headless client to need: the service token's `xst_<env>_<43>k<43>` layout, parsed by offset because `k` is in the base64url alphabet, with only the auth half ever transmitted; and the CLI hand-off wrap that carries the User Key from an unlocked browser to a `xecret login` process over the loopback redirect. The hand-off adds blob type 11 to §2.2 and the `cli-handoff` purpose to §4.2, both reusing the §5 sealed box unchanged. No existing format, derivation, or byte layout changed; the additions are additive, the legacy service-token shape stays valid, and no new HKDF branch was introduced (the token's key half is the X25519 scalar directly, precisely so §3.3's closed registry did not have to grow). |
| 2026-09-10 | Review fixes, second batch: lifecycle. §10 moves invite-grant consumption from acceptance to the write that stores the re-sealed grant, per environment and in one transaction, and states the residual window that buys: deleting the grants on the acceptance response bounded a leaked fragment but destroyed the flow for the people it exists for, who arrive with no vault and therefore no key to re-seal to. §7.1 enumerates the whitespace class a parser must strip, because JavaScript's `\s` and Go's `unicode.IsSpace` miss opposite halves of it (U+FEFF and U+0085) and a recovery code that one side prints and the other refuses has nothing on screen to explain itself. §2.2 assigns authenticated-but-invalid-UTF-8 to the format-error class and forbids U+FFFD substitution. §13.2 states what the hand-off AAD does *not* bind (which process holds the recipient key), specifies the fingerprint both sides display so a person can compare them, records that the sealed blob persists in browser history, and documents the vault material the CLI keeps in the OS keyring so that `--offline` is offline. No format, no derivation, and no byte layout changed; the fingerprint is a display format and everything else is prose about existing bytes. |
| 2026-09-11 | Phase 3 of the unlock-convenience work (device PIN). Adds §13.3, blob type 12 to §2.2, two branches to §3.3 and the `pin-wrap` purpose to §4.2. The one construction here that is new in kind is a wrap key whose input keying material is split between two parties (`HKDF(pinKey ‖ pepper)`, with the pepper held only by the server and released only under a five-attempt counter), which is what makes it defensible to wrap a User Key under six digits. §13.3 states the concession this makes and the exact adversary it makes it to: a server colluding with whoever holds the device, and nobody else. No existing format, derivation, or byte layout changed; the additions are additive, and blob type 12 is the first in §2.2 that is never stored by or transmitted to this server. |
| 2026-09-10 | Review fixes. Adds §4.3, the client-write contract: every client-encrypted write states the `secretId` and version its ciphertext is bound to, and the server refuses rather than substitutes, closing a class of silent, unrepairable data loss reachable from an ordinary double-restore or an import planned against a truncated listing. §6.1 now requires `recipientPublicKey` to be stored on the grant row, because every other source for it is mutable and a deferred verifier reading one would report honest grants as forged. §13.1 states where a service token is split, after a client was found sending both halves in the `Authorization` header. No format, no derivation, and no byte layout changed; the additions are request fields and one column. |
| 2026-12-29 | Secret Notes. Adds blob types 14–20 to §2.2, two HKDF branches to §3.3 (`share-link-key` and its sibling `share-link-verifier`), seven purposes to §4.2, the `xkf2` byte container for files and one-time links (the first artifacts stored as bytes rather than an `xk2.` string, because they are measured against a paid quota), and the v1 `user-escrow` AAD under which a notebook the person chose to keep recoverable has its key escrowed under the Root KEK. Every construction is an existing one: the sealed box of §5, AES-256-GCM, HKDF. No existing format, derivation or byte layout changed. |
| 2026-10-12 | P23 (vault escape archive). Adds §14, written before the code that implements it: the archive's ZIP container byte for byte, the `archive.json` document field by field, the opening procedure with its three per-value outcomes (`ok`, `no-key`, `damaged`), split archives, and the security considerations, above all that an archive is a permanent offline target, which the product owner accepted when deciding to email it, and that it is confidential but not authenticated. No new blob type, AAD purpose or HKDF branch: an archive is a container of existing blobs, opened by existing constructions. The review log moves to §15. |
| 2026-10-20 | P19 (paid secret features). Adds blob type 13 to §2.2, the `override-value` purpose to §4.2 and one branch to §3.3's registry, `xecret.v2.override-key`: a personal override is AES-256-GCM under a key HKDF-derived from its owner's *own* X25519 private scalar, so no teammate holding the EDK can open it, no rotation has to touch it, and (the reason it is not a sealed box to the owner's public key, which an earlier draft of this entry specified) nobody but the owner, the server included, can *make* one the owner's client will accept. Two `override-value` vectors join §12, carrying the derived key so a second implementation can tell a derivation fault from an encryption fault. Secret references and environment inheritance add **no** construction: a reference is plaintext metadata the writer declares beside an ordinary type 9 ciphertext, and resolution happens after each value is opened under its own environment's key, so every ciphertext stays bound to the row that holds it. No existing format, derivation, or byte layout changed. |
