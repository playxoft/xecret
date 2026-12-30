'use client';

import { useEffect, useState } from 'react';

import { uuidv7 } from '@xecret/core/ids';
import {
  deriveShareSecrets,
  encryptSharePayload,
  generateNoteKey,
  MAX_NOTE_SHARE_BYTES,
  toBase64Url,
  zeroize,
} from '@xecret/core/crypto/client';
import { formatAbsoluteTime, formatRelativeTime } from '@/lib/format';
import {
  Alert,
  Badge,
  Button,
  CopyButton,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui';
import { fileIdsIn } from './notes-crypto';
import type { FileRef } from './notes-crypto';
import { formatBytes } from './image-processing';
import * as notesApi from './notes-api';
import { notesError } from './notes-errors';
import { passcodeKey } from './security';
import type { NoteDoc, NotesTarget, NoteTitle, ShareLinkWire } from './types';

/**
 * A one-time link: one page, handed to anybody — a Wi-Fi password to a guest, a
 * recovery code to the person taking over an account — without an account,
 * and without the page staying anywhere afterwards.
 *
 * ── How it stays private ──
 * The page (and its pictures) is encrypted here under a key derived from a
 * random secret that goes in the link's `#` part, which browsers never send to
 * a server. The server stores the encrypted payload and digests of two
 * verifiers — one from the link's secret, one from the secret and the passcode
 * together — and deletes the payload the moment its last view is used, or when
 * it expires, or is revoked. An optional passcode is mixed into the key too, so
 * a link that leaks on its own (a forwarded chat) opens nothing. Only wrong
 * passcodes count towards ending a link: somebody holding the link's id alone
 * cannot use it up.
 *
 * ── What is shared ──
 * A snapshot of the page as it is now. Later edits do not reach the link.
 */

/** A document with every file block's key taken out. */
function withoutFileKeys(node: NoteDoc): NoteDoc {
  const isFile = node.type === 'secureImage' || node.type === 'attachment';
  const attrs = isFile && node.attrs ? { ...node.attrs, key: null } : node.attrs;
  return {
    ...node,
    ...(attrs === undefined ? {} : { attrs }),
    ...(node.content ? { content: node.content.map(withoutFileKeys) } : {}),
  };
}

export interface SharePayload {
  v: 1;
  title: NoteTitle;
  doc: NoteDoc;
  files: Record<string, { mime: string; data: string }>;
}

const EXPIRY_OPTIONS = [
  { hours: 1, label: '1 hour' },
  { hours: 24, label: '1 day' },
  { hours: 72, label: '3 days' },
  { hours: 168, label: '7 days' },
  { hours: 720, label: '30 days' },
] as const;

export interface ShareLinkDialogProps {
  target: NotesTarget;
  pageId: string;
  title: NoteTitle;
  doc: NoteDoc;
  load: ((ref: FileRef, mime: string) => Promise<Blob>) | undefined;
  onClose: () => void;
}

export function ShareLinkDialog({
  target,
  pageId,
  title,
  doc,
  load,
  onClose,
}: ShareLinkDialogProps) {
  const [hours, setHours] = useState('24');
  const [views, setViews] = useState('1');
  const [passcode, setPasscode] = useState('');
  const [creating, setCreating] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [links, setLinks] = useState<ShareLinkWire[] | null>(null);

  const refreshLinks = () =>
    notesApi
      .listShareLinks()
      .then((answer) => setLinks(answer.links.filter((entry) => entry.pageId === pageId)))
      .catch(() => setLinks([]));

  useEffect(() => {
    void refreshLinks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId]);

  async function create(): Promise<void> {
    setCreating(true);
    setError(null);
    const secret = generateNoteKey();
    try {
      // The pictures and files the page shows travel inside the payload,
      // decrypted here and encrypted again under the link's key.
      const files: SharePayload['files'] = {};
      for (const fileId of fileIdsIn(doc)) {
        const node = findNode(doc, fileId);
        const key = node?.attrs?.['key'];
        const mime =
          typeof node?.attrs?.['mime'] === 'string'
            ? node.attrs['mime']
            : 'application/octet-stream';
        if (!load || typeof key !== 'string') continue;
        const blob = await load({ fileId, key }, mime);
        files[fileId] = { mime, data: toBase64Url(new Uint8Array(await blob.arrayBuffer())) };
      }
      // The file blocks keep their ids, which the payload's own `files` are
      // keyed by, and lose their keys: the recipient needs the bytes in the
      // payload, never the key to an object in this notebook.
      const payload: SharePayload = { v: 1, title, doc: withoutFileKeys(doc), files };
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      if (bytes.length > MAX_NOTE_SHARE_BYTES) {
        throw new Error(
          `This page and its pictures come to ${formatBytes(bytes.length)}, more than the ${formatBytes(MAX_NOTE_SHARE_BYTES)} a link can carry. Remove some pictures from a copy of the page and share that.`,
        );
      }

      const shareId = uuidv7();
      const salt = passcode === '' ? null : crypto.getRandomValues(new Uint8Array(16));
      const stretched = salt === null ? null : await passcodeKey(passcode, salt);
      const secrets = await deriveShareSecrets({ secret, passcodeKey: stretched });
      if (stretched) zeroize(stretched);
      try {
        const object = await encryptSharePayload({ shareKey: secrets.key, shareId, bytes });
        const digest = async (verifier: Uint8Array) =>
          toBase64Url(
            new Uint8Array(
              await crypto.subtle.digest('SHA-256', verifier as Uint8Array<ArrayBuffer>),
            ),
          );
        await notesApi.createShareLink(shareId, object, {
          expiresInHours: Number(hours),
          maxViews: Number(views),
          verifierHash: await digest(secrets.verifier),
          ...(secrets.passcodeVerifier
            ? { passcodeVerifierHash: await digest(secrets.passcodeVerifier) }
            : {}),
          pageId,
          ...(target.kind === 'org' ? { orgId: target.orgId } : {}),
          ...(salt ? { passcodeSalt: toBase64Url(salt) } : {}),
        });
      } finally {
        zeroize(secrets.key);
        zeroize(secrets.verifier);
        if (secrets.passcodeVerifier) zeroize(secrets.passcodeVerifier);
      }
      setLink(`${window.location.origin}/share/${shareId}#${toBase64Url(secret)}`);
      void refreshLinks();
    } catch (cause) {
      setError(cause);
    } finally {
      zeroize(secret);
      setCreating(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Send a one-time link</DialogTitle>
          <DialogDescription>
            Anyone with the link can open a copy of this page — no account needed. It stops working
            once it has been opened, or when it expires.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {error !== null ? <Alert tone="danger">{notesError(error)}</Alert> : null}

          {link ? (
            <div className="space-y-3">
              <Alert tone="success" title="Your link is ready">
                Copy it now: it is shown only once, and xecret cannot show it to you again.
                {passcode !== ''
                  ? ' Tell the recipient the passcode some other way — say it, or text it.'
                  : ''}
              </Alert>
              <div className="flex gap-2">
                <Input
                  readOnly
                  value={link}
                  aria-label="One-time link"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <CopyButton value={link} label="Copy link" />
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Expires after">
                  <Select value={hours} onValueChange={setHours}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EXPIRY_OPTIONS.map((option) => (
                        <SelectItem key={option.hours} value={String(option.hours)}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Can be opened">
                  <Select value={views} onValueChange={setViews}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {['1', '2', '3', '5', '10'].map((option) => (
                        <SelectItem key={option} value={option}>
                          {option === '1' ? 'Once' : `${option} times`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              <Field
                label="Passcode (optional)"
                hint="The recipient types it to open the link. Share it separately from the link."
              >
                <Input
                  value={passcode}
                  maxLength={64}
                  onChange={(event) => setPasscode(event.target.value)}
                  placeholder="e.g. a word you both know"
                  autoComplete="off"
                />
              </Field>
            </>
          )}

          {links && links.length > 0 ? (
            <div>
              <h3 className="text-fg-muted mb-2 text-xs font-medium tracking-wide uppercase">
                Links made from this page
              </h3>
              <ul className="space-y-1.5">
                {links.map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-3 text-sm">
                    <div className="min-w-0">
                      <LinkState link={entry} />
                      <span
                        className="text-fg-subtle ml-2 text-xs"
                        title={formatAbsoluteTime(entry.createdAt)}
                      >
                        made {formatRelativeTime(entry.createdAt)}
                      </span>
                    </div>
                    {entry.state === 'active' ? (
                      <Button
                        size="sm"
                        variant="danger-outline"
                        onClick={async () => {
                          await notesApi.revokeShareLink(entry.id).catch(setError);
                          void refreshLinks();
                        }}
                      >
                        Revoke
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose}>{link ? 'Done' : 'Cancel'}</Button>
          {link ? null : (
            <Button variant="primary" loading={creating} onClick={() => void create()}>
              Create link
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LinkState({ link }: { link: ShareLinkWire }) {
  switch (link.state) {
    case 'active':
      return <Badge tone="success">Waiting · {link.maxViews - link.viewCount} left</Badge>;
    case 'opened':
      return (
        <Badge>Opened{link.lastViewedAt ? ` ${formatRelativeTime(link.lastViewedAt)}` : ''}</Badge>
      );
    case 'expired':
      return <Badge tone="warning">Expired</Badge>;
    case 'revoked':
      return <Badge tone="danger">Revoked</Badge>;
  }
}

function findNode(doc: NoteDoc, fileId: string): NoteDoc | null {
  if (doc.attrs?.['fileId'] === fileId) return doc;
  for (const child of doc.content ?? []) {
    const found = findNode(child, fileId);
    if (found) return found;
  }
  return null;
}
