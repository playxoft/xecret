import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CSRF_COOKIE_NAME, hasSessionHint } from '@/lib/session-hint';
import { accountAction, AccountLink, AccountLinkView } from './account-link';
import { drawerActions } from './mobile-nav';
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
      '<span aria-hidden="true" class="invisible col-start-1 row-start-1 truncate text-center">Dashboard</span>',
    );
    expect(button).toContain('class="grid min-w-0"');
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
      '<span aria-hidden="true" class="invisible col-start-1 row-start-1 truncate text-center">Sign in</span>',
    );
    expect(button).toContain('class="grid min-w-0"');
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
 * pill's 1px border and 12px padding each side). The wordmark (about 93px),
 * the theme toggle and menu button (36px each) and the gaps between them
 * (20px) leave about 77px for the account button, 51px of label inside its
 * padding: "Sign in" (about 47px) fits, "Dashboard" (about 69px) does not. A
 * server render has no layout to measure, so what is pinned is the chain that
 * lets the label give way instead of the bar overflowing: every box from the
 * row down to the label may shrink below its content, the label truncates, and
 * the round buttons beside it keep their size.
 */
describe('on a 320px screen', () => {
  /** The opening tag of the first element whose class list contains every one of `classes`. */
  function tagWith(html: string, ...classes: string[]): string {
    for (const match of html.matchAll(/<[a-z]+ [^>]*class="([^"]*)"[^>]*>/g)) {
      const list = match[1]!.split(' ');
      if (classes.every((name) => list.includes(name))) return match[0];
    }
    throw new Error(`no element with ${classes.join(' ')}`);
  }

  const classesOf = (tag: string) => /class="([^"]*)"/.exec(tag)![1]!.split(' ');

  it('lets the account button, not the bar, give way', () => {
    const html = renderToStaticMarkup(createElement(SiteHeader));

    // The row the button sits in may shrink below its content.
    expect(classesOf(tagWith(html, 'ml-auto', 'items-center'))).toContain('min-w-0');

    // The button may shrink, and overrides the base button's `shrink-0`.
    const anchor = classesOf(accountButton(html).slice(0, accountButton(html).indexOf('>') + 1));
    expect(anchor).toContain('min-w-0');
    expect(anchor).toContain('shrink');
    expect(anchor).not.toContain('shrink-0');

    // The cell may shrink, and both labels truncate rather than overflow.
    const button = accountButton(html);
    expect(button).toContain('class="grid min-w-0"');
    expect(button.match(/class="[^"]*\btruncate\b[^"]*"/g)).toHaveLength(2);
    // Cut short, the whole label is still offered.
    expect(button).toMatch(/title="Sign in"/);
  });

  it('keeps the round buttons beside it round', () => {
    const html = renderToStaticMarkup(createElement(SiteHeader));
    // The theme toggle, the GitHub link and the menu button.
    const round = [...html.matchAll(/<(?:a|button) [^>]*class="([^"]*)"[^>]*>/g)]
      .map((match) => match[1]!.split(' '))
      .filter((list) => list.includes('size-9'));
    expect(round).toHaveLength(3);
    for (const list of round) expect(list).toContain('shrink-0');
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
