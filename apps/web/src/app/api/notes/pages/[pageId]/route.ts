import { readJsonBody } from '@/server/http';
import { deletePage, getPage, patchPage } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * One page of the caller's notebook: `GET` with its body, `PATCH` to save, move
 * or flag it, `DELETE` to move it to the Trash — or, with `?permanent=1` from
 * the Trash, to delete it for good.
 */

type Params = { pageId: string };

export const GET = authenticatedRoute<Params>(async ({ params, principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'read');
  return getPage(services, notes, pageIdFromPath(params.pageId));
});

export const PATCH = authenticatedRoute<Params>(
  async ({ request, params, principal, services }) => {
    const notes = personalNotes(principal);
    await enforceSecretRateLimit(services, principal, 'write');
    return patchPage(services, notes, pageIdFromPath(params.pageId), await readJsonBody(request));
  },
);

export const DELETE = authenticatedRoute<Params>(
  async ({ request, params, principal, services }) => {
    const notes = personalNotes(principal);
    await enforceSecretRateLimit(services, principal, 'write');
    const permanent = new URL(request.url).searchParams.get('permanent') === '1';
    return deletePage(services, notes, pageIdFromPath(params.pageId), permanent);
  },
);
