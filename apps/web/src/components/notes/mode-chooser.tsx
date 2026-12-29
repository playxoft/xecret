'use client';

import { cn } from '@/lib/cn';
import { CheckIcon, LockIcon, ShieldCheckIcon } from '@/components/ui';
import type { RecoveryMode } from './types';

/**
 * The one decision Secret Notes asks of a person before their first page, and
 * lets them change at any time: what happens if they forget everything.
 *
 * Neither card is pre-selected. Both are honest choices for different people,
 * and the wording says what each costs in the plain words a person would use
 * to explain it to a friend — "we can get it back for you" against "nobody,
 * not even us" — rather than the cryptography behind them.
 */

export interface ModeChooserProps {
  value: RecoveryMode | null;
  onChange: (mode: RecoveryMode) => void;
  /** `org` words the cards for a shared notebook. */
  scope?: 'personal' | 'org';
  disabled?: boolean;
}

export const MODE_COPY: Record<
  RecoveryMode,
  { title: string; tagline: string; points: string[]; caution: string }
> = {
  recoverable: {
    title: 'Recoverable',
    tagline: 'We can help you get your notes back',
    points: [
      'Encrypted on your device, like everything in xecret.',
      'If you forget your passphrase and lose your recovery codes, you can still get your notes back after resetting your vault.',
      'Best for most people.',
    ],
    caution:
      'To make that possible, xecret keeps a locked copy of the key to your notes. Someone who takes over your xecret account could use it too.',
  },
  private: {
    title: 'Fully private',
    tagline: 'Only you can ever open your notes',
    points: [
      'Encrypted on your device. Nobody else holds the key, not even xecret.',
      'Your passphrase, a recovery code or a passkey is the only way in.',
      'Best if you already keep your recovery codes safe.',
    ],
    caution:
      'If you forget your passphrase and lose every recovery code, your notes are gone for good. Nobody can bring them back.',
  },
};

const ORG_COPY: Record<RecoveryMode, { tagline: string; points: string[]; caution: string }> = {
  recoverable: {
    tagline: 'A member who resets their vault keeps their pages',
    points: [
      'Pages are encrypted on each member’s device.',
      'If a member resets their vault, the pages shared with them come back without anyone re-sharing them.',
    ],
    caution: 'xecret keeps a locked copy of each page’s key, under this organisation’s key.',
  },
  private: {
    tagline: 'No copy of any page key is kept',
    points: [
      'Pages are encrypted on each member’s device, and only the people a page is shared with hold its key.',
      'A member who resets their vault gets their pages back when someone who can open them shares them again.',
    ],
    caution: 'If everyone who can open a page loses their vault, that page is gone for good.',
  },
};

export function ModeChooser({ value, onChange, scope = 'personal', disabled }: ModeChooserProps) {
  return (
    <div
      role="radiogroup"
      aria-label="How your notes are protected"
      className="grid gap-3 sm:grid-cols-2"
    >
      {(['recoverable', 'private'] as const).map((mode) => {
        const copy = MODE_COPY[mode];
        const wording = scope === 'org' ? { ...copy, ...ORG_COPY[mode] } : copy;
        const selected = value === mode;
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(mode)}
            className={cn(
              'flex flex-col gap-3 rounded-xl border p-4 text-left transition-colors',
              'disabled:pointer-events-none disabled:opacity-60',
              selected
                ? 'border-accent bg-accent-tint ring-accent ring-1'
                : 'border-line bg-surface hover:border-line-strong hover:bg-surface-hover',
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span
                  className={cn(
                    'flex size-9 items-center justify-center rounded-lg',
                    mode === 'recoverable'
                      ? 'bg-success-tint text-success-text'
                      : 'bg-accent-tint text-accent-text',
                  )}
                >
                  {mode === 'recoverable' ? (
                    <ShieldCheckIcon className="size-5" />
                  ) : (
                    <LockIcon className="size-5" />
                  )}
                </span>
                <div>
                  <div className="text-fg font-semibold">{copy.title}</div>
                  <div className="text-fg-muted text-sm">{wording.tagline}</div>
                </div>
              </div>
              <span
                aria-hidden
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center rounded-full border',
                  selected ? 'border-accent bg-accent text-accent-fg' : 'border-line-control',
                )}
              >
                {selected ? <CheckIcon className="size-3.5" /> : null}
              </span>
            </div>
            <ul className="text-fg-muted space-y-1.5 text-sm">
              {wording.points.map((point) => (
                <li key={point} className="flex gap-2">
                  <span aria-hidden className="text-fg-subtle">
                    •
                  </span>
                  <span>{point}</span>
                </li>
              ))}
            </ul>
            <p
              className={cn(
                'rounded-md px-3 py-2 text-xs leading-relaxed',
                mode === 'private'
                  ? 'bg-warning-tint text-warning-text'
                  : 'bg-canvas-inset text-fg-muted',
              )}
            >
              {wording.caution}
            </p>
          </button>
        );
      })}
    </div>
  );
}
