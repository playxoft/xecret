'use client';

import Link from 'next/link';
import { useSyncExternalStore } from 'react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import { hasSessionHint, POST_SIGN_IN_PATH, SIGN_IN_PATH } from '@/lib/session-hint';

/*
 * The public chrome's account button, and the session hint it is chosen by.
 *
 * Its own module, apart from the landing page's `S` listener in
 * `sign-in-shortcut.tsx`: this one is on every public page, and it should
 * bring the router and the shortcut machinery to none of them.
 */

function subscribeToNothing(): () => void {
  // A cookie cannot announce itself, and nothing in this tab writes one: the
  // page this renders on is prerendered marketing chrome. A visitor who signs
  // in elsewhere and comes back gets a fresh render anyway.
  return () => {};
}

function signedInOnServer(): boolean {
  return false;
}

/**
 * Whether this visitor looks signed in, for the public chrome to choose what
 * to offer them: the session hint (`hasSessionHint`, the CSRF cookie set
 * beside the session), read in the browser after mount.
 *
 * `useSyncExternalStore` for the same reason `useModKey` uses it: there is no
 * cookie to read during a prerender, so the answer is `false` in the HTML and
 * during hydration, and the hint takes over on the commit after. No setState
 * in an effect, and no hydration mismatch on the most-visited pages in the
 * product. On a client-side navigation between public pages there is nothing
 * to hydrate, and the hint is read on the first render.
 *
 * Only ever a choice of what to offer, never of what anybody may see: a wrong
 * guess shows a signed-out visitor "Dashboard", which leads to `/app`, which
 * sends them on to sign in. See `hasSessionHint`.
 */
export function useSessionHint(): boolean {
  return useSyncExternalStore(subscribeToNothing, hasSessionHint, signedInOnServer);
}

/** What the header's account button says and where it leads, for each answer. */
export function accountAction(signedIn: boolean): { label: string; href: string } {
  return signedIn
    ? { label: 'Dashboard', href: POST_SIGN_IN_PATH }
    : { label: 'Sign in', href: SIGN_IN_PATH };
}

type AccountLinkProps = Omit<ComponentPropsWithoutRef<typeof Link>, 'href' | 'children'> & {
  /** After the label: the landing page's key cap. */
  trailing?: ReactNode;
};

/**
 * The header's account button: "Sign in" for a visitor, "Dashboard" (to
 * `/app`) for one who looks signed in, on every public page.
 *
 * ── Why the public pages stay static ──
 * The header is a Server Component on prerendered pages, and the pages are
 * the same document for every visitor: nothing here reads a cookie on the
 * server, so nothing makes a page dynamic or splits its cache. The question is
 * asked in the browser, after mount (`useSessionHint`).
 *
 * ── Why nothing moves when the answer arrives ──
 * Both labels are always rendered, stacked in one grid cell, and the one that
 * does not apply is `invisible` and `aria-hidden`. The cell is as wide as the
 * wider label in both states, so the button keeps one width from the first
 * paint, and swapping "Sign in" for "Dashboard" after hydration shifts nothing
 * beside it. The first paint says "Sign in": it is what most readers of a
 * public page need, what a crawler and a reader without JavaScript should see,
 * and the safe guess, since a signed-in visitor sent to `/sign-in` is still
 * sent on to the dashboard.
 *
 * ── On the narrowest screens ──
 * Reserving the wider label costs width the bar does not have at 320px. There
 * the pill's content box is 262px (320, less the header's 16px gutters, the
 * pill's 1px border and its 12px padding on each side), and the wordmark (about
 * 93px), the theme toggle and the menu button (36px each), and the gaps and
 * margins between them (20px) leave about 77px for this button: 51px of label
 * once its 12px padding and border are taken off. "Sign in" (about 47px at
 * 14px) fits; "Dashboard" (about 69px) does not, so the bar overflowed. So the
 * label may shrink: the button can (`min-w-0 shrink`, from `SiteHeader`, which
 * also lets its row shrink and keeps the round buttons from it), the grid cell
 * can (`min-w-0`), and each label truncates, stretched across the cell and
 * centred in it rather than sized to its text, which could not truncate. At
 * 320px a signed-in visitor sees "Dashbo…"; from about 340px up, and at every
 * width for "Sign in", the whole label; and the width still never changes
 * when the answer arrives, at any size.
 *
 * It also keeps the button and the landing page's `S` agreeing: both lead to
 * the dashboard for a visitor with a session (`signInDestination`).
 *
 * Props are forwarded because `Button asChild` clones this element with the
 * class names and `aria-` attributes the button contributes.
 */
export function AccountLink(props: AccountLinkProps) {
  return <AccountLinkView signedIn={useSessionHint()} {...props} />;
}

/** {@link AccountLink} for a given answer: split out so both states can be rendered and tested. */
export function AccountLinkView({
  signedIn,
  trailing,
  ...rest
}: AccountLinkProps & { signedIn: boolean }) {
  const shown = accountAction(signedIn);
  const hidden = accountAction(!signedIn);

  return (
    <Link href={shown.href} title={shown.label} {...rest}>
      <span className="grid min-w-0">
        <span className="col-start-1 row-start-1 truncate text-center">{shown.label}</span>
        <span aria-hidden="true" className="invisible col-start-1 row-start-1 truncate text-center">
          {hidden.label}
        </span>
      </span>
      {trailing}
    </Link>
  );
}
