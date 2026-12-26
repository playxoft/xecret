import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ProjectMenuItems } from '@/components/projects/project-actions';
import type { Environment } from '@/components/projects/types';

/**
 * The environment page's one menu, "Settings", at the top of the page, in its
 * two forms: one environment's, and the stacked view's over several.
 *
 * Radix draws a closed menu's content nowhere, and a server render cannot open
 * one, so the menu primitives are stood in for by plain elements that draw the
 * items as the open menu lists them, with their roles, every environment's own
 * menu open beside it, and keep each item's `onSelect` to act on. What is
 * pinned is the menu's own decisions: what comes first and what last, which
 * groups and items there are, under which label and which environment, which
 * are locked by the plan or disabled by what this browser holds, and what each
 * item does.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/app/acme/api/development',
  useSearchParams: () => new URLSearchParams(),
}));

type Props = Record<string, unknown> & { children?: ReactNode };

/**
 * Every item drawn, with its text, what selecting it does, and the
 * environment whose menu it is in (the last one opened before it).
 */
const drawn = vi.hoisted(() => ({
  items: [] as { text: string; under: string | null; props: Record<string, unknown> }[],
  under: null as string | null,
}));

/** The text of a tree of React children, as a reader would see it. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return '';
}

vi.mock('@/components/ui', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/ui')>();
  const { createElement: h, Fragment } = await import('react');
  const named = (props: Props) => ({ id: props.id, 'aria-labelledby': props['aria-labelledby'] });
  return {
    ...real,
    DropdownMenu: ({ children }: Props) => h(Fragment, null, children),
    DropdownMenuTrigger: ({ children }: Props) => h(Fragment, null, children),
    DropdownMenuContent: ({ children }: Props) => h('div', { role: 'menu' }, children),
    DropdownMenuGroup: (props: Props) =>
      h('div', { role: 'group', ...named(props) }, props.children),
    DropdownMenuLabel: (props: Props) => h('div', named(props), props.children),
    DropdownMenuItem: (props: Props) => {
      drawn.items.push({ text: textOf(props.children).trim(), under: drawn.under, props });
      const disabled = props.disabled === true || props['aria-disabled'] === true;
      return h(
        'div',
        {
          role: 'menuitem',
          'aria-disabled': disabled ? 'true' : undefined,
          'data-plan-locked': props['data-plan-locked'],
        },
        props.children as ReactNode,
      );
    },
    DropdownMenuSub: ({ children }: Props) => h(Fragment, null, children),
    DropdownMenuSubTrigger: (props: Props) => {
      // The production dot and the words for it aside, the environment's name.
      drawn.under = textOf(props.children).replace(', production', '').trim();
      return h('div', { role: 'menuitem', 'aria-haspopup': 'menu' }, props.children as ReactNode);
    },
    DropdownMenuSubContent: ({ children }: Props) =>
      h('div', { role: 'menu', 'data-for': drawn.under }, children),
    DropdownMenuSeparator: () => h('hr'),
  };
});

const { SingleEnvironmentMenu, StackedEnvironmentMenu } = await import('./environment-menus');
const { entitlementsFor, planView, withPlan } = await import('@/components/plans/plan-test-view');
type StackedAct = import('./environment-menus').StackedAct;

const PRO = planView({ entitlements: entitlementsFor('pro') });
const FREE = planView({ entitlements: entitlementsFor('free') });
const WAITING = planView({
  entitlements: entitlementsFor('free', { awaitingPaidPlan: true, controlPlaneActive: false }),
});

/** The project's items as `ProjectActions` hands them over, as plain items. */
const PROJECT: ProjectMenuItems = {
  manage: createElement('div', { role: 'menuitem' }, 'Rename project…'),
  remove: createElement('div', { role: 'menuitem' }, 'Delete project…'),
};

beforeEach(() => {
  drawn.items = [];
  drawn.under = null;
});

function draw(element: ReactElement, plan = PRO): string {
  drawn.items = [];
  drawn.under = null;
  return renderToStaticMarkup(withPlan(plan, element));
}

/** The item whose text is `text`, in the menu of `under` where given: what it says, and its props. */
function item(text: string, under?: string) {
  const found = drawn.items.find(
    (entry) => entry.text.startsWith(text) && (under === undefined || entry.under === under),
  );
  expect(found, `an item "${text}"${under === undefined ? '' : ` under ${under}`}`).toBeDefined();
  return found!;
}

/** The markup of one environment's own menu. */
function submenu(html: string, name: string): string {
  const marker = `<div role="menu" data-for="${name}">`;
  const at = html.indexOf(marker);
  expect(at, `a menu for ${name}`).toBeGreaterThan(-1);
  const next = html.indexOf('<div role="menu" data-for=', at + marker.length);
  return html.slice(at, next === -1 ? undefined : next);
}

