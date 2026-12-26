import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { authoritySummary } from '@xecret/core/authz';
import type { OrgRole } from '@xecret/core/authz';

import type { EnvironmentKeyHandle } from '@/components/envkeys';
import type { EnvironmentDetail } from '@/components/projects/types';
import type { SessionOrganization } from './session';

/**
 * An environment's settings, as a dialog over the environment's page: opened by
 * the Settings button, on the section the address names, with the sections as
 * tabs, and the old pages' addresses redirecting to it.
 *
 * Rendered to static markup, the first paint, which is the one that has to be
 * right. Radix draws the open dialog into a portal, which a server render never
 * reaches, so the content is drawn in place here; the root, the trigger and the
 * tabs are Radix's own. The focus trap, Escape, and returning focus to the
 * button are Radix's too, and need a DOM this suite does not have: what is
 * pinned is that the dialog hands them nothing that would turn them off, and
 * that what Radix calls when they happen (`onOpenChange`, `onValueChange`)
 * moves the address as it should, driven by hand against a stand-in `window`.
 */

const route = vi.hoisted(() => ({ search: '' }));
const navigation = vi.hoisted(() => ({ pushed: [] as string[] }));

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useSearchParams: () => new URLSearchParams(route.search),
  useRouter: () => ({
    push: (href: string) => navigation.pushed.push(href),
    replace: () => {},
  }),
  usePathname: () => '/app/acme/payments-api/production',
}));

const viewer = vi.hoisted(() => ({
  current: null as SessionOrganization | null,
  trailRefreshes: 0,
}));

vi.mock('./session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session')>()),
  useOrganization: () => viewer.current,
  useSession: () => ({
    refreshTrail: () => {
      viewer.trailRefreshes += 1;
    },
  }),
}));

const resource = vi.hoisted(() => ({
  environment: null as EnvironmentDetail | null,
  error: null as unknown,
  paths: [] as (string | null)[],
  reloads: 0,
}));

vi.mock('../_lib/use-api-resource', () => ({
  useApiResource: (path: string | null) => {
    resource.paths.push(path);
    return {
      data: resource.environment === null ? null : { environment: resource.environment },
      error: resource.error,
      loading: resource.environment === null && resource.error === null,
      reload: async () => {
        resource.reloads += 1;
      },
    };
  },
}));

const requests = vi.hoisted(() => ({ deleted: [] as unknown[][] }));

vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...real,
    api: {
      ...real.api,
      delete: async (...args: unknown[]) => {
        requests.deleted.push(args);
        return undefined;
      },
    },
  };
});

type Props = Record<string, unknown> & { children?: ReactNode };

/** What the dialog handed Radix, and the confirmations drawn inside it. */
const drawn = vi.hoisted(() => ({
  root: null as Props | null,
  content: null as Props | null,
  tabs: null as Props | null,
  select: null as Props | null,
  confirms: new Map<string, Props>(),
  cards: new Map<string, Props>(),
}));

vi.mock('@/components/ui', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/ui')>();
  const { createElement: h } = await import('react');
  return {
    ...real,
    Dialog: (props: Props) => {
      drawn.root = props;
      return h(real.Dialog, props as never);
    },
    // In place rather than into a portal, so a server render draws it.
    DialogContent: ({ children, ...props }: Props) => {
      drawn.content = props;
      return h('div', { 'data-dialog-content': '', className: props.className }, children);
    },
    Tabs: (props: Props) => {
      drawn.tabs = props;
      return h(real.Tabs, props as never);
    },
    Select: (props: Props) => {
      drawn.select = props;
      return h(real.Select, props as never);
    },
    // A Radix dialog of its own, drawn into a portal too: stood in for by a
    // marker that says whether it is open, with its props kept to act on.
    ConfirmDialog: (props: Props) => {
      drawn.confirms.set(String(props.title), props);
      return h('div', { 'data-confirm': String(props.title), 'data-open': String(props.open) });
    },
  };
});

