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
 * ── Except over a leave guard decoy it cannot recognise ──
 * The secret table's `UnsavedChangesGuard` pushes a duplicate history entry of
 * its own, its decoy, the first time there is staged work to lose, and stands
 * on it from then on, after the work is saved too. It reads a pop that lands
 * below the decoy as Back pressed to leave the page. With the Navigation API it
 * knows where the decoy is, so the dialog's pop back onto it is a return, and
 * the dialog adds its entry as anywhere else. Without the API, a pop back onto
 * the decoy looks like one off it: the guard would take it for the decoy
 * spent, asking "leave and lose them?" for closing a dialog, or, with the work
 * saved, going back once more off the page and arming no decoy again. So while
 * the guard says its decoy is exposed (`isLeaveGuardDecoyExposed`) the dialog
 * takes the current entry instead of adding one, and closes by replacing it
 * back. The decoy is then exactly where the guard left it, and Back from the
 * open dialog is the guard's to answer, because Back from there leaves the
 * page. The entry's other state, the guard's mark on its decoy included, is
 * kept by every replace (see below).
 *
 * ── Whose history state ──
 * The dialog writes one key of its own. A replace keeps every other key the
 * entry holds, except Next's, which Next copies into the entry itself and which
 * would tell it the call was its own if they were passed back. A push starts a
 * new entry, which inherits nobody's.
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
 * The state the dialog writes with an entry: `kept`'s keys, Next's left out,
 * and its own marker when it added the entry. A fresh object each time: Next
 * copies its own router state into whatever it is handed, and an object shared
 * between entries would carry one entry's copy into the next.
 *
 * Next names its keys with a leading underscore (`__NA`, `_N`,
 * `__PRIVATE_NEXTJS_INTERNALS_TREE`) and skips its router update for a call
 * that carries one, taking it for its own; so none is passed back.
 */
function stateFor(kept: unknown, openedHere: boolean): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  if (typeof kept === 'object' && kept !== null) {
    for (const [key, value] of Object.entries(kept)) {
      if (!key.startsWith('_') && key !== OPENED_BY_ENVIRONMENT_SETTINGS) state[key] = value;
    }
  }
  if (openedHere) state[OPENED_BY_ENVIRONMENT_SETTINGS] = true;
  return state;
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
 * `decoyExposed` is whether the leave guard stands on a decoy it cannot
 * recognise again, read at the moment of the click
 * (`isLeaveGuardDecoyExposed`); see the header for why it changes how the
 * dialog opens.
 */
export function openEnvironmentSettings(
  bar: AddressBar,
  {
    section = 'general',
    decoyExposed,
    environment = null,
  }: {
    section?: EnvironmentSettingsSection;
    decoyExposed: boolean;
    /**
     * Whose settings, where it is not the page's own environment (the first
     * shown, over several). `null`, the default, opens on the page's own and
     * drops anything an older entry left in the address.
     */
    environment?: string | null;
  },
): void {
  const url = withEnvironmentSettings(bar.location, section, environment);
  if (decoyExposed) bar.history.replaceState(stateFor(bar.history.state, false), '', url);
  else bar.history.pushState(stateFor(null, true), '', url);
}

/** Moves the open dialog to another section, in the same history entry. */
export function showEnvironmentSettingsSection(
  bar: AddressBar,
  section: EnvironmentSettingsSection,
): void {
  const state = bar.history.state;
  bar.history.replaceState(
    stateFor(state, openedByEnvironmentSettings(state)),
    '',
    withEnvironmentSettings(bar.location, section),
  );
}

/**
 * Moves the open dialog to another environment's settings, on `section`, in
 * the same history entry: the selector at the top of the dialog. `null` is
 * the page's own environment, which the address then does not name.
 *
 * In the same entry, as a move between sections is, so Back closes the dialog
 * rather than stepping through every environment looked at on the way.
 */
export function showEnvironmentSettingsFor(
  bar: AddressBar,
  environment: string | null,
  section: EnvironmentSettingsSection,
): void {
  const state = bar.history.state;
  bar.history.replaceState(
    stateFor(state, openedByEnvironmentSettings(state)),
    '',
    withEnvironmentSettings(bar.location, section, environment),
  );
}

/** Closes the settings, back to the environment page as it was before they opened. */
export function closeEnvironmentSettings(bar: AddressBar): void {
  const state = bar.history.state;
  if (openedByEnvironmentSettings(state)) {
    bar.history.back();
    return;
  }
  bar.history.replaceState(stateFor(state, false), '', withEnvironmentSettings(bar.location, null));
}

/**
 * Leaves the settings of an environment just deleted from them.
 *
 * On the project's own address the page stays where it is: the settings close
 * as their close button closes them, off the entry they added or by replacing
 * it, so no entry is left that would open them again, and Back never lands on
 * the danger section of whichever environment the address shows next. Only
 * then is the project read again (`refresh`); the address moves on to its next
 * default once the deleted environment has left the listing and the settings
 * are closed, whichever of the two happens first (see
 * `projectAddressEnvironment`).
 *
 * From the deleted environment's own address the page goes to the project's,
 * in place of the entry the settings are open on (`replace`), so Back does not
 * reopen the settings of an environment that is gone.
 */
export function leaveDeletedEnvironment(
  bar: AddressBar,
  page: {
    atProjectAddress: boolean;
    projectHref: string;
    replace: (href: string) => void;
    refresh: () => void;
  },
): void {
  if (page.atProjectAddress) {
    closeEnvironmentSettings(bar);
    page.refresh();
    return;
  }
  page.replace(page.projectHref);
}
