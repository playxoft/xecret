import { downloadFile, uploadFile } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { fileIdFromPath, pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * One encrypted picture or attachment on a page of the caller's notebook: `PUT`
 * stores it (`?kind=image|attachment`, the `xkf2` bytes as the body), `GET`
 * returns the bytes for the browser to decrypt.
 */

type Params = { pageId: string; fileId: string };

export const PUT = authenticatedRoute<Params>(async ({ request, params, principal, services }) => {
  const notes = personalNotes(principal);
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
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'read');
  return downloadFile(
    services,
    notes,
    pageIdFromPath(params.pageId),
    fileIdFromPath(params.fileId),
  );
});
