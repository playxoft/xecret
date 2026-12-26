import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SecretIo } from '@/components/envkeys';
import type { Environment } from '@/components/projects/types';
import type { Draft } from './staged-changes';
import type { SecretSummary } from './types';
import type { EnvironmentColumn, EnvironmentColumns } from './use-environment-columns';

/**
 * The stacked view: several environments in the single table's own layout, a
 * row per key and inside its value cell a line per environment, as the old
 * Compare view stacked them. Its rules, and its table rendered to static
 * markup, the first paint, which is the one that has to be right.
 *
 * What is pinned: it is the single table (the same three columns, the same
 * toolbar, no list of environments and counts above it); every line carries
 * its own environment's controls (the floating bar on hover, the note, the
 * type, the history, delete, copy); a key missing from an environment is
 * marked and offers to be created there; and each environment's locks (no
 * access, no key, a role that may not write, the plan's ceiling, a listing
 * read only as far as its first page) are said on its lines.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/app/acme/api/development',
  useSearchParams: () => new URLSearchParams(),
}));

const {
  bulkDeletePhrase,
  bulkDeletePlan,
  copyTargets,
  createBlock,
  distinctKeyCount,
  inheritanceFor,
  inlineRenameProblem,
  isServerModeColumn,
  latestUpdate,
  lineCreatable,
  lockLabel,
  lockReason,
  missingHint,
  missingLabel,
  namesNoLongerHeld,
  presence,
  rowActTargets,
  secretPermissions,
  SERVER_MODE_LABEL,
  serverModeReason,
  serverReadableNotice,
  sortStackedRows,
  stackedRows,
  UNREAD_RENAME_BLOCK,
  unreadHolders,
  withoutRenames,
} = await import('./environment-stack-model');
const { StackedSecretTable } = await import('./stacked-secret-table');
const { SecretTable } = await import('./secret-table');
const { DraftRow } = await import('./draft-row');
const { StackedRow } = await import('./stacked-row');
const { ValueField } = await import('./value-field');
const { EMPTY_VALUE_REFUSAL } = await import('./across-environments');
const { acknowledgeServerWrite, forgetServerWriteAcknowledgements, needsServerDisclosure } =
  await import('./server-write-disclosure');
const { Toaster, TooltipProvider } = await import('@/components/ui');
const { entitlementsFor, planView, withPlan } = await import('@/components/plans/plan-test-view');
const { limitBlock } = await import('@/components/plans/plan-gate');

function secret(name: string, over: Partial<SecretSummary> = {}): SecretSummary {
  return {
    id: `id-${name}`,
    name,
    note: null,
    valueType: 'string',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'user-1',
    createdByServiceTokenId: null,
    ...over,
  };
}

const e2ee = { mode: 'e2ee' } as unknown as SecretIo;
const serverIo = { mode: 'server' } as unknown as SecretIo;

function column(
  slug: string,
  name: string,
  over: Partial<EnvironmentColumn> = {},
): EnvironmentColumn {
  return {
    slug,
    name,
    isProduction: false,
    parent: null,
    encryptionMode: 'e2ee',
    status: 'ready',
    io: e2ee,
    lock: null,
    byName: new Map(),
    truncated: false,
    values: null,
    overrides: null,
    ...over,
  };
}

function byName(...secrets: SecretSummary[]): ReadonlyMap<string, SecretSummary> {
  return new Map(secrets.map((entry) => [entry.name, entry]));
}

const ALL = { create: true, update: true, delete: true };

/**
 * The toolbar's controls, by accessible name, in order: everything from the
 * filter up to the count line under it.
 */
function toolbarControls(html: string): string[] {
  const start = html.lastIndexOf('<div', html.indexOf('aria-label="Filter secrets by name"'));
  const bar = html.slice(start, html.indexOf('role="status"', start));
  return [...bar.matchAll(/<(input|button)([^>]*)>([\s\S]*?)(?=<input|<button|$)/g)].map(
    (match) => {
      const label = /aria-label="([^"]*)"/.exec(match[2] ?? '')?.[1];
      if (label !== undefined) return label;
      const text = (match[3] ?? '').split('</button>')[0] ?? '';
      return text
        .replace(/<kbd[\s\S]*?<\/kbd>/g, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    },
  );
}

/* ── The rules ─────────────────────────────────────────────────────────── */

describe('the rows', () => {
  const development = column('development', 'Development', {
    byName: byName(secret('B_KEY'), secret('A_KEY', { updatedAt: '2026-03-01T00:00:00.000Z' })),
  });
  const staging = column('staging', 'Staging', {
    byName: byName(secret('C_KEY', { updatedAt: '2026-02-01T00:00:00.000Z' }), secret('A_KEY')),
  });

  it('are every key any environment holds, once, A to Z', () => {
    expect(stackedRows([development, staging], '')).toEqual(['A_KEY', 'B_KEY', 'C_KEY']);
    expect(distinctKeyCount([development, staging])).toBe(3);
  });

  it('filter on the name only, and keep a row holding unsaved work', () => {
    expect(stackedRows([development, staging], 'c_k')).toEqual(['C_KEY']);
    expect(stackedRows([development, staging], 'c_k', new Set(['B_KEY']))).toEqual([
      'B_KEY',
      'C_KEY',
    ]);
  });

  it('sort as the single table sorts: by name, or by the latest change in any environment', () => {
    const rows = stackedRows([development, staging], '');
    expect(sortStackedRows(rows, [development, staging], 'name', 'desc')).toEqual([
      'C_KEY',
      'B_KEY',
      'A_KEY',
    ]);
    expect(latestUpdate([development, staging], 'A_KEY')).toBe('2026-03-01T00:00:00.000Z');
    expect(sortStackedRows(rows, [development, staging], 'updatedAt', 'desc')).toEqual([
      'A_KEY',
      'C_KEY',
      'B_KEY',
    ]);
  });
});

describe('the "Missing" mark beside a key', () => {
  it('names where the key is held, and marks it only where an environment read to the end lacks it', () => {
    const development = column('development', 'Development', { byName: byName(secret('K')) });
    const staging = column('staging', 'Staging');
    const big = column('big', 'Big', { truncated: true, byName: byName(secret('OTHER')) });
    const loading = column('production', 'Production', { status: 'loading' });
    expect(presence([development, staging, big, loading], 'K')).toEqual({
      holders: ['Development'],
      missing: ['Staging'],
    });
    // A listing past its first page, or not read yet, cannot say the key is absent.
    expect(presence([development, big, loading], 'K').missing).toEqual([]);
    expect(missingHint(['Development', 'Production'])).toBe(
      'Stored in Development, Production. Not in every environment shown.',
    );
  });
});

