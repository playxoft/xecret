import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { authoritySummary } from '@xecret/core/authz';
import type { ProjectResponse } from '@/components/projects/types';
import type { SessionOrganization } from './session';

/**
 * A project's pages, read from their address.
 *
 *  - The project's own address, `/app/{orgId}/{projectId}`, is its default
 *    environment's secrets, drawn right there: `development`, else the first
 *    in the project's order. Changing what is on screen from there stays on
 *    that address, and moving to another environment goes to its own.
 *  - `?envs=all` and a picked set, on either address, open the stacked view:
 *    the single environment's table with every environment's value stacked
 *    under each key, under the single page's heading (the Changes menu, the
 *    Settings button and the Manage menu), with the switcher saying which are
 *    on screen; a query naming one environment is on its way to that
 *    environment's page.
 *  - How to show several together is said once, in small print at the foot of
 *    the page, on every page that has a switcher.
 *
 * Rendered to static markup with the data hook answering what the API would.
 * A server render runs no effects, so nothing is fetched and nothing moves:
 * the table is still the shape of the table, which is enough to see what is
 * around it. The table's own rows are pinned in `stacked-view.test.ts`.
 */

const ORG_ID = vi.hoisted(() => '0193f2a1-0000-7000-8000-00000000a001');
const PROJECT_ID = vi.hoisted(() => '0193f2a1-7c3e-7d2a-9b1f-2a3b4c5d6e7f');

const address = vi.hoisted(() => ({ query: '' }));
const navigation = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => navigation,
  useSearchParams: () => new URLSearchParams(address.query),
  usePathname: () => `/app/${ORG_ID}/${PROJECT_ID}`,
}));

function project(names: readonly string[]): ProjectResponse {
  return {
    project: {
      id: PROJECT_ID,
      name: 'Payments API',
      slug: 'payments-api',
      description: 'Takes the money.',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    environments: names.map((name, index) => ({
      name,
      slug: name.toLowerCase(),
      isProduction: name === 'Production',
      sortOrder: index,
      encryptionMode: 'e2ee',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
  } as ProjectResponse;
}

const PROJECT = project(['Development', 'Staging', 'Production']);
const answer = vi.hoisted(() => ({ project: null as ProjectResponse | null }));

vi.mock('../_lib/use-api-resource', () => ({
  useApiResource: (path: string | null) => ({
    data: path !== null && path.endsWith(`/projects/${PROJECT_ID}`) ? answer.project : null,
    error: null,
    loading: false,
    reload: async () => {},
    refresh: async () => true,
  }),
}));

function organization(): SessionOrganization {
  return {
    id: ORG_ID,
    name: 'Acme',
    slug: 'acme',
    role: 'owner',
    authority: { role: 'owner', customRole: null, ...authoritySummary({ role: 'owner' }) },
  };
}

vi.mock('./session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session')>()),
  useOrganization: () => organization(),
  useSession: () => ({ refreshTrail: () => {} }),
}));

const { Toaster, TooltipProvider } = await import('@/components/ui');
const { EnvironmentScreen } = await import('./environment-screen');
const { MULTI_ENVIRONMENT_DESCRIPTION, MULTI_ENVIRONMENT_PRODUCTION } =
  await import('./multi-environment-screen');

function render(query: string, envSlug: string | null = 'development'): string {
  address.query = query;
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        Toaster,
        null,
        createElement(EnvironmentScreen, { orgId: ORG_ID, projectId: PROJECT_ID, envSlug }),
      ),
    ),
  );
}

const base = `/app/${ORG_ID}/${PROJECT_ID}`;

/** The opening tag of the button whose accessible name is `label`. */
function labelled(html: string, label: string): string {
  const at = html.indexOf(`aria-label="${label}"`);
  expect(at, `a control labelled ${label}`).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<', at);
  return html.slice(start, html.indexOf('>', at) + 1);
}

