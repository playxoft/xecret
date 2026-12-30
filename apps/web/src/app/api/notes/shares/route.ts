import { listShareLinks } from '@xecret/db/repositories';
import { json } from '@/server/http';
import { notesUserId } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { toShareLink } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * The one-time links the caller has made, newest first: whether each is still
 * waiting, was opened (and when), expired or was revoked. Never a payload, and
 * never a link's fragment — this server has never seen one.
 */
export const GET = authenticatedRoute(async ({ principal, services }) => {
  const userId = notesUserId(principal);
  await enforceSecretRateLimit(services, principal, 'read');
  const links = await listShareLinks(services.db, userId);
  const now = new Date();
  return json({ links: links.map((link) => toShareLink(link, now)) });
});