describe('what a line without the key says', () => {
  const environments = [
    { slug: 'base', parent: null },
    { slug: 'development', parent: 'base' },
    { slug: 'preview', parent: 'development' },
    { slug: 'production', parent: null },
  ];
  const names: Record<string, string> = {
    base: 'Base',
    development: 'Development',
    preview: 'Preview',
    production: 'Production',
  };
  const nameOf = (slug: string) => names[slug] ?? slug;

  it('is "not set" when nothing it inherits from holds the key, in the old Compare’s words', () => {
    const columns = new Map([['production', column('production', 'Production')]]);
    const inheritance = inheritanceFor('KEY', 'production', environments, columns);
    expect(inheritance).toBeNull();
    expect(missingLabel(columns.get('production')!, inheritance, nameOf)).toBe(
      'Not set in Production',
    );
  });

  it('is "inherited" when its parent on screen holds the key', () => {
    const columns = new Map([
      ['development', column('development', 'Development', { byName: byName(secret('KEY')) })],
      ['preview', column('preview', 'Preview')],
    ]);
    const inheritance = inheritanceFor('KEY', 'preview', environments, columns);
    expect(inheritance).toEqual({ kind: 'inherited', from: 'development' });
    expect(missingLabel(columns.get('preview')!, inheritance, nameOf)).toBe(
      'Inherited from Development',
    );
  });

  it('is "inherited, through" when a nearer ancestor is not on screen', () => {
    const columns = new Map([
      ['base', column('base', 'Base', { byName: byName(secret('KEY')) })],
      ['preview', column('preview', 'Preview')],
    ]);
    const inheritance = inheritanceFor('KEY', 'preview', environments, columns);
    expect(missingLabel(columns.get('preview')!, inheritance, nameOf)).toBe(
      'Inherited, through Development',
    );
  });

  it('is a possibility, never "not set", when an ancestor that might hold it is not on screen', () => {
    const columns = new Map([['preview', column('preview', 'Preview')]]);
    const inheritance = inheritanceFor('KEY', 'preview', environments, columns);
    expect(missingLabel(columns.get('preview')!, inheritance, nameOf)).toBe(
      'Not set here. May come from Development',
    );
  });

  it('admits its horizon past the first page', () => {
    const truncated = column('staging', 'Staging', {
      truncated: true,
      byName: byName(secret('A')),
    });
    expect(missingLabel(truncated, null, nameOf)).toBe('Not in the first 1 keys of Staging');
  });
});

describe('a locked environment', () => {
  it('says why, differently for each reason, naming the environment', () => {
    const reasons = (['locked', 'pending', 'unkeyed', 'downgraded', 'error'] as const).map((lock) =>
      lockReason(lock, 'Production'),
    );
    expect(new Set(reasons).size).toBe(reasons.length);
    for (const reason of reasons) expect(reason).toContain('Production');
    expect(lockLabel('pending')).toBe('Waiting for key');
    expect(lockLabel('downgraded')).toBe('Encryption changed');
  });
});

describe('what the viewer may do', () => {
  it('follows the role’s capabilities, and offers everything before the session lands', () => {
    expect(secretPermissions(['secret.read'])).toEqual({
      create: false,
      update: false,
      delete: false,
    });
    expect(secretPermissions(null)).toEqual(ALL);
  });
});

describe('where a key can be created', () => {
  const atCeiling = limitBlock(entitlementsFor('free'), 'secretsPerEnvironment', 250, 1);

  it('is a readable environment whose key is open, for a role that may, under the plan’s ceiling', () => {
    expect(createBlock(column('staging', 'Staging'), ALL, null)).toBeNull();
    expect(lineCreatable(column('staging', 'Staging'), ALL, null)).toBe(true);
  });

  it('is nowhere this person may not read, or whose key is not open here, with the reason', () => {
    const denied = column('production', 'Production', { status: 'denied', io: null });
    expect(createBlock(denied, ALL, null)).toBe('You do not have access to Production.');
    const locked = column('production', 'Production', { io: null, lock: 'pending' });
    expect(createBlock(locked, ALL, null)).toBe(lockReason('pending', 'Production'));
    expect(lineCreatable(locked, ALL, null)).toBe(false);
  });

  it('is nowhere for a role without create, or at the plan’s ceiling, in the plan’s words', () => {
    expect(createBlock(column('staging', 'Staging'), { ...ALL, create: false }, null)).toBe(
      'Your role cannot add secrets.',
    );
    expect(createBlock(column('staging', 'Staging'), ALL, atCeiling)).toBe(atCeiling!.reason);
  });

  it('is not offered on a line past the first page', () => {
    expect(lineCreatable(column('staging', 'Staging', { truncated: true }), ALL, null)).toBe(false);
  });
});

describe('a bulk delete across environments', () => {
  const development = column('development', 'Development', {
    byName: byName(secret('A'), secret('B')),
  });
  const staging = column('staging', 'Staging', { byName: byName(secret('B')) });
  const big = column('big', 'Big', { truncated: true, byName: byName(secret('A')) });
  const production = column('production', 'Production', {
    isProduction: true,
    byName: byName(secret('A')),
  });
  const columns = [development, staging, big, production];

  it('reaches each chosen environment with the selected keys it holds, and no other', () => {
    const plan = bulkDeletePlan(columns, ['A', 'B'], new Set(['development', 'staging', 'big']));
    expect(plan.targets.map(({ column: target, names }) => [target.slug, names])).toEqual([
      ['development', ['A', 'B']],
      ['staging', ['B']],
      ['big', ['A']],
    ]);
    // Production was not chosen in the bar, so it is not reached.
    expect(plan.targets.some(({ column: target }) => target.slug === 'production')).toBe(false);
  });

  it('names the chosen environments read only as far as their first page', () => {
    const plan = bulkDeletePlan(columns, ['A', 'B'], new Set(['big']));
    expect(plan.uncertain.map((entry) => entry.slug)).toEqual(['big']);
  });

  it('asks for production’s slug typed where it reaches production, and nothing otherwise', () => {
    expect(bulkDeletePhrase([development, production])).toBe('production');
    expect(bulkDeletePhrase([development, staging])).toBeNull();
  });

  it('names the chosen environments it could not read, whatever their kept listing says', () => {
    // Production's last read failed, and the listing kept from before still
    // holds A: it is not reached, and it is said, never silently skipped.
    const failed = column('production', 'Production', {
      isProduction: true,
      status: 'failed',
      byName: byName(secret('A')),
    });
    const loading = column('qa', 'QA', { status: 'loading', io: null });
    const denied = column('preview', 'Preview', { status: 'denied', io: null });
    const plan = bulkDeletePlan(
      [development, failed, loading, denied],
      ['A'],
      new Set(['development', 'production', 'qa']),
    );
    expect(plan.targets.map(({ column: target }) => target.slug)).toEqual(['development']);
    expect(plan.unread.map((entry) => entry.slug)).toEqual(['production', 'qa']);
    // Preview was left out in the bar, so it is neither reached nor named.
    expect(plan.unread.some((entry) => entry.slug === 'preview')).toBe(false);
  });
});

