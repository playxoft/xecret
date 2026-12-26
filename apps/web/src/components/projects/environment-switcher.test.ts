import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Environment } from './types';

/**
 * The environment switcher, rendered to static markup.
 *
 * What is pinned: "All" comes first and links to every environment side by
 * side; which environments are on screen is said by a fill, a tick and words a
 * screen reader reads, in the single view and in a side-by-side one alike;
 * every capsule is still a link to that environment on its own, so Ctrl+click,
 * Cmd+click and a middle click stay the browser's; the keyboard's Shift+Enter
 * is advertised; "New environment" sits beside the capsules, behind the plan's
 * lock; and nothing called Compare is left. What the click handlers do with a
 * Shift+click is the pure rule in `environment-view.ts`, tested there; the open
 * menu renders into a portal, which static markup never draws.
 */

const router = vi.hoisted(() => ({ pushed: [] as string[] }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: (href: string) => void router.pushed.push(href) }),
}));

/** The unsaved-changes guard: whether it stops a move, and where it was asked about. */
const guard = vi.hoisted(() => ({ stops: false, asked: [] as string[] }));
vi.mock('@/components/ui/leave-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/leave-guard')>()),
  askBeforeLeaving: (href: string) => {
    guard.asked.push(href);
    return guard.stops;
  },
}));

/** The keys the switcher binds, kept from its last render to press by hand. */
const keys = vi.hoisted(() => ({ bound: {} as Record<string, () => void> }));
vi.mock('@/components/layout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/layout')>()),
  useGlobalShortcuts: (bindings: Record<string, () => void>) => {
    keys.bound = bindings;
  },
}));

const { capsuleLook, capsuleState, EnvironmentSwitcher, switcherChords } =
  await import('./environment-switcher');
const { matchShortcut } = await import('@/components/layout/use-nav-shortcuts');
const { viewHref } = await import('./environment-view');
const { Toaster, TooltipProvider } = await import('@/components/ui');
const { entitlementsFor, planView, withPlan } = await import('@/components/plans/plan-test-view');
const { usePlanLimit } = await import('@/components/plans/plan-entitlements');