// The cards with tests of their own, and requests of their own, stood in for
// by markers that keep the props they were handed.
vi.mock('@/components/envkeys', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<typeof import('@/components/envkeys')>()),
    EnvironmentKeyCard: (props: Props) => {
      drawn.cards.set('encryption', props);
      return h('div', { 'data-card': 'encryption' });
    },
  };
});
vi.mock('@/components/environments/inheritance-card', async () => {
  const { createElement: h } = await import('react');
  return {
    InheritanceCard: (props: Props) => {
      drawn.cards.set('inheritance', props);
      return h('div', { 'data-card': 'inheritance' });
    },
  };
});
vi.mock('@/components/environments/environment-policy-card', async () => {
  const { createElement: h } = await import('react');
  return {
    EnvironmentPolicyCard: (props: Props) => {
      drawn.cards.set('policy', props);
      return h('div', { 'data-card': 'policy' });
    },
  };
});
// The details form as it is, with the props it was handed kept.
vi.mock('@/components/projects/environment-settings-form', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('@/components/projects/environment-settings-form')>();
  const { createElement: h } = await import('react');
  return {
    ...real,
    EnvironmentSettingsForm: (props: Props) => {
      drawn.cards.set('general', props);
      return h(real.EnvironmentSettingsForm, props as never);
    },
  };
});

const { Toaster } = await import('@/components/ui');
const { markLeaveGuardDecoyExposed } = await import('@/components/ui/leave-guard');
const {
  EnvironmentSettingsDialog,
  markedEnvironments,
  openSettings,
  SettingsCatchUpNotice,
  productionMark,
} = await import('./environment-settings-screen');
const settingsPage =
  await import('../app/[orgId]/[projectId]/[envSlug]/settings/[[...section]]/page');

const ORG_ID = '0193f2a1-0000-7000-8000-00000000a001';
const PROJECT_ID = '0193f2a1-7c3e-7d2a-9b1f-2a3b4c5d6e7f';
const ENVIRONMENT = `/app/${ORG_ID}/${PROJECT_ID}/production`;

const PRODUCTION: EnvironmentDetail = {
  name: 'Production',
  slug: 'production',
  isProduction: true,
  sortOrder: 2,
  encryptionMode: 'e2ee',
  parent: null,
  plaintextExport: 'allowed',
  readAlerts: null,
  readAlertsActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  secretCount: 4,
};

function member(role: OrgRole): SessionOrganization {
  return {
    id: ORG_ID,
    name: 'Acme',
    slug: 'acme',
    role,
    authority: { role, customRole: null, ...authoritySummary({ role }) },
  };
}

const changes: string[] = [];

/** The environment page's reader of the key, handed to the dialog. */
const PAGE_KEYS: EnvironmentKeyHandle = { state: { status: 'loading' }, reload: () => {} };