describe('a server-encrypted environment', () => {
  const legacy = column('legacy', 'Legacy', { io: serverIo, encryptionMode: 'server' });

  it('is known by its key state, and by the listing until that is read', () => {
    expect(isServerModeColumn(legacy)).toBe(true);
    expect(isServerModeColumn(column('development', 'Development'))).toBe(false);
    expect(
      isServerModeColumn(column('legacy', 'Legacy', { io: null, encryptionMode: 'server' })),
    ).toBe(true);
    expect(serverModeReason('Legacy')).toMatch(/xecret's servers can unwrap: we could read them/);
  });

  it('is never offered as a copy target for a value from an end-to-end encrypted environment', () => {
    const development = column('development', 'Development', {
      byName: byName(secret('API_KEY')),
    });
    const staging = column('staging', 'Staging');
    const targets = copyTargets(
      development,
      'API_KEY',
      [development, staging, legacy],
      ALL,
      () => null,
    );
    expect(targets.map((target) => target.slug)).toEqual(['staging']);
  });

  it('may take a copy from another server-encrypted environment, which was already readable', () => {
    const older = column('older', 'Older', { io: serverIo, encryptionMode: 'server' });
    expect(
      copyTargets(older, 'API_KEY', [older, legacy], ALL, () => null).map((t) => t.slug),
    ).toEqual(['legacy']);
  });

  it('says so before a write of a value or a note, naming every such environment', () => {
    expect(serverReadableNotice(['Legacy'])).toBe(
      "Legacy uses server-side encryption, so the value is sent to xecret's servers as it is and stored under a key they can unwrap: we could read it.",
    );
    expect(serverReadableNotice(['Legacy'], 'note')).toContain('so the note is sent');
    expect(serverReadableNotice(['Legacy', 'Older'])).toMatch(/^Legacy and Older use server-side/);
  });

  it('asks once per environment per page, and only for a server-encrypted one', () => {
    forgetServerWriteAcknowledgements();
    expect(needsServerDisclosure(false, 'acme/api/development')).toBe(false);
    expect(needsServerDisclosure(true, 'acme/api/legacy')).toBe(true);
    acknowledgeServerWrite('acme/api/legacy');
    expect(needsServerDisclosure(true, 'acme/api/legacy')).toBe(false);
    expect(needsServerDisclosure(true, 'acme/api/older')).toBe(true);
    forgetServerWriteAcknowledgements();
  });
});

describe('a row-wide act past the first page', () => {
  it('reaches the holders, and names the environments it cannot vouch for', () => {
    const development = column('development', 'Development', { byName: byName(secret('OLD')) });
    const big = column('big', 'Big', { truncated: true, byName: byName(secret('A')) });
    const denied = column('production', 'Production', {
      status: 'denied',
      io: null,
      truncated: true,
    });
    const { holders, uncertain } = rowActTargets([development, big, denied], 'OLD');
    expect(holders.map((entry) => entry.slug)).toEqual(['development']);
    expect(uncertain.map((entry) => entry.slug)).toEqual(['big']);
  });

  it('names the environments it could not read, and knows which of them held the key', () => {
    const development = column('development', 'Development', { byName: byName(secret('OLD')) });
    const failed = column('production', 'Production', {
      status: 'failed',
      byName: byName(secret('OLD')),
    });
    const denied = column('qa', 'QA', { status: 'denied', io: null });
    const { holders, unread } = rowActTargets([development, failed, denied], 'OLD');
    expect(holders.map((entry) => entry.slug)).toEqual(['development']);
    expect(unread.map((entry) => entry.slug)).toEqual(['production', 'qa']);
    // Production certainly held it: a rename would leave it there under the
    // old name, so it stops the rename, said beside its name in the field.
    const stale = unreadHolders(unread, 'OLD');
    expect(stale.map((entry) => entry.slug)).toEqual(['production']);
    expect(
      inlineRenameProblem({ name: null, bySlug: { production: UNREAD_RENAME_BLOCK } }, [
        ...holders,
        ...stale,
      ]),
    ).toBe(`Production: ${UNREAD_RENAME_BLOCK}`);
  });
});

describe('a typed name for a key a delete took off the page', () => {
  const development = column('development', 'Development', {
    byName: byName(secret('A'), secret('B')),
  });
  const staging = column('staging', 'Staging', { byName: byName(secret('A')) });

  it('is a key no environment shown holds once the delete is taken out of each listing', () => {
    expect(
      namesNoLongerHeld(
        [development, staging],
        ['A', 'B'],
        [
          { slug: 'development', names: ['A', 'B'] },
          { slug: 'staging', names: ['A'] },
        ],
      ),
    ).toEqual(['A', 'B']);
    // Deleted from Development alone, A is still Staging's.
    expect(
      namesNoLongerHeld(
        [development, staging],
        ['A', 'B'],
        [{ slug: 'development', names: ['A', 'B'] }],
      ),
    ).toEqual(['B']);
  });

  it('counts a listing kept from a read that failed as still holding it', () => {
    const failed = column('production', 'Production', {
      status: 'failed',
      byName: byName(secret('A')),
    });
    expect(
      namesNoLongerHeld([staging, failed], ['A'], [{ slug: 'staging', names: ['A'] }]),
    ).toEqual([]);
  });

  it('drops the typed names of those keys, and leaves the rest', () => {
    const renames = new Map([
      ['A', 'A2'],
      ['C', 'C2'],
    ]);
    expect([...withoutRenames(renames, ['A', 'B'])]).toEqual([['C', 'C2']]);
    // Nothing typed for them: the same map, so nothing re-renders.
    expect(withoutRenames(renames, ['B'])).toBe(renames);
  });
});

/* ── The table ─────────────────────────────────────────────────────────── */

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
  } as Environment;
}

