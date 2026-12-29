'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import {
  decryptSharePayload,
  deriveShareSecrets,
  fromBase64Url,
  toBase64Url,
  zeroize,
} from '@xecret/core/crypto/client';
import { api, isApiError } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import { apiPath } from '@/app/(dashboard)/_lib/paths';
import { Alert, Button, Input, LockIcon, Spinner } from '@/components/ui';
import { DocView } from './doc-view';
import { inertBlob } from './files';
import { passcodeKey } from './security';
import type { SharePayload } from './share-link-dialog';

/**
 * What the recipient of a one-time link sees. They have no account and need
 * none.
 *
 * Nothing is opened until they press Open: a chat app's link preview, a mail
 * scanner or a crawler fetches this page and runs none of it, and even one that
 * did could not spend a view, because opening needs the verifier only the
 * link's fragment yields. The fragment is read once and then removed from the
 * address bar, so it is not left in the tab's history for the next person at
 * the keyboard. The history entry keeps a note that it was read, so a reload —
 * which finds no fragment — says why, rather than calling the link incomplete.
 *
 * Two verifiers: the link's, from the fragment alone, which only proves the
 * whole link was copied and costs nothing when wrong; and, for a link with a
 * passcode, the passcode's, whose wrong answers are counted and end the link
 * at the fifth.
 */

/** Marks a history entry whose fragment was read and removed. */
const FRAGMENT_READ = 'xecretShareFragmentRead';

interface ShareMeta {
  available: boolean;
  passcodeSalt?: string | null;
  expiresAt?: string;
  viewsLeft?: number;
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'incomplete' }
  | { kind: 'reloaded' }
  | { kind: 'gone' }
  | { kind: 'ready'; meta: ShareMeta }
  | { kind: 'opening' }
  | { kind: 'open'; payload: SharePayload; viewsLeft: number };

const noSubscription = () => () => undefined;

export function ShareViewer({ shareId }: { shareId: string }) {
  // The fragment, read once on the client; never present while server rendering.
  const [secret] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : window.location.hash.replace(/^#/, ''),
  );
  const hydrated = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  // A reload of a link already read here: the fragment is gone on purpose.
  const [reloaded] = useState<boolean>(
    () =>
      typeof window !== 'undefined' &&
      window.location.hash === '' &&
      (window.history.state as Record<string, unknown> | null)?.[FRAGMENT_READ] === true,
  );
  const [fetched, setFetched] = useState<Phase | null>(null);
  const [phase, setPhase] = useState<Phase | null>(null);
  const [passcode, setPasscode] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const complete = secret !== null && secret.length === 43;

  useEffect(() => {
    if (!complete) return;
    // Out of the address bar and the tab's history, now that it has been read.
    // Next.js keeps its own router state alongside the note.
    window.history.replaceState({ [FRAGMENT_READ]: true }, '', window.location.pathname);
    let cancelled = false;
    api
      .get<ShareMeta>(apiPath.publicShare(shareId), { redirectOnUnauthenticated: false })
      .then((meta) => {
        if (!cancelled) setFetched(meta.available ? { kind: 'ready', meta } : { kind: 'gone' });
      })
      .catch(() => {
        if (!cancelled) setFetched({ kind: 'gone' });
      });
    return () => {
      cancelled = true;
    };
  }, [shareId, complete]);

  const shown: Phase = !hydrated
    ? { kind: 'loading' }
    : !complete
      ? { kind: reloaded ? 'reloaded' : 'incomplete' }
      : (phase ?? fetched ?? { kind: 'loading' });

  async function open(meta: ShareMeta): Promise<void> {
    if (secret === null) return;
    setProblem(null);
    setPhase({ kind: 'opening' });
    const secretBytes = fromBase64Url(secret);
    let stretched: Uint8Array<ArrayBuffer> | null = null;
    try {
      if (meta.passcodeSalt)
        stretched = await passcodeKey(passcode, fromBase64Url(meta.passcodeSalt));
      const secrets = await deriveShareSecrets({ secret: secretBytes, passcodeKey: stretched });
      try {
        const object = await api.post<Uint8Array<ArrayBuffer>>(
          apiPath.publicShareOpen(shareId),
          {
            verifier: toBase64Url(secrets.verifier),
            ...(secrets.passcodeVerifier
              ? { passcodeVerifier: toBase64Url(secrets.passcodeVerifier) }
              : {}),
          },
          { bytes: true, redirectOnUnauthenticated: false },
        );
        const plaintext = await decryptSharePayload({ shareKey: secrets.key, shareId, object });
        const payload = JSON.parse(new TextDecoder().decode(plaintext)) as SharePayload;
        if (payload.v !== 1) throw new Error('unsupported');
        setPhase({ kind: 'open', payload, viewsLeft: Math.max(0, (meta.viewsLeft ?? 1) - 1) });
      } finally {
        zeroize(secrets.key);
        zeroize(secrets.verifier);
        if (secrets.passcodeVerifier) zeroize(secrets.passcodeVerifier);
      }
    } catch (cause) {
      if (isApiError(cause) && cause.status === 403) {
        // The link's own verifier was wrong: the fragment was cut short or
        // altered, and no passcode will help. Otherwise the passcode was wrong
        // — and the fifth wrong one has ended the link.
        if (/incomplete/i.test(cause.message)) setPhase({ kind: 'incomplete' });
        else if (/no longer opens/i.test(cause.message)) setPhase({ kind: 'gone' });
        else {
          setProblem(cause.message);
          setPhase({ kind: 'ready', meta });
        }
      } else if (isApiError(cause) && cause.status === 404) {
        setPhase({ kind: 'gone' });
      } else {
        setProblem('This link could not be opened. It may have been copied incompletely.');
        setPhase({ kind: 'ready', meta });
      }
    } finally {
      zeroize(secretBytes);
      if (stretched) zeroize(stretched);
    }
  }

  return (
    <main className="bg-canvas min-h-dvh px-4 py-10">
      <div className="mx-auto w-full max-w-2xl">
        <div className="text-fg-muted mb-6 flex items-center gap-2 text-sm">
          <LockIcon className="text-accent-text size-4" />
          <span>
            A private note shared with <strong className="text-fg">xecret</strong> — end-to-end
            encrypted
          </span>
        </div>
        <Content
          phase={shown}
          passcode={passcode}
          onPasscode={setPasscode}
          problem={problem}
          onOpen={(meta) => void open(meta)}
        />
      </div>
    </main>
  );
}

