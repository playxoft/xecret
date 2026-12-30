'use client';

import { useEffect, useState } from 'react';

import { errorMessage } from '@/lib/api';
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Spinner,
} from '@/components/ui';
import {
  fetchReauthStatus,
  sendReauthCode,
  verifyReauthCode,
  verifyReauthTotp,
} from '@/components/vault/vault-client';
import type { ReauthStatus } from '@/components/vault/vault-client';
import * as notesApi from './notes-api';
import { forgetAllKeys } from './notes-crypto';

/**
 * Deleting a whole notebook — every page, picture and file, with the key that
 * opens them — after the two checks the vault reset uses: signing in again,
 * then a code emailed to the person. A typed phrase only stops an accident;
 * this also stops somebody at an unlocked laptop, or holding a stolen session,
 * from wiping everything.
 *
 * Signing in again leaves the page and comes back to `/app/notes` with
 * `DELETE_NOTES_PARAM` set to the account that started, and the notes screen
 * opens this dialog again where it left off.
 */

/** The query marker that reopens the deletion after the fresh sign-in. */
export const DELETE_NOTES_PARAM = 'delete-notes';

/** Where the fresh sign-in starts, and where it comes back to. */
function signInAgainUrl(userId: string): string {
  const next = `/app/notes?${new URLSearchParams({ [DELETE_NOTES_PARAM]: userId }).toString()}`;
  return `/api/auth/login?${new URLSearchParams({ reauth: '1', next }).toString()}`;
}

/** `rechecking`: after a refused delete, asked without the effect behind `checking`. */
type Step = 'facts' | 'checking' | 'rechecking' | 'sign-in' | 'code';

export function DeleteNotebookDialog({
  userId,
  resumed,
  title = 'Delete all your notes?',
  onClose,
  onDeleted,
}: {
  userId: string;
  /** Back from signing in again: straight to the check, not the warning. */
  resumed: boolean;
  title?: string;
  onClose: () => void;
  onDeleted: () => void | Promise<void>;
}) {
  const [step, setStep] = useState<Step>(resumed ? 'checking' : 'facts');
  const [status, setStatus] = useState<ReauthStatus | null>(null);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const [totp, setTotp] = useState('');
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Where this session's check stands, whenever the dialog reaches "checking".
  useEffect(() => {
    if (step !== 'checking') return;
    let cancelled = false;
    fetchReauthStatus()
      .then((current) => {
        if (cancelled) return;
        setStatus(current);
        setSent(current.codeSent);
        setStep(current.signedIn ? 'code' : 'sign-in');
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setFailure(errorMessage(cause));
        setStep('sign-in');
      });
    return () => {
      cancelled = true;
    };
  }, [step, attempt]);

  function check(): void {
    setFailure(null);
    setStep('checking');
    setAttempt((value) => value + 1);
  }

  /**
   * After the server refused the delete. Its reason stays on screen. The code
   * already went into the proof, so a new one is needed whatever happens next;
   * a spent proof means the attempt is over, and it is back to signing in again.
   */
  async function afterRefusedDelete(): Promise<void> {
    setStep('rechecking');
    setMfaToken(null);
    setSent(false);
    try {
      const current = await fetchReauthStatus();
      setStatus(current);
      setStep(current.signedIn ? 'code' : 'sign-in');
    } catch {
      setStep('sign-in');
    }
  }

  async function sendCode(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await sendReauthCode();
      setSent(true);
      setCode('');
      setTotp('');
      setMfaToken(null);
    } catch (cause) {
      setFailure(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    let deleting = false;
    try {
      const checked =
        mfaToken === null ? await verifyReauthCode(code) : await verifyReauthTotp(totp, mfaToken);
      if (checked.kind === 'mfa') {
        // The emailed code was right; the sign-in service wants the authenticator too.
        setMfaToken(checked.mfaToken);
        setTotp('');
        return;
      }
      deleting = true;
      await notesApi.deleteNotebook(checked.proof);
      forgetAllKeys();
      await onDeleted();
    } catch (cause) {
      setFailure(errorMessage(cause));
      setCode('');
      setTotp('');
      if (deleting) void afterRefusedDelete();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Every page, picture and file in your notebook is deleted for good, with the key that
            opens them. Nobody can bring them back — not you, and not xecret.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {failure !== null ? <Alert tone="danger">{failure}</Alert> : null}

          {step === 'facts' ? (
            <p className="text-fg-muted text-sm">
              To be sure it is really you, xecret asks you to sign in again and then enter a code we
              email to you. Nothing is deleted until you enter it.
            </p>
          ) : null}

          {step === 'checking' || step === 'rechecking' ? (
            <div className="text-fg-muted flex items-center gap-2 text-sm">
              <Spinner label="Checking" /> Checking…
            </div>
          ) : null}

          {step === 'sign-in' ? (
            <div className="space-y-2">
              <h3 className="text-fg text-sm font-semibold">Step 1 of 2: sign in again</h3>
              <p className="text-fg-muted text-sm">
                You will come straight back here afterwards. You may need to unlock your vault
                again.
              </p>
            </div>
          ) : null}

          {step === 'code' && status !== null ? (
            <form id="delete-notebook-code" className="space-y-3" onSubmit={confirm}>
              <h3 className="text-fg text-sm font-semibold">
                Step 2 of 2: the code from your email
              </h3>
              {!sent ? (
                <p className="text-fg-muted text-sm">
                  We will email a 6-digit code to{' '}
                  <strong className="text-fg">{status.email}</strong>.
                </p>
              ) : mfaToken === null ? (
                <>
                  <p className="text-fg-muted text-sm">
                    Enter the 6-digit code we sent to{' '}
                    <strong className="text-fg">{status.email}</strong>.
                  </p>
                  <Input
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder="123456"
                    aria-label="Code from your email"
                  />
                  <button
                    type="button"
                    className="text-accent-text text-xs font-medium hover:underline"
                    onClick={() => void sendCode()}
                    disabled={busy}
                  >
                    Send another code
                  </button>
                </>
              ) : (
                <>
                  <p className="text-fg-muted text-sm">
                    Now the current code from your authenticator app.
                  </p>
                  <Input
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={totp}
                    onChange={(event) => setTotp(event.target.value)}
                    placeholder="123456"
                    aria-label="Code from your authenticator app"
                  />
                </>
              )}
            </form>
          ) : null}

          {/*
            The way back when this attempt is over — its sign-in has aged out,
            its guesses are used, or a refused delete spent its proof — all of
            which the server answers with "sign in again".
          */}
          {step === 'code' ? (
            <a
              href={signInAgainUrl(userId)}
              className="text-fg-muted block text-xs font-medium hover:underline"
            >
              Start over: sign in again
            </a>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose} disabled={busy}>
            Keep my notes
          </Button>
          {step === 'facts' ? (
            <Button variant="danger" onClick={check}>
              Continue
            </Button>
          ) : step === 'sign-in' ? (
            <Button variant="danger" asChild>
              <a href={signInAgainUrl(userId)}>Sign in again</a>
            </Button>
          ) : step === 'code' && !sent ? (
            <Button variant="danger" loading={busy} onClick={() => void sendCode()}>
              Email me a code
            </Button>
          ) : step === 'code' ? (
            <Button
              variant="danger"
              type="submit"
              form="delete-notebook-code"
              loading={busy}
              disabled={(mfaToken === null ? code : totp).replace(/\s+/g, '').length < 6}
            >
              Delete everything
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
