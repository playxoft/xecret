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
 * it and it is sealed to every member who keeps access — all of them, each to
 * their real vault key, or the re-key is refused — and escrowed again when the
 * organisation is recoverable. The page's history goes with the old key.
 *
 * An editor may give a page its new key only when it is due one, which is when
 * the next person to write to it has to. Any other re-key replaces every
 * member's key and deletes the history, which is a manager's decision.
 */
export const POST = authenticatedRoute<{ orgSlug: string; pageId: string }>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const pageId = pageIdFromPath(params.pageId);
    const page = await requirePage(services, notes, pageId);
    requirePageRole(notes, page, page.rekeyDue ? 'editor' : 'manager');
    // A near-full body and a long member list come to more than the usual 1 MiB.
    const body = await parseJsonBody(request, orgPageRekeySchema, 4 * 1024 * 1024);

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
      expectedRevision: body.expectedRevision,
      encTitle: encodeBlob(body.encTitle),
      encBody: encodeBlob(body.encBody),
      onlyIfDue: page.grant?.role !== 'manager',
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