function Content({
  phase,
  passcode,
  onPasscode,
  problem,
  onOpen,
}: {
  phase: Phase;
  passcode: string;
  onPasscode: (value: string) => void;
  problem: string | null;
  onOpen: (meta: ShareMeta) => void;
}) {
  switch (phase.kind) {
    case 'loading':
    case 'opening':
      return (
        <div className="text-fg-muted flex items-center gap-2 text-sm">
          <Spinner label="Working" />{' '}
          {phase.kind === 'opening' ? 'Decrypting…' : 'Checking the link…'}
        </div>
      );
    case 'incomplete':
      return (
        <Alert tone="warning" title="This link is incomplete">
          The part after the # is missing or cut short. Ask the person who sent it to copy the whole
          link again.
        </Alert>
      );
    case 'reloaded':
      return (
        <Alert tone="info" title="Open the link again to see this note">
          For your safety, the secret part of the link was removed from the address bar when this
          tab first read it, so a reload cannot open the note. Open the link again from the message
          it came in. If it could be opened only once and was opened already, ask the sender for a
          new one.
        </Alert>
      );
    case 'gone':
      return (
        <Alert tone="info" title="This link no longer opens">
          It has already been opened, it expired, or the person who made it withdrew it. Ask them to
          send a new one.
        </Alert>
      );
    case 'ready': {
      const { meta } = phase;
      return (
        <div className="border-line bg-surface rounded-xl border p-6">
          <h1 className="text-fg text-xl font-semibold">Someone sent you a private note</h1>
          <p className="text-fg-muted mt-2 text-sm">
            {meta.viewsLeft === 1
              ? 'It can be opened once. After you open it, the link stops working — so read it, or copy what you need, before you close this tab.'
              : `It can be opened ${meta.viewsLeft} more times.`}
            {meta.expiresAt ? ` It expires ${formatRelativeTime(meta.expiresAt)}.` : ''}
          </p>
          {meta.passcodeSalt ? (
            <div className="mt-4">
              <label className="text-fg text-sm font-medium" htmlFor="share-passcode">
                Passcode
              </label>
              <p className="text-fg-muted text-xs">
                The sender should have told you this separately.
              </p>
              <Input
                id="share-passcode"
                className="mt-1.5"
                value={passcode}
                onChange={(event) => onPasscode(event.target.value)}
                autoComplete="off"
              />
            </div>
          ) : null}
          {problem ? (
            <Alert tone="danger" className="mt-4">
              {problem}
            </Alert>
          ) : null}
          <Button
            className="mt-5"
            variant="primary"
            disabled={Boolean(meta.passcodeSalt) && passcode === ''}
            onClick={() => onOpen(meta)}
          >
            Open note
          </Button>
        </div>
      );
    }
    case 'open':
      return <OpenedNote payload={phase.payload} viewsLeft={phase.viewsLeft} />;
  }
}

function OpenedNote({ payload, viewsLeft }: { payload: SharePayload; viewsLeft: number }) {
  const blobs = useMemo(() => {
    const map = new Map<string, Blob>();
    for (const [fileId, file] of Object.entries(payload.files)) {
      // The sender's page body named the type; only an inert one is kept.
      map.set(fileId, inertBlob(fromBase64Url(file.data), file.mime));
    }
    return map;
  }, [payload]);

  return (
    <article className="border-line bg-surface rounded-xl border p-6">
      <Alert tone={viewsLeft === 0 ? 'warning' : 'info'} className="mb-5">
        {viewsLeft === 0
          ? 'This link has now been used up. This copy disappears when you close or reload this tab.'
          : `This link can be opened ${viewsLeft} more ${viewsLeft === 1 ? 'time' : 'times'}.`}
      </Alert>
      <h1 className="text-fg mb-4 text-3xl font-bold">
        {payload.title.icon ? `${payload.title.icon} ` : ''}
        {payload.title.title || 'Untitled'}
      </h1>
      <DocView
        doc={payload.doc}
        load={(ref) => {
          const blob = blobs.get(ref.fileId);
          return blob ? Promise.resolve(blob) : Promise.reject(new Error('missing'));
        }}
      />
    </article>
  );
}
