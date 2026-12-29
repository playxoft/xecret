import { fromBase64Url } from '@xecret/core/crypto';
import {
  MAX_NOTE_SHARE_BYTES,
  NOTE_FILE_OVERHEAD_BYTES,
  looksLikeNoteFile,
} from '@xecret/core/crypto/client';
import {
  countLiveShareLinks,
  findNotePage,
  insertShareLink,
  MAX_LIVE_SHARE_LINKS,
  noteObjectKey,
  revokeShareLink,
} from '@xecret/db/repositories';
import { errors } from '@/server/errors';
import { json, parseQuery, readBinaryBody } from '@/server/http';
import { repositoryAnswer } from '@/server/notes-handlers';
import { deleteNoteObjects, notesUserId, orgNotes, putNoteObject } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import {
  SHARE_LINK_MAX_HOURS,
  shareCreateQuerySchema,
  shareIdFromPath,
} from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * One one-time link the caller makes or withdraws.
 *
 * `PUT` stores the payload — a page's text and pictures, encrypted in the
 * browser under a key derived from the link's fragment (and its passcode, when
 * it has one) — with how many views it allows and when it expires. The query
 * carries `verifierHash`, the SHA-256 of the open verifier: what lets the
 * public open route refuse anybody without the fragment before a view is
 * spent. A link made from an organisation's page needs the organisation to
 * allow links, and the maker to hold a grant on the page.
 *
 * `DELETE` revokes it, and its payload is deleted at once.
 */

type Params = { shareId: string };

const VERIFIER_HASH = /^[A-Za-z0-9_-]{43}$/;

export const PUT = authenticatedRoute<Params>(
  async ({ request, params, principal, services, audit, record }) => {
    const userId = notesUserId(principal);
    await enforceSecretRateLimit(services, principal, 'write');
    const shareId = shareIdFromPath(params.shareId);
    const query = parseQuery(request, shareCreateQuerySchema);

    const verifierHash = new URL(request.url).searchParams.get('verifierHash') ?? '';
    if (!VERIFIER_HASH.test(verifierHash)) throw errors.badRequest('verifierHash is required.');

    const hours = Number(query.expiresInHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > SHARE_LINK_MAX_HOURS) {
      throw errors.badRequest(`A link lasts between 1 hour and ${SHARE_LINK_MAX_HOURS / 24} days.`);
    }

    // Where the shared page came from: an organisation's notebook answers to
    // its policy and its grants; a personal page to its owner alone.
    let orgId: string | null = null;
    if (query.orgId !== undefined) {
      const notes = await orgNotes(services, principal, query.orgId);
      if (notes.settings?.allowShareLinks === false) {
        throw errors.forbidden('This organisation does not allow one-time links from its notes.');
      }
      if (query.pageId === undefined)
        throw errors.badRequest('A link from an organisation names its page.');
      const page = await findNotePage(services.db, notes.space, query.pageId);
      if (!page) throw errors.notFound('no such page');
      orgId = notes.space.orgId;
      record(
        audit(orgId).success(
          'note.share_link_created',
          { type: 'note_share_link', id: shareId },
          {},
        ),
      );
    } else if (query.pageId !== undefined) {
      const page = await findNotePage(services.db, { kind: 'personal', userId }, query.pageId);
      if (!page) throw errors.notFound('no such page');
    }

    if ((await countLiveShareLinks(services.db, userId)) >= MAX_LIVE_SHARE_LINKS) {
      throw errors.conflict(
        `You have ${MAX_LIVE_SHARE_LINKS} links waiting to be opened. Revoke some before making more.`,
      );
    }

    const bytes = await readBinaryBody(request, MAX_NOTE_SHARE_BYTES + NOTE_FILE_OVERHEAD_BYTES);
    if (bytes.byteLength <= NOTE_FILE_OVERHEAD_BYTES || !looksLikeNoteFile(bytes)) {
      throw errors.badRequest('That is not an encrypted share payload.');
    }

    await putNoteObject(services, noteObjectKey('share', shareId), bytes);
    try {
      await insertShareLink(services.db, {
        id: shareId,
        createdBy: userId,
        orgId,
        pageId: query.pageId ?? null,
        sizeBytes: bytes.byteLength,
        passcodeSalt: query.passcodeSalt === undefined ? null : fromBase64Url(query.passcodeSalt),
        openVerifierHash: fromBase64Url(verifierHash),
        maxViews: query.maxViews === undefined ? 1 : Number(query.maxViews),
        expiresAt: new Date(Date.now() + hours * 3_600_000),
      });
    } catch (cause) {
      await deleteNoteObjects(services, [noteObjectKey('share', shareId)]);
      repositoryAnswer(cause);
    }

    return json({ link: { id: shareId } }, { status: 201 });
  },
);

export const DELETE = authenticatedRoute<Params>(async ({ params, principal, services }) => {
  const userId = notesUserId(principal);
  await enforceSecretRateLimit(services, principal, 'write');
  const shareId = shareIdFromPath(params.shareId);
  const revoked = await revokeShareLink(services.db, userId, shareId);
  if (!revoked) throw errors.notFound('no such live link');
  await deleteNoteObjects(services, [noteObjectKey('share', shareId)]);
  return json({ revoked: true });
});
