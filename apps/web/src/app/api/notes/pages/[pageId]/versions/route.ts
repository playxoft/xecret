import { listVersions } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/** A page's earlier versions, newest first. Ciphertext only, as every other read here. */
export const GET = authenticatedRoute<{ pageId: string }>(
  async ({ params, principal, services }) => {
    const notes = personalNotes(principal);
    await enforceSecretRateLimit(services, principal, 'read');
    return listVersions(services, notes, pageIdFromPath(params.pageId));
  },
);
