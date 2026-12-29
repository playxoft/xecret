import * as z from 'zod/mini';
import { fromBase64Url, timingSafeEqual } from '@xecret/core/crypto';
import {
  findShareLink,
  noteObjectKey,
  recordShareOpenFailure,
  spendShareView,
} from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseJsonBody } from '@/server/http';
import { deleteNoteObjects, getNoteObject, objectResponse } from '@/server/notes-service';
import { enforce, rateLimitKey } from '@/server/rate-limit';
import { publicRoute } from '@/server/route';
import { shareIdFromPath } from '@/server/schemas/notes';

/**
 * Opens a one-time link: answers the encrypted payload and spends one view.
 *
 * ── The order, and why ──
 *  1. The verifier is checked first. Only somebody with the link's fragment —
 *     and its passcode, when it has one — can derive it, so a crawler or a
 *     chat app's link preview that fetches the page cannot use the link up,
 *     and a mistyped passcode costs one of five attempts rather than the link.
 *  2. The payload is read before the view is spent, and returned only if the
 *     spend succeeds — so two people opening the last view at once cannot both
 *     receive it, and a storage failure never wastes a view.
 *  3. The view that uses the link up deletes the payload, there and then.
 *
 * Public, rate-limited by address. Every refusal for a link that cannot be
 * opened is the same `404`, whatever the reason.
 */

const openSchema = z.strictObject({
  verifier: z
    .string()
    .check(z.regex(/^[A-Za-z0-9_-]{43}$/, 'The verifier is 32 bytes, base64url encoded.')),
});

/** Used up, expired, revoked or never real: one answer for all of them. */
function gone(): never {
  throw errors.notFound('share link unavailable');
}

export const POST = publicRoute<{ shareId: string }>(async ({ request, params, services }) => {
  await enforce(
    services.env,
    'RL_SECRET_READ',
    rateLimitKey(['share-open', services.meta.ipAddress]),
  );
  const shareId = shareIdFromPath(params.shareId);
  const body = await parseJsonBody(request, openSchema);

  const link = await findShareLink(services.db, shareId);
  if (
    !link ||
    link.payloadDeletedAt !== null ||
    link.revokedAt !== null ||
    link.expiresAt <= new Date()
  ) {
    gone();
  }

  const presented = new Uint8Array(
    await crypto.subtle.digest('SHA-256', fromBase64Url(body.verifier)),
  );
  if (!timingSafeEqual(presented, new Uint8Array(link.openVerifierHash))) {
    const attemptsLeft = await recordShareOpenFailure(services.db, shareId);
    if (attemptsLeft === 0) await deleteNoteObjects(services, [noteObjectKey('share', shareId)]);
    return json(
      {
        error: {
          code: 'forbidden',
          message:
            attemptsLeft === 0
              ? 'Too many wrong passcodes. This link no longer opens.'
              : 'That passcode is not right.',
          attemptsLeft,
        },
      },
      { status: 403 },
    );
  }

  const payload = await getNoteObject(services, noteObjectKey('share', shareId));
  if (!payload) gone();

  const spent = await spendShareView(services.db, shareId);
  if (!spent) gone();
  if (spent.consumed) await deleteNoteObjects(services, [noteObjectKey('share', shareId)]);

  const response = objectResponse(payload);
  response.headers.set('x-xecret-views-left', String(spent.maxViews - spent.viewCount));
  return response;
});
