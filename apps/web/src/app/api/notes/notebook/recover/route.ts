import { json } from '@/server/http';
import { personalNotes, recoverNotebookFromEscrow } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * What *recoverable* is for: after a vault reset, the server opens its escrow
 * copy of the notebook key and seals it to the new vault's public key, and the
 * notes open again. Refused for a private notebook, which only its old vault —
 * inside its seven days — can bring back.
 */
export const POST = authenticatedRoute(async ({ principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const outcome = await recoverNotebookFromEscrow(services, notes.userId);
  return json({ outcome });
});
