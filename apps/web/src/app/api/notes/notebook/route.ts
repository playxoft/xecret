import {
  beginNotebookRekey,
  createNotebook,
  deleteNotebook,
  findNotebook,
  makeNotebookRecoverable,
} from '@xecret/db/repositories';
import type { ServiceContext } from '@/server/context';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import {
  bytesEqual,
  currentPublicKey,
  decodePublicKey,
  escrowNotebookKey,
  personalNotes,
} from '@/server/notes-service';
import { assertRecentAccountOwner } from '@/server/reauth-service';
import { authenticatedRoute } from '@/server/route';
import {
  notebookCreateSchema,
  notebookDeleteSchema,
  notebookModeSchema,
  toNotebook,
} from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * The caller's notebook itself.
 *
 *  - `POST` creates it: the first-run choice between **recoverable** (the
 *    notebook key is escrowed here, so a vault reset keeps the notes) and
 *    **private** (nobody but the owner ever holds it).
 *  - `PATCH` switches between the two, at any time. To recoverable: the client
 *    hands over the current notebook key to escrow. To private: the escrow is
 *    deleted in the same statement that starts a re-key — a new notebook key,
 *    sealed to the owner — and the client then moves every page onto it
 *    (`POST /api/notes/pages/{id}/rekey`), because the server held the old key
 *    and so, in principle, every page key under it.
 *  - `DELETE` starts again: the notebook and every personal page, gone. For
 *    somebody whose private notebook's key went with a lost vault.
 *
 * A key box must be sealed to the account's *current* public key; a box sealed
 * to anything else would be a notebook nobody could open.
 */

async function requireCurrentKey(
  services: ServiceContext,
  userId: string,
  sealedTo: string,
): Promise<Uint8Array> {
  const current = await currentPublicKey(services.db, userId);
  if (current === null) throw errors.conflict('vault_required: set up your vault first.');
  const claimed = decodePublicKey(sealedTo);
  if (!bytesEqual(claimed, current)) {
    throw errors.conflict('vault_changed: your vault changed. Reload and try again.');
  }
  return current;
}

export const POST = authenticatedRoute(async ({ request, principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const body = await parseJsonBody(request, notebookCreateSchema);
  const sealedTo = await requireCurrentKey(services, notes.userId, body.sealedTo);

  const escrow =
    body.recoveryMode === 'recoverable'
      ? await escrowNotebookKey(services, notes.userId, 1, body.notebookKey)
      : null;
  const notebook = await createNotebook(services.db, {
    userId: notes.userId,
    recoveryMode: body.recoveryMode,
    sealedKey: encodeBlob(body.sealedKey),
    sealedTo,
    escrow,
  }).catch(repositoryAnswer);

  return json({ notebook: toNotebook(notebook, sealedTo) }, { status: 201 });
});

export const PATCH = authenticatedRoute(async ({ request, principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const body = await parseJsonBody(request, notebookModeSchema);
  const current = await currentPublicKey(services.db, notes.userId);

  if (body.recoveryMode === 'recoverable') {
    const existing = await findNotebook(services.db, notes.userId);
    if (!existing) throw errors.notFound('no notebook');
    if (existing.recoveryMode === 'recoverable') {
      return json({ notebook: toNotebook(existing, current) });
    }
    const escrow = await escrowNotebookKey(
      services,
      notes.userId,
      body.keyVersion,
      body.notebookKey,
    );
    const notebook = await makeNotebookRecoverable(services.db, notes.userId, {
      keyVersion: body.keyVersion,
      escrow,
    }).catch(repositoryAnswer);
    return json({ notebook: toNotebook(notebook, current) });
  }

  const sealedTo = await requireCurrentKey(services, notes.userId, body.sealedTo);
  const notebook = await beginNotebookRekey(services.db, notes.userId, {
    fromKeyVersion: body.fromKeyVersion,
    sealedKey: encodeBlob(body.sealedKey),
    sealedTo,
  }).catch(repositoryAnswer);
  return json({ notebook: toNotebook(notebook, sealedTo) });
});

export const DELETE = authenticatedRoute(async ({ request, principal, services }) => {
  const notes = personalNotes(principal);
  if (principal.kind !== 'user') throw errors.forbidden('Only you can delete your notes.');
  await enforceSecretRateLimit(services, principal, 'write');
  const body = await parseJsonBody(request, notebookDeleteSchema);
  // Every page, for good, with the key that opens them: only after this person
  // signed in again and entered the code emailed to them. The proof is spent
  // before anything is deleted, so it can never be used twice.
  await assertRecentAccountOwner(
    services,
    principal,
    body.reauthProof,
    new Date(),
    'deleting all your notes',
  );
  const deleted = await deleteNotebook(services.db, notes.userId);
  return json({ deleted });
});
