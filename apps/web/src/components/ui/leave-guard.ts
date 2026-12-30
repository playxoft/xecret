/**
 * The one thing `UnsavedChangesGuard` cannot watch from the outside.
 *
 * Anchors are interceptable — the guard listens for clicks — and so is Back,
 * through `popstate`. `router.push` is neither: it is a function call, and a
 * caller that makes one leaves through a door no listener is behind. The
 * keyboard shortcuts in `useNavShortcuts` do exactly that, so a single keypress
 * unmounted a table holding a screen full of staged credentials with no dialog
 * at all.
 *
 * A module-level slot rather than React context, because the callers that need
 * to ask are siblings of the guard rather than descendants of it. One guard is
 * armed at a time — there is one save bar on screen — and it clears the slot
 * when it disarms or unmounts.
 *
 * Its own module, and not the component's: `use-nav-shortcuts.ts` is a `.ts`
 * file, and importing a `.tsx` one from it drags JSX into transforms that do not
 * expect it.
 */
import { isLeavingOnPurpose } from '@/lib/page-exit';
import { isApiPath } from '@/lib/redirect-path';

let armedGuard: ((href: string) => void) | null = null;

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Called by the guard while it has something to protect. */
export function armLeaveGuard(ask: (href: string) => void): () => void {
  armedGuard = ask;
  notify();
  return () => {
    // Only if it is still ours. A guard unmounting after another has armed
    // would otherwise disarm the live one.
    if (armedGuard !== ask) return;
    armedGuard = null;
    notify();
  };
}

/**
 * Hears the guard arm and disarm. Returns the unsubscribe function.
 *
 * For a caller that stood down because work was at stake and has to act once it
 * no longer is: the dashboard shell holds back the lock screen while staged
 * edits are on screen, and shows it the moment they are saved or discarded.
 */
export function subscribeLeaveGuard(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Asks the armed guard, if any, to take this navigation.
 *
 * Returns whether it did. `false` means nothing is at stake and the caller
 * should navigate as it normally would.
 */
export function askBeforeLeaving(href: string): boolean {
  if (armedGuard === null) return false;
  armedGuard(href);
  return true;
}

/**
 * Whether anything on screen currently has work to lose.
 *
 * For the callers whose act is not a navigation and so cannot be handed to
 * `askBeforeLeaving`: locking the vault zeroizes the keys and unmounts the
 * table, which destroys staged edits just as surely as leaving the page, but
 * the guard's confirm path ends in `router.push` and would take the user
 * somewhere instead of locking. Those callers stand down rather than ask.
 *
 * Read at the moment of the act, never during render: the slot is module-level
 * precisely because the guard is a sibling rather than a descendant, so arming
 * it re-renders nothing and a value captured in a render is stale by design.
 */
export function isLeaveGuardArmed(): boolean {
  return armedGuard !== null;
}

/**
 * The guard standing on a decoy it cannot recognise again: a duplicate history
 * entry of its own (see `UnsavedChangesGuard`) whose place in history the
 * browser will not tell it.
 *
 * The decoy is pushed the first time there is work to lose and stays after the
 * work is saved, and a pop that lands below it is the guard's Back press to
 * answer. With the Navigation API the guard knows the decoy's index, so a pop
 * that lands back *on* the decoy, from an entry something else added over it,
 * is told apart and left alone. Without it the two look the same, and anything
 * that adds an entry over the decoy and pops back off it spends the decoy
 * without meaning to: the environment settings dialog takes the current entry
 * instead while this is true. Owned like the armed guard, so a guard unmounting
 * after another has marked one cannot clear the live one's.
 */
let exposedDecoyOwner: object | null = null;

/** Called by the guard whenever it steps onto or off a decoy it cannot recognise again. */
export function markLeaveGuardDecoyExposed(owner: object, exposed: boolean): void {
  if (exposed) exposedDecoyOwner = owner;
  else if (exposedDecoyOwner === owner) exposedDecoyOwner = null;
}

/** Whether the guard stands on a decoy it cannot recognise again. Read at the moment of the act. */
export function isLeaveGuardDecoyExposed(): boolean {
  return exposedDecoyOwner !== null;
}

/**
 * The key a decoy entry carries in its history state, so a guard that mounts
 * on one (a reload while standing on it) adopts it rather than pushing a second
 * duplicate over the first, which "leave and lose them" would then land on.
 */
export const DECOY_STATE_KEY = 'xecretLeaveGuardDecoy';

/** The state a decoy is pushed with: the entry's own, Next's included, and the mark. */
export function decoyState(state: unknown): Record<string, unknown> {
  return {
    ...(typeof state === 'object' && state !== null ? state : {}),
    [DECOY_STATE_KEY]: true,
  };
}

/** Whether an entry's history state says it is a decoy. */
export function isDecoyState(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[DECOY_STATE_KEY] === true
  );
}