/** The opening tag of the switcher's capsule for exactly this address: the strip comes first. */
function capsule(html: string, path: string): string {
  const escaped = path.replace(/[?]/g, '\\?');
  const match = new RegExp(
    `<a[^>]*data-state="[a-z]+"[^>]*href="${escaped}"[^>]*>|<a[^>]*href="${escaped}"[^>]*data-state="[a-z]+"[^>]*>`,
  ).exec(html);
  expect(match, `a capsule for ${path}`).not.toBeNull();
  return match![0];
}

/** The page's heading. */
function heading(html: string): string {
  return /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? '';
}

beforeEach(() => {
  address.query = '';
  answer.project = PROJECT;
  navigation.replace.mockClear();
  navigation.push.mockClear();
});

describe('the project’s own address', () => {
  it('is the default environment’s secrets, drawn right there', () => {
    const html = render('', null);
    expect(heading(html)).toBe('Development');
    expect(html).not.toContain('Opening this project');
    // The capsule of the environment shown is this very address.
    expect(capsule(html, base)).toContain('aria-current="page"');
  });

  it('moves nowhere to draw it: no replace, no push', () => {
    render('', null);
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(navigation.push).not.toHaveBeenCalled();
    // And nothing in the screen moves it: see `screen-wiring.test.ts`.
  });

  it('is the first environment in the project’s order where there is no `development`', () => {
    answer.project = project(['Local', 'QA', 'Production']);
    expect(heading(render('', null))).toBe('Local');
  });

  it('links every other environment to its own address', () => {
    const html = render('', null);
    expect(capsule(html, `${base}/staging`)).toContain('data-state="plain"');
    expect(capsule(html, `${base}/production`)).toContain('data-state="plain"');
  });

  it('keeps a view of several on the project’s address', () => {
    expect(capsule(render('', null), `${base}?envs=all`)).toContain('data-capsule="all"');
    const html = render('envs=all', null);
    expect(heading(html)).toBe('All environments');
    expect(capsule(html, `${base}?envs=all`)).toContain('aria-current="page"');
  });

  it('opens the settings over it from `?settings=`, as the environment’s own address does', () => {
    const html = render('settings=general', null);
    expect(html).toMatch(
      /aria-label="Settings for Development"[^>]*data-state="open"|data-state="open"[^>]*aria-label="Settings for Development"/,
    );
  });

  it('shows a project with no environment the way to create one', () => {
    answer.project = project([]);
    const html = render('', null);
    expect(heading(html)).toBe('Payments API');
    expect(html).toContain('This project has no environments');
  });

  it('waits for the project before naming an environment, with the table’s shape', () => {
    answer.project = null;
    const html = render('', null);
    expect(html).toContain('Opening this project');
    expect(html).toContain('aria-label="Loading secrets"');
  });
});

describe('the default environment’s own address', () => {
  it('keeps working, and keeps its own address for its capsule', () => {
    const html = render('', 'development');
    expect(heading(html)).toBe('Development');
    expect(capsule(html, `${base}/development`)).toContain('aria-current="page"');
    expect(capsule(html, `${base}/development?envs=all`)).toContain('data-capsule="all"');
  });
});

