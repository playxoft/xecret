'use client';

import { useState } from 'react';

import { endSession, SIGN_IN_PATH } from '@/lib/api';
import { beginLeavingPage, beginSignInRedirect } from '@/lib/page-exit';
import { Wordmark } from '@/components/layout';
import { Button, LockIcon, ShieldCheckIcon } from '@/components/ui';
import { releaseVaultKeys, VaultSetup, VaultUnlock } from '@/components/vault';
import type { VaultUnlockStage } from '@/components/vault';
import type { SessionUser, VaultStatus } from './session';

/**
 * The screen between a signed-in session and the key material it can reach.
 *
 * Two states, and they are different screens rather than two modes of one:
 * an account with no vault is asked to *create* one, through the ceremony in
 * `components/vault/vault-setup.tsx`; an account with a locked one is asked to
 * open it. Collapsing them would mean a single form that sometimes creates a
 * vault and sometimes opens it, which is the shape of the mistake that
 * overwrites a key hierarchy — `POST /api/auth/vault` answers 409 rather than
 * overwriting for exactly that reason.
 *
 * ── Why the whole dashboard is behind this ──
 * Not because the server needs it to be — every gated route refuses a locked
 * session on its own, so a client that skipped this screen would simply see a
 * page of failed requests. It is here because a dashboard rendering empty tables
 * and error toasts is a worse way to learn you are locked than being told.
 *
 * ── What this screen must never do ──
 * It must not offer "remember this device", because a lock you can permanently
 * dismiss is not a lock. It must not show how many *passphrase* attempts remain
 * — that would tell somebody guessing exactly how much room they have left, and
 * the person who knows their own passphrase does not need a countdown. The
 * device-PIN form is the one exception, argued in full in
 * `components/vault/pin-unlock.tsx`: five is that credential's whole budget, so
 * the number is the difference between "try again" and "you are about to lose
 * this". And this screen must always offer a way out, which is the `Footer`
 * below.
 *
 * ── Why there is a stage for the passphrase ──
 * A browser with a device PIN is shown the PIN alone, and reaches the passphrase
 * through a button — the argument is in `components/vault/vault-unlock.tsx`, and
 * the constraint it keeps is that the passphrase is never more than one click
 * away. The consequence here is that the panel's heading cannot assume which
 * credential is on screen: `unlock` is whichever one this browser leads with,
 * and `passphrase` is the screen somebody asked for by name. A single stage
 * titled "Your vault is locked" over both would be the wrong heading on the one
 * they navigated to on purpose.
 */

export interface LockScreenProps {
  status: VaultStatus;
  user: SessionUser;
  /** Re-reads `/api/auth/me`, which is what actually dismisses this screen. */
  onUnlocked: () => void;
}

