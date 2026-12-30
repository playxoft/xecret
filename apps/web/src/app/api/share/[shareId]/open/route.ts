import { fromBase64Url, timingSafeEqual } from '@xecret/core/crypto';
import {
  findShareLink,
  MAX_SHARE_OPEN_FAILURES,
  noteObjectKey,
  queueNoteObjectDeletion,
  endShareLink,
  releaseShareAttempt,
  reserveShareAttempt,
  shareLinkStillAllowed,
  spendShareView,
} from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import type { ServiceContext } from '@/server/context';
import { json, parseJsonBody } from '@/server/http';
import { deleteNoteObjects, getNoteObject, objectResponse } from '@/server/notes-service';
import { enforce, rateLimitKey } from '@/server/rate-limit';
import { publicRoute } from '@/server/route';
import { shareIdFromPath, shareOpenSchema } from '@/server/schemas/notes';

/**
 * Opens a one-time link: answers the encrypted payload and spends one view.
 *
 * ── The order, and why ──
 *  1. The link verifier is checked first. Only somebody with the link's
 *     fragment can derive it, and a wrong one costs the link nothing: a crawler,
 *     a chat app's preview or somebody holding the id alone can neither open the
 *     link nor use it up. The route is rate-limited by address besides.
 *  2. For a link with a passcode, the passcode verifier: only somebody who holds
 *     the whole link can be wrong about it, so a wrong one is counted, and the
 *     fifth ends the link.
 *  3. The payload is read before the view is spent, and returned only if the
 *     spend succeeds — so two people opening the last view at once cannot both
 *     receive it, and a storage failure never wastes a view.
 *  4. The view that uses the link up deletes the payload, there and then — or,
 *     if storage refuses, queues it for the purge; the recipient still gets it.
 *
 * Public. Every refusal for a link that cannot be opened is the same `404`,
 * whatever the reason.
 */

/** Used up, expired, revoked or never real: one answer for all of them. */
function gone(): never {
  throw errors.notFound('share link unavailable');
}

async function digestMatches(presented: string, stored: Uint8Array): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64Url(presented)));
  return timingSafeEqual(digest, new Uint8Array(stored));
}

async function dropPayload(services: ServiceContext, shareId: string): Promise<void> {
  const key = noteObjectKey('share', shareId);
  await deleteNoteObjects(services, [key]).catch(() => queueNoteObjectDeletion(services.db, key));
}

export const POST = publicRoute<{ shareId: string }>(async ({ request, params, services }) => {
  await enforce(
    services.env,
    'RL_SECRET_READ',
    rateLimitKey(['share-open', services.meta.ipAddress]),
  );
  const shareId = shareIdFromPath(params.shareId);
  const body = await parseJsonBody(request, shareOpenSchema);

  const link = await findShareLink(services.db, shareId);
  if (
    !link ||
    link.payloadDeletedAt !== null ||
    link.revokedAt !== null ||
    link.expiresAt <= new Date()
  ) {
    gone();
  }

  if (!(await digestMatches(body.verifier, link.openVerifierHash))) {
    return json(
      {
        error: {
          code: 'forbidden',
          message:
            'This link is incomplete. Copy the whole link, including everything after the #.',
          reason: 'incomplete',
        },
      },
      { status: 403 },
    );
  }

  // A link from an organisation's notes opens only while the organisation
  // allows links and its maker is still a member: switching links off, or
  // removing somebody, reaches the links already sent.
  if (!(await shareLinkStillAllowed(services.db, link))) gone();

  if (link.passcodeVerifierHash !== null) {
    // The attempt is taken before the comparison, so guesses sent all at once
    // are still five guesses — not as many as arrive before the fifth failure
    // is written.
    const used = await reserveShareAttempt(services.db, shareId);
    if (used === null) gone();
    const right =
      body.passcodeVerifier !== undefined &&
      (await digestMatches(body.passcodeVerifier, link.passcodeVerifierHash));
    if (right) {
      await releaseShareAttempt(services.db, shareId);
    } else {
      const attemptsLeft = Math.max(0, MAX_SHARE_OPEN_FAILURES - used);
      if (attemptsLeft === 0) {
        await endShareLink(services.db, shareId);
        await dropPayload(services, shareId);
      }
      return json(
        {
          error: {
            code: 'forbidden',
            message:
              attemptsLeft === 0
                ? 'Too many wrong passcodes. This link no longer opens.'
                : 'That passcode is not right.',
            reason: 'passcode',
            attemptsLeft,
          },
        },
        { status: 403 },
      );
    }
  }

  const payload = await getNoteObject(services, noteObjectKey('share', shareId));
  if (!payload) gone();

  const spent = await spendShareView(services.db, shareId);
  if (!spent) gone();
  if (spent.consumed) await dropPayload(services, shareId);

  const response = objectResponse(payload);
  response.headers.set('x-xecret-views-left', String(spent.maxViews - spent.viewCount));
  return response;
});
