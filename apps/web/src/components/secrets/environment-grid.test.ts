import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SecretIo } from '@/components/envkeys';
import type { SecretSummary } from './types';
import type { EnvironmentColumn } from './use-environment-columns';

/**
 * The side-by-side editor's rules, and its cells rendered to static markup.
 *
 * What is pinned: the rows are every key any environment holds; an empty cell
 * says whether the key is missing, inherited, or past what was read; a column
 * this person may not read says "No access", one whose key this browser cannot
 * open is locked with the reason, and one at the plan's ceiling offers no
 * create; a role without write sees no write controls; and a template and the
 * viewer's own override are marked in words.
 */

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {}, replace: () => {} }) }));

const {
  cellCreatable,
  createBlock,
  distinctKeyCount,
  gridRows,
  inheritanceFor,
  lockLabel,
  lockReason,
  missingLabel,
  secretPermissions,
} = await import('./environment-grid-model');
const { EnvironmentGridCell } = await import('./environment-grid-cell');
const { Toaster, TooltipProvider } = await import('@/components/ui');
const { entitlementsFor } = await import('@/components/plans/plan-test-view');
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

const io = { mode: 'e2ee' } as unknown as SecretIo;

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
    io,
    lock: null,
    byName: new Map(),
    truncated: false,
    values: null,
    overrides: null,
    ...over,
  };
}

const ALL = { create: true, update: true, delete: true };

describe('the rows', () => {
  const development = column('development', 'Development', {
    byName: new Map([
      ['B_KEY', secret('B_KEY')],
      ['A_KEY', secret('A_KEY')],
    ]),
  });
  const staging = column('staging', 'Staging', {
    byName: new Map([
      ['C_KEY', secret('C_KEY')],
      ['A_KEY', secret('A_KEY')],
    ]),
  });

  it('are every key any environment holds, once, A to Z', () => {
    expect(gridRows([development, staging], '')).toEqual(['A_KEY', 'B_KEY', 'C_KEY']);
    expect(distinctKeyCount([development, staging])).toBe(3);
  });

  it('filter on the name only, and keep a row holding unsaved work', () => {
    expect(gridRows([development, staging], 'c_k')).toEqual(['C_KEY']);
    expect(gridRows([development, staging], 'c_k', new Set(['B_KEY']))).toEqual(['B_KEY', 'C_KEY']);
  });
});

describe('what an empty cell says', () => {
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

  it('is "missing" when nothing it inherits from holds the key', () => {
    const columns = new Map([['production', column('production', 'Production')]]);
    const inheritance = inheritanceFor('KEY', 'production', environments, columns);
    expect(inheritance).toBeNull();
    expect(missingLabel(columns.get('production')!, inheritance, nameOf)).toBe(
      'Not set in Production',
    );
  });

  it('is "inherited" when its parent on screen holds the key', () => {
    const columns = new Map([
      [
        'development',
        column('development', 'Development', { byName: new Map([['KEY', secret('KEY')]]) }),
      ],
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
      ['base', column('base', 'Base', { byName: new Map([['KEY', secret('KEY')]]) })],
      ['preview', column('preview', 'Preview')],
    ]);
    const inheritance = inheritanceFor('KEY', 'preview', environments, columns);
    expect(inheritance).toEqual({ kind: 'inherited-via', via: 'development' });
    expect(missingLabel(columns.get('preview')!, inheritance, nameOf)).toBe(
      'Inherited, through Development',
    );
  });

  it('is a possibility, never "missing", when an ancestor that might hold it is not on screen', () => {
    const columns = new Map([['preview', column('preview', 'Preview')]]);
    const inheritance = inheritanceFor('KEY', 'preview', environments, columns);
    expect(inheritance).toEqual({ kind: 'maybe', via: 'development' });
    expect(missingLabel(columns.get('preview')!, inheritance, nameOf)).toBe(
      'Not set here. May come from Development',
    );
  });

  it('admits its horizon past the first page', () => {
    const truncated = column('staging', 'Staging', {
      truncated: true,
      byName: new Map([['A', secret('A')]]),
    });
    expect(missingLabel(truncated, null, nameOf)).toBe('Not in the first 1 keys of Staging');
  });
});

describe('a locked column', () => {
  it('says why, differently for each reason, naming the environment', () => {
    const reasons = (['locked', 'pending', 'unkeyed', 'downgraded', 'error'] as const).map((lock) =>
      lockReason(lock, 'Production'),
    );
    expect(new Set(reasons).size).toBe(reasons.length);
    for (const reason of reasons) {
      expect(reason).toContain('Production');
    }
    expect(lockLabel('pending')).toBe('Waiting for key');
    expect(lockLabel('locked')).toBe('Vault locked');
  });
});

describe('what the viewer may do', () => {
  it('follows the role’s capabilities, and offers everything before the session lands', () => {
    expect(secretPermissions(['secret.read'])).toEqual({
      create: false,
      update: false,
      delete: false,
    });
    expect(secretPermissions(['secret.read', 'secret.create', 'secret.update'])).toEqual({
      create: true,
      update: true,
      delete: false,
    });
    expect(secretPermissions(null)).toEqual(ALL);
  });
});

