import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { authoritySummary } from '@xecret/core/authz';
import type { OrgRole } from '@xecret/core/authz';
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
 *    under each key, under the single page's heading (its one Settings menu),
 *    with the switcher saying which are on screen; a query naming one
 *    environment is on its way to that environment's page.
 *  - Both views carry one Settings menu at the top, holding the changes,
 *    import and export, the environment's settings and the project's Manage
 *    items, and a toolbar of the filter, Reveal all, Reveal on hover and Add
 *    secret: no other button on the page.
 *  - How to show several together is said once, in small print at the foot of
 *    the page, on every page that has a switcher.
 *
 * Rendered to static markup with the data hook answering what the API would.
 * A server render runs no effects, so nothing is fetched and nothing moves:
 * the table is still the shape of the table, which is enough to see what is
 * around it. The table's own rows are pinned in `stacked-view.test.ts`.
 *
 * Radix draws an open dialog and an open menu into a portal, which a server
 * render never reaches: an open dialog's content is drawn in place here, and a
 * menu's content too where a test asks for it, so what they hold can be read.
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

const viewer = vi.hoisted(() => ({ role: 'owner' as OrgRole }));

function organization(): SessionOrganization {
  const role = viewer.role;
  return {
    id: ORG_ID,
    name: 'Acme',
    slug: 'acme',
    role,
    authority: { role, customRole: null, ...authoritySummary({ role }) },
  };
}

vi.mock('./session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session')>()),
  useOrganization: () => organization(),
  useSession: () => ({ refreshTrail: () => {} }),
}));

/** Whether a test reads what the menus hold: their content drawn in place. */
const menus = vi.hoisted(() => ({ drawn: false }));

vi.mock('@/components/ui', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/ui')>();
  const { createContext, createElement: h, Fragment, useContext } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const Open = createContext(false);
  const Checked = createContext<unknown>(undefined);
  /** Radix's own, unless the test reads the menus: then a plain element in place. */
  const menu =
    (name: keyof typeof real, drawn: (props: Props) => ReactNode) =>
    (props: Props): ReactNode =>
      menus.drawn ? drawn(props) : h(real[name] as never, props as never);
  const named = (props: Props) => ({
    id: props.id,
    'aria-labelledby': props['aria-labelledby'],
  });
  return {
    ...real,
    Dialog: (props: Props) =>
      h(Open.Provider, { value: props.open === true }, h(real.Dialog, props as never)),
    // In place, and only while its dialog is open, as Radix would draw it.
    DialogContent: ({ children }: Props) =>
      useContext(Open) ? h('div', { 'data-dialog-content': '' }, children) : null,
    DropdownMenu: menu('DropdownMenu', ({ children }) => h(Fragment, null, children)),
    DropdownMenuTrigger: menu('DropdownMenuTrigger', ({ children }) => h(Fragment, null, children)),
    DropdownMenuContent: menu('DropdownMenuContent', ({ children }) =>
      h('div', { role: 'menu', 'data-menu-content': '' }, children),
    ),
    DropdownMenuGroup: menu('DropdownMenuGroup', (props) =>
      h('div', { role: 'group', ...named(props) }, props.children),
    ),
    DropdownMenuLabel: menu('DropdownMenuLabel', (props) => h('div', named(props), props.children)),
    DropdownMenuItem: menu('DropdownMenuItem', (props) =>
      h(
        'div',
        { role: 'menuitem', 'aria-disabled': props.disabled === true ? 'true' : undefined },
        props.children,
      ),
    ),
    DropdownMenuRadioGroup: menu('DropdownMenuRadioGroup', (props) =>
      h(
        Checked.Provider,
        { value: props.value },
        h('div', { role: 'group', ...named(props) }, props.children),
      ),
    ),
    DropdownMenuRadioItem: menu('DropdownMenuRadioItem', function RadioItem(props) {
      const checked = useContext(Checked) === props.value;
      return h('div', { role: 'menuitemradio', 'aria-checked': String(checked) }, props.children);
    }),
    DropdownMenuCheckboxItem: menu('DropdownMenuCheckboxItem', (props) =>
      h('div', { role: 'menuitemcheckbox' }, props.children),
    ),
    // An environment's own menu, drawn open in place under its item.
    DropdownMenuSub: menu('DropdownMenuSub', ({ children }) => h(Fragment, null, children)),
    DropdownMenuSubTrigger: menu('DropdownMenuSubTrigger', (props) =>
      h('div', { role: 'menuitem', 'aria-haspopup': 'menu' }, props.children),
    ),
    DropdownMenuSubContent: menu('DropdownMenuSubContent', ({ children }) =>
      h('div', { role: 'menu', 'data-submenu': '' }, children),
    ),
    DropdownMenuSeparator: menu('DropdownMenuSeparator', () => h('hr')),
  };
});

