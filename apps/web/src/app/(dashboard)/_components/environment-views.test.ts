import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { authoritySummary } from '@xecret/core/authz';
import type { ProjectResponse } from '@/components/projects/types';
import type { SessionOrganization } from './session';

/**
 * The environment page, read from its address: `?envs=all` and a picked set
 * open the side-by-side editor, with one column per environment and the
 * switcher saying which are on screen, and a query naming one environment is
 * on its way to that environment's own page.
 *
 * Rendered to static markup with the data hook answering what the API would.
 * A server render runs no effects, so nothing is fetched: each column is
 * still "Reading…", which is enough to see which columns there are.
 */

const ORG_ID = vi.hoisted(() => '0193f2a1-0000-7000-8000-00000000a001');
const PROJECT_ID = vi.hoisted(() => '0193f2a1-7c3e-7d2a-9b1f-2a3b4c5d6e7f');

const address = vi.hoisted(() => ({ query: '' }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(address.query),
  usePathname: () => `/app/${ORG_ID}/${PROJECT_ID}/development`,
}));

const PROJECT: ProjectResponse = {
  project: {
    id: PROJECT_ID,
    name: 'Payments API',
    slug: 'payments-api',
    description: 'Takes the money.',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  environments: ['Development', 'Staging', 'Production'].map((name, index) => ({
    name,
    slug: name.toLowerCase(),
    isProduction: name === 'Production',
    sortOrder: index,
    encryptionMode: 'e2ee',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })),
};

vi.mock('../_lib/use-api-resource', () => ({
  useApiResource: (path: string | null) => ({
    data: path !== null && path.endsWith(`/projects/${PROJECT_ID}`) ? PROJECT : null,
    error: null,
    loading: false,
    reload: async () => {},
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

function render(query: string, envSlug = 'development'): string {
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

/** The table's heading row, where each column names its environment. */
function headings(html: string): string {
  const start = html.indexOf('<thead');
  return html.slice(start, html.indexOf('</thead>', start));
}

/** The opening tag of the switcher's capsule for exactly this address: the strip comes before the table. */
function capsule(html: string, path: string): string {
  const escaped = path.replace(/[?]/g, '\\?');
  const match = new RegExp(
    `<a[^>]*data-state="[a-z]+"[^>]*href="${escaped}"[^>]*>|<a[^>]*href="${escaped}"[^>]*data-state="[a-z]+"[^>]*>`,
  ).exec(html);
  expect(match, `a capsule for ${path}`).not.toBeNull();
  return match![0];
}

beforeEach(() => {
  address.query = '';
});

describe('?envs=all', () => {
  it('shows every environment side by side, one column each', () => {
    const html = render('envs=all');
    expect(html).toMatch(/<h1[^>]*>All environments<\/h1>/);
    const thead = headings(html);
    for (const environment of PROJECT.environments) {
      expect(thead).toContain(`href="${base}/${environment.slug}"`);
      expect(thead).toContain(`>${environment.name}</a>`);
    }
    // Each column says where it stands before its listing arrives.
    expect(thead.match(/Reading…/g)).toHaveLength(3);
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
  it('shows just those environments side by side, in the project’s order', () => {
    const html = render('envs=production,development');
    expect(html).toMatch(/<h1[^>]*>Development and Production<\/h1>/);
    const thead = headings(html);
    expect(thead).toContain('>Development</a>');
    expect(thead).toContain('>Production</a>');
    expect(thead).not.toContain('>Staging</a>');
    expect(thead.indexOf('>Development</a>')).toBeLessThan(thead.indexOf('>Production</a>'));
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
  it('is its own page, never the side-by-side view', () => {
    // No query at all: whatever the segment says, it is one environment.
    address.query = '';
    expect(render('', 'all')).not.toContain('All environments');
  });
});
