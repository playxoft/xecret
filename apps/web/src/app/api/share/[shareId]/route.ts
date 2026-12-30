import { toBase64Url } from '@xecret/core/crypto';
import { findShareLink } from '@xecret/db/repositories';
import { json } from '@/server/http';
import { enforce, rateLimitKey } from '@/server/rate-limit';
import { publicRoute } from '@/server/route';
import { shareIdFromPath } from '@/server/schemas/notes';

/**
 * What a recipient's browser needs before it can open a one-time link: whether
 * it can still be opened, whether it asks for a passcode (and the passcode's
 * salt), and when it expires. Public — the recipient has no account — and it
 * spends nothing: opening is `POST …/open`, which needs the verifier only the
 * fragment yields.
 *
 * A link that does not exist and one that is used up, revoked or expired all
 * answer the same `available: false`, so the endpoint tells a guesser nothing
 * about which ids were ever real.
 */
export const GET = publicRoute<{ shareId: string }>(async ({ params, services }) => {
  await enforce(
    services.env,
    'RL_SECRET_READ',
    rateLimitKey(['share-meta', services.meta.ipAddress]),
  );
  const link = await findShareLink(services.db, shareIdFromPath(params.shareId));
  const now = new Date();
  const available =
    link !== null &&
    link.payloadDeletedAt === null &&
    link.revokedAt === null &&
    link.expiresAt > now &&
    link.viewCount < link.maxViews;

  if (!available) return json({ available: false });
  return json({
    available: true,
    passcodeSalt: link.passcodeSalt ? toBase64Url(new Uint8Array(link.passcodeSalt)) : null,
    expiresAt: link.expiresAt.toISOString(),
    viewsLeft: link.maxViews - link.viewCount,
  });
});