/** Every group of the markup: its label, and the text of what is in it. */
function groups(html: string): { label: string; body: string }[] {
  return [
    ...html.matchAll(/<div role="group" aria-labelledby="([^"]+)">([\s\S]*?)(?=<hr\/>|$)/g),
  ].map((match) => {
    const id = match[1] ?? '';
    const label = new RegExp(`<div id="${id}">([^<]*)</div>`).exec(html)?.[1] ?? '';
    return { label, body: (match[2] ?? '').replace(/<[^>]+>/g, ' ') };
  });
}

/** Whether the item reading `text` is drawn locked by the plan. */
function locked(html: string, text: string): boolean {
  const at = html.indexOf(text);
  expect(at, text).toBeGreaterThan(-1);
  const open = html.lastIndexOf('<div role="menuitem"', at);
  return html.slice(open, html.indexOf('>', open)).includes('data-plan-locked');
}

/** Whether the item reading `text` is disabled. */
function disabled(html: string, text: string): boolean {
  const at = html.indexOf(text);
  expect(at, text).toBeGreaterThan(-1);
  const open = html.lastIndexOf('<div role="menuitem"', at);
  return html.slice(open, html.indexOf('>', open)).includes('aria-disabled="true"');
}

/** Where `text` is in the markup, which must hold it. */
function at(html: string, text: string): number {
  const found = html.indexOf(text);
  expect(found, text).toBeGreaterThan(-1);
  return found;
}

/* ── One environment's page ─────────────────────────────────────────────── */

