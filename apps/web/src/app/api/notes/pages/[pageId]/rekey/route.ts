import { findNotebook, rekeyPersonalPage } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import { personalNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageIdFromPath, personalPageRekeySchema } from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Moves one page onto the notebook's new key generation, during a switch to
 * private: a new page key under the new notebook key, the title and body
 * encrypted under it. The page's history goes — it was under the old key.
 */
export const POST = authenticatedRoute<{ pageId: string }>(
  async ({ request, params, principal, services }) => {
    const notes = personalNotes(principal);
    await enforceSecretRateLimit(services, principal, 'write');
    const body = await parseJsonBody(request, personalPageRekeySchema);

    const notebook = await findNotebook(services.db, notes.userId);
    if (!notebook || notebook.previousKeyVersion === null) {
      throw errors.conflict('Your notebook is not re-encrypting pages.');
    }
    if (
      body.toNotebookKeyVersion !== notebook.keyVersion ||
      body.fromNotebookKeyVersion !== notebook.previousKeyVersion
    ) {
      throw errors.conflict('Your notebook changed. Reload and try again.');
    }

    await rekeyPersonalPage(services.db, notes.userId, pageIdFromPath(params.pageId), {
      fromNotebookKeyVersion: body.fromNotebookKeyVersion,
      toNotebookKeyVersion: body.toNotebookKeyVersion,
      expectedRevision: body.expectedRevision,
      wrappedKey: encodeBlob(body.wrappedKey),
      encTitle: encodeBlob(body.encTitle),
      encBody: encodeBlob(body.encBody),
    }).catch(repositoryAnswer);
    return json({ rekeyed: true });
  },
);
