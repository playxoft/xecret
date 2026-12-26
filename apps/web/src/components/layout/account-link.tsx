'use client';

import Link from 'next/link';
import { useSyncExternalStore } from 'react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import { GridIcon } from '@/components/ui/icons';
import { cn } from '@/lib/cn';
import { hasSessionHint, POST_SIGN_IN_PATH, SIGN_IN_PATH } from '@/lib/session-hint';

/*
 * The public chrome's account button, and the session hint it is chosen by.
 *
 * Its own module, apart from the landing page's `S` and `O` listener in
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
 * The mark beside "Dashboard": the four tiles of an app's home screen, which
 * is what the button opens. It is what tells the two states apart at a
 * glance, with no change of colour: both are the one filled accent pill.
 * Decorative (`GridIcon` is `aria-hidden`), so the name stays "Dashboard".
 */
export function DashboardIcon({ className }: { className?: string }) {
  return <GridIcon className={cn('size-3.5 shrink-0', className)} />;
}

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
 * ── Why each label is its own width ──
 * The button holds the label it shows and nothing else: no second label kept
 * invisible to reserve room, and no minimum width. So "Sign in" is as narrow
 * as "Sign in", which is what nearly every reader of a public page sees. The
 * first paint says "Sign in": it is what most readers need, what a crawler and
 * a reader without JavaScript should see, and the safe guess, since a
 * signed-in visitor sent to `/sign-in` is still sent on to the dashboard.
 *
 * For a visitor who looks signed in, the label becomes "Dashboard" once, on
 * the commit after hydration, and the button grows by the difference in one
 * step. That swap is the only movement there is: the box is never drawn at the
 * wrong width for the label inside it, and nothing is rendered that is not
 * shown. On a client-side navigation between public pages there is no swap at
 * all, because the hint is read on the first render.
 *
 * ── On the narrowest screens ──
 * Both labels fit whole at 320px. The theme toggle makes way for the account
 * button below 360px, moving into the menu (`SiteHeader`, `MobileNav`), and
 * the Dashboard mark joins the label from `sm` up, where the bar has room to
 * spare. The label is never cut short. The arithmetic is beside the toggle in
 * `SiteHeader`.
 *
 * It also keeps the button and the landing page's keys agreeing: both lead to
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
  const { label, href } = accountAction(signedIn);

  return (
    <Link href={href} {...rest}>
      {/* From `sm` up only: below it the bar has no room for the mark, and the
          label alone is what has to fit at 320px. */}
      {signedIn ? <DashboardIcon className="-mx-0.5 hidden sm:block" /> : null}
      {label}
      {trailing}
    </Link>
  );
}