function stacked(columns: readonly EnvironmentColumn[]): EnvironmentColumns {
  return {
    columns,
    reload: () => {},
    reloadFresh: () => {},
    loadValues: () => {},
    forgetValues: () => {},
    loadingValues: false,
  };
}

/** Development and Production hold PORT and API_KEY; Staging holds only API_KEY. */
function fixture(): EnvironmentColumn[] {
  return [
    column('development', 'Development', {
      byName: byName(
        secret('API_KEY', { version: 3, note: 'The payments key' }),
        secret('PORT', { valueType: 'int' }),
      ),
    }),
    column('staging', 'Staging', { byName: byName(secret('API_KEY')) }),
    column('production', 'Production', {
      isProduction: true,
      byName: byName(secret('API_KEY', { version: 2 }), secret('PORT')),
    }),
  ];
}

function render(
  columns: readonly EnvironmentColumn[] = fixture(),
  over: { permissions?: typeof ALL; wrap?: (element: ReactElement) => ReactElement } = {},
): string {
  const table = createElement(StackedSecretTable, {
    orgId: 'acme',
    projectId: 'api',
    allEnvironments: columns.map((entry) =>
      environment(entry.slug, entry.name, { isProduction: entry.isProduction }),
    ),
    permissions: over.permissions ?? ALL,
    data: stacked(columns),
    writes: {},
    onWrote: () => {},
  });
  const element = createElement(
    TooltipProvider,
    null,
    createElement(Toaster, null, over.wrap === undefined ? table : over.wrap(table)),
  );
  return renderToStaticMarkup(element);
}

/** A row's markup, by its key: from its checkbox to the next row's. */
function row(html: string, name: string): string {
  const start = html.indexOf(`aria-label="Select ${name}"`);
  expect(start, `a row for ${name}`).toBeGreaterThan(-1);
  const from = html.lastIndexOf('<tr', start);
  return html.slice(from, html.indexOf('</tr>', start) + '</tr>'.length);
}

describe('the stacked table', () => {
  it('is the single table: its toolbar, its count, and its three columns', () => {
    const html = render();
    // The toolbar is exactly the filter, Reveal all, Reveal on hover and Add
    // secret: import, export and the rest are in the page's Settings menu.
    expect(toolbarControls(html)).toEqual([
      'Filter secrets by name',
      'Reveal all',
      'Reveal on hover',
      'Add secret',
    ]);
    expect(html).not.toMatch(/>Import</);
    expect(html).not.toMatch(/>Export</);
    expect(html).toMatch(/<p[^>]*role="status"[^>]*>2 secrets<\/p>/);
    const head = html.slice(html.indexOf('<thead'), html.indexOf('</thead>'));
    expect(head.match(/<th\s/g)).toHaveLength(3);
    expect(head).toContain('aria-label="Select all secrets shown"');
    expect(head).toContain('Key');
    expect(head).toContain('Value');
    expect(head).toContain('Recently updated');
    // No column per environment, and no column of actions at the end.
    expect(head).not.toContain('Development');
    expect(head).not.toContain('Environment');
  });

  it('draws no list of environments and their counts above the rows', () => {
    const html = render();
    const above = html.slice(0, html.indexOf('<table'));
    expect(above).not.toContain('aria-label="Environments shown"');
    for (const name of ['Development', 'Staging', 'Production']) {
      expect(above).not.toMatch(new RegExp(`${name}[^<]*</[^>]+>[^<]*\\d+ secrets?`));
    }
    expect(above).not.toMatch(/\d+ secrets?<\/span>/);
  });

  it('stacks a line per environment under each key, in the project’s order', () => {
    const apiKey = row(render(), 'API_KEY');
    // Three cells, as a single environment's row has: checkbox, key, value.
    expect(apiKey.match(/<td/g)).toHaveLength(3);
    const development = apiKey.indexOf('title="Development"');
    const staging = apiKey.indexOf('title="Staging"');
    const production = apiKey.indexOf('title="Production, production"');
    expect(development).toBeGreaterThan(-1);
    expect(development).toBeLessThan(staging);
    expect(staging).toBeLessThan(production);
  });

  it('gives each line the old table’s floating bar of actions, on hover and focus', () => {
    const apiKey = row(render(), 'API_KEY');
    for (const name of ['Development', 'Staging', 'Production']) {
      expect(apiKey).toContain(`aria-label="Reveal the value of API_KEY in ${name}"`);
      expect(apiKey).toContain(
        `aria-label="Copy the value of API_KEY in ${name} to the clipboard"`,
      );
      expect(apiKey).toContain(`aria-label="Edit the value of API_KEY in ${name}"`);
      expect(apiKey).toContain(`aria-label="Delete API_KEY in ${name}"`);
    }
    // In the floating bar, which comes up on the line's own hover or focus.
    const reveal = apiKey.indexOf('aria-label="Reveal the value of API_KEY in Staging"');
    const bar = apiKey.lastIndexOf('absolute bottom-full', reveal);
    expect(bar).toBeGreaterThan(-1);
    expect(apiKey.slice(bar, reveal)).toContain('group-hover/field:opacity-100');
    expect(apiKey.slice(bar, reveal)).toContain('group-focus-within/field:opacity-100');
  });

  it('gives each line its own note button, beside its own environment, not the key’s', () => {
    const apiKey = row(render(), 'API_KEY');
    for (const name of ['Development', 'Staging', 'Production']) {
      expect(apiKey).toContain(`aria-label="Details and note for API_KEY in ${name}"`);
    }
    // The single table's note mark on the key is not here: the key has none of its own.
    expect(apiKey).not.toContain('aria-label="Show the note on API_KEY"');
    expect(apiKey).not.toContain('aria-label="Add a note to API_KEY"');
  });

  it('gives each line its own version history', () => {
    const apiKey = row(render(), 'API_KEY');
    expect(apiKey).toContain('aria-label="v3: version history of API_KEY in Development"');
    expect(apiKey).toContain('aria-label="v1: version history of API_KEY in Staging"');
    expect(apiKey).toContain('aria-label="v2: version history of API_KEY in Production"');
  });

  it('shows and offers to change the type on each line, which can differ by environment', () => {
    const port = row(render(), 'PORT');
    expect(port).toContain('aria-label="Value type for PORT in Development: Integer"');
    expect(port).toContain('aria-label="Value type for PORT in Production: String"');
  });

  it('offers to copy a value to the other environments on screen', () => {
    const apiKey = row(render(), 'API_KEY');
    expect(apiKey).toContain(
      'aria-label="Copy the value of API_KEY from Development to another environment"',
    );
  });

  it('marks a key one environment lacks, and offers to create it there, of the type it holds elsewhere', () => {
    const port = row(render(), 'PORT');
    expect(port).toContain('>Missing<');
    expect(port).toContain('Stored in Development, Production. Not in every environment shown.');
    expect(port).toMatch(/<button[^>]*type="button"[^>]*>[\s\S]*?Not set in Staging/);
    expect(port).toContain('aria-label="Value type for PORT in Staging: Integer"');
    expect(row(render(), 'API_KEY')).not.toContain('>Missing<');
  });

  it('ticks keys, with the row’s own actions in every environment behind its menu', () => {
    const html = render();
    expect(html).toContain('aria-label="Select API_KEY"');
    expect(html).toContain('aria-label="Select PORT"');
    expect(row(html, 'API_KEY')).toContain(
      'aria-label="Actions for API_KEY in every environment shown"',
    );
  });

  it('says production in words on its lines', () => {
    const apiKey = row(render(), 'API_KEY');
    expect(apiKey).toContain('<span class="sr-only">, production</span>');
    expect(apiKey).toContain('text-production-text');
  });

  it('has no save bar until there is a new key to save', () => {
    expect(render()).not.toContain('unsaved change');
  });
});

