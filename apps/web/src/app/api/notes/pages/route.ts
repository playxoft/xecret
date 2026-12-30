import { findNotebook, insertNotePage } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import {
  personalNoteLimits,
  personalNotes,
  requireFolderCapacity,
  requirePageCapacity,
  requireStorageCapacity,
} from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { MAX_NOTE_FOLDER_BODY_LENGTH, personalPageCreateSchema } from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Creates a page or a folder in the caller's notebook. The id is the client's —
 * it is bound into the AAD of everything encrypted for the page before the page
 * exists here — and the page key must be wrapped under the notebook key's
 * current generation. A page counts against the plan's `notePages`, a folder
 * against `MAX_NOTE_FOLDERS`, under the notebook's lock.
 */
export const POST = authenticatedRoute(async ({ request, principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const body = await parseJsonBody(request, personalPageCreateSchema);
  if (body.kind === 'folder' && body.encBody.length > MAX_NOTE_FOLDER_BODY_LENGTH) {
    throw errors.badRequest('A folder has a name and a colour, not a body.');
  }

  const notebook = await findNotebook(services.db, notes.userId);
  if (!notebook) {
    throw errors.conflict('notebook_required: choose how your notes are protected first.');
  }
  if (body.notebookKeyVersion !== notebook.keyVersion) {
    throw errors.conflict('Your notebook was given a new key. Reload and try again.');
  }

  const limits = await personalNoteLimits(services.db, notes.userId);
  await services.db
    .transaction(async (tx) => {
      // Again, locked: a re-key finishing while this request ran would drop
      // the generation the page key is wrapped under, and the page with it.
      const current = await findNotebook(tx, notes.userId, { lock: true });
      if (current?.keyVersion !== body.notebookKeyVersion) {
        throw errors.conflict('Your notebook was given a new key. Reload and try again.');
      }
      if (body.kind === 'folder') await requireFolderCapacity(tx, notes.space, 1);
      else await requirePageCapacity(tx, notes.space, limits, 1);
      await requireStorageCapacity(
        tx,
        notes.space,
        limits,
        body.encTitle.length + body.encBody.length,
      );
      await insertNotePage(tx, notes.space, {
        id: body.id,
        kind: body.kind,
        parentId: body.parentId,
        position: body.position,
        encTitle: encodeBlob(body.encTitle),
        encBody: encodeBlob(body.encBody),
        wrappedKey: encodeBlob(body.wrappedKey),
        notebookKeyVersion: body.notebookKeyVersion,
      });
    })
    .catch(repositoryAnswer);

  return json({ page: { id: body.id, revision: 1 } }, { status: 201 });
});
