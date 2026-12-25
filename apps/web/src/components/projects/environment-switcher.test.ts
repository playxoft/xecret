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

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

const { capsuleState, EnvironmentSwitcher } = await import('./environment-switcher');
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
            onShow: () => {},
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
    expect(tag).toContain('aria-keyshortcuts="Shift+Enter"');
    const described = /aria-describedby="([^"]+)"/.exec(tag);
    expect(described).not.toBeNull();
    expect(html).toContain(`id="${described![1]}"`);
    expect(html).toContain(
      'Shift+click or Shift+Enter shows it together with what is already on screen',
    );
    expect(tag).toContain('title="Open Staging. Shift+click to show it with the others."');
  });

  it('keep the navigation chord where there is no side-by-side view', () => {
    const html = render({ sideBySide: false });
    expect(capsule(html, `${base}/staging`)).toContain('aria-keyshortcuts="Shift+2"');
    expect(capsuleBody(html, `${base}/staging`)).toContain('<kbd');
    expect(capsuleBody(html, `${base}/development`)).not.toContain('<kbd');
  });

  it('sit in a labelled group', () => {
    expect(render()).toContain('role="group" aria-label="Environments"');
  });
});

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
