import { saveNoteOrgSettings } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { orgNoteSettingsSchema } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * An organisation's notes settings, set by an owner or admin.
 *
 *  - **recoverable**: every page key is escrowed under the organisation's
 *    master key, so a member who resets their vault gets their pages back
 *    without anybody re-sharing them. Pages made before the switch are escrowed
 *    as the members who can open them next open them.
 *  - **private**: no page key is held here. Switching to private deletes every
 *    escrow copy at once and marks every page due a new key, which the next
 *    member who opens it gives it.
 *
 * `allowShareLinks` decides whether a one-time link may be made from the
 * organisation's pages at all.
 */
export const PUT = authenticatedRoute<{ orgSlug: string }>(
  async ({ request, params, principal, services, audit, record }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'write');
    if (!notes.canManageSettings) {
      throw errors.forbidden(
        'Only an owner or admin can change how this organisation’s notes are protected.',
      );
    }
    const body = await parseJsonBody(request, orgNoteSettingsSchema);

    const { settings, becamePrivate } = await saveNoteOrgSettings(services.db, {
      orgId: notes.space.orgId,
      recoveryMode: body.recoveryMode,
      allowShareLinks: body.allowShareLinks,
      updatedBy: notes.userId,
    });

    record(
      audit(notes.space.orgId).success(
        'note.settings_changed',
        { type: 'note_settings', id: notes.space.orgId },
        { reason: `${settings.recoveryMode}${settings.allowShareLinks ? '' : ', links off'}` },
      ),
    );

    return json({
      settings: { recoveryMode: settings.recoveryMode, allowShareLinks: settings.allowShareLinks },
      becamePrivate,
    });
  },
);