beforeEach(() => {
  route.search = '';
  navigation.pushed = [];
  viewer.current = member('admin');
  viewer.trailRefreshes = 0;
  resource.environment = PRODUCTION;
  resource.error = null;
  resource.paths = [];
  resource.reloads = 0;
  requests.deleted = [];
  drawn.root = null;
  drawn.content = null;
  drawn.tabs = null;
  drawn.select = null;
  drawn.confirms.clear();
  drawn.cards.clear();
  changes.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The environment page's Settings button with its dialog, at an address carrying `search`. */
function render(
  search: string,
  extra: Partial<Omit<Parameters<typeof EnvironmentSettingsDialog>[0], 'children'>> = {},
): string {
  route.search = search;
  type DialogProps = Parameters<typeof EnvironmentSettingsDialog>[0];
  const props: Omit<DialogProps, 'children'> = {
    orgId: ORG_ID,
    projectId: PROJECT_ID,
    envSlug: 'production',
    environmentName: 'Production',
    keys: PAGE_KEYS,
    onChanged: (change) => void changes.push(change),
    onEnvironmentRead: () => {},
    ...extra,
  };
  const button = createElement(
    'button',
    { type: 'button', 'aria-label': 'Settings for Production' },
    'Settings',
  );
  // Asserted to the full props: `createElement` adds the children from its
  // third argument, which the props type cannot see.
  return renderToStaticMarkup(
    createElement(
      Toaster,
      null,
      createElement(EnvironmentSettingsDialog, props as DialogProps, button),
    ),
  );
}

/** The opening tag of the Settings button. */
function trigger(html: string): string {
  const at = html.indexOf('aria-label="Settings for Production"');
  const start = html.lastIndexOf('<', at);
  return html.slice(start, html.indexOf('>', at) + 1);
}

/** Every tab: its label, and whether it is the selected one. */
function tabs(html: string) {
  return [...html.matchAll(/<button ([^>]*role="tab"[^>]*)>([^<]*)<\/button>/g)].map((match) => ({
    label: match[2],
    selected: (match[1] ?? '').includes('aria-selected="true"'),
  }));
}

/**
 * What the panel showing a section holds: the one panel that is not `hidden`,
 * up to the next panel. The others are drawn empty, so the tabs each have the
 * panel they control.
 */
function openPanel(html: string): string {
  const panels = [...html.matchAll(/<div [^>]*role="tabpanel"[^>]*>/g)];
  const open = panels.filter((match) => !/\shidden=""/.test(match[0]));
  expect(open).toHaveLength(1);
  const [panel] = open;
  if (panel?.index === undefined) return '';
  const next = panels.find((match) => (match.index ?? 0) > (panel.index ?? 0));
  return html.slice(panel.index + panel[0].length, next?.index ?? html.length);
}

/** The opening tag of the button whose label is `label`. */
function buttonLabelled(html: string, label: string): string {
  const at = html.indexOf(`>${label}<`);
  if (at === -1) throw new Error(`no button labelled ${label}`);
  const start = html.lastIndexOf('<button', at);
  return html.slice(start, html.indexOf('>', start) + 1);
}

/** A stand-in `window`: where the address bar is, and what was done to it. */
function addressBar(url: string, state: unknown = null) {
  const calls: { kind: 'push' | 'replace' | 'back'; url?: string; state?: unknown }[] = [];
  const parsed = new URL(url, 'https://xecret.test');
  vi.stubGlobal('window', {
    location: { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash },
    history: {
      state,
      pushState: (data: unknown, _unused: string, next: string) =>
        calls.push({ kind: 'push', url: next, state: data }),
      replaceState: (data: unknown, _unused: string, next: string) =>
        calls.push({ kind: 'replace', url: next, state: data }),
      back: () => calls.push({ kind: 'back' }),
    },
  });
  return calls;
}

describe('the Settings button', () => {
  it('is the trigger of a dialog, not a link to a page', () => {
    const button = trigger(render(''));
    expect(button).toMatch(/^<button /);
    expect(button).toContain('aria-haspopup="dialog"');
    expect(button).toContain('aria-expanded="false"');
    expect(button).not.toContain('href=');
  });

  it('opens the dialog on General, in an entry of its own', () => {
    render('');
    expect(drawn.root?.open).toBe(false);

    const calls = addressBar(ENVIRONMENT);
    (drawn.root?.onOpenChange as (open: boolean) => void)(true);
    expect(calls).toEqual([
      {
        kind: 'push',
        url: `${ENVIRONMENT}?settings=general`,
        state: { xecretEnvironmentSettings: true },
      },
    ]);
  });

  it('opens it in the current entry over a leave guard decoy the guard cannot recognise', () => {
    // A browser without the Navigation API, the decoy kept after the work was
    // saved. What this protects is in `environment-settings-history.test.ts`.
    render('');
    const guard = {};
    markLeaveGuardDecoyExposed(guard, true);
    try {
      const calls = addressBar(ENVIRONMENT);
      (drawn.root?.onOpenChange as (open: boolean) => void)(true);
      expect(calls).toEqual([
        { kind: 'replace', url: `${ENVIRONMENT}?settings=general`, state: {} },
      ]);
    } finally {
      markLeaveGuardDecoyExposed(guard, false);
    }
  });
});

describe('the dialog', () => {
  it('is open when the address says so, and announced as open on the button', () => {
    const html = render('?settings=general');
    expect(drawn.root?.open).toBe(true);
    expect(trigger(html)).toContain('aria-expanded="true"');
  });

  it('is titled with the environment, badged as production, and described', () => {
    const html = render('?settings=general');
    expect(html).toMatch(/<h2 [^>]*>Production settings<\/h2>/);
    expect(html).toContain('Production</span>');
    expect(html).toContain('How this environment is named, ordered and classified');
  });

  it('keeps the title the page gave it while the environment loads', () => {
    resource.environment = null;
    const html = render('?settings=general');
    expect(html).toMatch(/<h2 [^>]*>Production settings<\/h2>/);
    expect(html).toContain('aria-busy="true"');
  });

  it('lists the sections as tabs, General selected when it opens', () => {
    const html = render('?settings=general');
    expect(html).toMatch(
      /role="tablist"[^>]*aria-label="Environment settings"|aria-label="Environment settings"[^>]*role="tablist"/,
    );
    expect(tabs(html)).toEqual([
      { label: 'General', selected: true },
      { label: 'Encryption key', selected: false },
      { label: 'Inheritance', selected: false },
      { label: 'Policy', selected: false },
      { label: 'Danger zone', selected: false },
    ]);
  });

  it('draws each section in its own panel, and only the open one', () => {
    const expected: Record<string, string> = {
      general: 'Details',
      encryption: 'data-card="encryption"',
      inheritance: 'data-card="inheritance"',
      policy: 'data-card="policy"',
      danger: 'Delete this environment',
    };
    for (const [section, marker] of Object.entries(expected)) {
      const panel = openPanel(render(`?settings=${section}`));
      expect(panel, section).toContain(marker);
      for (const [other, otherMarker] of Object.entries(expected)) {
        if (other !== section)
          expect(panel, `${section} shows ${other}`).not.toContain(otherMarker);
      }
    }
  });

  it('reads the environment once, from the detail endpoint, for every section', () => {
    render('?settings=policy');
    expect(new Set(resource.paths)).toEqual(
      new Set([`/api/orgs/${ORG_ID}/projects/${PROJECT_ID}/environments/production`]),
    );
  });

  it('says so, with a retry, when the environment cannot be read', () => {
    resource.environment = null;
    resource.error = new Error('offline');
    const html = render('?settings=general');
    expect(html).not.toContain('Details');
    expect(html).toContain('Try again');
  });

  it('becomes a full-screen sheet on a narrow screen, and a large dialog from md', () => {
    render('?settings=general');
    const classes = String(drawn.content?.className).split(' ');
    expect(classes).toEqual(
      expect.arrayContaining(['h-dvh', 'w-full', 'max-w-none', 'rounded-none', 'border-0']),
    );
    expect(classes).toEqual(expect.arrayContaining(['md:max-w-5xl', 'md:rounded-xl', 'md:border']));
  });

  it('lays the tabs out as a column beside the section, with arrow keys to match', () => {
    render('?settings=general');
    // The server's answer, and the wide screen's. The narrow one is a row.
    expect(drawn.tabs?.orientation).toBe('vertical');
  });
});

describe('a link to a section', () => {
  it('opens the dialog on that section', () => {
    for (const [section, label] of [
      ['encryption', 'Encryption key'],
      ['inheritance', 'Inheritance'],
      ['policy', 'Policy'],
      ['danger', 'Danger zone'],
    ] as const) {
      const html = render(`?settings=${section}`);
      expect(drawn.root?.open, section).toBe(true);
      expect(
        tabs(html).filter((tab) => tab.selected),
        section,
      ).toEqual([{ label, selected: true }]);
    }
  });

  it('opens General for a section that does not exist', () => {
    const html = render('?settings=billing');
    expect(tabs(html).find((tab) => tab.selected)?.label).toBe('General');
  });

  it('moves between sections in the same entry when another tab is chosen', () => {
    render('?settings=general');
    const calls = addressBar(`${ENVIRONMENT}?settings=general`, {
      xecretEnvironmentSettings: true,
    });
    (drawn.tabs?.onValueChange as (value: string) => void)('policy');
    expect(calls).toEqual([
      {
        kind: 'replace',
        url: `${ENVIRONMENT}?settings=policy`,
        state: { xecretEnvironmentSettings: true },
      },
    ]);
  });
});

describe('who is shown which section', () => {
  it('shows Danger zone only to somebody who may delete the environment', () => {
    for (const role of ['owner', 'admin'] as const) {
      viewer.current = member(role);
      expect(
        tabs(render('?settings=general')).map((tab) => tab.label),
        role,
      ).toContain('Danger zone');
    }
    for (const role of ['developer', 'viewer'] as const) {
      viewer.current = member(role);
      expect(
        tabs(render('?settings=general')).map((tab) => tab.label),
        role,
      ).toEqual(['General', 'Encryption key', 'Inheritance', 'Policy']);
    }
  });

  it('tells somebody sent to Danger zone who can use it, with no tab claiming to be there', () => {
    viewer.current = member('developer');
    const html = render('?settings=danger');
    expect(tabs(html).some((tab) => tab.selected)).toBe(false);
    expect(openPanel(html)).toContain('Only an owner or admin can delete this environment');
    expect(html).not.toContain('Delete this environment');
  });

  it('hands every section whether the viewer may change the environment', () => {
    viewer.current = member('developer');
    render('?settings=inheritance');
    expect(drawn.cards.get('inheritance')?.canManage).toBe(false);

    viewer.current = member('admin');
    render('?settings=inheritance');
    expect(drawn.cards.get('inheritance')?.canManage).toBe(true);
  });
});

describe('saving in a section', () => {
  it('keeps Save disabled until something has changed', () => {
    const save = buttonLabelled(openPanel(render('?settings=general')), 'Save changes');
    expect(save).toContain('type="submit"');
    expect(save).toMatch(/\sdisabled=""/);
  });

  it('reloads the environment and tells the page under the dialog, which names it', () => {
    render('?settings=general');
    (drawn.cards.get('general')?.onChanged as () => void)();
    expect(resource.reloads).toBe(1);
    expect(changes).toEqual(['environment']);
    // The breadcrumb stops at the project, so an environment's rename has
    // nothing to tell it: the heading and the switcher take the new name from
    // the page's own re-read.
    expect(viewer.trailRefreshes).toBe(0);
  });

  it('tells the page from the inheritance and policy sections too', () => {
    for (const section of ['inheritance', 'policy']) {
      changes.length = 0;
      render(`?settings=${section}`);
      (drawn.cards.get(section)?.onChanged as () => void)();
      expect(changes, section).toEqual(['environment']);
    }
  });

  it('tells the page when the key changes, which it holds open for its table', () => {
    render('?settings=encryption');
    (drawn.cards.get('encryption')?.onKeyChanged as () => void)();
    expect(changes).toEqual(['key']);
  });

  it('shows the key through the page’s own reader, so the two never disagree', () => {
    // A share made in the dialog is what the page's pending-shares banner
    // counts, and an upgrade the page made is what the card shows: one reader.
    render('?settings=encryption');
    expect(drawn.cards.get('encryption')?.keys).toBe(PAGE_KEYS);
  });
});

describe('deleting the environment', () => {
  it('asks first: a closed confirmation stands behind the button, and nothing is sent yet', () => {
    const html = render('?settings=danger');
    expect(openPanel(html)).toContain('>Delete environment<');

    const confirm = drawn.confirms.get('Delete Production?');
    expect(confirm?.open).toBe(false);
    // Production's asks for its slug to be typed.
    expect(confirm?.strength).toBe('production');
    expect(confirm?.confirmPhrase).toBe('production');
    expect(requests.deleted).toEqual([]);
  });

  it('draws the confirmation inside the settings dialog, so Escape closes only the confirmation', () => {
    // Radix keeps one stack of the layers that are open and gives Escape to the
    // top one. The confirmation joins it above the settings by being drawn
    // inside them.
    const html = render('?settings=danger');
    const content = html.slice(html.indexOf('data-dialog-content'));
    expect(content).toContain('data-confirm="Delete Production?"');
  });

  it('once confirmed, deletes it and leaves for the project, as before', async () => {
    render('?settings=danger');
    await (drawn.confirms.get('Delete Production?')?.onConfirm as () => Promise<void>)();

    expect(requests.deleted).toEqual([
      [
        `/api/orgs/${ORG_ID}/projects/${PROJECT_ID}/environments/production`,
        { confirm: 'production' },
      ],
    ]);
    expect(navigation.pushed).toEqual([`/app/${ORG_ID}/${PROJECT_ID}`]);
  });

  it('leaves where to go to the page when it says, and moves nowhere itself', async () => {
    // The project's own address closes the settings first and reads the
    // project again (`leaveDeletedEnvironment`): a push of its own here would
    // leave the danger section in history for Back to reopen, over the next
    // default.
    let left = 0;
    render('?settings=danger', { onDeleted: () => void (left += 1) });
    await (drawn.confirms.get('Delete Production?')?.onConfirm as () => Promise<void>)();

    expect(requests.deleted).toHaveLength(1);
    expect(left).toBe(1);
    expect(navigation.pushed).toEqual([]);
    expect(changes).toEqual([]);
  });
});

describe('closing the dialog', () => {
  it('leaves Escape, the close button and a click outside to Radix, untouched', () => {
    render('?settings=general');
    expect(drawn.content?.onEscapeKeyDown).toBeUndefined();
    expect(drawn.content?.onPointerDownOutside).toBeUndefined();
    expect(drawn.content?.onInteractOutside).toBeUndefined();
    expect(drawn.content?.hideCloseButton).toBeUndefined();
  });

  it('goes back to the page it opened over when the Settings button opened it', () => {
    render('?settings=policy');
    const calls = addressBar(`${ENVIRONMENT}?settings=policy`, {
      xecretEnvironmentSettings: true,
    });
    (drawn.root?.onOpenChange as (open: boolean) => void)(false);
    expect(calls).toEqual([{ kind: 'back' }]);
  });

  it('opened by a link, takes the section off the address without adding an entry', () => {
    render('?settings=policy');
    const calls = addressBar(`${ENVIRONMENT}?settings=policy`);
    (drawn.root?.onOpenChange as (open: boolean) => void)(false);
    expect(calls).toEqual([{ kind: 'replace', url: ENVIRONMENT, state: {} }]);
  });

  it('is closed whenever the address has no section, Back included', () => {
    const html = render('');
    expect(drawn.root?.open).toBe(false);
    expect(trigger(html)).toContain('aria-expanded="false"');
  });
});

/**
 * The addresses the settings had as pages are in emails (the read-alert
 * digest links to `…/settings/policy`) and in the documentation, so each
 * redirects to the environment's page with that section open.
 */
/**
 * The production mark the environment page confirms writes by, after a change
 * in the settings: the page's own re-read can fail, and the dialog's read after
 * the change is newer than anything the page holds until its next read lands.
 */
describe('the production mark under the dialog', () => {
  const PAGE_READ = { project: 'as the page read it' };

  it('is the page’s own until the settings read the environment', () => {
    expect(productionMark(null, PAGE_READ, false)).toBe(false);
  });

  it('is the settings’ read when it came after the page’s, as after a failed re-read', () => {
    // "Mark as production", and the page's re-read failed: its read is the old one.
    expect(productionMark({ isProduction: true, after: PAGE_READ }, PAGE_READ, false)).toBe(true);
  });

  it('is the page’s again once the page has read since', () => {
    const newer = { project: 'read again' };
    expect(productionMark({ isProduction: true, after: PAGE_READ }, newer, false)).toBe(false);
    expect(productionMark({ isProduction: false, after: PAGE_READ }, newer, true)).toBe(true);
  });

  it('is kept environment by environment over several, each by its own read', () => {
    const listed = [
      { slug: 'development', isProduction: false },
      { slug: 'staging', isProduction: false },
      { slug: 'production', isProduction: true },
    ];
    // Staging marked as production in the dialog, the page's re-read failed.
    const seen = new Map([['staging', { isProduction: true, after: PAGE_READ }]]);
    expect(markedEnvironments(listed, seen, PAGE_READ).map((entry) => entry.isProduction)).toEqual([
      false,
      true,
      true,
    ]);
    // Once the page has read since, its own marks again, and the list as it was.
    expect(markedEnvironments(listed, seen, { project: 'read again' })).toBe(listed);
    // With nothing read in the dialog, the list as it was, for a page keyed on it.
    expect(markedEnvironments(listed, new Map(), PAGE_READ)).toBe(listed);
  });
});

describe('the notice when the page could not catch up', () => {
  it('says so, without standing in the way, and offers to try again', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsCatchUpNotice, { show: true, onRetry: () => {} }),
    );
    expect(html).toContain('This page has not caught up with the settings');
    expect(html).toContain('The change was saved');
    expect(html).toContain('>Try again<');
    // A notice, not a dialog: nothing is blocked behind it.
    expect(html).not.toContain('role="dialog"');
  });

  it('is nothing while the page is current', () => {
    expect(
      renderToStaticMarkup(
        createElement(SettingsCatchUpNotice, { show: false, onRetry: () => {} }),
      ),
    ).toBe('');
  });
});