export function LockScreen({ status, user, onUnlocked }: LockScreenProps) {
  // While a vault reset's result is on screen, this frame keeps showing the
  // unlock flow — and so the result — even if the session is re-read meanwhile
  // and reports no vault: where the archive went and until when the old vault
  // is kept should be read before setup takes over. It decides only between
  // this frame's two children; it does not hold back anything above it.
  const [resetResultShowing, setResetResultShowing] = useState(false);
  const configured = status.configured || resetResultShowing;

  // The unlock flow reports which of its stages is on screen, so the frame
  // can title each one honestly — a person typing a recovery code is not
  // "unlocking", and the panel saying so reads as being on the wrong page.
  const [stage, setStage] = useState<VaultUnlockStage>('unlock');
  const wide = !configured || stage === 'kit';

  const stageCopy = {
    unlock: {
      title: 'Your vault is locked',
      // Deliberately not "your passphrase": this stage is whichever credential
      // the browser leads with, and on one that has enrolled a PIN it is six
      // boxes. The sentence has to be true of both, and the half that matters —
      // that it is checked here rather than by us — is true of both.
      description: `Signed in as ${user.email}. It unlocks right here in your browser, and xecret never sees what opens it.`,
    },
    passphrase: {
      title: 'Unlock with your master passphrase',
      description:
        'Your passphrase always works, on every browser. It is turned into your key on this device, and xecret never sees it.',
    },
    code: {
      title: 'Unlock with a recovery code',
      description: 'Any one of the five codes from your Emergency Kit gets you back in.',
    },
    reset: {
      title: 'Choose a new passphrase',
      description: 'Your code worked. Pick a new master passphrase to finish.',
    },
    kit: {
      title: 'Your new Emergency Kit',
      description: 'Five fresh codes. Save them somewhere safe before you continue.',
    },
    lost: {
      title: 'Reset your vault',
      description: 'For when the passphrase and all five codes are truly gone.',
    },
  }[stage];

  // The result of a reset is not the reset screen any more.
  const frame = resetResultShowing
    ? {
        title: 'Your vault has been reset',
        description:
          'Before you set up a new one: where your archive went, and how long the old vault is kept.',
      }
    : stageCopy;

  return (
    <div className="bg-canvas flex min-h-dvh flex-col">
      <header className="border-line bg-canvas sticky top-0 z-10 flex h-[var(--topbar-height)] shrink-0 items-center border-b px-4 sm:px-6">
        <Wordmark />
      </header>

      {/* Setup and the reissued-kit stage get a wider panel than plain
          unlock: five full-width recovery codes and a row of save buttons at
          `max-w-md` stack into a column taller than the viewport. */}
      <main
        className={`mx-auto flex w-full flex-1 flex-col justify-center px-4 py-6 sm:px-6 sm:py-8 ${
          wide ? 'max-w-md sm:max-w-2xl' : 'max-w-md'
        }`}
      >
        <PanelFrame
          icon={
            configured ? <LockIcon className="size-5" /> : <ShieldCheckIcon className="size-5" />
          }
          title={configured ? frame.title : 'Set up your vault'}
          description={
            configured
              ? frame.description
              : `Signed in as ${user.email}. A master passphrase protects the keys that encrypt your secret values, on your device, before they leave it.`
          }
        >
          <div className="flex flex-col gap-6">
            {configured ? (
              <VaultUnlock
                user={user}
                onUnlocked={onUnlocked}
                onStageChange={setStage}
                onResetResultShown={setResetResultShowing}
              />
            ) : (
              <VaultSetup user={user} onComplete={onUnlocked} />
            )}

            <Footer />
          </div>
        </PanelFrame>
      </main>
    </div>
  );
}

function PanelFrame({
  icon,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="border-line bg-surface rounded-xl border p-6 sm:p-8">
      <div className="flex flex-col items-center text-center">
        <span
          aria-hidden="true"
          className="bg-canvas-inset text-fg-muted mb-4 grid size-11 place-items-center rounded-full"
        >
          {icon}
        </span>
        <h1 className="text-fg text-lg font-medium">{title}</h1>
        <p className="text-fg-muted mt-1.5 text-sm leading-6">{description}</p>
      </div>
      <div className="mt-6">{children}</div>
    </div>
  );
}

/**
 * The way out.
 *
 * Signing out has to work for somebody who cannot get past this screen —
 * otherwise the lock screen is a trap rather than a lock. `DELETE
 * /api/auth/session` is exempt from the lock gate for exactly this reason, so it
 * succeeds from a locked session.
 */
function Footer() {
  const [busy, setBusy] = useState(false);

  async function signOut() {
    setBusy(true);
    // Before anything else, as the account menu does, and in the same two
    // stages: no 401 from here on may replace the navigation below, and only a
    // confirmed revoke makes this a departure on purpose (`lib/page-exit.ts`).
    beginSignInRedirect();
    // WorkOS's logout URL when the server answers one, so the AuthKit session
    // ends too; the sign-in page otherwise.
    let destination = SIGN_IN_PATH;
    try {
      destination = await endSession();
      beginLeavingPage();
    } finally {
      // Before the navigation and regardless of the outcome. A failed revoke
      // still leaves a browser that should stop presenting the cookie — and one
      // that must not be carrying a User Key into whatever it renders next.
      releaseVaultKeys();
      window.location.assign(destination);
    }
  }

  return (
    <Button variant="danger-outline" loading={busy} onClick={() => void signOut()}>
      Sign out
    </Button>
  );
}
