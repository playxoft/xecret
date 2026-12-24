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
 * The guard standing on a duplicate history entry of its own: its decoy (see
 * `UnsavedChangesGuard`).
 *
 * Published beside the armed guard because it outlives it. The decoy is pushed
 * the first time there is work to lose and stays after the work is saved, and
 * while the guard stands on it, a pop that lands below it is read as Back
 * pressed to leave the page. So anything else that adds an entry over the
 * decoy and later pops back off it spends the decoy without meaning to: the
 * environment settings dialog takes the current entry instead while this is
 * true. Owned like the armed guard, so a guard unmounting after another has
 * stood on a decoy cannot clear the live one's.
 */
let decoyOwner: object | null = null;

/** Called by the guard whenever it steps onto or off its decoy. */
export function markLeaveGuardDecoy(owner: object, standing: boolean): void {
  if (standing) decoyOwner = owner;
  else if (decoyOwner === owner) decoyOwner = null;
}

/** Whether the guard is standing on its decoy right now. Read at the moment of the act. */
export function isStandingOnLeaveGuardDecoy(): boolean {
  return decoyOwner !== null;
}

/** The parts of the browser `entriesBehind` reads. `window` is one. */
export interface HistoryPosition {
  readonly navigation?: { readonly currentEntry?: { readonly index: number } | null } | undefined;
  readonly history: { readonly length: number };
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
  const index = browser.navigation?.currentEntry?.index;
  if (typeof index === 'number' && index >= 0) return index;
  return Math.max(0, browser.history.length - 1);
}

/**
 * What the guard does with a `popstate`, from where it stands:
 *
 *  - `ours`: a pop the guard asked for itself (`unwinding`), already decided;
 *  - `not-ours`: no decoy to spend, so the pop is somebody else's;
 *  - `follow-through`: the decoy was spent by Back with nothing left to
 *    protect, so the press was meant for the entry behind it: go there too;
 *  - `ask`: the decoy was spent by Back with work at stake: put it back and
 *    ask before anything is lost.
 *
 * Pure, so the history it leaves can be tested without a browser.
 */
export function decoyPop(state: {
  unwinding: boolean;
  decoy: boolean;
  armed: boolean;
}): 'ours' | 'not-ours' | 'follow-through' | 'ask' {
  if (state.unwinding) return 'ours';
  if (!state.decoy) return 'not-ours';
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
 * screen is not a departure from it.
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
  if (url.pathname === current.pathname && url.search === current.search) return null;

  return `${url.pathname}${url.search}${url.hash}`;
}
