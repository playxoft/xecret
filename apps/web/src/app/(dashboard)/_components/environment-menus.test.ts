import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Environment } from '@/components/projects/types';

/**
 * The environment page's one menu, "Settings", at the top of the page, in its
 * two forms: one environment's, and the stacked view's over several.
 *
 * Radix draws a closed menu's content nowhere, and a server render cannot open
 * one, so the menu primitives are stood in for by plain elements that draw the
 * items as the open menu lists them, with their roles, and keep each item's
 * `onSelect` to act on. What is pinned is the menu's own decisions: which
 * groups and items there are, under which label, which are locked by the plan
 * or disabled by what this browser holds, and what each item does.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/app/acme/api/development',
  useSearchParams: () => new URLSearchParams(),
}));

type Props = Record<string, unknown> & { children?: ReactNode };

/** Every item drawn, with its text and what selecting it does. */
const drawn = vi.hoisted(() => ({
  items: [] as { text: string; props: Record<string, unknown> }[],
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
  const { createContext, createElement: h, Fragment, useContext } = await import('react');
  const Checked = createContext<unknown>(undefined);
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
      drawn.items.push({ text: textOf(props.children).trim(), props });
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
    DropdownMenuRadioGroup: (props: Props) =>
      h(
        Checked.Provider,
        { value: props.value },
        h('div', { role: 'group', ...named(props) }, props.children),
      ),
    DropdownMenuRadioItem: function RadioItem(props: Props) {
      const checked = useContext(Checked) === props.value;
      drawn.items.push({ text: textOf(props.children).trim(), props });
      return h(
        'div',
        { role: 'menuitemradio', 'aria-checked': String(checked) },
        props.children as ReactNode,
      );
    },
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

beforeEach(() => {
  drawn.items = [];
});

function draw(element: ReactElement, plan = PRO): string {
  drawn.items = [];
  return renderToStaticMarkup(withPlan(plan, element));
}

/** The item whose text is `text`: what it says, and its props. */
function item(text: string) {
  const found = drawn.items.find((entry) => entry.text.startsWith(text));
  expect(found, `an item "${text}"`).toBeDefined();
  return found!;
}

/** Every group of the menu: its label, and the text of what is in it. */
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
        canChangeInBulk: true,
        offersOverride: true,
        onPromote: () => calls.push('promote'),
        onRestore: () => calls.push('restore'),
        onOverride: () => calls.push('override'),
        onImport: () => calls.push('import'),
        onExport: () => calls.push('export'),
        onSettings: () => calls.push('settings'),
        projectItems: createElement('div', { role: 'menuitem' }, 'Rename project…'),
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

  it('holds the changes, import and export, the settings, then Manage, each under its label', () => {
    const html = single();
    expect(groups(html).map((group) => group.label)).toEqual([
      'Changes',
      'Only for you',
      'Import and export',
      'Manage',
    ]);
    const [changes, mine, io, manage] = groups(html);
    expect(changes?.body).toContain('Promote from another environment…');
    expect(changes?.body).toContain('Restore to a point in time…');
    expect(mine?.body).toContain('Set a personal override…');
    expect(io?.body).toContain('Import…');
    expect(io?.body).toContain('Export…');
    expect(manage?.body).toContain('Rename project…');
    // The settings are an item of their own, between the two.
    expect(html.indexOf('Export…')).toBeLessThan(html.indexOf('Environment settings…'));
    expect(html.indexOf('Environment settings…')).toBeLessThan(html.indexOf('>Manage<'));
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
    const html = single({ canChangeInBulk: false });
    expect(html).not.toContain('Promote from another environment…');
    expect(html).not.toContain('Restore to a point in time…');
    expect(groups(html).map((group) => group.label)).toEqual([
      'Only for you',
      'Import and export',
      'Manage',
    ]);
  });

  it('offers a personal override only in an end-to-end encrypted environment', () => {
    const html = single({ offersOverride: false });
    expect(html).not.toContain('Set a personal override…');
    expect(groups(html).map((group) => group.label)).toEqual([
      'Changes',
      'Import and export',
      'Manage',
    ]);
  });

  it('leaves out the changes altogether where none applies, keeping the rest', () => {
    const html = single({ canChangeInBulk: false, offersOverride: false });
    expect(groups(html).map((group) => group.label)).toEqual(['Import and export', 'Manage']);
    expect(html).toContain('Environment settings…');
  });

  it('draws no Manage group for somebody who may use none of the project’s items', () => {
    const html = single({ projectItems: null });
    expect(html).not.toContain('>Manage<');
    expect(html).toContain('Environment settings…');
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
        projectItems: createElement('div', { role: 'menuitem' }, 'Rename project…'),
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

  it('asks which environment first, the first shown chosen, production said in words', () => {
    const html = stacked();
    const [first] = groups(html);
    expect(first?.label).toBe('Environment');
    const radios = [...html.matchAll(/role="menuitemradio" aria-checked="(true|false)">([^<]*)/g)];
    expect(radios.map((match) => [match[2], match[1]])).toEqual([
      ['Development', 'true'],
      ['Legacy', 'false'],
      ['Production', 'false'],
    ]);
    expect(html).toContain('<span class="sr-only">, production</span>');
  });

  it('keeps the menu open when an environment is chosen, for the second step', () => {
    stacked();
    let prevented = false;
    (item('Legacy').props.onSelect as (event: { preventDefault: () => void }) => void)({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
  });

  it('holds, for the chosen environment, its changes, import and export, its settings, and Manage', () => {
    const html = stacked();
    expect(groups(html).map((group) => group.label)).toEqual([
      'Environment',
      'Changes',
      'Only for you',
      'Import and export',
      'Manage',
    ]);
    for (const text of [
      'Promote into Development…',
      'Restore Development to a point in time…',
      'Set a personal override in Development…',
      'Import into Development…',
      'Export from Development…',
      'Settings for Development…',
    ]) {
      expect(html).toContain(text);
    }
  });

  it('hands each act its environment', () => {
    stacked();
    for (const [text, kind] of [
      ['Promote into Development…', 'promote'],
      ['Restore Development to a point in time…', 'restore'],
      ['Set a personal override in Development…', 'override'],
      ['Import into Development…', 'import'],
      ['Export from Development…', 'export'],
      ['Settings for Development…', 'settings'],
    ] as const) {
      picked.length = 0;
      (item(text).props.onSelect as () => void)();
      expect(picked, text).toEqual([{ kind, slug: 'development' }]);
    }
  });

  it('says why nothing changes a server-encrypted environment in bulk', () => {
    // As if Legacy had been chosen: the first shown is the one acted on.
    const html = stacked({ shown: [LEGACY, DEVELOPMENT] });
    expect(html).not.toContain('Promote into Legacy…');
    expect(html).not.toContain('Set a personal override in Legacy…');
    expect(html).toContain(
      'Nothing here changes Legacy in bulk: promotion and restore need its key open in this browser, and it uses server-side encryption.',
    );
    // Its import, export and settings are still offered.
    expect(html).toContain('Import into Legacy…');
    expect(html).toContain('Settings for Legacy…');
  });

  it('offers promotion and restore only where the key is open here, and only to a viewer who may act', () => {
    const closed = stacked({ ioMode: () => null });
    expect(closed).not.toContain('Promote into Development…');
    expect(closed).toContain('Set a personal override in Development…');
    const viewer = stacked({ canAct: false });
    expect(viewer).not.toContain('Promote into Development…');
  });

  it('disables Import and Export where they cannot be done from here', () => {
    const html = stacked({ canImport: () => false, canExport: () => false });
    expect(disabled(html, 'Import into Development…')).toBe(true);
    expect(disabled(html, 'Export from Development…')).toBe(true);
    expect(disabled(html, 'Settings for Development…')).toBe(false);
  });

  it('locks the changes the plan lacks, and Import while the organisation waits for a plan', () => {
    const free = stacked({}, FREE);
    expect(locked(free, 'Promote into Development…')).toBe(true);
    expect(locked(free, 'Restore Development to a point in time…')).toBe(true);
    expect(locked(free, 'Set a personal override in Development…')).toBe(true);
    expect(locked(free, 'Import into Development…')).toBe(false);
    const waiting = stacked({}, WAITING);
    expect(locked(waiting, 'Import into Development…')).toBe(true);
    expect(locked(waiting, 'Export from Development…')).toBe(false);
  });

  it('draws no Manage group where the viewer may use none of its items', () => {
    const html = stacked({ projectItems: null });
    expect(html).not.toContain('>Manage<');
    expect(html).toContain('Settings for Development…');
  });

  it('draws nothing over no environment at all', () => {
    expect(stacked({ shown: [] })).toBe('');
  });
});
