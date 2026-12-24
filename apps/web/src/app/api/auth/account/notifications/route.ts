import {
  listOrganizationsForUser,
  loadNotificationPreferences,
  saveNotificationPreferences,
} from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { enforce, rateLimitKey } from '@/server/rate-limit';
import { authenticatedRoute } from '@/server/route';
import { notificationPreferencesPatchSchema } from '@/server/schemas/account';
import type { NotificationPreferencesPayload } from '@/server/schemas/account';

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
 * mutation allowance.
 *
 * ── Audited where it takes effect ──
 * The switch changes who is told about new read locations in every
 * organisation where the account is an active owner or admin, so the change is
 * recorded in each of those organisations' audit logs, where their other
 * owners and admins can see that one of them went quiet. An account that
 * administers none has it recorded against its primary organisation, as every
 * other account-level act is.
 */

/**
 * The roles a read-alert digest goes to, by built-in role, as
 * `listReadAlertRecipients` chooses them: the organisations where this switch
 * takes effect.
 */
const ALERTED_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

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

  const memberships = await listOrganizationsForUser(services.db, principal.user.id);
  const administered = memberships
    .filter((membership) => ALERTED_ROLES.has(membership.role))
    .map((membership) => membership.organization.id);
  // Active memberships of live organisations; the first is the one
  // `primaryOrgId` files account-level acts against.
  const primary = memberships[0]?.organization.id;
  const orgIds = administered.length > 0 ? administered : primary === undefined ? [] : [primary];

  const reason = preferences.readAlertEmails
    ? 'new read location emails switched on'
    : 'new read location emails switched off';
  for (const orgId of orgIds) {
    record(
      audit(orgId).success(
        'auth.profile_updated',
        { type: 'user', id: principal.user.id },
        { source: 'dashboard', reason },
      ),
    );
  }

  return json({ preferences: toPayload(preferences) });
});

/** Listed rather than spread, so a setting added to the table later reaches no client by accident. */
function toPayload(preferences: NotificationPreferencesPayload): NotificationPreferencesPayload {
  return { readAlertEmails: preferences.readAlertEmails };
}
