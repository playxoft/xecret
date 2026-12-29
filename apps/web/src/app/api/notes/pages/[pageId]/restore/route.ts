import { restorePage } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/** Brings a page back from the Trash, with the pages that went with it, inside the plan. */
export const POST = authenticatedRoute<{ pageId: string }>(
  async ({ params, principal, services }) => {
    const notes = personalNotes(principal);
    await enforceSecretRateLimit(services, principal, 'write');
    return restorePage(services, notes, pageIdFromPath(params.pageId));
  },
);
