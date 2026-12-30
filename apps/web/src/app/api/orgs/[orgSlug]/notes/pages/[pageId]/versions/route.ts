import { listVersions } from '@/server/notes-handlers';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/** A shared page's earlier versions, newest first. */
export const GET = authenticatedRoute<{ orgSlug: string; pageId: string }>(
  async ({ params, principal, services }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'read');
    return listVersions(services, notes, pageIdFromPath(params.pageId));
  },
);
