import { readJsonBody } from '@/server/http';
import { deletePage, getPage, patchPage } from '@/server/notes-handlers';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * One page of an organisation's shared notebook, for a member it is shared
 * with: `GET` reads it, `PATCH` saves, moves or flags it (editors and
 * managers), `DELETE` moves it to the Trash or deletes it for good (managers).
 */

type Params = { orgSlug: string; pageId: string };

export const GET = authenticatedRoute<Params>(async ({ params, principal, services }) => {
  const notes = await orgNotes(services, principal, params.orgSlug);
  await enforceSecretRateLimit(services, principal, 'read');
  return getPage(services, notes, pageIdFromPath(params.pageId));
});

export const PATCH = authenticatedRoute<Params>(
  async ({ request, params, principal, services }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    return patchPage(services, notes, pageIdFromPath(params.pageId), await readJsonBody(request));
  },
);

export const DELETE = authenticatedRoute<Params>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const permanent = new URL(request.url).searchParams.get('permanent') === '1';
    return deletePage(services, notes, pageIdFromPath(params.pageId), permanent, {
      builder: audit(notes.space.orgId),
      record,
    });
  },
);
