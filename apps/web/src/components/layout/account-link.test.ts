import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CSRF_COOKIE_NAME, hasSessionHint } from '@/lib/session-hint';
import { accountAction, AccountLink, AccountLinkView } from './account-link';
import { drawerActions, MenuThemeToggle } from './mobile-nav';
import { SiteHeader } from './site-header';

/**
 * The public pages' account button: "Sign in" for a visitor, "Dashboard" for
 * one who looks signed in, each at its own width.
 *
 * A server render is the first paint of a prerendered page, so it is what
 * every visitor sees before hydration: that is pinned here as "Sign in", and
 * nothing else, so the button is exactly as wide as those two words. The
 * signed-in state is what the button renders once the session hint has been
 * read in the browser; this suite runs in `node`, with no DOM to hydrate, so
 * it renders that state directly and checks the hint it is chosen by.
 */

// The landing page's `S` and `O` listener asks for the router, which a bare
// server render has not mounted. What it does with it is
// `sign-in-shortcut.test.ts`'s to prove; here it only has to render.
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

/** The anchor's own class list. */
function classesOf(anchor: string): string[] {
  const match = /^<a [^>]*class="([^"]*)"/.exec(anchor);
  return match === null ? [] : match[1]!.split(' ');
}

/** The padding utilities in a class list, at any breakpoint. */
function paddingOf(classes: readonly string[]): string[] {
  return classes.filter((name) => /^(?:[a-z0-9-]+:)?p[lrx]?-/.test(name));
}

