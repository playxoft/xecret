import { resealNotebook } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import {
  bytesEqual,
  currentPublicKey,
  decodePublicKey,
  personalNotes,
} from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { notebookResealSchema, toNotebook } from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Seals the notebook key again to the account's current public key, by a
 * client that could still open the old box — the retained vault, inside its
 * seven days after a reset. The generation never changes here; only who the
 * key is sealed to.
 */
export const POST = authenticatedRoute(async ({ request, principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const body = await parseJsonBody(request, notebookResealSchema);

  const current = await currentPublicKey(services.db, notes.userId);
  if (current === null) throw errors.conflict('vault_required: set up your vault first.');
  const sealedTo = decodePublicKey(body.sealedTo);
  if (!bytesEqual(sealedTo, current)) {
    throw errors.conflict('vault_changed: your vault changed. Reload and try again.');
  }
  if (body.previous && !bytesEqual(decodePublicKey(body.previous.sealedTo), current)) {
    throw errors.conflict('vault_changed: your vault changed. Reload and try again.');
  }

  const notebook = await resealNotebook(services.db, notes.userId, {
    keyVersion: body.keyVersion,
    sealedKey: encodeBlob(body.sealedKey),
    sealedTo,
    previous: body.previous && {
      keyVersion: body.previous.keyVersion,
      sealedKey: encodeBlob(body.previous.sealedKey),
      sealedTo: decodePublicKey(body.previous.sealedTo),
    },
  }).catch(repositoryAnswer);
  return json({ notebook: toNotebook(notebook, current) });
});
