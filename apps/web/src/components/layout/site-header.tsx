import Link from 'next/link';

// Direct module imports rather than the barrels, for the reason given in
// app/layout.tsx: this header renders on prerendered public pages, and a
// barrel would drag the dashboard's dependencies onto them.
import { Button } from '@/components/ui/button';
import { GitHubIcon } from '@/components/ui/icons';
// `Shortcut` is a Client Component, which a Server Component may render; the
// `aria-` helpers are plain functions, and they come from the module that is
// *not* `'use client'`: calling one that is, from here, fails at render.
import { ariaKeyShortcutList } from '@/components/ui/aria-shortcuts';
import { Shortcut } from '@/components/ui/kbd';
import { cn } from '@/lib/cn';
import { REPO_URL, SIGN_IN_SHORTCUT_KEYS, SIGN_IN_SHORTCUTS, SITE_NAV } from '@/lib/site';
import type { NavKey } from '@/lib/site';
import { AccountLink } from './account-link';
import { Wordmark } from './logo';
import { MobileNav } from './mobile-nav';
import { SignInShortcut } from './sign-in-shortcut';
import { ThemeToggle } from './theme-toggle';

/**
 * The account button's look, over `Button`'s filled `primary`: the site's one
 * accent, near-black ink on light and near-white on dark, so it is the same
 * call to action as the hero's "Start free" in both themes.
 *
 *  - A pill, 32px tall with 14px either side: roomier than `size="sm"`, and
 *    still the height of the round controls beside it.
 *  - A hairline in the ink's own colour just inside the edge, and the
 *    `shadow-raised` lift. On the dark fill of the light theme the hairline is
 *    a faint light rim; on the light fill of the dark theme, a faint dark one.
 *    Either way the edge stays crisp against the frosted bar behind it.
 *  - Hover and keyboard focus both take the fill one step further
 *    (`--accent-hover`), and focus keeps the site's outline ring as well.
 *  - A press settles it a little, for whoever has motion left on.
 *
 * Contrast is the tokens' own: `--accent-fg` on `--accent` is 17.18:1 light
 * and 14.23:1 dark, and higher on `--accent-hover`.
 */
const ACCOUNT_BUTTON = cn(
  'ml-1 h-8 rounded-full px-3.5',
  'border-accent-fg/10 shadow-raised',
  'transition-[background-color,box-shadow,scale] duration-150 ease-out',
  'focus-visible:bg-accent-hover active:bg-accent-hover motion-safe:active:scale-[0.97]',
);

/**
 * The `S` cap, restyled for the filled pill it sits in. The stock `Kbd` is a
 * grey key meant for a page; on the accent fill it read as a hole. Here it is
 * a round chip in the button's own ink at a tenth, with the letter at 80%, so
 * it follows the fill through both themes and every state. The letter on the
 * chip measures 8.94:1 in light and 7.17:1 in dark at rest, and 11.06:1 and
 * 8.35:1 on hover: AA and better, though the chip is `aria-hidden`.
 *
 * Round, and inset 6px from the top, the bottom and the end of a 32px pill
 * (the button drops its end padding to 6px while the cap shows): a circle set
 * concentrically in the pill's rounded end.
 */
const ACCOUNT_KEY_CAP = cn(
  'hidden sm:inline-flex',
  '[&>kbd]:border-accent-fg/20 [&>kbd]:bg-accent-fg/10 [&>kbd]:text-accent-fg/80',
  '[&>kbd]:rounded-full [&>kbd]:shadow-none',
);

/**
 * The bar across every public page — the landing page, the marketing pages,
 * the blog, the legal pages and all of `/docs`.
 *
 * A floating pill rather than a full-width bar bolted to the top edge: the
 * canvas running past it on all four sides is what makes a page read as a
 * document on a surface rather than as application chrome. `pt-4` keeps it off
 * the viewport top while sticky.
 *
 * Shared rather than copied, so the marketing pages and the documentation
 * cannot drift into looking like two different products — which is exactly
 * what happens when docs are bolted on beside a landing page.
 *
 * ── What ships to the browser ──
 * This is a Server Component, so the five nav links cost nothing but markup.
 * The things that genuinely need a client (the theme toggle, the mobile
 * drawer, the account button that says "Dashboard" to a visitor who looks
 * signed in, and on the landing page alone the sign-in shortcut and its key
 * cap) are separate components, and they are the only JavaScript a reader
 * downloads for the chrome of a static page. None of them reads a cookie on
 * the server, so the page stays one prerendered document for everybody.
 *
 * @param current Which nav entry to mark with `aria-current`. Passed by each
 *   page rather than derived from `usePathname`, which would make the whole
 *   header a client component to underline one link.
 * @param wide Widens the pill to the documentation's container. The default
 *   matches the marketing pages' measure.
 * @param signInShortcut Binds `S` to sign-in and prints the cap on the button.
 *   `O` is bound as well and announced, but never printed (`SIGN_IN_SHORTCUTS`).
 *   Off by default, and on only on the landing page: a key cap is a promise,
 *   and advertising one on a page somebody arrived at to *read* — a blog post,
 *   a docs article — claims a letter they have better uses for. It is also the
 *   only thing on this header that costs a reader any JavaScript beyond the
 *   theme toggle and the drawer, which is reason enough not to ship it
 *   site-wide. See `SignInShortcut`.
 */
