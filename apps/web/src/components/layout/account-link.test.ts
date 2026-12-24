import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CSRF_COOKIE_NAME, hasSessionHint } from '@/lib/session-hint';
import { accountAction, AccountLink, AccountLinkView } from './account-link';
import { drawerActions, MenuThemeToggle } from './mobile-nav';
import { SiteHeader } from './site-header';

/**
 * The public pages' account button: "Sign in" for a visitor, "Dashboard" for
 * one who looks signed in.
 *
 * A server render is the first paint of a prerendered page, so it is what
 * every visitor sees before hydration: that is pinned here as "Sign in", with
 * "Dashboard" already in the button, invisible, holding its width. The
 * signed-in state is what the button renders once the session hint has been
 * read in the browser; this suite runs in `node`, with no DOM to hydrate, so
 * it renders that state directly and checks the hint it is chosen by.
 */

// The landing page's `S` listener asks for the router, which a bare server
// render has not mounted. What it does with it is `sign-in-shortcut.tsx`'s to
// prove; here it only has to render.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The account button's anchor, from its opening tag to its close. */
function accountButton(html: string): string {
  const at = html.search(/<a [^>]*href="\/(sign-in|app)"/);
  if (at === -1) throw new Error('no account button');
  return html.slice(at, html.indexOf('</a>', at) + 4);
}

/** The text a reader sees: what is left once the invisible label is taken out. */
function visibleText(anchor: string): string {
  return anchor
    .replace(/<span aria-hidden="true" class="invisible[^"]*">[^<]*<\/span>/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();
}

describe('a visitor who is not signed in', () => {
  it('is offered Sign in on every public page, with Dashboard holding its width', () => {
    const button = accountButton(renderToStaticMarkup(createElement(SiteHeader)));
    expect(button).toContain('href="/sign-in"');
    expect(visibleText(button)).toBe('Sign in');
    // Both labels are always in the button, one of them invisible and hidden
    // from assistive technology, so its width is the wider label's in both
    // states and the swap after hydration moves nothing.
    expect(button).toContain(
      '<span aria-hidden="true" class="invisible col-start-1 row-start-1">Dashboard</span>',
    );
    expect(button).toContain('class="grid justify-items-center"');
  });

  it('is offered Sign in in the first paint even when the browser holds a session hint', () => {
    // The prerendered HTML is one document for every visitor: the hint is
    // read only after mount, never baked into the page.
    vi.stubGlobal('document', { cookie: `${CSRF_COOKIE_NAME}=abc123` });
    const button = accountButton(renderToStaticMarkup(createElement(AccountLink)));
    expect(button).toContain('href="/sign-in"');
    expect(visibleText(button)).toBe('Sign in');
  });

  it('is offered Start free and Sign in at the foot of the mobile menu', () => {
    expect(drawerActions(false)).toEqual([
      { label: 'Start free', href: '/sign-up', primary: true },
      { label: 'Sign in', href: '/sign-in', primary: false },
    ]);
  });
});

describe('a visitor who looks signed in', () => {
  it('is offered Dashboard, to /app, in the same width', () => {
    const button = accountButton(
      renderToStaticMarkup(createElement(AccountLinkView, { signedIn: true })),
    );
    expect(button).toContain('href="/app"');
    expect(visibleText(button)).toBe('Dashboard');
    expect(button).toContain(
      '<span aria-hidden="true" class="invisible col-start-1 row-start-1">Sign in</span>',
    );
    expect(button).toContain('class="grid justify-items-center"');
  });

  it('is told apart in the browser by the session hint cookie', () => {
    vi.stubGlobal('document', { cookie: `theme=dark; ${CSRF_COOKIE_NAME}=abc123` });
    expect(accountAction(hasSessionHint())).toEqual({ label: 'Dashboard', href: '/app' });
    vi.stubGlobal('document', { cookie: 'theme=dark' });
    expect(accountAction(hasSessionHint())).toEqual({ label: 'Sign in', href: '/sign-in' });
  });

  it('is offered Dashboard alone at the foot of the mobile menu, with no sign-up button', () => {
    expect(drawerActions(true)).toEqual([{ label: 'Dashboard', href: '/app', primary: true }]);
  });
});

