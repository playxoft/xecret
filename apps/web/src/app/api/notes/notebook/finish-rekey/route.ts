import { finishNotebookRekey, findVaultKeys } from '@xecret/db/repositories';
import { json } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { toNotebook } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Ends a switch to private: drops the previous notebook-key generation once no
 * page is wrapped under it. Refused, naming how many are left, while any is —
 * the client moves them first and asks again.
 */
export const POST = authenticatedRoute(async ({ principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const notebook = await finishNotebookRekey(services.db, notes.userId).catch(repositoryAnswer);
  const vault = await findVaultKeys(services.db, notes.userId);
  return json({ notebook: toNotebook(notebook, vault?.encPublicKey ?? null) });
});