/** What a screen reader names the button: its text, less everything `aria-hidden`. */
function accessibleName(anchor: string): string {
  return anchor
    .replace(/<(span|svg)\b[^>]*aria-hidden="true"[^>]*>.*?<\/\1>/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/** Every text node in the anchor, hidden or not: whatever takes up room in it. */
function everyText(anchor: string): string {
  return anchor.replace(/<[^>]+>/g, '');
}

describe('a visitor who is not signed in', () => {
  it('is offered Sign in on every public page, at its own width', () => {
    const button = accountButton(renderToStaticMarkup(createElement(SiteHeader)));
    expect(button).toContain('href="/sign-in"');
    expect(accessibleName(button)).toBe('Sign in');
    // Nothing else is in the button to hold room: no invisible "Dashboard",
    // no stacked grid cell, no minimum width. "Sign in" alone sets the width.
    expect(everyText(button)).toBe('Sign in');
    expect(button).not.toContain('Dashboard');
    expect(button).not.toMatch(/\binvisible\b|\bgrid\b|\bmin-w-/);
  });

  it('is offered Sign in in the first paint even when the browser holds a session hint', () => {
    // The prerendered HTML is one document for every visitor: the hint is
    // read only after mount, never baked into the page.
    vi.stubGlobal('document', { cookie: `${CSRF_COOKIE_NAME}=abc123` });
    const button = accountButton(renderToStaticMarkup(createElement(AccountLink)));
    expect(button).toContain('href="/sign-in"');
    expect(everyText(button)).toBe('Sign in');
  });

  it('is offered Start free and Sign in at the foot of the mobile menu', () => {
    expect(drawerActions(false)).toEqual([
      { label: 'Start free', href: '/sign-up', primary: true },
      { label: 'Sign in', href: '/sign-in', primary: false },
    ]);
  });
});

describe('a visitor who looks signed in', () => {
  it('is offered Dashboard, to /app, at its own width, with its mark', () => {
    const button = accountButton(
      renderToStaticMarkup(createElement(AccountLinkView, { signedIn: true })),
    );
    expect(button).toContain('href="/app"');
    expect(accessibleName(button)).toBe('Dashboard');
    expect(everyText(button)).toBe('Dashboard');
    expect(button).not.toContain('Sign in');
    expect(button).not.toMatch(/\binvisible\b|\bmin-w-/);
    // The mark is decorative: it tells the states apart to the eye, and the
    // name stays "Dashboard".
    expect(button).toMatch(/^<a [^>]*><svg [^>]*aria-hidden="true"/);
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

describe('the button’s look', () => {
  it('is the filled accent pill, with a hairline rim, a lift, and every state', () => {
    const classes = classesOf(accountButton(renderToStaticMarkup(createElement(SiteHeader))));
    for (const name of [
      'bg-accent',
      'text-accent-fg',
      'rounded-full',
      'h-8',
      'px-3.5',
      'border-accent-fg/10',
      'shadow-raised',
      'hover:bg-accent-hover',
      'focus-visible:bg-accent-hover',
      'active:bg-accent-hover',
      'motion-safe:active:scale-[0.97]',
    ]) {
      expect(classes).toContain(name);
    }
    // `Button`'s own radius, border colour and padding gave way, rather than
    // being left to fight these in the stylesheet.
    expect(classes).not.toContain('rounded-md');
    expect(classes).not.toContain('border-transparent');
    expect(classes).not.toContain('px-3');
    // No `outline-none`: the site's focus ring stays on.
    expect(classes).not.toContain('outline-none');
  });
});

/**
 * At 320px the bar's content box is 262px (320 less the 16px gutters, the
 * pill's 1px border and 12px padding each side). Each label is its own width,
 * so the wider one, "Dashboard", is the one that has to fit: about 70px of
 * label, 28px of padding and 2px of border, about 100px. With the wordmark
 * (about 93px) and the gap after it (8px), the menu button (36px), and its gap
 * and the button's margin (8px), that is about 245px: room to spare. "Sign in"
 * (about 45px of label) leaves more. The theme toggle (36px) and its gap (4px)
 * would make it 285px, more than the bar holds until the screen is about 343px
 * wide. So below 360px the toggle is in the menu instead, the Dashboard mark
 * and the key cap wait for `sm`, and both labels are always whole. A server
 * render has no layout to measure, so what is pinned is that arrangement, the
 * padding the sum counts, and that nothing truncates or shrinks.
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

  it('shows both labels whole, each at its own width', () => {
    for (const signedIn of [false, true]) {
      const button = accountButton(
        renderToStaticMarkup(createElement(AccountLinkView, { signedIn })),
      );
      expect(button).not.toMatch(/\btruncate\b|\bmin-w-0\b|text-ellipsis/);
      expect(everyText(button)).toBe(signedIn ? 'Dashboard' : 'Sign in');
    }
    const header = accountButton(renderToStaticMarkup(createElement(SiteHeader)));
    // The base button's `shrink-0` stands: the bar never squeezes it.
    expect(header).toMatch(/class="[^"]*\bshrink-0\b[^"]*"/);
    expect(header).not.toMatch(/class="[^"]*\bshrink\b(?!-)[^"]*"/);
  });

  it('keeps the 14px either side that the sum counts', () => {
    const classes = classesOf(accountButton(renderToStaticMarkup(createElement(SiteHeader))));
    expect(paddingOf(classes)).toEqual(['px-3.5']);
  });

  it('adds the Dashboard mark from `sm` up only', () => {
    const button = accountButton(
      renderToStaticMarkup(createElement(AccountLinkView, { signedIn: true })),
    );
    const mark = /<svg [^>]*class="([^"]*)"/.exec(button);
    expect(mark).not.toBeNull();
    const classes = mark![1]!.split(' ');
    expect(classes).toContain('hidden');
    expect(classes).toContain('sm:block');
  });

  it('keeps everything else in the row as it was', () => {
    const html = renderToStaticMarkup(createElement(SiteHeader));
    // The GitHub link is already gone below `sm`, and the menu button stays.
    expect(tagsWith(html, 'size-9', 'hidden', 'sm:grid')).toHaveLength(1);
    expect(tagsWith(html, 'size-9', 'lg:hidden')).toHaveLength(1);
  });
});

describe('the landing page’s account button', () => {
  function landingButton(): string {
    return accountButton(renderToStaticMarkup(createElement(SiteHeader, { signInShortcut: true })));
  }

  /** The class list of the `aria-hidden` wrapper around the key cap. */
  function capWrapperClasses(button: string): string[] {
    const wrapper = /<span class="([^"]*)" aria-hidden="true"><kbd/.exec(button);
    if (wrapper === null) throw new Error('no key cap');
    return wrapper[1]!.replaceAll('&amp;', '&').replaceAll('&gt;', '>').split(' ');
  }

  it('announces both keys, S and O, on the control', () => {
    const button = landingButton();
    expect(button).toContain('href="/sign-in"');
    expect(button).toContain('aria-keyshortcuts="S O"');
    expect(accessibleName(button)).toBe('Sign in');
  });

  it('prints one key cap, and it says S', () => {
    const button = landingButton();
    const caps = [...button.matchAll(/<kbd\b[^>]*>([^<]*)<\/kbd>/g)].map((match) => match[1]);
    expect(caps).toEqual(['S']);
    expect(everyText(button)).toBe('Sign inS');
    expect(button).not.toMatch(/>O</);
    // Decorative, inside an `aria-hidden` wrapper, and kept off phones.
    const classes = capWrapperClasses(button);
    expect(classes).toContain('hidden');
    expect(classes).toContain('sm:inline-flex');
  });

  it('draws the cap as a round chip in the button’s own ink, set into its rounded end', () => {
    const button = landingButton();
    const classes = capWrapperClasses(button);
    for (const name of [
      '[&>kbd]:rounded-full',
      '[&>kbd]:bg-accent-fg/10',
      '[&>kbd]:border-accent-fg/20',
      '[&>kbd]:text-accent-fg/80',
      '[&>kbd]:shadow-none',
    ]) {
      expect(classes).toContain(name);
    }
    // The end padding drops to 6px while the cap shows, from `sm` up, and is
    // the full 14px below it, where the cap is hidden.
    expect(paddingOf(classesOf(button))).toEqual(['px-3.5', 'sm:pr-1.5']);
  });

  it('keeps the cap beside Dashboard too, after the mark and the label', () => {
    const button = accountButton(
      renderToStaticMarkup(
        createElement(AccountLinkView, {
          signedIn: true,
          trailing: createElement('kbd', null, 'S'),
        }),
      ),
    );
    expect(button).toMatch(
      /^<a [^>]*href="\/app"><svg [^>]*>.*<\/svg>Dashboard<kbd>S<\/kbd><\/a>$/,
    );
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