describe('one environment’s Settings menu', () => {
  const calls: string[] = [];
  function single(
    over: Partial<Parameters<typeof SingleEnvironmentMenu>[0]> = {},
    plan = PRO,
  ): string {
    calls.length = 0;
    return draw(
      createElement(SingleEnvironmentMenu, {
        environmentName: 'Production',
        isProduction: true,
        canChangeInBulk: true,
        offersOverride: true,
        onPromote: () => calls.push('promote'),
        onRestore: () => calls.push('restore'),
        onOverride: () => calls.push('override'),
        onImport: () => calls.push('import'),
        onExport: () => calls.push('export'),
        onSettings: () => calls.push('settings'),
        project: PROJECT,
        ...over,
      }),
      plan,
    );
  }

  it('opens from one Settings button named for the environment', () => {
    const html = single();
    expect(html).toMatch(/<button[^>]*aria-label="Settings for Production"[^>]*>/);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('Settings');
  });

  it('puts the project first, the environment second, and Delete project last', () => {
    const html = single();
    expect(at(html, '>Manage project<')).toBeLessThan(at(html, 'Rename project…'));
    expect(at(html, 'Rename project…')).toBeLessThan(at(html, '>Environment<'));
    expect(at(html, '>Environment<')).toBeLessThan(at(html, 'Environment settings…'));
    expect(at(html, 'Export…')).toBeLessThan(at(html, 'Delete project…'));
    // Nothing comes after it but the end of the menu.
    expect(html.slice(at(html, 'Delete project…'))).not.toContain('role="menuitem"');
    expect(drawn.items.at(-1)?.text).toBe('Export…');
  });

  it('opens the environment’s own menu from an item named for it, production said in words', () => {
    const html = single();
    expect(html).toContain('<div role="menuitem" aria-haspopup="menu">');
    expect(html).toContain('<span class="sr-only">, production</span>');
    submenu(html, 'Production');
    expect(single({ environmentName: 'Staging', isProduction: false })).not.toContain(
      ', production',
    );
  });

  it('holds everything about the environment in its own menu: settings first, then changes, then files', () => {
    const html = submenu(single(), 'Production');
    expect(groups(html).map((group) => group.label)).toEqual([
      'Changes',
      'Only for you',
      'Import and export',
    ]);
    const [changes, mine, io] = groups(html);
    expect(changes?.body).toContain('Promote from another environment…');
    expect(changes?.body).toContain('Restore to a point in time…');
    expect(mine?.body).toContain('Set a personal override…');
    expect(io?.body).toContain('Import…');
    expect(io?.body).toContain('Export…');
    expect(at(html, 'Environment settings…')).toBeLessThan(at(html, '>Changes<'));
    for (const text of ['Environment settings…', 'Promote from', 'Import…', 'Export…']) {
      expect(item(text).under, text).toBe('Production');
    }
  });

  it('names each group by its visible label', () => {
    const html = single();
    for (const match of html.matchAll(/role="group" aria-labelledby="([^"]+)"/g)) {
      expect(html).toContain(`<div id="${match[1]}">`);
    }
  });

  it('does what each item says', () => {
    single();
    for (const [text, call] of [
      ['Promote from another environment…', 'promote'],
      ['Restore to a point in time…', 'restore'],
      ['Set a personal override…', 'override'],
      ['Import…', 'import'],
      ['Export…', 'export'],
      ['Environment settings…', 'settings'],
    ] as const) {
      calls.length = 0;
      (item(text).props.onSelect as () => void)();
      expect(calls, text).toEqual([call]);
    }
  });

  it('offers promotion and restore only where the key is open here', () => {
    const html = submenu(single({ canChangeInBulk: false }), 'Production');
    expect(html).not.toContain('Promote from another environment…');
    expect(html).not.toContain('Restore to a point in time…');
    expect(groups(html).map((group) => group.label)).toEqual(['Only for you', 'Import and export']);
  });

  it('offers a personal override only in an end-to-end encrypted environment', () => {
    const html = submenu(single({ offersOverride: false }), 'Production');
    expect(html).not.toContain('Set a personal override…');
    expect(groups(html).map((group) => group.label)).toEqual(['Changes', 'Import and export']);
  });

  it('leaves out the changes altogether where none applies, keeping the rest', () => {
    const html = submenu(single({ canChangeInBulk: false, offersOverride: false }), 'Production');
    expect(groups(html).map((group) => group.label)).toEqual(['Import and export']);
    expect(html).toContain('Environment settings…');
  });

  it('draws no project items for somebody who may use none of them', () => {
    const html = single({ project: null });
    expect(html).not.toContain('>Manage project<');
    expect(html).not.toContain('Delete project…');
    expect(html).toContain('Environment settings…');
    // The environment is then first.
    expect(groups(html)[0]?.label).toBe('Environment');
  });

  it('keeps Delete project last for somebody who may delete and do nothing else', () => {
    const html = single({ project: { manage: null, remove: PROJECT.remove } });
    expect(html).not.toContain('>Manage project<');
    expect(at(html, 'Export…')).toBeLessThan(at(html, 'Delete project…'));
  });

  it('locks each change the plan lacks, with the plan that includes it', () => {
    const html = single({}, FREE);
    expect(locked(html, 'Promote from another environment…')).toBe(true);
    expect(locked(html, 'Restore to a point in time…')).toBe(true);
    expect(locked(html, 'Set a personal override…')).toBe(true);
    expect(html).toContain('Pro');
    // Import, export and the settings are on every plan.
    expect(locked(html, 'Import…')).toBe(false);
    expect(locked(html, 'Export…')).toBe(false);
    expect(locked(html, 'Environment settings…')).toBe(false);
    // And on Pro, nothing is locked.
    const pro = single({}, PRO);
    expect(pro).not.toContain('data-plan-locked');
  });

  it('locks Import while the organisation waits for a paid plan, and leaves Export open', () => {
    const html = single({}, WAITING);
    expect(locked(html, 'Import…')).toBe(true);
    expect(locked(html, 'Export…')).toBe(false);
  });
});

/* ── The stacked view ───────────────────────────────────────────────────── */