export function SiteHeader({
  current,
  wide = false,
  signInShortcut = false,
}: {
  current?: NavKey | undefined;
  wide?: boolean;
  signInShortcut?: boolean;
}) {
  return (
    <header className="sticky top-0 z-40 px-4 pt-4">
      <div
        className={cn(
          'border-line bg-surface/70 mx-auto flex h-14 w-full items-center gap-2 rounded-2xl border px-3 backdrop-blur-xl sm:px-4',
          wide ? 'max-w-[88rem]' : 'max-w-[80rem]',
        )}
      >
        {/* One size up from the wordmark's default, which the rest of the
            application uses. This is the only place the mark has to identify
            the product to somebody who has just arrived, rather than remind
            somebody already inside it — and the badge that used to sit beside
            it is gone, so it has the room. */}
        {/* `flex items-center`, not the bare inline anchor this used to be.
            `Wordmark` is an inline-flex span, so inside an inline anchor it was
            laid out on that anchor's text baseline — which reserved a
            descender's worth of space under it that nothing was using, made
            the anchor 35px tall inside a 56px bar, and left the whole lockup
            sitting 3px above the centre the nav links were on. A flex
            container has no baseline to sit on and no line box to pad. */}
        <Link href="/" aria-label="xecret home" className="flex shrink-0 items-center rounded-sm">
          <Wordmark className="text-lg" />
        </Link>

        {/* The links sit in the middle of the bar on large screens and are
            replaced by the drawer below `lg`. Five items plus a wordmark plus
            three controls is more than a 1024px bar can hold without the nav
            crowding the sign-in button. */}
        <nav aria-label="Primary" className="mx-auto hidden items-center gap-0.5 lg:flex">
          {SITE_NAV.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              aria-current={current === item.key ? 'page' : undefined}
              className={cn(
                'rounded-full px-3 py-1.5 text-sm font-medium transition-colors',
                current === item.key
                  ? 'bg-surface-hover text-fg'
                  : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
              )}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-1 lg:ml-0">
          {/* Below 360px the toggle makes way for the account button, and the
              menu offers it instead (`MenuThemeToggle`, hidden from 360px up,
              so exactly one is on screen at any width). Each label is its own
              width, and "Dashboard" is the wider one, so it is the one that
              has to fit. At 320px the pill's content box is 262px: 320,
              less the header's 16px gutters, the pill's 1px border and its
              12px padding on each side. The wordmark takes about 93px and the
              gap after it 8px. The menu button takes 36px, and the 4px gap and
              the button's 4px margin another 8px. The button itself,
              "Dashboard" (about 70px in 14px Geist) plus 28px of padding and
              its 2px border, takes about 100px. That is 245px, which fits with
              about 17px to spare; "Sign in" (about 45px of label) leaves about
              42px. With the toggle (36px) and its gap (4px) it is 285px,
              which overflows at 320px and fits only from a screen of about
              343px; the toggle comes back at 360px, which leaves the same 17px
              of margin for the font's real widths. The Dashboard mark (about
              18px) and the key cap (about 20px net) wait for `sm`, where the
              bar has more than 200px to spare. */}
          <ThemeToggle className="hidden min-[360px]:grid" />

          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer noopener"
            aria-label="xecret on GitHub"
            className="text-fg-muted hover:bg-surface-hover hover:text-fg hidden size-9 place-items-center rounded-full transition-colors sm:grid"
          >
            <GitHubIcon className="size-[1.05rem]" />
          </a>

          {/* `aria-keyshortcuts` on the control, the cap beside the label:
              the cap is `aria-hidden`, because read aloud it turns this
              button's name into "Sign in S". `components/ui/kbd.tsx` has the
              long version of that. The attribute lists both keys, `S O`,
              because both work; the cap shows `S` alone. The cap is hidden
              below `sm`: on a 360px bar it crowds the one button that matters,
              and nobody holding a phone has an `S` key to press. */}
          <Button
            asChild
            variant="primary"
            size="sm"
            className={cn(ACCOUNT_BUTTON, signInShortcut && 'sm:pr-1.5')}
          >
            {/* "Sign in", or "Dashboard" for a visitor who looks signed in:
                `AccountLink` reads the session hint in the browser, after
                mount, so this page stays one prerendered document for every
                visitor. Each label is drawn at its own width, so a signed-in
                visitor sees the button grow once, when the answer arrives.
                Where the shortcut is bound, the keys lead where the button
                does. */}
            {signInShortcut ? (
              <AccountLink
                aria-keyshortcuts={ariaKeyShortcutList(SIGN_IN_SHORTCUTS)}
                trailing={<Shortcut keys={SIGN_IN_SHORTCUT_KEYS} className={ACCOUNT_KEY_CAP} />}
              />
            ) : (
              <AccountLink />
            )}
          </Button>

          {signInShortcut ? <SignInShortcut /> : null}

          <MobileNav current={current} />
        </div>
      </div>
    </header>
  );
}
