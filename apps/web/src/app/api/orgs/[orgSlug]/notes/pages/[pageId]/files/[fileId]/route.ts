import { downloadFile, uploadFile } from '@/server/notes-handlers';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { fileIdFromPath, pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * One encrypted picture or attachment on a shared page: `PUT` stores it (editors
 * and managers, inside the organisation's storage), `GET` returns the bytes to
 * a member the page is shared with.
 */

type Params = { orgSlug: string; pageId: string; fileId: string };

export const PUT = authenticatedRoute<Params>(async ({ request, params, principal, services }) => {
  const notes = await orgNotes(services, principal, params.orgSlug);
  await enforceSecretRateLimit(services, principal, 'write');
  return uploadFile(
    services,
    notes,
    pageIdFromPath(params.pageId),
    fileIdFromPath(params.fileId),
    request,
  );
});

export const GET = authenticatedRoute<Params>(async ({ params, principal, services }) => {
  const notes = await orgNotes(services, principal, params.orgSlug);
  await enforceSecretRateLimit(services, principal, 'read');
  return downloadFile(
    services,
    notes,
    pageIdFromPath(params.pageId),
    fileIdFromPath(params.fileId),
  );
});
