import { setOrgPageEscrow } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer, requirePage, requirePageRole } from '@/server/notes-handlers';
import { escrowOrgPageKey, orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { pageEscrowSchema, pageIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * Escrows a shared page's key, for an organisation that switched to recoverable
 * after the page was made: the first editor who opens the page hands its key
 * over, and it is escrowed under the organisation's master key. Only where the
 * page has no copy yet — an existing copy is never replaced — and refused while
 * the organisation is private, when there must be no copy at all.
 */
export const POST = authenticatedRoute<{ orgSlug: string; pageId: string }>(
  async ({ request, params, principal, services }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    if (notes.settings?.recoveryMode !== 'recoverable') {
      throw errors.conflict('This organisation keeps its notes private: no copy is kept.');
    }
    const pageId = pageIdFromPath(params.pageId);
    const page = await requirePage(services, notes, pageId);
    requirePageRole(notes, page, 'editor');
    if (page.escrowed) return json({ escrowed: false });
    const body = await parseJsonBody(request, pageEscrowSchema);
    if (body.keyVersion !== page.keyVersion) {
      throw errors.conflict('The page was given a new key. Reload and try again.');
    }
    const escrow = await escrowOrgPageKey(services, notes.space.orgId, pageId, body.pageKey);
    const escrowed = await setOrgPageEscrow(
      services.db,
      notes.space.orgId,
      pageId,
      body.keyVersion,
      escrow,
    ).catch(repositoryAnswer);
    return json({ escrowed });
  },
);