describe('the old settings pages’ addresses', () => {
  /** Where a visit to the old address is sent, or what it draws instead. */
  async function visit(section?: string[], projectId = PROJECT_ID) {
    try {
      const drawnInstead = await settingsPage.default({
        params: Promise.resolve({ orgId: ORG_ID, projectId, envSlug: 'production', section }),
      } as never);
      return { drawn: drawnInstead };
    } catch (error) {
      // `NEXT_REDIRECT;replace;{url};307;`, or `NEXT_HTTP_ERROR_FALLBACK;404`.
      const parts = String((error as { digest?: string }).digest).split(';');
      return parts[0] === 'NEXT_REDIRECT'
        ? { redirect: parts[2], status: parts[3] }
        : { error: parts[0], status: parts[1] };
    }
  }

  it('sends …/settings to the page with General open', async () => {
    expect(await visit()).toEqual({
      redirect: `${ENVIRONMENT}?settings=general`,
      status: '307',
    });
  });

  it('sends each section’s address to the page with that section open', async () => {
    for (const section of ['encryption', 'inheritance', 'policy', 'danger']) {
      expect(await visit([section]), section).toEqual({
        redirect: `${ENVIRONMENT}?settings=${section}`,
        status: '307',
      });
    }
  });

  it('is still a 404 below settings for anything that was never a section', async () => {
    for (const section of [['nonsense'], ['policy', 'extra']]) {
      expect(await visit(section), section.join('/')).toEqual({
        error: 'NEXT_HTTP_ERROR_FALLBACK',
        status: '404',
      });
    }
  });

  it('leaves a project named by its slug to the layout, which sends it on to the id first', async () => {
    expect(await visit(['policy'], 'payments-api')).toEqual({ drawn: null });
  });
});