/**
 * At 320px the bar's content box is 262px (320 less the 16px gutters, the
 * pill's 1px border and 12px padding each side). The wordmark (about 93px) and
 * the gap after it (8px), the menu button (36px), its gap and the button's
 * margin (8px), and the account button, which is always as wide as
 * "Dashboard" (about 70px of label, 24px of padding, 2px of border: about
 * 96px), come to about 241px: room to spare. The theme toggle (36px) and its
 * gap (4px) would make it 281px, more than the bar holds until the screen is
 * about 340px wide. So below 360px the toggle is in the menu instead, and
 * both labels are always whole. A server render has no layout to measure, so
 * what is pinned is that arrangement, and that nothing truncates or shrinks.
 */
describe('on a 320px screen', () => {
  /** The opening tag of every `a` or `button` whose class list holds every one of `classes`. */
  function tagsWith(html: string, ...classes: string[]): string[] {
    return [...html.matchAll(/<(?:a|button) [^>]*class="([^"]*)"[^>]*>/g)]
      .filter((match) => classes.every((name) => match[1]!.split(' ').includes(name)))
      .map((match) => match[0]);
  }

  it('moves the theme toggle out of the bar, below 360px, and keeps it from there up', () => {
    const html = renderToStaticMarkup(createElement(SiteHeader));
    // The toggle is the round button holding the theme's two faces.
    const toggle = html.match(/<button [^>]*class="([^"]*)"[^>]*><span class="x-theme-when-dark">/);
    expect(toggle).not.toBeNull();
    const classes = toggle![1]!.split(' ');
    expect(classes).toContain('hidden');
    expect(classes).toContain('min-[360px]:grid');
    expect(classes).not.toContain('grid');
  });

  it('offers the theme toggle in the menu exactly where the bar does not', () => {
    const html = renderToStaticMarkup(createElement(MenuThemeToggle));
    expect(html).toMatch(/^<div class="[^"]*\bmin-\[360px\]:hidden\b[^"]*">/);
    expect(html).toContain('<span class="x-theme-when-dark">');
    expect(html).toContain('Switch to the light theme');
  });

  it('shows both labels whole, at the one width they share', () => {
    for (const signedIn of [false, true]) {
      const button = accountButton(
        renderToStaticMarkup(createElement(AccountLinkView, { signedIn })),
      );
      expect(button).not.toMatch(/\btruncate\b|\bmin-w-0\b|text-ellipsis/);
      expect(button).toContain('class="grid justify-items-center"');
    }
    const header = accountButton(renderToStaticMarkup(createElement(SiteHeader)));
    // The base button's `shrink-0` stands: the bar never squeezes it.
    expect(header).toMatch(/class="[^"]*\bshrink-0\b[^"]*"/);
    expect(header).not.toMatch(/class="[^"]*\bshrink\b(?!-)[^"]*"/);
  });

  it('keeps everything else in the row as it was', () => {
    const html = renderToStaticMarkup(createElement(SiteHeader));
    // The GitHub link is already gone below `sm`, and the menu button stays.
    expect(tagsWith(html, 'size-9', 'hidden', 'sm:grid')).toHaveLength(1);
    expect(tagsWith(html, 'size-9', 'lg:hidden')).toHaveLength(1);
  });
});

describe('the landing page’s account button', () => {
  it('keeps its key cap and shortcut beside whichever label it shows', () => {
    const button = accountButton(
      renderToStaticMarkup(createElement(SiteHeader, { signInShortcut: true })),
    );
    expect(button).toContain('href="/sign-in"');
    expect(button).toContain('aria-keyshortcuts="S"');
    expect(button).toContain('<kbd');
    expect(visibleText(button)).toMatch(/^Sign in/);
  });
});

describe('the public pages stay static', () => {
  it('because the header renders outside any request, reading no cookie on the server', () => {
    // `cookies()` from `next/headers` throws outside a request scope, and this
    // render has none: a header that read the session on the server, and so
    // made every public page dynamic, would fail here.
    expect(() =>
      renderToStaticMarkup(createElement(SiteHeader, { current: 'pricing' })),
    ).not.toThrow();
  });

  it('because two visitors, one with a session hint and one without, get the same HTML', () => {
    vi.stubGlobal('document', { cookie: 'theme=dark' });
    const signedOut = renderToStaticMarkup(createElement(SiteHeader));
    vi.stubGlobal('document', { cookie: `${CSRF_COOKIE_NAME}=abc123` });
    const signedIn = renderToStaticMarkup(createElement(SiteHeader));
    expect(signedIn).toBe(signedOut);
  });
});