describe('?envs=all', () => {
  it('is the single page for several: its heading, the switcher, then the table', () => {
    const html = render('envs=all');
    expect(heading(html)).toBe('All environments');
    // The switcher under the heading, and the table under it, in its shape
    // while the listings are read.
    expect(html.indexOf('data-capsule="all"')).toBeGreaterThan(html.indexOf('</h1>'));
    expect(html).toContain('aria-label="Loading secrets"');
  });

  it('keeps the single page’s Changes menu and Settings button in the heading', () => {
    const html = render('envs=all');
    expect(html).toMatch(/<button[^>]*>[\s\S]{0,400}?Changes/);
    expect(labelled(html, 'Settings for these environments')).toContain('aria-haspopup="dialog"');
  });

  it('opens the settings from `?settings=` on the first environment shown', () => {
    const html = render('envs=all&settings=general');
    expect(labelled(html, 'Settings for these environments')).toContain('data-state="open"');
  });

  it('draws no list of the environments and their counts above the table', () => {
    const html = render('envs=all');
    expect(html).not.toContain('aria-label="Environments shown"');
    expect(html).not.toMatch(/\d+ secrets?\b/);
    expect(html).not.toContain('One column per environment');
  });

  it('says that values are masked, and production’s rule, with production’s badge', () => {
    expect(MULTI_ENVIRONMENT_DESCRIPTION).toBe(
      'Values are masked until you reveal them, and every reveal is recorded in the audit log.',
    );
    const html = render('envs=all');
    expect(html).toContain(`${MULTI_ENVIRONMENT_DESCRIPTION} ${MULTI_ENVIRONMENT_PRODUCTION}`);
    // The badge every production environment wears, beside the heading.
    const header = html.slice(html.indexOf('<h1'), html.indexOf(MULTI_ENVIRONMENT_DESCRIPTION));
    expect(header).toMatch(/>Production<\/span>/);
  });

  it('says only that values are masked where production is not among them', () => {
    const html = render('envs=development,staging');
    expect(html).toContain(MULTI_ENVIRONMENT_DESCRIPTION);
    expect(html).not.toContain(MULTI_ENVIRONMENT_PRODUCTION);
  });

  it('marks "All" as the page in the switcher', () => {
    const html = render('envs=all');
    expect(capsule(html, `${base}/development?envs=all`)).toContain('aria-current="page"');
  });

  it('keeps the project’s Manage menu in the heading', () => {
    expect(render('envs=all')).toContain('aria-label="Manage Payments API"');
  });
});

describe('a picked set', () => {
  it('shows just those environments, named in the project’s order', () => {
    const html = render('envs=production,development');
    expect(heading(html)).toBe('Development and Production');
  });

  it('says in the switcher which environments are on screen', () => {
    const html = render('envs=development,production');
    expect(capsule(html, `${base}/development`)).toContain('data-state="shown"');
    expect(capsule(html, `${base}/production`)).toContain('data-state="shown"');
    expect(capsule(html, `${base}/staging`)).toContain('data-state="plain"');
    expect(capsule(html, `${base}/development?envs=all`)).not.toContain('aria-current');
  });
});

describe('a query naming one environment', () => {
  it('is on its way to that environment’s own page, fetching nothing for this one', () => {
    const html = render('envs=staging');
    expect(html).toContain('aria-label="Loading secrets"');
    expect(html).not.toContain('<thead');
  });
});

describe('the address of an environment called `all`', () => {
  it('is its own page, never the view of several', () => {
    // No query at all: whatever the segment says, it is one environment.
    address.query = '';
    expect(render('', 'all')).not.toContain('All environments');
  });
});

describe('how to show several environments together', () => {
  const hint = 'data-hint="show-together"';

  it('is said once, at the foot of the page, in small muted print', () => {
    for (const html of [render(''), render('envs=all'), render('', null)]) {
      expect(html.split(hint)).toHaveLength(2);
      const tag = html.slice(
        html.lastIndexOf('<', html.indexOf(hint)),
        html.indexOf('>', html.indexOf(hint)),
      );
      expect(tag).toContain('text-fg-subtle');
      expect(tag).toContain('text-xs');
      // After the heading and the table: nothing of the page comes below it
      // but the dialogs, which are not drawn until opened.
      expect(html.indexOf(hint)).toBeGreaterThan(html.indexOf('aria-label="Loading secrets"'));
      expect(html.indexOf(hint)).toBeGreaterThan(html.indexOf('</h1>'));
    }
  });

  it('says Shift+click and the menu, in words, with no dash', () => {
    const html = render('');
    const text = html.slice(html.indexOf(hint), html.indexOf('</p>', html.indexOf(hint)));
    expect(text).toContain('Shift+click their capsules');
    expect(text).toContain('Show together');
    expect(text).not.toContain('—');
  });

  it('is not drawn for a project with a single environment, where there is nothing to show together', () => {
    answer.project = project(['Development']);
    expect(render('')).not.toContain(hint);
  });
});
