/**
 * "Reveal on hover": the rules, apart from React, shared by the single
 * environment's table and the stacked view of several.
 *
 * ── What it costs in the audit log ──
 * Turning the mode on decrypts each environment on screen once, through the
 * same audited `pull` "Reveal all" makes: one `secret.read` record per
 * environment, carrying the count, written when the mode is turned on. The
 * pointer then decides only what is *visible*. Hovering a line, or moving the
 * keyboard focus into it, un-masks that line's value out of the decryption
 * already made, and makes no request and writes no record of its own. The
 * alternative, each line fetching itself as the pointer crosses it, would
 * decrypt an environment one credential at a time and write a record per
 * mouse movement.
 *
 * If "Reveal all" already decrypted an environment, turning the mode on reads
 * nothing more there, and the reverse holds too: both run on one snapshot.
 *
 * ── What stays on screen ──
 * A line brought up stays up when the pointer moves on: hiding it again made
 * the mode useless for reading one value while typing it somewhere else. The
 * set is emptied by the reveal window, by the tab being hidden, by "Hide all",
 * by turning the mode off, and by any write to the environment, whose
 * decryption then describes a value nobody holds any more.
 *
 * In the single table the window runs from the last line that came up and
 * masks, keeping the decryption, as its "Reveal all" does. In the stacked view
 * of several, masking forgets, and the window is a hard one on the decryption
 * itself: three minutes from the pull, never restarted by a line coming up
 * (`msUntilMasked`).
 *
 * Pure, so every rule is tested directly.
 */

/**
 * Where a line is filed: its environment, then the key. NUL cannot occur in
 * either half (slugs, and names of `[A-Za-z0-9_]`), so no pair spells another.
 */
export function lineKey(slug: string, name: string): string {
  return `${slug}\u0000${name}`;
}

/**
 * The set once a line has come up. The same set when it was already up, so
 * resting the pointer on one value neither re-renders anything nor restarts
 * the window that will mask it.
 */
export function withHovered(shown: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (shown.has(key)) return shown;
  return new Set(shown).add(key);
}

/**
 * The set without these environments' lines, after a write to them: their
 * decryption is gone, and a line left in the set would un-mask on its own the
 * next time the mode is armed, without the pointer going near it.
 */
export function withoutEnvironments(
  shown: ReadonlySet<string>,
  slugs: readonly string[],
): ReadonlySet<string> {
  if (shown.size === 0) return shown;
  const prefixes = slugs.map((slug) => `${slug}\u0000`);
  const kept = [...shown].filter((key) => !prefixes.some((prefix) => key.startsWith(prefix)));
  return kept.length === shown.size ? shown : new Set(kept);
}

/**
 * How long a decryption asked for at `since` may still be held, at `now`: the
 * rest of `window` from that moment, and never more. `null` (nothing asked for
 * yet) is the whole window. It takes no hover set: nothing the pointer does
 * can lengthen it.
 */
export function msUntilMasked(since: number | null, now: number, window: number): number {
  if (since === null) return window;
  return Math.max(0, since + window - now);
}

/**
 * The plaintext a line shows, or `undefined` for the mask.
 *
 * Shown when "Reveal all" is on, or when the mode is armed and the line has
 * come up. Never anything but the decryption already made: `plaintext` is the
 * snapshot's value, and without one there is nothing to show.
 */
export function shownOnHover(input: {
  plaintext: string | undefined;
  revealedAll: boolean;
  armed: boolean;
  hovered: boolean;
}): string | undefined {
  if (input.plaintext === undefined) return undefined;
  if (input.revealedAll) return input.plaintext;
  return input.armed && input.hovered ? input.plaintext : undefined;
}