function environment(
  name: string,
  slug: string,
  sortOrder: number,
  isProduction = false,
): Environment {
  return {
    name,
    slug,
    isProduction,
    sortOrder,
    encryptionMode: 'e2ee',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const DEVELOPMENT = environment('Development', 'development', 0);
const STAGING = environment('Staging', 'staging', 1);
const PRODUCTION = environment('Production', 'production', 2, true);
const DEFAULTS = [DEVELOPMENT, STAGING, PRODUCTION];

const base = '/app/acme/api';
const href = (slug: string) => `${base}/${slug}`;

function render({
  currentSlug = 'development',
  shown = null as string[] | null,
  sideBySide = true,
  environments = DEFAULTS as readonly Environment[],
  onCreate = undefined as (() => void) | undefined,
  onShow = (() => {}) as (slugs: ReadonlySet<string>) => void,
} = {}): string {
  return renderToStaticMarkup(
    createElement(EnvironmentSwitcher, {
      environments,
      currentSlug,
      shown: shown === null ? null : new Set(shown),
      href,
      ...(sideBySide
        ? {
            viewHref: (slugs: readonly string[]) =>
              viewHref(href, environments, currentSlug, slugs),
            onShow,
          }
        : {}),
      ...(onCreate === undefined ? {} : { onCreate }),
    }),
  );
}

/** The opening tag of the capsule linking to exactly `path`. */
function capsule(html: string, path: string): string {
  const escaped = path.replace(/[?]/g, '\\?');
  const match = new RegExp(`<a[^>]*href="${escaped}"[^>]*>`).exec(html);
  expect(match, `a capsule for ${path}`).not.toBeNull();
  return match![0];
}

/** Everything inside the capsule linking to exactly `path`. */
function capsuleBody(html: string, path: string): string {
  const escaped = path.replace(/[?]/g, '\\?');
  const match = new RegExp(`<a[^>]*href="${escaped}"[^>]*>([\\s\\S]*?)</a>`).exec(html);
  expect(match, `a capsule for ${path}`).not.toBeNull();
  return match![1]!;
}

describe('which capsules are on screen', () => {
  it('is the address’s own environment in the single view', () => {
    expect(capsuleState('development', 'development', null)).toBe('shown');
    expect(capsuleState('staging', 'development', null)).toBe('plain');
  });

  it('is the side-by-side set otherwise, whatever the address names', () => {
    const shown = new Set(['staging', 'production']);
    expect(capsuleState('staging', 'development', shown)).toBe('shown');
    expect(capsuleState('development', 'development', shown)).toBe('plain');
  });
});

describe('"All"', () => {
  it('comes first, and links to every environment side by side as a query', () => {
    const html = render();
    const all = capsule(html, `${base}/development?envs=all`);
    expect(all).toContain('data-capsule="all"');
    // Before any environment's capsule.
    expect(html.indexOf('data-capsule="all"')).toBeLessThan(
      html.indexOf(`href="${base}/development"`),
    );
    expect(capsuleBody(html, `${base}/development?envs=all`)).toContain('All');
  });

  it('is the page when every environment is on screen', () => {
    const html = render({ shown: ['development', 'staging', 'production'] });
    const all = capsule(html, `${base}/development?envs=all`);
    expect(all).toContain('aria-current="page"');
    expect(all).toContain('data-state="shown"');
    // No single environment is "the page" in a side-by-side view.
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('is not drawn where there is nowhere to show several, or only one environment', () => {
    expect(render({ sideBySide: false })).not.toContain('data-capsule="all"');
    expect(render({ environments: [DEVELOPMENT] })).not.toContain('data-capsule="all"');
  });

  it('is the only capsule highlighted while it is selected', () => {
    const html = render({ shown: ['development', 'staging', 'production'] });
    expect(html.match(/data-state="shown"/g)).toHaveLength(1);
    for (const slug of ['development', 'staging', 'production']) {
      const tag = capsule(html, href(slug));
      expect(tag, slug).toContain('data-state="plain"');
      expect(tag, slug).not.toContain('aria-current');
      // Drawn as any capsule not on screen: no fill, no tick.
      expect(tag, slug).not.toContain('bg-accent');
      expect(tag, slug).not.toContain('bg-production');
      expect(capsuleBody(html, href(slug)), slug).not.toContain('M20 6 9 17l-5-5');
    }
    // Shift+click still takes each one off: it is on screen, only not drawn so.
    expect(capsule(html, href('staging'))).toContain('Shift+click to take it off');
  });

  it('is not highlighted for a set that leaves one out, which are highlighted instead', () => {
    const html = render({ shown: ['development', 'production'] });
    const all = capsule(html, `${base}/development?envs=all`);
    expect(all).toContain('data-state="plain"');
    expect(all).not.toContain('aria-current');
    expect(capsule(html, href('development'))).toContain('data-state="shown"');
    expect(capsule(html, href('production'))).toContain('data-state="shown"');
    expect(capsule(html, href('staging'))).toContain('data-state="plain"');
    expect(capsule(html, href('staging'))).toContain('Shift+click to show it with the others');
  });

  it('decides each capsule’s look: plain for all while "All" is selected', () => {
    const every = new Set(['development', 'staging', 'production']);
    for (const slug of ['development', 'staging', 'production']) {
      expect(capsuleLook(slug, 'development', every, true)).toBe('plain');
      expect(capsuleLook(slug, 'development', every, false)).toBe('shown');
    }
    const some = new Set(['staging']);
    expect(capsuleLook('staging', 'development', some, false)).toBe('shown');
    expect(capsuleLook('development', 'development', some, false)).toBe('plain');
    expect(capsuleLook('development', 'development', null, false)).toBe('shown');
  });
});

describe('the capsules', () => {
  it('mark the single view’s environment as the page, filled and ticked', () => {
    const html = render();
    const current = capsule(html, `${base}/development`);
    expect(current).toContain('aria-current="page"');
    expect(current).toContain('data-state="shown"');
    expect(current).toContain('bg-accent');
    expect(capsuleBody(html, `${base}/development`)).toContain('<svg');
    expect(capsule(html, `${base}/staging`)).toContain('data-state="plain"');
  });

  it('fill production in production’s own colour when it is on screen', () => {
    const html = render({ currentSlug: 'production' });
    const current = capsule(html, `${base}/production`);
    expect(current).toContain('bg-production');
    expect(current).not.toContain('bg-accent');
  });

  it('say which environments a side-by-side view shows, to the eye and to a screen reader', () => {
    const html = render({ shown: ['development', 'staging'] });
    for (const slug of ['development', 'staging']) {
      expect(capsule(html, `${base}/${slug}`)).toContain('data-state="shown"');
      expect(capsuleBody(html, `${base}/${slug}`)).toContain(
        '<span class="sr-only"> (shown)</span>',
      );
    }
    expect(capsule(html, `${base}/production`)).toContain('data-state="plain"');
    expect(capsuleBody(html, `${base}/production`)).not.toContain('(shown)');
    // "All" is not the page while only some are on screen.
    expect(capsule(html, `${base}/development?envs=all`)).not.toContain('aria-current');
  });

  it('stay links to each environment on its own, so the browser keeps Ctrl, Cmd and middle click', () => {
    const html = render({ shown: ['development', 'staging'] });
    for (const environment of DEFAULTS) {
      const tag = capsule(html, `${base}/${environment.slug}`);
      expect(tag.startsWith('<a')).toBe(true);
      // Nothing that would send a click somewhere the link does not say.
      expect(tag).not.toContain('target=');
    }
  });

  it('advertise Shift+Enter, and say what it and Shift+click do', () => {
    const html = render();
    const tag = capsule(html, `${base}/staging`);
    // Beside its own digit, which opens it from anywhere on the page.
    expect(tag).toContain('aria-keyshortcuts="2 Shift+Enter"');
    const described = /aria-describedby="([^"]+)"/.exec(tag);
    expect(described).not.toBeNull();
    expect(html).toContain(`id="${described![1]}"`);
    expect(html).toContain(
      'Shift+click or Shift+Enter shows it together with what is already on screen',
    );
    expect(tag).toContain('title="Open Staging. Shift+click to show it with the others."');
  });

  it('keep their digit where there is no side-by-side view', () => {
    const html = render({ sideBySide: false });
    expect(capsule(html, `${base}/staging`)).toContain('aria-keyshortcuts="2"');
    expect(capsuleBody(html, `${base}/staging`)).toContain('<kbd');
    expect(capsuleBody(html, `${base}/development`)).not.toContain('<kbd');
  });

  it('sit in a labelled group', () => {
    expect(render()).toContain('role="group" aria-label="Environments"');
  });
});

describe('the keyboard', () => {
  const MANY = Array.from({ length: 12 }, (_, index) =>
    environment(`Env ${index + 1}`, `env-${index + 1}`, index),
  );

  function reset() {
    router.pushed = [];
    guard.stops = false;
    guard.asked = [];
    keys.bound = {};
  }

  /** Presses a bound key as the hook would, once it decided the key is ours. */
  function press(chord: string) {
    const action = keys.bound[chord];
    if (action !== undefined) action();
  }

  it('binds 1 to 9 to the environments in the project’s order, and the backtick to All, with or without Shift', () => {
    expect(switcherChords(DEFAULTS, true)).toEqual([
      { chord: 'Digit1', target: { kind: 'environment', slug: 'development' } },
      { chord: 'Digit2', target: { kind: 'environment', slug: 'staging' } },
      { chord: 'Digit3', target: { kind: 'environment', slug: 'production' } },
      { chord: 'Backquote', target: { kind: 'all' } },
      { chord: 'shift:Backquote', target: { kind: 'all' } },
    ]);
  });

  it('binds no digit past the last environment, and none past the ninth', () => {
    expect(switcherChords(DEFAULTS, true).map((entry) => entry.chord)).not.toContain('Digit4');
    const many = switcherChords(MANY, true).map((entry) => entry.chord);
    expect(many).toEqual([
      'Digit1',
      'Digit2',
      'Digit3',
      'Digit4',
      'Digit5',
      'Digit6',
      'Digit7',
      'Digit8',
      'Digit9',
      'Backquote',
      'shift:Backquote',
    ]);
  });

  it('binds no backtick where several cannot be shown together', () => {
    expect(switcherChords(DEFAULTS, false).map((entry) => entry.chord)).toEqual([
      'Digit1',
      'Digit2',
      'Digit3',
    ]);
  });

  it('binds no Shift+digit any more', () => {
    reset();
    render();
    expect(Object.keys(keys.bound).sort()).toEqual([
      'Backquote',
      'Digit1',
      'Digit2',
      'Digit3',
      'shift:Backquote',
    ]);
    // Shift is bound on the backtick alone.
    expect(Object.keys(keys.bound).filter((chord) => chord.startsWith('shift:'))).toEqual([
      'shift:Backquote',
    ]);
  });

  it('opens the environment a digit names, on its own, through the unsaved-changes guard', () => {
    reset();
    render();
    press('Digit2');
    expect(guard.asked).toEqual([href('staging')]);
    expect(router.pushed).toEqual([href('staging')]);
    press('Digit3');
    expect(router.pushed).toEqual([href('staging'), href('production')]);
  });

  it('opens one environment on its own from a view of several, the one on screen included', () => {
    reset();
    render({ shown: ['development', 'staging'] });
    press('Digit1');
    expect(router.pushed).toEqual([href('development')]);
  });

  it('does nothing for the digit of the environment already open on its own', () => {
    reset();
    render({ currentSlug: 'staging' });
    press('Digit2');
    expect(router.pushed).toEqual([]);
    expect(guard.asked).toEqual([]);
  });

  it('moves nowhere when the guard keeps the page for unsaved work', () => {
    reset();
    guard.stops = true;
    render();
    press('Digit2');
    expect(guard.asked).toEqual([href('staging')]);
    expect(router.pushed).toEqual([]);
  });

  it('shows every environment together on the backtick, as "All" does', () => {
    reset();
    const shows: string[][] = [];
    render({ onShow: (slugs) => void shows.push([...slugs]) });
    press('Backquote');
    // The screen's `show` turns it into the address, through the same guard.
    expect(shows).toEqual([['development', 'staging', 'production']]);
    expect(router.pushed).toEqual([]);
  });

  it('does nothing on the backtick when every environment is already shown', () => {
    reset();
    const shows: string[][] = [];
    render({
      shown: ['development', 'staging', 'production'],
      onShow: (slugs) => void shows.push([...slugs]),
    });
    press('Backquote');
    expect(shows).toEqual([]);
  });

  it('does nothing for a digit past the last environment', () => {
    reset();
    render();
    press('Digit4');
    press('Digit9');
    expect(router.pushed).toEqual([]);
    // Unbound, so the hook leaves the key to the page: nothing matches it.
    const chords = switcherChords(DEFAULTS, true).map((entry) => entry.chord);
    const calm = { overlayOpen: () => false, focusOwnsPlainKeys: () => false };
    expect(matchShortcut(chords, keystroke({ code: 'Digit4' }), calm)).toBeNull();
  });

  it('holds the guards: no Shift on a digit, no other modifier, no repeat, not while typing, not under a menu', () => {
    const chords = switcherChords(DEFAULTS, true).map((entry) => entry.chord);
    const calm = { overlayOpen: () => false, focusOwnsPlainKeys: () => false };
    expect(matchShortcut(chords, keystroke({ code: 'Digit1' }), calm)).toBe('Digit1');
    expect(matchShortcut(chords, keystroke({ code: 'Backquote' }), calm)).toBe('Backquote');
    // All, from Shift+backtick too, and from the key typing ₹ on the Indian layouts.
    expect(matchShortcut(chords, keystroke({ code: 'Backquote', shiftKey: true }), calm)).toBe(
      'shift:Backquote',
    );
    expect(matchShortcut(chords, keystroke({ code: 'IntlBackslash', key: '₹' }), calm)).toBe(
      'Backquote',
    );
    expect(matchShortcut(chords, keystroke({ code: 'Digit1', shiftKey: true }), calm)).toBeNull();
    for (const held of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(matchShortcut(chords, keystroke({ code: 'Digit1', ...held }), calm)).toBeNull();
      expect(matchShortcut(chords, keystroke({ code: 'Backquote', ...held }), calm)).toBeNull();
    }
    expect(matchShortcut(chords, keystroke({ code: 'Digit1', repeat: true }), calm)).toBeNull();
    const typing = { overlayOpen: () => false, focusOwnsPlainKeys: () => true };
    expect(matchShortcut(chords, keystroke({ code: 'Digit1' }), typing)).toBeNull();
    expect(matchShortcut(chords, keystroke({ code: 'Backquote' }), typing)).toBeNull();
    const menu = { overlayOpen: () => true, focusOwnsPlainKeys: () => false };
    expect(matchShortcut(chords, keystroke({ code: 'Digit1' }), menu)).toBeNull();
    expect(matchShortcut(chords, keystroke({ code: 'Backquote' }), menu)).toBeNull();
  });

  it('shows each capsule its digit, and "All" the backtick, to the eye and to a screen reader', () => {
    const html = render();
    const all = capsule(html, `${base}/development?envs=all`);
    expect(all).toContain('aria-keyshortcuts="` Shift+`"');
    expect(capsuleBody(html, `${base}/development?envs=all`)).toMatch(/<kbd[^>]*>`<\/kbd>/);
    expect(capsuleBody(html, href('staging'))).toMatch(/<kbd[^>]*>2<\/kbd>/);
    expect(capsuleBody(html, href('production'))).toMatch(/<kbd[^>]*>3<\/kbd>/);
    // The page's own environment needs no cap to reach it, and no cap says
    // Shift any more.
    expect(capsuleBody(html, href('development'))).not.toContain('<kbd');
    expect(html).not.toContain('⇧');
    // "All", once it is the view, needs none either.
    const showing = render({ shown: ['development', 'staging', 'production'] });
    expect(capsuleBody(showing, `${base}/development?envs=all`)).not.toContain('<kbd');
  });
});

/** A keystroke, with nothing held. */
function keystroke(over: Partial<Parameters<typeof matchShortcut>[1]> = {}) {
  return {
    code: 'Digit1',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    repeat: false,
    defaultPrevented: false,
    ...over,
  };
}

describe('nothing called Compare is left', () => {
  it('in the single view or a side-by-side one', () => {
    for (const html of [render(), render({ shown: ['development', 'staging'] })]) {
      expect(html).not.toMatch(/compar/i);
      expect(html).not.toContain('Stop comparing');
      expect(html).not.toContain('Viewing');
    }
  });
});

describe('New environment', () => {
  it('sits beside the capsules when the viewer may create one', () => {
    const html = render({ onCreate: () => {} });
    expect(html).toMatch(/<button[^>]*>[\s\S]*?<span class="sr-only">New environment<\/span>/);
    expect(render()).not.toContain('New environment');
  });

  /** Renders the switcher with the plan's lock, as the environment screen draws it. */
  function WithLock({ count }: { count: number }): ReactElement {
    const createLock = usePlanLimit('environmentsPerProject', count);
    return createElement(EnvironmentSwitcher, {
      environments: DEFAULTS,
      currentSlug: 'development',
      href,
      onCreate: () => {},
      createLock,
    });
  }

  function locked(html: string): boolean {
    return /<button[^>]*aria-disabled="true"[^>]*data-plan-locked=""[^>]*>(?:(?!<\/button>)[\s\S])*New environment/.test(
      html,
    );
  }

  function renderWithPlan(count: number): string {
    return renderToStaticMarkup(
      withPlan(
        planView({ entitlements: entitlementsFor('free'), owner: true }),
        createElement(
          TooltipProvider,
          null,
          createElement(Toaster, null, createElement(WithLock, { count })),
        ),
      ),
    );
  }

  it('is locked once the project holds as many environments as the plan allows', () => {
    const html = renderWithPlan(3);
    expect(locked(html)).toBe(true);
    expect(html).toContain('Your Free plan allows 3 environments per project.');
  });

  it('is a plain button below the ceiling', () => {
    expect(locked(renderWithPlan(2))).toBe(false);
  });
});

describe('the overflow menu', () => {
  it('is drawn for the side-by-side checkboxes, and for environments past the fourth', () => {
    expect(render()).toContain('aria-label="Pick environments to show together"');
    const many = [
      ...DEFAULTS,
      environment('QA', 'qa', 3),
      environment('Preview', 'preview', 4),
      environment('Sandbox', 'sandbox', 5),
    ];
    expect(render({ environments: many })).toContain(
      'aria-label="2 more environments, and views of several"',
    );
  });

  it('is not drawn over environments that all fit, with nothing else to offer', () => {
    expect(render({ sideBySide: false })).not.toContain('aria-haspopup="menu"');
  });
});
