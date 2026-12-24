import { withEnvironmentSettings } from './paths';
import type { EnvironmentSettingsSection } from './paths';

/**
 * How the environment settings dialog moves the address bar.
 *
 * The open section is the address's (`?settings=policy`, see
 * `ENVIRONMENT_SETTINGS_SECTIONS`), written with the browser's own
 * `pushState` and `replaceState`. Next's router follows both into
 * `useSearchParams` without asking the server for anything, so opening the
 * dialog is instant and the environment page under it is not rendered again:
 * its filters, its revealed values and its scroll position are where they
 * were when it closes.
 *
 * ── Opening adds an entry; nothing else does ──
 * So Back closes the dialog, which is what a dialog that has an address should
 * do, and the browser's Forward opens it again. Moving between sections
 * replaces the entry rather than adding one: Back from Policy closes the
 * dialog instead of stepping through every section looked at on the way.
 *
 * ── Closing undoes the opening ──
 * When the entry under the dialog is the one opening it added, closing is
 * `history.back()`, which leaves the stack as it was before the dialog opened.
 * Replacing the address instead would leave the page in history twice, and
 * the next Back would appear to do nothing. The entry is marked in its history
 * state, which survives a reload, so the question is answered by the entry
 * itself rather than by anything this tab remembers. An entry the dialog did
 * not add (a link from an email, a bookmark, a tab opened on the address) is
 * closed by replacing the address with the page's own: there is nothing behind
 * it that belongs to the dialog.
 *
 * ── Except while unsaved work is on the page ──
 * The secret table's `UnsavedChangesGuard` stands on a duplicate history entry
 * of its own while it holds staged edits, and reads a pop onto it as somebody
 * pressing Back to leave the page. A dialog that pushed its entry over the
 * guard's and then closed with `back()` would land on that entry and be asked
 * "leave and lose them?" for closing a dialog. So while the guard is armed the
 * dialog takes the current entry instead of adding one, and closes by
 * replacing it back: the guard's entry is exactly where the guard left it, and
 * Back is the guard's question, as it should be, because Back then does leave
 * the page.
 *
 * Plain functions over the parts of `window` they use, so the history they
 * leave behind can be tested without a browser.
 */

/** The parts of `window` the dialog's address needs. `window` is one. */
export interface AddressBar {
  readonly location: { readonly pathname: string; readonly search: string; readonly hash: string };
  readonly history: {
    readonly state: unknown;
    pushState(data: unknown, unused: string, url: string): void;
    replaceState(data: unknown, unused: string, url: string): void;
    back(): void;
  };
}

/** The key in an entry's history state that says the dialog added the entry. */
export const OPENED_BY_ENVIRONMENT_SETTINGS = 'xecretEnvironmentSettings';

/**
 * The state the dialog writes with an entry. A fresh object each time: Next
 * copies its own router state into whatever it is handed, and an object
 * shared between entries would carry one entry's copy into the next.
 */
function stateFor(openedHere: boolean): Record<string, true> | null {
  return openedHere ? { [OPENED_BY_ENVIRONMENT_SETTINGS]: true } : null;
}

/** Whether the entry the browser is on is one the dialog added when it opened. */
export function openedByEnvironmentSettings(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[OPENED_BY_ENVIRONMENT_SETTINGS] === true
  );
}

/**
 * Opens the settings on `section`, General unless another is named.
 *
 * `guardArmed` is whether unsaved work is being guarded on the page, read at
 * the moment of the click (`isLeaveGuardArmed`); see the header for why it
 * changes how the dialog opens.
 */
export function openEnvironmentSettings(
  bar: AddressBar,
  {
    section = 'general',
    guardArmed,
  }: { section?: EnvironmentSettingsSection; guardArmed: boolean },
): void {
  const url = withEnvironmentSettings(bar.location, section);
  if (guardArmed) bar.history.replaceState(stateFor(false), '', url);
  else bar.history.pushState(stateFor(true), '', url);
}

/** Moves the open dialog to another section, in the same history entry. */
export function showEnvironmentSettingsSection(
  bar: AddressBar,
  section: EnvironmentSettingsSection,
): void {
  bar.history.replaceState(
    stateFor(openedByEnvironmentSettings(bar.history.state)),
    '',
    withEnvironmentSettings(bar.location, section),
  );
}

/** Closes the settings, back to the environment page as it was before they opened. */
export function closeEnvironmentSettings(bar: AddressBar): void {
  if (openedByEnvironmentSettings(bar.history.state)) {
    bar.history.back();
    return;
  }
  bar.history.replaceState(stateFor(false), '', withEnvironmentSettings(bar.location, null));
}
