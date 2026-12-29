import { toBase64Url } from '@xecret/core/crypto';
import {
  listNotePageGrants,
  listNoteShareCandidates,
  upsertNotePageGrants,
} from '@xecret/db/repositories';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer, requirePage, requirePageRole } from '@/server/notes-handlers';
import { decodePublicKey, orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { grantsWriteSchema, pageIdFromPath, toGrant } from '@/server/schemas/notes';
import { encodeBlob } from '@/server/schemas/vault';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Who a shared page is shared with.
 *
 * `GET` lists the grants — each saying whether the key is sealed to the
 * member's *current* vault — and every member it could be shared with, with
 * the public key to seal it to. Anybody the page is shared with may see who
 * else it is shared with.
 *
 * `PUT` shares it (managers only): for each member, a role and the page key
 * sealed in the browser to their public key. The same call seals the key again
 * to a member whose vault was reset.
 */

type Params = { orgSlug: string; pageId: string };

export const GET = authenticatedRoute<Params>(async ({ params, principal, services }) => {
  const notes = await orgNotes(services, principal, params.orgSlug);
  await enforceSecretRateLimit(services, principal, 'read');
  const pageId = pageIdFromPath(params.pageId);
  await requirePage(services, notes, pageId);

  const [grants, candidates] = await Promise.all([
    listNotePageGrants(services.db, pageId),
    listNoteShareCandidates(services.db, notes.space.orgId),
  ]);
  return json({
    grants: grants.map(toGrant),
    candidates: candidates.map((candidate) => ({
      userId: candidate.userId,
      email: candidate.email,
      displayName: candidate.displayName,
      publicKey: candidate.publicKey ? toBase64Url(new Uint8Array(candidate.publicKey)) : null,
    })),
  });
});

export const PUT = authenticatedRoute<Params>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const pageId = pageIdFromPath(params.pageId);
    const page = await requirePage(services, notes, pageId);
    requirePageRole(notes, page, 'manager');
    const body = await parseJsonBody(request, grantsWriteSchema);

    await upsertNotePageGrants(
      services.db,
      notes.space.orgId,
      pageId,
      body.grants.map((grant) => ({
        userId: grant.userId,
        role: grant.role,
        keyVersion: grant.keyVersion,
        sealedKey: encodeBlob(grant.sealedKey),
        sealedTo: decodePublicKey(grant.sealedTo),
      })),
      notes.userId,
    ).catch(repositoryAnswer);

    const builder = audit(notes.space.orgId);
    record(
      ...body.grants.map((grant) =>
        builder.success(
          'note.page_shared',
          { type: 'note_page', id: pageId },
          { newRole: grant.role, reason: `user ${grant.userId}` },
        ),
      ),
    );
    return json({ shared: body.grants.length });
  },
);