const { Toaster, TooltipProvider } = await import('@/components/ui');
const { EnvironmentScreen } = await import('./environment-screen');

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

/** Every button on the page, by its accessible name: its label, else its text. */
function buttons(html: string): string[] {
  return [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => {
    const label = /aria-label="([^"]*)"/.exec(match[1] ?? '')?.[1];
    if (label !== undefined) return label;
    const hidden = (match[2] ?? '').replace(/<span class="sr-only">([^<]*)<\/span>/g, ' $1 ');
    return hidden
      .replace(/<kbd[\s\S]*?<\/kbd>/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  });
}

/** What the open dialog holds. */
function dialog(html: string): string {
  const at = html.indexOf('data-dialog-content=""');
  expect(at, 'an open dialog').toBeGreaterThan(-1);
  return html.slice(at);
}

/** What the page's Settings menu holds, drawn in place. */
function settingsMenu(query: string, envSlug: string | null = 'development'): string {
  menus.drawn = true;
  try {
    const html = render(query, envSlug);
    // The heading's menu is the page's first; the switcher's comes after it.
    const start = html.indexOf('data-menu-content=""');
    expect(start, 'the Settings menu').toBeGreaterThan(-1);
    expect(start).toBeLessThan(html.indexOf('data-capsule="all"'));
    return html.slice(start, html.indexOf('data-capsule="all"'));
  } finally {
    menus.drawn = false;
  }
}

beforeEach(() => {
  menus.drawn = false;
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
    expect(render('', null)).not.toContain('data-dialog-content');
    const html = render('settings=general', null);
    expect(dialog(html)).toContain('Development settings');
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

  it('keeps one Settings menu in the heading, as the single page does', () => {
    const html = render('envs=all');
    const trigger = labelled(html, 'Settings for these environments');
    expect(trigger).toContain('aria-haspopup="menu"');
    // Before the switcher: in the heading.
    expect(html.indexOf(trigger)).toBeLessThan(html.indexOf('data-capsule="all"'));
  });

  it('opens the settings from `?settings=` on the first environment shown', () => {
    expect(render('envs=all')).not.toContain('data-dialog-content');
    const html = render('envs=all&settings=general');
    expect(dialog(html)).toContain('Development settings');
  });

  it('draws no list of the environments and their counts above the table', () => {
    const html = render('envs=all');
    expect(html).not.toContain('aria-label="Environments shown"');
    expect(html).not.toMatch(/\d+ secrets?\b/);
    expect(html).not.toContain('One column per environment');
  });

  it('draws no description under the heading, and keeps production’s badge beside it', () => {
    for (const query of ['envs=all', 'envs=development,staging']) {
      const html = render(query);
      expect(html).not.toContain('Values are masked');
      expect(html).not.toContain('deny-by-default');
      expect(html).not.toContain('every reveal is recorded');
    }
    // The badge every production environment wears, beside the heading, and
    // only where production is among them.
    const all = render('envs=all');
    expect(all.slice(all.indexOf('<h1'), all.indexOf('data-capsule="all"'))).toMatch(
      />Production<\/span>/,
    );
    const neither = render('envs=development,staging');
    expect(
      neither.slice(neither.indexOf('<h1'), neither.indexOf('data-capsule="all"')),
    ).not.toMatch(/>Production<\/span>/);
  });

  it('marks "All" as the page in the switcher', () => {
    const html = render('envs=all');
    expect(capsule(html, `${base}/development?envs=all`)).toContain('aria-current="page"');
  });

  it('keeps the project’s Manage items, in the Settings menu rather than a button of their own', () => {
    expect(render('envs=all')).not.toContain('aria-label="Manage Payments API"');
    const menu = settingsMenu('envs=all');
    expect(menu).toContain('>Manage project<');
    expect(menu).toContain('Rename project…');
  });
});

/** The labels of the menu's groups, in order. */
function groupLabels(menu: string): string[] {
  return [...menu.matchAll(/role="group"[^>]*aria-labelledby="([^"]+)"/g)].map(
    ([, id]) => new RegExp(`id="${id}">([^<]*)<`).exec(menu)?.[1] ?? '',
  );
}