describe('the environment selector at the top of the dialog', () => {
  const ENVIRONMENTS = [
    { slug: 'development', name: 'Development', isProduction: false },
    { slug: 'staging', name: 'Staging', isProduction: false },
    { slug: 'production', name: 'Production', isProduction: true },
  ];
  const STAGING: EnvironmentDetail = {
    ...PRODUCTION,
    name: 'Staging',
    slug: 'staging',
    isProduction: false,
    sortOrder: 1,
  };

  it('is drawn at the top, above the title and the tabs, on the environment it opened on', () => {
    const html = render('?settings=general', { environments: ENVIRONMENTS });
    const selector = html.indexOf('data-settings-environment=""');
    expect(selector).toBeGreaterThan(-1);
    expect(selector).toBeLessThan(html.search(/<h2 /));
    expect(selector).toBeLessThan(html.indexOf('role="tablist"'));
    expect(drawn.select?.value).toBe('production');
    // Labelled, so a screen reader hears what it chooses.
    expect(html).toMatch(/<label[^>]*>Environment<\/label>/);
  });

  it('is not drawn where there is nothing to choose', () => {
    const html = render('?settings=general');
    expect(html).not.toContain('data-settings-environment');
    expect(drawn.select).toBeNull();
  });

  it('opens on the environment the address names, reading that one rather than the page’s', () => {
    resource.environment = STAGING;
    const html = render('?settings=policy&settingsEnv=staging', { environments: ENVIRONMENTS });
    expect(drawn.select?.value).toBe('staging');
    expect(html).toMatch(/<h2 [^>]*>Staging settings<\/h2>/);
    expect(new Set(resource.paths)).toEqual(
      new Set([`/api/orgs/${ORG_ID}/projects/${PROJECT_ID}/environments/staging`]),
    );
    // The page's own reader of its key is for its own environment only.
    expect(drawn.cards.get('encryption')).toBeUndefined();
    expect(openPanel(html)).toContain('data-card="policy"');
  });

  it('ignores an address naming an environment it does not offer', () => {
    render('?settings=general&settingsEnv=deleted', { environments: ENVIRONMENTS });
    expect(drawn.select?.value).toBe('production');
  });

  it('moves to another environment’s settings in the same entry, keeping the section', () => {
    render('?settings=policy', { environments: ENVIRONMENTS });
    const calls = addressBar(`${ENVIRONMENT}?settings=policy`, {
      xecretEnvironmentSettings: true,
    });
    (drawn.select?.onValueChange as (value: string) => void)('staging');
    expect(calls).toEqual([
      {
        kind: 'replace',
        url: `${ENVIRONMENT}?settings=policy&settingsEnv=staging`,
        state: { xecretEnvironmentSettings: true },
      },
    ]);
  });

  it('back to the page’s own environment, taking it off the address', () => {
    render('?settings=general&settingsEnv=staging', { environments: ENVIRONMENTS });
    const calls = addressBar(`${ENVIRONMENT}?settings=general&settingsEnv=staging`, {
      xecretEnvironmentSettings: true,
    });
    (drawn.select?.onValueChange as (value: string) => void)('production');
    expect(calls).toEqual([
      {
        kind: 'replace',
        url: `${ENVIRONMENT}?settings=general`,
        state: { xecretEnvironmentSettings: true },
      },
    ]);
  });

  it('tells the page which environment a change was made to', () => {
    resource.environment = STAGING;
    const told: [string, string][] = [];
    render('?settings=general&settingsEnv=staging', {
      environments: ENVIRONMENTS,
      onChanged: (change, slug) => void told.push([change, slug]),
    });
    (drawn.cards.get('general')?.onChanged as () => void)();
    expect(told).toEqual([['environment', 'staging']]);
  });
});

