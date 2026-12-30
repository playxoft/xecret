import { restorePage } from '@/server/notes-handlers';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/** Brings a shared page back from the Trash, inside the organisation's plan. Managers only. */
export const POST = authenticatedRoute<{ orgSlug: string; pageId: string }>(
  async ({ params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    return restorePage(services, notes, pageIdFromPath(params.pageId), {
      builder: audit(notes.space.orgId),
      record,
    });
  },
);
