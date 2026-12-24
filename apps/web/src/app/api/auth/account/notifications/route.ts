import { loadNotificationPreferences, saveNotificationPreferences } from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { enforce, rateLimitKey } from '@/server/rate-limit';
import { authenticatedRoute } from '@/server/route';
import { notificationPreferencesPatchSchema } from '@/server/schemas/account';
import type { NotificationPreferencesPayload } from '@/server/schemas/account';
import { primaryOrgId } from '@/server/vault-service';

/**
 * `GET` and `PATCH /api/auth/account/notifications`: what this account has
 * chosen to be emailed (migration 0038).
 *
 * One switch today, `readAlertEmails`: "Email me about new read locations",
 * the read-alert digest of every organisation the account owns or administers.
 * On unless switched off. Off stops the mail for this person alone; the reads
 * are still recorded and listed in each environment's policy settings, and
 * the other owners and admins are still mailed (`server/read-alerts.ts`).
 *
 * The same gates as the profile beside it (`PATCH /api/auth/account`): a
 * browser session only, since a CLI token acts for its user over secrets and
 * not over the account itself; the vault lock applies; and a change spends the
 * mutation allowance. Each change is audited against the primary organisation,
 * as every account-level act is: an owner going quiet about where their
 * production secrets are read from is worth a line in the log.
 */

export const GET = authenticatedRoute(async ({ principal, services }) => {
  if (principal.kind !== 'user') {
    throw errors.forbidden('Notification settings require a signed-in browser session.');
  }
  const preferences = await loadNotificationPreferences(services.db, principal.user.id);
  return json({ preferences: toPayload(preferences) });
});

export const PATCH = authenticatedRoute(async ({ request, principal, services, audit, record }) => {
  if (principal.kind !== 'user') {
    throw errors.forbidden('Notification settings require a signed-in browser session.');
  }

  await enforce(services.env, 'RL_MUTATION', rateLimitKey([principal.user.id]));

  const body = await parseJsonBody(request, notificationPreferencesPatchSchema);
  const preferences = await saveNotificationPreferences(services.db, principal.user.id, {
    readAlertEmails: body.readAlertEmails,
  });

  const orgId = await primaryOrgId(services, principal.user.id);
  if (orgId !== null) {
    record(
      audit(orgId).success(
        'auth.profile_updated',
        { type: 'user', id: principal.user.id },
        {
          source: 'dashboard',
          reason: preferences.readAlertEmails
            ? 'new read location emails switched on'
            : 'new read location emails switched off',
        },
      ),
    );
  }

  return json({ preferences: toPayload(preferences) });
});

/** Listed rather than spread, so a setting added to the table later reaches no client by accident. */
function toPayload(preferences: NotificationPreferencesPayload): NotificationPreferencesPayload {
  return { readAlertEmails: preferences.readAlertEmails };
}
