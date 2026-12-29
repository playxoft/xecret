import { json } from '@/server/http';
import { orgNotes, recoverOrgGrantsFromEscrow } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * After the caller's vault was reset: every page shared with them whose key the
 * organisation keeps in escrow is sealed again to their new vault. Pages the
 * organisation keeps private wait for a member who can open them to share them
 * again.
 */
export const POST = authenticatedRoute<{ orgSlug: string }>(
  async ({ params, principal, services }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const resealed = await recoverOrgGrantsFromEscrow(services, notes.space.orgId, notes.userId);
    return json({ resealed });
  },
);
