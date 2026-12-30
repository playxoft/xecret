import { getVersion } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath, versionIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/** One earlier version of a page: its title and body ciphertext, and their key generation. */
export const GET = authenticatedRoute<{ pageId: string; versionId: string }>(
  async ({ params, principal, services }) => {
    const notes = personalNotes(principal);
    await enforceSecretRateLimit(services, principal, 'read');
    return getVersion(
      services,
      notes,
      pageIdFromPath(params.pageId),
      versionIdFromPath(params.versionId),
    );
  },
);
