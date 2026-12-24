import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { EnvironmentKeyHandle } from './use-environment-keys';

/**
 * The key card in an environment's settings reads the key through the
 * environment page's own reader, handed to it, and opens none of its own.
 *
 * The settings open in a dialog over that page, and two readers of one key
 * were two answers: a share made from the card left the page's "waiting for a
 * key" banner counting people who already had one. With one reader, whatever
 * the card does to the key is re-read where the page reads it.
 */

vi.mock('./use-environment-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-environment-keys')>()),
  useEnvironmentKeys: () => {
    throw new Error('the card opened a reader of the key of its own');
  },
}));

type Props = Record<string, unknown>;
const drawn = vi.hoisted(() => ({ shares: null as Props | null, rotation: null as Props | null }));

vi.mock('./pending-shares', () => ({
  PendingSharesBanner: (props: Props) => {
    drawn.shares = props;
    return null;
  },
}));
vi.mock('./rotation-dialog', () => ({
  RotationDialog: (props: Props) => {
    drawn.rotation = props;
    return null;
  },
}));

const { EnvironmentKeyCard } = await import('./environment-key-card');

const calls = { reloads: 0, keyChanges: 0 };

/** The page's reader, open, with two people waiting for the key. */
const PAGE_KEYS: EnvironmentKeyHandle = {
  state: {
    status: 'open',
    keys: {
      activeEdk: { version: 7 },
      currentMaxSecretVersion: 12,
      needsRotation: false,
      missingGrants: [],
      pendingGrants: [{}, {}],
    },
    material: { edkVersion: 7 },
    io: {},
  } as never,
  reload: () => {
    calls.reloads += 1;
  },
};

function render(): string {
  return renderToStaticMarkup(
    createElement(EnvironmentKeyCard, {
      orgId: 'acme',
      projectId: 'payments-api',
      envSlug: 'production',
      environmentName: 'Production',
      isProduction: true,
      canManage: true,
      keys: PAGE_KEYS,
      onKeyChanged: () => {
        calls.keyChanges += 1;
      },
    }),
  );
}

beforeEach(() => {
  calls.reloads = 0;
  calls.keyChanges = 0;
  drawn.shares = null;
  drawn.rotation = null;
});

describe('the key card', () => {
  it('shows the key as the page holds it, and reads none of its own', () => {
    // The mocked hook throws if the card ever calls it.
    const html = render();
    expect(html).toContain('>7<');
    expect(html).toContain('>12<');
  });

  it('re-reads the page’s reader after a share, so the page’s banner counts what is left', () => {
    render();
    expect(drawn.shares?.pendingCount).toBe(2);
    expect(drawn.shares?.onShared).toBe(PAGE_KEYS.reload);
  });

  it('re-reads the page’s reader after a rotation, and tells the page the key changed', () => {
    render();
    (drawn.rotation?.onRotated as () => void)();
    expect(calls.reloads).toBe(1);
    expect(calls.keyChanges).toBe(1);
  });
});