describe('each environment’s locks, on its lines', () => {
  it('says "No access" where this person may not read the environment', () => {
    const columns = fixture();
    columns[2] = column('production', 'Production', {
      isProduction: true,
      status: 'denied',
      io: null,
    });
    const apiKey = row(render(columns), 'API_KEY');
    expect(apiKey).toContain('No access');
    expect(apiKey).not.toContain('Reveal the value of API_KEY in Production');
  });

  it('is locked, with the reason, where this browser does not hold the key', () => {
    const columns = fixture();
    columns[1] = column('staging', 'Staging', {
      io: null,
      lock: 'pending',
      byName: byName(secret('API_KEY')),
    });
    const apiKey = row(render(columns), 'API_KEY');
    expect(apiKey).toContain('Set, locked');
    expect(apiKey).toContain('Waiting for key');
    expect(apiKey).toContain(lockReason('pending', 'Staging').replace(/'/g, '&#x27;'));
    expect(apiKey).not.toContain('Reveal the value of API_KEY in Staging');
  });

  it('marks an environment on server-side encryption on each of its lines', () => {
    const columns = fixture();
    columns[1] = column('staging', 'Staging', {
      io: serverIo,
      encryptionMode: 'server',
      byName: byName(secret('API_KEY')),
    });
    const apiKey = row(render(columns), 'API_KEY');
    expect(apiKey.match(/data-server-mode=""/g)).toHaveLength(1);
    expect(apiKey).toContain(SERVER_MODE_LABEL);
  });

  it('is read-only for a role that may not write: reveal and copy, nothing else', () => {
    const html = render(fixture(), {
      permissions: { create: false, update: false, delete: false },
    });
    const apiKey = row(html, 'API_KEY');
    expect(apiKey).toContain('aria-label="Reveal the value of API_KEY in Staging"');
    expect(apiKey).not.toContain('aria-label="Delete API_KEY in Staging"');
    expect(apiKey).not.toContain('Actions for API_KEY');
    expect(apiKey).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Value type for API_KEY in Staging: String"|<button[^>]*aria-label="Value type for API_KEY in Staging: String"[^>]*disabled=""/,
    );
    expect(html).not.toContain('Add secret');
  });

  it('offers no create in an environment at the plan’s ceiling', () => {
    const columns = fixture();
    const full = Array.from({ length: 250 }, (_, index) => secret(`KEY_${index}`));
    columns[1] = column('staging', 'Staging', { byName: byName(secret('API_KEY'), ...full) });
    const html = render(columns, {
      wrap: (element) => withPlan(planView({ entitlements: entitlementsFor('free') }), element),
    });
    const port = row(html, 'PORT');
    expect(port).toContain('Not set in Staging');
    expect(port).not.toMatch(/<button[^>]*type="button"[^>]*>[\s\S]{0,400}?Not set in Staging/);
  });

  it('admits a listing read only as far as its first page, on the line and above the table', () => {
    const columns = fixture();
    columns[1] = column('staging', 'Staging', {
      truncated: true,
      byName: byName(secret('API_KEY')),
    });
    const html = render(columns);
    expect(row(html, 'PORT')).toContain('Not in the first 1 keys of Staging');
    expect(row(html, 'PORT')).not.toContain('>Missing<');
    expect(html).toContain('Only the first 200 keys of some environments are listed');
  });
});

describe('the stacked table and the plan', () => {
  /** Whether the button labelled `label` is drawn locked by the plan. */
  function locked(html: string, label: string): boolean {
    return new RegExp(
      `<button[^>]*aria-disabled="true"[^>]*data-plan-locked=""[^>]*>(?:(?!</button>)[\\s\\S])*${label}`,
    ).test(html);
  }
  const full = (slug: string, name: string) =>
    column(slug, name, {
      byName: byName(...Array.from({ length: 250 }, (_, index) => secret(`KEY_${index}`))),
    });
  const free = (element: ReactElement) =>
    withPlan(planView({ entitlements: entitlementsFor('free') }), element);

  it('locks Add secret once every environment shown holds as many as the plan allows', () => {
    const html = render([full('development', 'Development'), full('staging', 'Staging')], {
      wrap: free,
    });
    expect(locked(html, 'Add secret')).toBe(true);
    expect(html).toContain('Your Free plan allows 250 secrets per environment.');
  });

  it('leaves it a plain button while any environment shown has room', () => {
    const html = render([full('development', 'Development'), column('staging', 'Staging')], {
      wrap: free,
    });
    expect(html).toContain('Add secret');
    expect(locked(html, 'Add secret')).toBe(false);
  });
});

/*
 * The same look in both views: the stacked table is the single table with the
 * environments stacked, so what the two draw for the same key has to match,
 * class for class, wherever the two are the same thing.
 */
describe('the stacked table looks like the single table', () => {
  const API_KEY = secret('API_KEY');

  function single(): string {
    return renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          Toaster,
          null,
          createElement(SecretTable, {
            orgId: 'acme',
            projectId: 'api',
            envSlug: 'development',
            isProduction: false,
            io: null,
            environments: [],
            externalWrites: 0,
            secrets: [API_KEY],
            onLoadMore: null,
            loadingMore: false,
            loadMoreError: null,
            onChanged: () => {},
          }),
        ),
      ),
    );
  }

  const stackedHtml = () =>
    render([
      column('development', 'Development', { byName: byName(API_KEY) }),
      column('staging', 'Staging', { byName: byName(API_KEY) }),
    ]);

  /** Every class attribute of the opening tags matching `tag` in `html`, in order. */
  function classes(html: string, tag: RegExp): string[] {
    return [...html.matchAll(tag)].map((match) => /class="([^"]*)"/.exec(match[0])?.[1] ?? '');
  }

  it('with the same columns, at the same widths', () => {
    const head = (html: string) => html.slice(html.indexOf('<thead'), html.indexOf('</thead>'));
    expect(classes(head(stackedHtml()), /<th\s[^>]*>/g)).toEqual(
      classes(head(single()), /<th\s[^>]*>/g),
    );
    expect(stackedHtml()).toContain('<table class="w-full caption-bottom text-sm table-fixed">');
    expect(single()).toContain('<table class="w-full caption-bottom text-sm table-fixed">');
  });

  it('with the same cells, paddings and row height for a key', () => {
    expect(classes(row(stackedHtml(), 'API_KEY'), /<td\s[^>]*>/g)).toEqual(
      classes(row(single(), 'API_KEY'), /<td\s[^>]*>/g),
    );
    const rowClass = (html: string) => /<tr class="([^"]*)"/.exec(row(html, 'API_KEY'))?.[1] ?? '';
    expect(rowClass(stackedHtml()).split(' ')).toEqual(
      expect.arrayContaining(rowClass(single()).split(' ')),
    );
  });

  it('with the key a name field in the same font, where the single table’s is', () => {
    const name = (html: string) =>
      /<input[^>]*aria-label="Name of API_KEY"[^>]*>/.exec(row(html, 'API_KEY'))?.[0] ?? '';
    const singleClasses = /class="([^"]*)"/.exec(name(single()))?.[1]?.split(' ') ?? [];
    const stackedClasses = /class="([^"]*)"/.exec(name(stackedHtml()))?.[1]?.split(' ') ?? [];
    for (const token of ['px-2', 'font-mono', 'text-sm', 'font-medium', 'border', 'rounded-md']) {
      expect(singleClasses, `single: ${token}`).toContain(token);
      expect(stackedClasses, `stacked: ${token}`).toContain(token);
    }
    // Every class the single table's field has, the stacked one has too, but
    // two: the room the single field keeps for the note's book on its trailing
    // edge, which the stacked key has no use for (each line has its own note),
    // and the greyed-out look of a disabled field, which a key this person may
    // not rename would wear for no reason: it reads as text instead.
    const shared = singleClasses.filter(
      (token) => !/^pr-\d+$/.test(token) && !token.startsWith('disabled:'),
    );
    expect(stackedClasses).toEqual(expect.arrayContaining(shared));
    expect(stackedClasses).toEqual(
      expect.arrayContaining(['disabled:text-fg', 'disabled:cursor-default']),
    );
    expect(name(stackedHtml())).toContain('value="API_KEY"');
  });

  it('with the key column the same resizable width, and its handle, in both', () => {
    for (const html of [single(), stackedHtml()]) {
      const head = html.slice(html.indexOf('<thead'), html.indexOf('</thead>'));
      expect(head).toMatch(/<th[^>]*style="width:256px"[^>]*>[\s\S]*?Key/);
      const handle = /<div[^>]*role="separator"[^>]*>/.exec(head)?.[0] ?? '';
      expect(handle).toContain('aria-label="Resize the key column"');
      expect(handle).toContain('aria-orientation="vertical"');
      expect(handle).toContain('aria-valuenow="256"');
      expect(handle).toContain('aria-valuemin="160"');
      expect(handle).toContain('aria-valuemax="640"');
      expect(handle).toContain('tabindex="0"');
    }
  });

  it('with the toolbar exactly as the single table’s: the filter, the two reveals and Add secret', () => {
    expect(toolbarControls(stackedHtml())).toEqual(toolbarControls(single()));
    expect(toolbarControls(single())).toEqual([
      'Filter secrets by name',
      'Reveal all',
      'Reveal on hover',
      'Add secret',
    ]);
  });

  it('with the value box, its mask and its hover bar drawn exactly as the single table draws them', () => {
    const box =
      /<button[^>]*class="(border-line-control bg-canvas-inset hover:border-fg-subtle flex min-h-9[^"]*)"/;
    const bar = /class="(absolute bottom-full left-0 z-20[^"]*)"/;
    const mask = /<span aria-hidden="true" class="([^"]*tracking-\[0\.14em\][^"]*)"/;
    const bars = /<div class="(border-line-strong bg-surface shadow-overlay[^"]*)"/;
    for (const pattern of [box, bar, mask, bars]) {
      const ofSingle = pattern.exec(row(single(), 'API_KEY'))?.[1];
      const ofStacked = pattern.exec(row(stackedHtml(), 'API_KEY'))?.[1];
      expect(ofSingle, String(pattern)).toBeDefined();
      expect(ofStacked, String(pattern)).toBe(ofSingle);
    }
    // And the bar sits over the value it acts on: inside the same positioned
    // box as the field, never at the end of the row.
    for (const html of [single(), stackedHtml()]) {
      const markup = row(html, 'API_KEY');
      const field = markup.indexOf('<div class="relative min-w-0 flex-1">');
      expect(field).toBeGreaterThan(-1);
      expect(markup.indexOf('absolute bottom-full left-0 z-20', field)).toBeGreaterThan(field);
    }
  });

  it('with the same toolbar, count line and the row that adds a secret', () => {
    const toolbar = (html: string) =>
      /<div class="(flex flex-wrap items-center gap-2)">/.exec(html)?.[1];
    expect(toolbar(stackedHtml())).toBe(toolbar(single()));
    const status = (html: string) =>
      /<p role="status" aria-live="polite" class="([^"]*)"/.exec(html)?.[1];
    expect(status(stackedHtml())).toBe(status(single()));
    const adder = (html: string) =>
      /<td colSpan="3" class="([^"]*)"[^>]*>[\s\S]{0,600}?Add a secret/.exec(html)?.[1];
    expect(adder(stackedHtml())).toBe(adder(single()));
  });
});