describe('where a key can be created', () => {
  const atCeiling = limitBlock(entitlementsFor('free'), 'secretsPerEnvironment', 250, 1);

  it('is a readable column whose key is open, for a role that may, under the plan’s ceiling', () => {
    expect(createBlock(column('staging', 'Staging'), ALL, null)).toBeNull();
    expect(cellCreatable(column('staging', 'Staging'), ALL, null)).toBe(true);
  });

  it('is nowhere in a column this person may not read', () => {
    const denied = column('production', 'Production', { status: 'denied', io: null });
    expect(createBlock(denied, ALL, null)).toBe('You do not have access to Production.');
    expect(cellCreatable(denied, ALL, null)).toBe(false);
  });

  it('is nowhere in a column whose key this browser cannot open, with the reason', () => {
    const locked = column('production', 'Production', { io: null, lock: 'pending' });
    expect(createBlock(locked, ALL, null)).toBe(lockReason('pending', 'Production'));
    expect(cellCreatable(locked, ALL, null)).toBe(false);
  });

  it('is nowhere for a role without create', () => {
    expect(createBlock(column('staging', 'Staging'), { ...ALL, create: false }, null)).toBe(
      'Your role cannot add secrets.',
    );
  });

  it('is nowhere in an environment at the plan’s ceiling, in the plan’s words', () => {
    expect(atCeiling).not.toBeNull();
    expect(createBlock(column('staging', 'Staging'), ALL, atCeiling)).toBe(atCeiling!.reason);
    expect(cellCreatable(column('staging', 'Staging'), ALL, atCeiling)).toBe(false);
  });

  it('is not offered in an empty cell past the first page', () => {
    expect(cellCreatable(column('staging', 'Staging', { truncated: true }), ALL, null)).toBe(false);
  });
});

describe('a cell', () => {
  function render(props: Partial<Parameters<typeof EnvironmentGridCell>[0]> = {}): string {
    return renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          Toaster,
          null,
          createElement(EnvironmentGridCell, {
            column: column('staging', 'Staging'),
            secretName: 'API_KEY',
            secret: secret('API_KEY'),
            missing: 'Not set in Staging',
            creatable: true,
            canUpdate: true,
            canDelete: true,
            hasOverride: false,
            copyTargets: [],
            onCopyTo: () => {},
            onHistory: () => {},
            onSaved: () => {},
            onDelete: () => {},
            onDirtyChange: () => {},
            ...props,
          }),
        ),
      ),
    );
  }

  it('shows a stored value masked, with reveal and copy, and edits it in place', () => {
    const html = render();
    expect(html).toContain('Value of API_KEY is hidden. Click to reveal and edit it.');
    expect(html).toContain('aria-label="Reveal the value of API_KEY"');
    expect(html).toContain('aria-label="Copy the value of API_KEY to the clipboard"');
    expect(html).toContain('aria-label="Edit the value of API_KEY"');
    expect(html).toContain('aria-label="Delete API_KEY"');
    expect(html).not.toContain('revealed. Click to edit');
  });

  it('offers to create a key the environment does not hold, when it can', () => {
    const html = render({ secret: null, missing: 'Inherited from Development' });
    expect(html).toMatch(/<button[^>]*>[\s\S]*?Inherited from Development/);
  });

  it('only says what is missing when it cannot create there, a plan’s ceiling included', () => {
    const html = render({ secret: null, creatable: false, missing: 'Not set in Staging' });
    expect(html).toContain('Not set in Staging');
    expect(html).not.toMatch(/<button[^>]*type="button"[^>]*class="[^"]*border-dashed/);
  });

  it('says "No access" in a column this person may not read', () => {
    const html = render({
      column: column('production', 'Production', { status: 'denied', io: null }),
    });
    expect(html).toContain('No access');
    expect(html).not.toContain('Reveal the value');
  });

  it('is locked, with the reason, where this browser does not hold the key', () => {
    const html = render({
      column: column('production', 'Production', { io: null, lock: 'pending' }),
    });
    expect(html).toContain('Set, locked');
    expect(html).toContain(lockReason('pending', 'Production'));
    expect(html).not.toContain('Reveal the value');
  });

  it('is read-only for a role that may not change values', () => {
    const html = render({ canUpdate: false, canDelete: false });
    expect(html).toContain('aria-label="Reveal the value of API_KEY"');
    expect(html).not.toContain('aria-label="Delete API_KEY"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Edit the value of API_KEY"/);
  });

  it('marks a template and the viewer’s own override, in words', () => {
    const html = render({
      secret: secret('API_KEY', { valueType: 'template' }),
      hasOverride: true,
    });
    expect(html).toContain('Template');
    expect(html).toContain('Your override');
  });

  it('offers to copy a stored value to the other environments it can be written to', () => {
    const html = render({
      copyTargets: [{ slug: 'production', name: 'Production', isProduction: true }],
    });
    expect(html).toContain(
      'aria-label="Copy the value of API_KEY from Staging to another environment"',
    );
    expect(render()).not.toContain('to another environment');
  });
});