/** The parts of the browser the guard's history rules read. `window` is one. */
export interface HistoryPosition {
  readonly navigation?:
    | {
        readonly currentEntry?: { readonly index: number } | null;
        entries?(): readonly { readonly url: string | null }[];
      }
    | undefined;
  readonly history: { readonly length: number };
  readonly location?: { readonly pathname: string };
}

/** The current entry's index, where the Navigation API says; otherwise `null`. */
export function currentEntryIndex(browser: HistoryPosition): number | null {
  const index = browser.navigation?.currentEntry?.index;
  return typeof index === 'number' && index >= 0 ? index : null;
}

/**
 * How many history entries are behind the current one.
 *
 * `history.length` cannot say: it counts the entries *forward* of this one as
 * well, so a tab that went forward and came back (a dialog opened and closed
 * with Back, say) reads as having somewhere to go back to when it has nothing.
 * The Navigation API knows the current entry's index, which is the answer; a
 * browser without it gets `history.length - 1`, the most there can be.
 */
export function entriesBehind(browser: HistoryPosition): number {
  return currentEntryIndex(browser) ?? Math.max(0, browser.history.length - 1);
}

/**
 * How many entries back "leave and lose them" goes: to the nearest entry that
 * is another page, past every duplicate of this one (the decoy, one a reload
 * left behind, the settings dialog's `?settings=` entries) rather than a fixed
 * two, which landed on a duplicate and left the page under it unguarded.
 *
 * Read from the Navigation API's entries where the browser has them. When none
 * of them is another page, it goes back past all of them: what came before is
 * another site, which the API does not list. Without the API, two, never more
 * than there can be.
 */
export function stepsToLeave(browser: HistoryPosition): number {
  const index = currentEntryIndex(browser);
  const entries = browser.navigation?.entries?.();
  const here = browser.location?.pathname;
  if (index === null || entries === undefined || here === undefined) {
    return Math.min(2, entriesBehind(browser));
  }
  for (let behind = index - 1; behind >= 0; behind -= 1) {
    const url = entries[behind]?.url;
    if (url !== null && url !== undefined && new URL(url).pathname !== here) {
      return index - behind;
    }
  }
  return index + 1;
}

/** A traversal the guard asked for: the index it lands on, where the browser says. */
export interface Unwinding {
  target: number | null;
}

/**
 * Whether a pop is the one the guard asked for. Where the target is known, only
 * a pop that lands on it, however late it arrives; where it is not, the first
 * pop while one is awaited.
 */
export function isOwnPop(unwinding: Unwinding | null, landedAt: number | null): boolean {
  if (unwinding === null) return false;
  return unwinding.target === null || unwinding.target === landedAt;
}

/**
 * Whether a pop landed back on the decoy, or above it: a return from an entry
 * something else added over the decoy, which leaves the decoy where it was.
 * Only answerable with both indexes known.
 */
export function backOnDecoy(decoyAt: number | null, landedAt: number | null): boolean {
  return decoyAt !== null && landedAt !== null && landedAt >= decoyAt;
}