describe('a new key’s boxes line up with the stacked lines beside them', () => {
  function draft(over: Partial<Draft> = {}): Draft {
    return {
      id: 'draft-1',
      placement: 'start',
      name: 'NEW_KEY',
      value: '',
      note: '',
      valueType: 'int',
      extraValues: {},
      error: null,
      ...over,
    };
  }

  function draftRow(
    otherEnvironments: NonNullable<Parameters<typeof DraftRow>[0]['otherEnvironments']>,
  ) {
    return renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          Toaster,
          null,
          createElement(
            'table',
            null,
            createElement(
              'tbody',
              null,
              createElement(DraftRow, {
                draft: draft(),
                drafts: [draft()],
                existingNames: new Set<string>(),
                disabled: false,
                otherEnvironments,
                environment: { name: 'Development', isProduction: false },
                isProduction: false,
                onPatch: () => {},
                onPatchValueIn: () => {},
                onExpand: () => {},
                onRemove: () => {},
                onAddNext: () => {},
                onCommit: () => {},
              }),
            ),
          ),
        ),
      ),
    );
  }

  const others = [
    { slug: 'staging', name: 'Staging', isProduction: false, writable: true },
    { slug: 'production', name: 'Production', isProduction: true, writable: true },
  ];

  /** The opening tags of one box's line: the label, then what follows it up to the value. */
  function lineBefore(html: string, valueLabel: string): string {
    const at = html.indexOf(`aria-label="${valueLabel}"`);
    expect(at, valueLabel).toBeGreaterThan(-1);
    const start = html.lastIndexOf('class="flex w-32 shrink-0 items-center gap-0.5"', at);
    return html.slice(start, at);
  }

  it('each box keeps the type slot a stacked line keeps, at the same width, after the same label', () => {
    const html = draftRow(others);
    const stacked = row(
      render([
        column('development', 'Development', { byName: byName(secret('NEW_KEY')) }),
        column('staging', 'Staging', { byName: byName(secret('NEW_KEY')) }),
      ]),
      'NEW_KEY',
    );
    const slot = /<span data-type-slot="" class="([^"]*)"/;
    const stackedSlot = slot.exec(stacked)?.[1];
    expect(stackedSlot).toBe('flex w-32 shrink-0 items-center');
    for (const label of [
      'Secret value for Development',
      'Secret value for Staging',
      'Secret value for Production',
    ]) {
      const line = lineBefore(html, label);
      expect(slot.exec(line)?.[1], label).toBe(stackedSlot);
    }
    expect(html.match(/data-type-slot=""/g)).toHaveLength(3);
  });

  it('says in each slot the type the key is created with, chosen once beside its name', () => {
    const html = draftRow(others);
    expect(lineBefore(html, 'Secret value for Staging')).toContain('>Integer</span>');
    expect(html).toContain('aria-label="Value type for NEW_KEY: Integer"');
  });

  it('and the single table’s new row is as it was: no label, no slot', () => {
    const html = draftRow([]);
    expect(html).not.toContain('data-type-slot');
    expect(html).not.toContain('class="flex w-32 shrink-0 items-center gap-0.5"');
  });
});