function environment(slug: string, name: string, over: Partial<Environment> = {}): Environment {
  return {
    name,
    slug,
    isProduction: false,
    sortOrder: 0,
    encryptionMode: 'e2ee',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

const DEVELOPMENT = environment('development', 'Development');
const LEGACY = environment('legacy', 'Legacy', { encryptionMode: 'server' });
const PRODUCTION = environment('production', 'Production', { isProduction: true });

describe('the stacked view’s Settings menu', () => {
  const picked: StackedAct[] = [];
  function stacked(
    over: Partial<Parameters<typeof StackedEnvironmentMenu>[0]> = {},
    plan = PRO,
  ): string {
    picked.length = 0;
    return draw(
      createElement(StackedEnvironmentMenu, {
        shown: [DEVELOPMENT, LEGACY, PRODUCTION],
        ioMode: (slug: string) => (slug === 'legacy' ? 'server' : 'e2ee'),
        canAct: true,
        canImport: () => true,
        canExport: () => true,
        onPick: (act: StackedAct) => void picked.push(act),
        project: PROJECT,
        ...over,
      }),
      plan,
    );
  }

  it('opens from one Settings button for these environments', () => {
    const html = stacked();
    expect(html).toMatch(/<button[^>]*aria-label="Settings for these environments"[^>]*>/);
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it('puts the project first, the environments second, and Delete project last', () => {
    const html = stacked();
    expect(at(html, '>Manage project<')).toBeLessThan(at(html, '>Environments<'));
    expect(at(html, '>Environments<')).toBeLessThan(at(html, 'data-for="Development"'));
    expect(at(html, 'data-for="Production"')).toBeLessThan(at(html, 'Delete project…'));
    expect(html.slice(at(html, 'Delete project…'))).not.toContain('role="menuitem"');
  });

  it('has an item for each environment on screen, in order, production said in words', () => {
    const html = stacked();
    const opened = [...html.matchAll(/<div role="menu" data-for="([^"]+)">/g)].map(
      (match) => match[1],
    );
    expect(opened).toEqual(['Development', 'Legacy', 'Production']);
    expect(html.match(/aria-haspopup="menu"/g)).toHaveLength(3);
    expect(html.match(/<span class="sr-only">, production<\/span>/g)).toHaveLength(1);
    // No choosing first: each environment's acts are behind its own item.
    expect(html).not.toContain('menuitemradio');
  });

  it('holds, for each environment, its settings, its changes, and its import and export', () => {
    const html = submenu(stacked(), 'Development');
    expect(groups(html).map((group) => group.label)).toEqual([
      'Changes',
      'Only for you',
      'Import and export',
    ]);
    for (const text of [
      'Environment settings…',
      'Promote from another environment…',
      'Restore to a point in time…',
      'Set a personal override…',
      'Import…',
      'Export…',
    ]) {
      expect(html).toContain(text);
    }
  });

  it('hands each act its environment', () => {
    stacked();
    for (const name of ['Development', 'Production'] as const) {
      const slug = name.toLowerCase();
      for (const [text, kind] of [
        ['Promote from another environment…', 'promote'],
        ['Restore to a point in time…', 'restore'],
        ['Set a personal override…', 'override'],
        ['Import…', 'import'],
        ['Export…', 'export'],
        ['Environment settings…', 'settings'],
      ] as const) {
        picked.length = 0;
        (item(text, name).props.onSelect as () => void)();
        expect(picked, `${text} under ${name}`).toEqual([{ kind, slug }]);
      }
    }
  });

  it('says why nothing changes a server-encrypted environment in bulk', () => {
    const html = submenu(stacked(), 'Legacy');
    expect(html).not.toContain('Promote from another environment…');
    expect(html).not.toContain('Set a personal override…');
    expect(html).toContain(
      'Nothing here changes Legacy in bulk: promotion and restore need its key open in this browser, and it uses server-side encryption.',
    );
    // Its import, export and settings are still offered.
    expect(html).toContain('Import…');
    expect(html).toContain('Environment settings…');
    // And the note is Legacy's alone.
    expect(submenu(stacked(), 'Development')).not.toContain('Nothing here changes');
  });

  it('offers promotion and restore only where the key is open here, and only to a viewer who may act', () => {
    const closed = submenu(stacked({ ioMode: () => null }), 'Development');
    expect(closed).not.toContain('Promote from another environment…');
    expect(closed).toContain('Set a personal override…');
    const viewer = submenu(stacked({ canAct: false }), 'Development');
    expect(viewer).not.toContain('Promote from another environment…');
  });

  it('disables Import and Export where they cannot be done from here, environment by environment', () => {
    const html = stacked({
      canImport: (slug) => slug !== 'development',
      canExport: (slug) => slug !== 'development',
    });
    const development = submenu(html, 'Development');
    expect(disabled(development, 'Import…')).toBe(true);
    expect(disabled(development, 'Export…')).toBe(true);
    expect(disabled(development, 'Environment settings…')).toBe(false);
    const production = submenu(html, 'Production');
    expect(disabled(production, 'Import…')).toBe(false);
    expect(disabled(production, 'Export…')).toBe(false);
  });

  it('locks the changes the plan lacks, and Import while the organisation waits for a plan', () => {
    const free = submenu(stacked({}, FREE), 'Development');
    expect(locked(free, 'Promote from another environment…')).toBe(true);
    expect(locked(free, 'Restore to a point in time…')).toBe(true);
    expect(locked(free, 'Set a personal override…')).toBe(true);
    expect(locked(free, 'Import…')).toBe(false);
    const waiting = submenu(stacked({}, WAITING), 'Development');
    expect(locked(waiting, 'Import…')).toBe(true);
    expect(locked(waiting, 'Export…')).toBe(false);
  });

  it('draws no project items where the viewer may use none of them', () => {
    const html = stacked({ project: null });
    expect(html).not.toContain('>Manage project<');
    expect(html).not.toContain('Delete project…');
    expect(html).toContain('Environment settings…');
  });

  it('draws nothing over no environment at all', () => {
    expect(stacked({ shown: [] })).toBe('');
  });
});
