import { getVersion } from '@/server/notes-handlers';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath, versionIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/** One earlier version of a shared page. */
export const GET = authenticatedRoute<{ orgSlug: string; pageId: string; versionId: string }>(
  async ({ params, principal, services }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'read');
    return getVersion(
      services,
      notes,
      pageIdFromPath(params.pageId),
      versionIdFromPath(params.versionId),
    );
  },
);