/* ── A key renamed from its own field ──────────────────────────────────── */

describe('a key renamed from its own field', () => {
  type RowProps = Parameters<typeof StackedRow>[0];

  /** The element in a tree written as JSX whose `aria-label` is `label`. */
  function findByLabel(node: unknown, label: string): Record<string, unknown> | null {
    if (node === null || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findByLabel(child, label);
        if (found !== null) return found;
      }
      return null;
    }
    const props = (node as { props?: Record<string, unknown> }).props;
    if (props === undefined) return null;
    if (props['aria-label'] === label) return props;
    return findByLabel(props.children, label);
  }

  /** The row, rendered, and its key field's props, to drive by hand. */
  function stackedRow(over: Partial<RowProps> = {}) {
    const calls: string[] = [];
    const props: RowProps = {
      name: 'OLD',
      draftName: 'OLD',
      renameProblem: null,
      selected: false,
      holders: ['Development', 'Staging'],
      missing: [],
      renamable: true,
      deletable: true,
      onSelectedChange: () => {},
      onDraftNameChange: (next) => void calls.push(`type:${next}`),
      onRename: () => void calls.push('rename'),
      onDelete: () => {},
      children: null,
      ...over,
    };
    let tree: unknown = null;
    // Called as a function inside a component, so its hook is that
    // component's, and the tree it returns can be searched.
    function Probe() {
      const element = StackedRow(props);
      tree = element;
      return element;
    }
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement('table', null, createElement('tbody', null, createElement(Probe))),
      ),
    ).replaceAll('<!-- -->', '');
    return { html, calls, tree, field: findByLabel(tree, `Name of ${props.name}`) };
  }

  /** Presses `name` in the key's field; whether the field took the key. */
  function key(field: Record<string, unknown> | null, name: string, isComposing = false) {
    let prevented = false;
    (field?.onKeyDown as (event: unknown) => void)({
      key: name,
      nativeEvent: { isComposing },
      preventDefault: () => {
        prevented = true;
      },
    });
    return prevented;
  }

  /** The key field's opening tag. */
  function input(html: string): string {
    return /<input[^>]*aria-label="Name of OLD"[^>]*>/.exec(html)?.[0] ?? '';
  }

  it('is a field holding the key’s name, styled as the name until it is used', () => {
    const { html } = stackedRow();
    expect(input(html)).toContain('value="OLD"');
    expect(input(html)).not.toContain('disabled=""');
    expect(html).not.toContain('Unsaved rename');
    expect(html).not.toContain('aria-invalid');
  });

  it('is read-only for somebody who may not rename it, and reads as text', () => {
    const { html } = stackedRow({ renamable: false });
    expect(input(html)).toContain('disabled=""');
    expect(input(html)).toContain('disabled:text-fg');
  });

  it('typed into, marks the row unsaved and says, in words, what Enter does', () => {
    const { html } = stackedRow({ draftName: 'NEW' });
    expect(html).toContain('<span class="sr-only">Unsaved rename</span>');
    expect(html).toMatch(/<tr class="[^"]*bg-warning-tint/);
    expect(html).toContain(
      'Anything reading OLD by name stops finding it. Press Enter to rename it in 2 environments.',
    );
  });

  it('says what stops the name typed under the field, marked invalid, with no promise of Enter', () => {
    const { html } = stackedRow({
      draftName: 'NEW',
      renameProblem: 'Staging: Staging already has NEW.',
    });
    expect(html).toContain(
      '<p class="text-danger-text px-2 text-sm leading-5">Staging: Staging already has NEW.</p>',
    );
    expect(input(html)).toContain('aria-invalid="true"');
    expect(html).not.toContain('Press Enter to rename it');
  });

  it('opens the confirmation on Enter once the name has changed, and never before', () => {
    const unchanged = stackedRow();
    key(unchanged.field, 'Enter');
    expect(unchanged.calls).toEqual([]);
    const typed = stackedRow({ draftName: 'NEW' });
    expect(key(typed.field, 'Enter')).toBe(true);
    expect(typed.calls).toEqual(['rename']);
  });

  it('opens it with a problem too, so the confirmation lists every reason and refuses', () => {
    const { field, calls } = stackedRow({ draftName: 'NEW', renameProblem: 'Staging: taken.' });
    key(field, 'Enter');
    expect(calls).toEqual(['rename']);
  });

  it('puts the name back on Escape, and leaves an Enter choosing an IME candidate alone', () => {
    const escaped = stackedRow({ draftName: 'NEW' });
    expect(key(escaped.field, 'Escape')).toBe(true);
    expect(escaped.calls).toEqual(['type:OLD']);
    const composing = stackedRow({ draftName: 'NEW' });
    expect(key(composing.field, 'Enter', true)).toBe(false);
    expect(composing.calls).toEqual([]);
  });

  it('keeps the row menu, whose rename opens the same confirmation', () => {
    const { html } = stackedRow();
    expect(html).toContain('aria-label="Actions for OLD in every environment shown"');
  });

  describe('a name typed for a key that can no longer be renamed', () => {
    // The key deleted, or every holder this browser could write to gone: the
    // typed name must not be trapped in a disabled field, holding the row on
    // screen and the unsaved-changes guard armed for good.
    const stranded = () =>
      stackedRow({
        draftName: 'NEW',
        renamable: false,
        deletable: false,
        holders: [],
        missing: ['Development', 'Staging'],
      });

    it('stays focusable and read-only, marked, and says how to put the name back', () => {
      const { html } = stranded();
      expect(input(html)).not.toContain('disabled=""');
      expect(input(html)).toContain('readOnly=""');
      expect(input(html)).toContain('aria-invalid="true"');
      expect(html).toContain(
        'OLD can no longer be renamed from here. Press Escape, or the button beside the name, to put it back.',
      );
      // No promise of a rename that cannot happen.
      expect(html).not.toContain('Press Enter to rename it');
    });

    it('puts the name back on Escape, and never opens the confirmation on Enter', () => {
      const escaped = stranded();
      expect(key(escaped.field, 'Escape')).toBe(true);
      expect(escaped.calls).toEqual(['type:OLD']);
      const entered = stranded();
      key(entered.field, 'Enter');
      expect(entered.calls).toEqual([]);
    });

    it('offers a button beside the name that puts it back', () => {
      const { html, tree, calls } = stranded();
      expect(html).toContain('aria-label="Put back the name OLD"');
      const reset = findByLabel(tree, 'Put back the name OLD');
      (reset?.onClick as () => void)();
      expect(calls).toEqual(['type:OLD']);
    });

    it('is still a disabled field, reading as text, where nothing was typed', () => {
      const { html } = stackedRow({ renamable: false, deletable: false });
      expect(input(html)).toContain('disabled=""');
      expect(html).not.toContain('Put back the name');
    });
  });

  describe('what the field says about the name typed', () => {
    const holders = [
      { slug: 'development', name: 'Development' },
      { slug: 'staging', name: 'Staging' },
    ];

    it('is the name’s own problem first', () => {
      expect(
        inlineRenameProblem(
          { name: 'Use letters, digits and underscores.', bySlug: { staging: 'taken' } },
          holders,
        ),
      ).toBe('Use letters, digits and underscores.');
    });

    it('is otherwise the first environment, in order, that would stop it, named', () => {
      expect(
        inlineRenameProblem(
          { name: null, bySlug: { staging: 'Staging already has NEW.', development: 'Locked.' } },
          holders,
        ),
      ).toBe('Development: Locked.');
    });

    it('is nothing when every holder would take it', () => {
      expect(inlineRenameProblem({ name: null, bySlug: {} }, holders)).toBeNull();
    });
  });
});

