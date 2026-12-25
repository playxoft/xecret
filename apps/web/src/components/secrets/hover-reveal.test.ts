import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SecretIo } from '@/components/envkeys';
import { TooltipProvider } from '@/components/ui';
import {
  lineKey,
  msUntilMasked,
  shownOnHover,
  withHovered,
  withoutEnvironments,
} from './hover-reveal';
import { REVEAL_DURATION_MS } from './use-reveal-all';
import { SecretRow } from './secret-row';
import { columnsToPull } from './use-environment-columns';
import type { SecretSummary } from './types';

/**
 * "Reveal on hover", in the single environment's table and in the rows of
 * several, and what it costs in the audit log.
 *
 * ── The audit behaviour, pinned ──
 * Turning the mode on is one audited `pull` per environment on screen (one
 * `secret.read` record each, carrying the count), and only for environments
 * that hold no decryption yet: after "Reveal all" it reads nothing more. A
 * line the pointer or the focus arrives on is shown out of that decryption,
 * with no request and no record of its own.
 *
 * The effects themselves need a DOM this suite does not have, so the rules
 * are tested as functions, and a row given a decrypted value is rendered to
 * show it never reads again. The wiring of both views (what arming calls, and
 * that arriving on a line calls nothing that reads) is read off the source in
 * `screen-wiring.test.ts`.
 */

describe('a line the pointer or the focus arrives on', () => {
  it('comes up, and stays up when the pointer moves on', () => {
    const once = withHovered(new Set(), lineKey('staging', 'API_KEY'));
    expect([...once]).toEqual([lineKey('staging', 'API_KEY')]);
    const twice = withHovered(once, lineKey('production', 'API_KEY'));
    expect(twice.size).toBe(2);
  });

  it('arriving again changes nothing, so resting on a value cannot hold its window open', () => {
    const shown = withHovered(new Set(), lineKey('staging', 'API_KEY'));
    expect(withHovered(shown, lineKey('staging', 'API_KEY'))).toBe(shown);
  });

  it('is one environment’s line, not the key in every environment', () => {
    const shown = withHovered(new Set(), lineKey('staging', 'API_KEY'));
    expect(shown.has(lineKey('production', 'API_KEY'))).toBe(false);
  });

  it('goes with a write to its environment, and only to its environment', () => {
    const shown = new Set([lineKey('staging', 'A'), lineKey('production', 'A')]);
    expect([...withoutEnvironments(shown, ['staging'])]).toEqual([lineKey('production', 'A')]);
    expect(withoutEnvironments(shown, ['qa'])).toBe(shown);
  });
});

describe('what a line shows', () => {
  const plaintext = 'sk_live_123';

  it('is the decryption already made, once the mode is armed and the line has come up', () => {
    expect(shownOnHover({ plaintext, revealedAll: false, armed: true, hovered: true })).toBe(
      plaintext,
    );
  });

  it('is the mask for a line not yet hovered, or with the mode off', () => {
    expect(
      shownOnHover({ plaintext, revealedAll: false, armed: true, hovered: false }),
    ).toBeUndefined();
    expect(
      shownOnHover({ plaintext, revealedAll: false, armed: false, hovered: true }),
    ).toBeUndefined();
  });

  it('is everything under "Reveal all"', () => {
    expect(shownOnHover({ plaintext, revealedAll: true, armed: false, hovered: false })).toBe(
      plaintext,
    );
  });

  it('is nothing without a decryption, whatever the pointer does: hovering never reads', () => {
    expect(
      shownOnHover({ plaintext: undefined, revealedAll: true, armed: true, hovered: true }),
    ).toBeUndefined();
  });
});

describe('how long a decryption may be held, in the stacked view', () => {
  const pulledAt = 1_000_000;

  it('is three minutes from the pull, counted down, and never less than nothing', () => {
    expect(msUntilMasked(pulledAt, pulledAt, REVEAL_DURATION_MS)).toBe(REVEAL_DURATION_MS);
    expect(msUntilMasked(pulledAt, pulledAt + 60_000, REVEAL_DURATION_MS)).toBe(
      REVEAL_DURATION_MS - 60_000,
    );
    expect(msUntilMasked(pulledAt, pulledAt + REVEAL_DURATION_MS + 5, REVEAL_DURATION_MS)).toBe(0);
  });

  it('is not lengthened by lines coming up: each restart of the timer finds less time left', () => {
    // A timer started again on every new line, as hovering used to, now asks
    // how much is left of the same window, and the answer only shrinks.
    let left = REVEAL_DURATION_MS;
    for (let minute = 1; minute <= 3; minute += 1) {
      const now = pulledAt + minute * 60_000;
      const next = msUntilMasked(pulledAt, now, REVEAL_DURATION_MS);
      expect(next).toBeLessThan(left);
      left = next;
    }
    expect(left).toBe(0);
  });

  it('is the whole window before anything has been asked for', () => {
    expect(msUntilMasked(null, pulledAt, REVEAL_DURATION_MS)).toBe(REVEAL_DURATION_MS);
  });
});

describe('what turning the mode on reads', () => {
  const io = { mode: 'e2ee' } as unknown as SecretIo;

  it('is one pull per environment whose key is open here', () => {
    expect(
      columnsToPull(
        {
          development: { io, values: null },
          staging: { io, values: null },
          production: { io: null, values: null },
        },
        new Set(),
      ),
    ).toEqual(['development', 'staging']);
  });

  it('is nothing more where "Reveal all" already decrypted, or a pull is still arriving', () => {
    expect(
      columnsToPull(
        {
          development: { io, values: { A: 'a' } },
          staging: { io, values: null },
          production: { io, values: null },
        },
        new Set(['production']),
      ),
    ).toEqual(['staging']);
  });
});

describe('a row given a value hover already decrypted', () => {
  it('shows it without asking the environment for it again', () => {
    const reveal = vi.fn();
    const pull = vi.fn();
    const secret: SecretSummary = {
      id: 'id-API_KEY',
      name: 'API_KEY',
      note: null,
      valueType: 'string',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'user-1',
      createdByServiceTokenId: null,
    };
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          'table',
          null,
          createElement(
            'tbody',
            null,
            createElement(SecretRow, {
              io: { mode: 'e2ee', reveal, pull } as unknown as SecretIo,
              isProduction: false,
              secret,
              selected: false,
              edit: undefined,
              existingNames: new Set(['API_KEY']),
              disabled: false,
              revealed: 'sk_live_123',
              plaintexts: { read: () => undefined, write: () => {}, forget: () => {} },
              onHoverChange: () => {},
              onSelectedChange: () => {},
              onEditOpen: () => {},
              onEditSeed: () => {},
              onEditChange: () => {},
              onEditCancel: () => {},
              onMetaChange: () => {},
              onTypeChange: () => {},
              onHistory: () => {},
              forgetToken: 0,
              onDelete: () => {},
              onCommit: () => {},
            }),
          ),
        ),
      ),
    );
    expect(html).toContain('Value of API_KEY, revealed. Click to edit: ');
    expect(html).toContain('sk_live_123');
    expect(reveal).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
  });
});