/**
 * What the guard does with a `popstate`, from where it stands:
 *
 *  - `ours`: the pop the guard asked for itself (`isOwnPop`), already decided;
 *  - `not-ours`: no decoy to spend, or a return to it from above
 *    (`backOnDecoy`), so the pop is somebody else's;
 *  - `follow-through`: the decoy was spent by Back with nothing left to
 *    protect, so the press was meant for the entry behind it: go there too;
 *  - `ask`: the decoy was spent by Back with work at stake: put it back and
 *    ask before anything is lost.
 *
 * Pure, so the history it leaves can be tested without a browser.
 */
export function decoyPop(state: {
  own: boolean;
  decoy: boolean;
  backOnDecoy: boolean;
  armed: boolean;
}): 'ours' | 'not-ours' | 'follow-through' | 'ask' {
  if (state.own) return 'ours';
  if (!state.decoy || state.backOnDecoy) return 'not-ours';
  return state.armed ? 'ask' : 'follow-through';
}

/**
 * Whether the browser's "Leave site?" prompt should be raised for staged work.
 *
 * Not when the guard itself is the one navigating — `unwinding` — since
 * answering "leave and lose them" and then being asked "leave site?" is the same
 * question twice, and the second one is the one nobody can act on.
 *
 * And not once a sign-out's revoke has been confirmed. The session is gone, so
 * staying saves nothing, and a "Stay" would strand the page with every redirect
 * and every lock switched off (`lib/page-exit.ts`). A sign-out whose revoke
 * failed still asks — the session may be live and the work savable — and so
 * does a 401's redirect to sign in: nobody chose that one, and the prompt is the
 * last chance to copy out a value that cannot be fetched again.
 */
export function asksBeforeUnload(unwinding: boolean): boolean {
  return !unwinding && !isLeavingOnPurpose();
}

/**
 * The parts of a click that decide whether it is ours to intercept.
 *
 * Taken as plain data rather than a `MouseEvent` so the rule can be tested
 * without a DOM — the shape `use-nav-shortcuts.ts` uses for the same reason.
 */
export interface ClickFlags {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Whether this click is a plain left click nobody nearer has claimed.
 *
 * A modified click opens a new tab or window and leaves this one — and the work
 * in it — exactly where it is, so there is nothing to protect and no question
 * worth asking.
 */
export function isPlainLeftClick(flags: ClickFlags): boolean {
  if (flags.defaultPrevented) return false;
  return flags.button === 0 && !flags.metaKey && !flags.ctrlKey && !flags.shiftKey && !flags.altKey;
}

/** The anchor's own properties, as the rule below needs them. */
export interface AnchorFacts {
  /** Already resolved against the document, as `HTMLAnchorElement.href` is. */
  href: string;
  hasDownload: boolean;
  target: string;
}

/**
 * The path this click would navigate to, or `null` to let it through.
 *
 * A download is a file, not a navigation; a `target` other than this frame
 * leaves the page standing; another origin unloads the document, which is
 * `beforeunload`'s business and not this one's — intercepting it would replace
 * the browser's guarantee with a dialog the user could not act on. A link to
 * the same path and query loses nothing, hash included: a jump within this
 * screen is not a departure from it. An API route — "sign in again" goes
 * through `/api/auth/login` — is not a page the router can show: it leaves the
 * app, so it is `beforeunload`'s too.
 */
export function interceptedHref(anchor: AnchorFacts, currentHref: string): string | null {
  if (anchor.hasDownload) return null;
  if (anchor.target !== '' && anchor.target !== '_self') return null;

  const current = new URL(currentHref);
  let url: URL;
  try {
    url = new URL(anchor.href, currentHref);
  } catch {
    // An href the URL parser refuses is not one this guard can reason about.
    return null;
  }

  if (url.origin !== current.origin) return null;
  if (isApiPath(url.pathname)) return null;
  if (url.pathname === current.pathname && url.search === current.search) return null;

  return `${url.pathname}${url.search}${url.hash}`;
}