describe('a line’s editor holding what must not be written', () => {
  type FieldProps = Parameters<typeof ValueField>[0];

  function field(over: Partial<FieldProps> = {}): string {
    const props: FieldProps = {
      secret: secret('API_KEY', { version: 3 }),
      secretName: 'API_KEY',
      valueType: 'string',
      disabled: false,
      environment: { name: 'Production', isProduction: true },
      onReveal: async () => 'secret',
      editing: true,
      draft: '',
      forgetToken: 0,
      dirty: true,
      prefilling: false,
      error: null,
      onEditOpen: () => {},
      onDraftChange: () => {},
      onEditCancel: () => {},
      onCommit: () => {},
      saveLabel: 'Save to Production',
      onHistory: () => {},
      ...over,
    };
    return renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(ValueField, props)),
    ).replaceAll('<!-- -->', '');
  }

  /** The opening tag of the button whose text is `label`. */
  function saveButton(html: string, label: string): string {
    const at = html.indexOf(`>${label}<`);
    expect(at, `a button labelled ${label}`).toBeGreaterThan(-1);
    const start = html.lastIndexOf('<button', at);
    return html.slice(start, html.indexOf('>', start) + 1);
  }

  it('says why under the field, and holds Save back', () => {
    const html = field({ refusal: EMPTY_VALUE_REFUSAL });
    expect(html).toContain(EMPTY_VALUE_REFUSAL);
    expect(html).toMatch(/<textarea[^>]*aria-invalid="true"/);
    expect(saveButton(html, 'Save to Production')).toContain('disabled=""');
  });

  it('says nothing while the seed is still arriving', () => {
    const html = field({ refusal: EMPTY_VALUE_REFUSAL, prefilling: true });
    expect(html).not.toContain(EMPTY_VALUE_REFUSAL);
  });

  it('leaves Save alone where there is nothing to refuse', () => {
    const html = field({ draft: 'new-value' });
    expect(saveButton(html, 'Save to Production')).not.toContain('disabled=""');
  });
});
