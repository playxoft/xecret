import { insertNotePage } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import {
  bytesEqual,
  currentPublicKey,
  decodePublicKey,
  escrowOrgPageKey,
  orgNotes,
  requireOrgNotesSetUp,
  requireFolderCapacity,
  requirePageCapacity,
  requireStorageCapacity,
} from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { MAX_NOTE_FOLDER_BODY_LENGTH, orgPageCreateSchema } from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Creates a page in an organisation's shared notebook. Any member may; the page
 * starts shared with its creator alone, as its manager, with the page key
 * sealed to them. When the organisation keeps its notes recoverable the client
 * hands the page key over too, and it is escrowed under the organisation's
 * master key in the same write.
 */
export const POST = authenticatedRoute<{ orgSlug: string }>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const settings = requireOrgNotesSetUp(notes);
    const body = await parseJsonBody(request, orgPageCreateSchema);
    if (body.kind === 'folder' && body.encBody.length > MAX_NOTE_FOLDER_BODY_LENGTH) {
      throw errors.badRequest('A folder has a name and a colour, not a body.');
    }

    const current = await currentPublicKey(services.db, notes.userId);
    const sealedTo = decodePublicKey(body.sealedTo);
    if (current === null || !bytesEqual(sealedTo, current)) {
      throw errors.conflict('vault_changed: your vault changed. Reload and try again.');
    }
    if (settings.recoveryMode === 'recoverable' && body.pageKey === undefined) {
      throw errors.badRequest('This organisation keeps its notes recoverable: send the page key.');
    }
    const escrow =
      settings.recoveryMode === 'recoverable' && body.pageKey !== undefined
        ? await escrowOrgPageKey(services, notes.space.orgId, body.id, body.pageKey)
        : null;

    await services.db
      .transaction(async (tx) => {
        if (body.kind === 'folder') await requireFolderCapacity(tx, notes.space, 1);
        else await requirePageCapacity(tx, notes.space, notes.limits, 1);
        await requireStorageCapacity(
          tx,
          notes.space,
          notes.limits,
          body.encTitle.length + body.encBody.length,
        );
        await insertNotePage(
          tx,
          notes.space,
          {
            id: body.id,
            kind: body.kind,
            parentId: body.parentId,
            position: body.position,
            encTitle: encodeBlob(body.encTitle),
            encBody: encodeBlob(body.encBody),
            escrow,
          },
          { sealedKey: encodeBlob(body.sealedKey), sealedTo },
        );
      })
      .catch(repositoryAnswer);

    record(
      audit(notes.space.orgId).success('note.page_created', { type: 'note_page', id: body.id }, {}),
    );
    return json({ page: { id: body.id, revision: 1 } }, { status: 201 });
  },
);
