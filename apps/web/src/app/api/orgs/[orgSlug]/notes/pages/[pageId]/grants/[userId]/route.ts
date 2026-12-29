import { removeNotePageGrant, setNotePageGrantRole } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { repositoryAnswer, requirePage, requirePageRole } from '@/server/notes-handlers';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { grantRoleSchema, pageIdFromPath, userIdFromPath } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * One member's access to a shared page. `PATCH` changes their role; `DELETE`
 * withdraws it — and marks the page due a new key, because they may still hold
 * the one they had. Managers only, except that anybody may remove themselves.
 */

type Params = { orgSlug: string; pageId: string; userId: string };

export const PATCH = authenticatedRoute<Params>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const pageId = pageIdFromPath(params.pageId);
    const userId = userIdFromPath(params.userId);
    const page = await requirePage(services, notes, pageId);
    requirePageRole(notes, page, 'manager');
    const body = await parseJsonBody(request, grantRoleSchema);
    if (userId === notes.userId && body.role !== 'manager') {
      throw errors.conflict('Make somebody else a manager, then change your own role.');
    }

    await setNotePageGrantRole(services.db, notes.space.orgId, pageId, userId, body.role).catch(
      repositoryAnswer,
    );
    record(
      audit(notes.space.orgId).success(
        'note.page_shared',
        { type: 'note_page', id: pageId },
        { newRole: body.role, reason: `user ${userId}` },
      ),
    );
    return json({ role: body.role });
  },
);

export const DELETE = authenticatedRoute<Params>(
  async ({ params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    const pageId = pageIdFromPath(params.pageId);
    const userId = userIdFromPath(params.userId);
    const page = await requirePage(services, notes, pageId);
    if (userId !== notes.userId) requirePageRole(notes, page, 'manager');

    await removeNotePageGrant(services.db, notes.space.orgId, pageId, userId).catch(
      repositoryAnswer,
    );
    record(
      audit(notes.space.orgId).success(
        'note.page_unshared',
        { type: 'note_page', id: pageId },
        { reason: `user ${userId}` },
      ),
    );
    return json({ removed: true });
  },
);
