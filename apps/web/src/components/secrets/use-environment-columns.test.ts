import { describe, expect, it } from 'vitest';

import type { SecretIo } from '@/components/envkeys';
import { applyColumnRead, EMPTY, pruneSnapshot } from './use-environment-columns';
import type { ColumnRead, Entry } from './use-environment-columns';
import type { SecretSummary } from './types';

/**
 * How a column's read is merged into what the side-by-side editor holds: what
 * a refused or failed read keeps, and which parts of a "Reveal all" snapshot
 * survive a refetch.
 */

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

function listing(...secrets: SecretSummary[]): ReadonlyMap<string, SecretSummary> {
  return new Map(secrets.map((entry) => [entry.name, entry]));
}

function entry(over: Partial<Entry> = {}): Entry {
  return { ...EMPTY, status: 'ready', io, byName: listing(secret('A')), ...over };
}

function ready(over: Partial<Extract<ColumnRead, { status: 'ready' }>> = {}): ColumnRead {
  return {
    status: 'ready',
    io,
    lock: null,
    byName: listing(secret('A')),
    truncated: false,
    overrides: null,
    ...over,
  };
}

describe('a snapshot after a refetch', () => {
  it('keeps a value whose key is the same secret at the same version', () => {
    const values = { A: 'a-value' };
    expect(pruneSnapshot(values, listing(secret('A')), listing(secret('A')))).toBe(values);
  });

  it('drops a value whose version moved, as after a rotation from the CLI', () => {
    expect(
      pruneSnapshot(
        { A: 'old', B: 'b' },
        listing(secret('A', { version: 3 }), secret('B')),
        listing(secret('A', { version: 4 }), secret('B')),
      ),
    ).toEqual({ B: 'b' });
  });

  it('drops a value whose name now belongs to another secret, as after renames', () => {
    // A renamed to A_OLD, then B renamed to A: "A" is a different id now.
    expect(
      pruneSnapshot(
        { A: 'value-of-the-first-A' },
        listing(secret('A', { id: 'first' })),
        listing(secret('A_OLD', { id: 'first' }), secret('A', { id: 'second' })),
      ),
    ).toBeNull();
  });

  it('drops a value whose key is gone', () => {
    expect(pruneSnapshot({ A: 'a' }, listing(secret('A')), listing())).toBeNull();
  });

  it('is nothing when there was nothing', () => {
    expect(pruneSnapshot(null, listing(), listing())).toBeNull();
  });
});

describe('merging a read', () => {
  it('replaces the listing on a good read, keeping only the snapshot that still matches', () => {
    const merged = applyColumnRead(
      entry({ byName: listing(secret('A', { version: 1 })), values: { A: 'stale' } }),
      ready({ byName: listing(secret('A', { version: 2 })) }),
    );
    expect(merged.status).toBe('ready');
    expect(merged.byName.get('A')?.version).toBe(2);
    expect(merged.values).toBeNull();
  });

  it('keeps the listing that is still good on a failed read, with the key state just read', () => {
    const previous = entry({ byName: listing(secret('A')), values: { A: 'a' } });
    const merged = applyColumnRead(previous, {
      status: 'failed',
      keys: { io: null, lock: 'locked' },
    });
    expect(merged.status).toBe('failed');
    expect(merged.byName).toBe(previous.byName);
    // The earlier IO is not kept: the new key read says the column must not be
    // used, and the cells lock with the heading.
    expect(merged.io).toBeNull();
    expect(merged.lock).toBe('locked');
  });

  it('takes a key state that opened on a failed read too', () => {
    const merged = applyColumnRead(entry({ io: null, lock: 'locked' }), {
      status: 'failed',
      keys: { io, lock: null },
    });
    expect(merged.io).toBe(io);
    expect(merged.lock).toBeNull();
  });

  it('keeps nothing of a column the server refuses to show', () => {
    const merged = applyColumnRead(entry({ values: { A: 'a' } }), { status: 'denied' });
    expect(merged).toEqual({ ...EMPTY, status: 'denied' });
  });
});