describe('the Settings menu at the top', () => {
  it('holds the project first, the environment second, and Delete project last', () => {
    const menu = settingsMenu('');
    // The changes wait for the environment's key to be read, which a server
    // render never does: see `environment-menus.test.ts` for them.
    expect(groupLabels(menu)).toEqual(['Manage project', 'Environment', 'Import and export']);
    expect(menu).toContain('Rename project…');
    expect(menu).toContain('Edit description…');
    expect(menu).toContain('Environment settings…');
    expect(menu).toContain('Import…');
    expect(menu).toContain('Export…');
    // In that order: the project's items, the environment's in its own menu,
    // then Delete project.
    expect(menu.indexOf('Edit description…')).toBeLessThan(menu.indexOf('>Environment<'));
    expect(menu.indexOf('data-submenu')).toBeGreaterThan(menu.indexOf('>Environment<'));
    expect(menu.indexOf('Environment settings…')).toBeGreaterThan(menu.indexOf('data-submenu'));
    expect(menu.indexOf('Export…')).toBeLessThan(menu.indexOf('Delete project…'));
  });

  it('has an item for each environment over several, each opening that one’s acts', () => {
    const menu = settingsMenu('envs=all');
    expect(menu).toContain('>Environments<');
    expect(menu).not.toContain('menuitemradio');
    const opened = menu.match(/aria-haspopup="menu"/g) ?? [];
    expect(opened.length).toBeGreaterThan(1);
    expect(menu.match(/data-submenu=""/g)).toHaveLength(opened.length);
    expect(menu.match(/Environment settings…/g)).toHaveLength(opened.length);
    expect(menu).toContain('>Manage project<');
    // Production, said in words on its item.
    expect(menu).toContain('<span class="sr-only">, production</span>');
    expect(menu.indexOf('Delete project…')).toBeGreaterThan(menu.lastIndexOf('data-submenu'));
  });

  it('is a menu to a screen reader, with its groups named by their labels', () => {
    for (const query of ['', 'envs=all']) {
      const menu = settingsMenu(query);
      const groups = [...menu.matchAll(/role="group"[^>]*aria-labelledby="([^"]+)"/g)];
      expect(groups.length).toBeGreaterThan(2);
      for (const [, id] of groups) expect(menu).toContain(`id="${id}"`);
      expect(groupLabels(menu)).not.toContain('');
    }
    expect(labelled(render(''), 'Settings for Development')).toContain('aria-haspopup="menu"');
  });

  it('shows no project items to somebody who may use none of them', () => {
    viewer.role = 'viewer';
    try {
      const menu = settingsMenu('');
      expect(menu).not.toContain('>Manage project<');
      expect(menu).not.toContain('Rename project…');
      expect(menu).not.toContain('Delete project…');
      // The environment's own acts are still there.
      expect(menu).toContain('Environment settings…');
    } finally {
      viewer.role = 'owner';
    }
  });
});

describe('the buttons on the page', () => {
  it('are the Settings menu, the switcher’s, and the toolbar’s, and no others', () => {
    const around = ['Pick environments to show together', 'New environment'];
    // One environment's table is its skeleton until its key is read, with no
    // toolbar yet: see `secret-table-plan.test.ts` for the toolbar itself.
    for (const slug of ['development', null] as const) {
      expect(buttons(render('', slug))).toEqual(['Settings for Development', ...around]);
    }
    // The stacked table draws its toolbar at once: with no value read yet, the
    // filter and Add secret, with Reveal all and Reveal on hover once there is
    // a value (see `stacked-view.test.ts`).
    for (const query of ['envs=all', 'envs=development,production']) {
      const html = render(query);
      expect(buttons(html)).toEqual(['Settings for these environments', ...around, 'Add secret']);
      expect(html).toContain('aria-label="Filter secrets by name"');
    }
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

  it('is said once, at the foot of the page, in muted print', () => {
    for (const html of [render(''), render('envs=all'), render('', null)]) {
      expect(html.split(hint)).toHaveLength(2);
      const tag = html.slice(
        html.lastIndexOf('<', html.indexOf(hint)),
        html.indexOf('>', html.indexOf(hint)),
      );
      expect(tag).toContain('text-fg-subtle');
      expect(tag).toContain('text-sm');
      expect(tag).not.toContain('text-xs');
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
