import { rekeyOrgPage } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer, requirePage, requirePageRole } from '@/server/notes-handlers';
import { decodePublicKey, escrowOrgPageKey, orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { orgPageRekeySchema, pageIdFromPath } from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Gives a shared page a new key: after a member lost access, or after the
 * organisation switched to private. The title and body are re-encrypted under
 * it and it is sealed to every member who keeps access — all of them, or the
 * re-key is refused — and escrowed again when the organisation is recoverable.
 * Editors and managers; the page's history goes with the old key.
 */
export const POST = authenticatedRoute<{ orgSlug: string; pageId: string }>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const pageId = pageIdFromPath(params.pageId);
    const page = await requirePage(services, notes, pageId);
    requirePageRole(notes, page, 'editor');
    const body = await parseJsonBody(request, orgPageRekeySchema);

    const recoverable = notes.settings?.recoveryMode === 'recoverable';
    if (recoverable && body.pageKey === undefined) {
      throw errors.badRequest('This organisation keeps its notes recoverable: send the page key.');
    }
    const escrow =
      recoverable && body.pageKey !== undefined
        ? await escrowOrgPageKey(services, notes.space.orgId, pageId, body.pageKey)
        : null;

    const keyVersion = await rekeyOrgPage(services.db, notes.space.orgId, pageId, {
      fromKeyVersion: body.fromKeyVersion,
      encTitle: encodeBlob(body.encTitle),
      encBody: encodeBlob(body.encBody),
      grants: body.grants.map((grant) => ({
        userId: grant.userId,
        sealedKey: encodeBlob(grant.sealedKey),
        sealedTo: decodePublicKey(grant.sealedTo),
      })),
      escrow,
    }).catch(repositoryAnswer);

    record(
      audit(notes.space.orgId).success('note.page_rekeyed', { type: 'note_page', id: pageId }, {}),
    );
    return json({ keyVersion });
  },
);