describe('opened from the Settings menu’s item, with no trigger of its own', () => {
  const ENVIRONMENTS = [
    { slug: 'development', name: 'Development', isProduction: false },
    { slug: 'staging', name: 'Staging', isProduction: false },
    { slug: 'production', name: 'Production', isProduction: true },
  ];

  /** The dialog as the environment page mounts it now: no button inside it. */
  function renderBare(
    search: string,
    extra: Partial<Omit<Parameters<typeof EnvironmentSettingsDialog>[0], 'children'>> = {},
  ): string {
    route.search = search;
    return renderToStaticMarkup(
      createElement(
        Toaster,
        null,
        createElement(EnvironmentSettingsDialog, {
          orgId: ORG_ID,
          projectId: PROJECT_ID,
          envSlug: 'production',
          environmentName: 'Production',
          keys: PAGE_KEYS,
          onChanged: (change) => void changes.push(change),
          onEnvironmentRead: () => {},
          ...extra,
        }),
      ),
    );
  }

  it('draws no button of its own, and stays closed until it is asked to open', () => {
    const html = renderBare('');
    // The content is drawn in place here whether open or not: what is pinned
    // is that nothing is made its trigger.
    expect(html).not.toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('aria-label="Settings for Production"');
    expect(drawn.root?.open).toBe(false);
  });

  it('opens from the address, as it always has', () => {
    const html = renderBare('?settings=general');
    expect(drawn.root?.open).toBe(true);
    expect(html).toMatch(/<h2 [^>]*>Production settings<\/h2>/);
  });

  it('opens from the address on the environment it names, over several', () => {
    resource.environment = { ...PRODUCTION, name: 'Staging', slug: 'staging' };
    const html = renderBare('?settings=general&settingsEnv=staging', {
      environments: ENVIRONMENTS,
    });
    expect(drawn.root?.open).toBe(true);
    expect(drawn.select?.value).toBe('staging');
    expect(html).toMatch(/<h2 [^>]*>Staging settings<\/h2>/);
  });

  it('never reopens on a request it was mounted with, which is an old one', () => {
    // A request opens it when it arrives (see `screen-wiring.test.ts`); one
    // already there when the dialog mounts was answered by an earlier one.
    renderBare('', { openRequest: { id: 1, environment: null } });
    expect(drawn.root?.open).toBe(false);
  });

  it('writes the address the item opened, in an entry of its own', () => {
    const calls = addressBar(ENVIRONMENT);
    openSettings();
    openSettings('staging');
    expect(calls).toEqual([
      {
        kind: 'push',
        url: `${ENVIRONMENT}?settings=general`,
        state: { xecretEnvironmentSettings: true },
      },
      {
        kind: 'push',
        url: `${ENVIRONMENT}?settings=general&settingsEnv=staging`,
        state: { xecretEnvironmentSettings: true },
      },
    ]);
  });

  it('puts focus back on the menu’s button when it closes', () => {
    const focused: string[] = [];
    const menuButton = { current: { focus: () => void focused.push('menu') } as HTMLElement };
    renderBare('?settings=general', { returnFocusTo: menuButton });
    let prevented = false;
    (drawn.content?.onCloseAutoFocus as (event: { preventDefault: () => void }) => void)({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(focused).toEqual(['menu']);
  });

  it('leaves focus to Radix where it has a trigger of its own', () => {
    const focused: string[] = [];
    const elsewhere = { current: { focus: () => void focused.push('elsewhere') } as HTMLElement };
    render('?settings=general', { returnFocusTo: elsewhere });
    let prevented = false;
    (drawn.content?.onCloseAutoFocus as (event: { preventDefault: () => void }) => void)({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(false);
    expect(focused).toEqual([]);
  });
});
