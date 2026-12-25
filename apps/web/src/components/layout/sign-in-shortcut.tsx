'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useMemo } from 'react';

import { signInDestination } from '@/lib/session-hint';
import { SIGN_IN_SHORTCUTS } from '@/lib/site';
import { useGlobalShortcuts } from './use-nav-shortcuts';
import type { ShortcutChord } from './use-nav-shortcuts';

/**
 * The chords, as `useGlobalShortcuts` wants them: one `KeyboardEvent.code`
 * each, `KeyS` and `KeyO`.
 *
 * Derived from the list `SiteHeader` announces rather than written out again,
 * so the keys announced and the keys bound cannot come apart. `codeFor` in
 * `use-nav-shortcuts.ts` does the same translation for the sidebar's chords;
 * one letter needs no table.
 */
export const SIGN_IN_CHORDS: readonly ShortcutChord[] = SIGN_IN_SHORTCUTS.map(
  ([key]) => `Key${key}` as const,
);

/**
 * Makes `S` on the landing page open the sign-in screen, or the dashboard if
 * the visitor already has a session. `O` does exactly the same.
 *
 * Renders nothing. The visible half is the account button in `SiteHeader`
 * (`AccountLink`, in `account-link.tsx`), which says "Dashboard" wherever
 * these keys would lead there, and prints the `S` cap alone: `O` is bound but
 * never drawn (`SIGN_IN_SHORTCUTS` says why). Splitting the listener out keeps
 * it off every page but the landing page, the one that advertises the key.
 *
 * ── Why an unmodified letter is acceptable *here* ──
 * `useNavShortcuts` explains at length why bare letters are a hostile thing to
 * claim in this product: the dashboard is where people hand-edit secret values,
 * and a stolen `S` is indistinguishable from data loss. None of that applies to
 * a prerendered marketing page, which has no field worth losing a character
 * from. `useGlobalShortcuts` stands down on the ones it does have anyway,
 * inputs and overlays alike, and on any chord held with Ctrl, Cmd, Alt or
 * Shift, because the guards are shared rather than restated. Both letters get
 * every one of them: they are two entries in one binding, not two listeners.
 *
 * ── Where it sends people ──
 * Decided at the keypress rather than at render, so a visitor who signs in in
 * another tab and comes back to this one gets the dashboard rather than a
 * destination baked in before they had a session. `signInDestination` reads the
 * CSRF cookie to make that call; the note on it covers what happens when the
 * guess is stale, and why it is not a security boundary.
 */
export function SignInShortcut() {
  const router = useRouter();

  const go = useCallback(() => {
    router.push(signInDestination());
  }, [router]);

  const bindings = useMemo(
    () => Object.fromEntries(SIGN_IN_CHORDS.map((chord) => [chord, go])),
    [go],
  );

  useGlobalShortcuts(bindings);

  return null;
}
