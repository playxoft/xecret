import { afterEach, describe, expect, it } from 'vitest';

import {
  decoyPop,
  entriesBehind,
  isStandingOnLeaveGuardDecoy,
  markLeaveGuardDecoy,
} from '@/components/ui/leave-guard';
import {
  closeEnvironmentSettings,
  openEnvironmentSettings,
  openedByEnvironmentSettings,
  showEnvironmentSettingsSection,
} from './environment-settings-history';
import { environmentSettingsSectionFromQuery } from './paths';

/**
 * What the environment settings dialog leaves in the browser's history, against
 * a history that behaves like one: a stack of entries, each with its address and
 * its state; pushing drops everything forward of the current entry; a traversal
 * happens later, not during the call, and fires `popstate` when it does; and a
 * traversal past either end of the stack does nothing and fires nothing.
 *
 * The dialog is open exactly when the address says so (`?settings=`), so where
 * each step leaves the address is where it leaves the dialog.
 */

const PROJECTS = '/app/acme';
const ENVIRONMENT = '/app/acme/payments-api/production';

function browser(entries: readonly string[], { navigationApi = true } = {}) {
  const stack = entries.map((url) => ({ url, state: null as unknown }));
  let index = stack.length - 1;
  const current = () => stack[index]!;
  const traversals: number[] = [];
  const listeners: (() => void)[] = [];

  const history = {
    get state() {
      return current().state;
    },
    get length() {
      return stack.length;
    },
    pushState(data: unknown, _unused: string, url: string) {
      stack.splice(index + 1);
      stack.push({ url, state: data });
      index += 1;
    },
    replaceState(data: unknown, _unused: string, url: string) {
      stack[index] = { url, state: data };
    },
    go(delta: number) {
      traversals.push(delta);
    },
    back() {
      traversals.push(-1);
    },
  };

  const bar = {
    get location() {
      const url = new URL(current().url, 'https://xecret.test');
      return { pathname: url.pathname, search: url.search, hash: url.hash };
    },
    history,
    // The Navigation API's view of where the tab is, when the browser has it.
    navigation: navigationApi
      ? {
          get currentEntry() {
            return { index };
          },
        }
      : undefined,
  };

  return {
    bar,
    /** Listens for `popstate`, as the leave guard does. */
    onPop: (listener: () => void) => listeners.push(listener),
    /** Lets the browser carry out the traversals asked for, firing `popstate` for each. */
    settle() {
      while (traversals.length > 0) {
        const target = index + traversals.shift()!;
        if (target < 0 || target >= stack.length) continue;
        index = target;
        for (const listener of listeners) listener();
      }
    },
    /** The address the browser is at. */
    at: () => current().url,
    /** Every entry, in order. */
    entries: () => stack.map((entry) => entry.url),
    /** Which of them the browser is on. */
    position: () => index,
    /** The browser's own Back button. */
    back() {
      history.back();
      this.settle();
    },
    forward() {
      history.go(1);
      this.settle();
    },
    /** The section the dialog is open on, or `null` for closed. */
    open: () =>
      environmentSettingsSectionFromQuery(new URLSearchParams(bar.location.search).get('settings')),
  };
}

type Tab = ReturnType<typeof browser>;

/** The dialog's Settings button and close, as the dialog wires them. */
const dialog = {
  open: (tab: Tab) =>
    openEnvironmentSettings(tab.bar, { guardOnDecoy: isStandingOnLeaveGuardDecoy() }),
  close: (tab: Tab) => {
    closeEnvironmentSettings(tab.bar);
    tab.settle();
  },
};

/**
 * The secret table's `UnsavedChangesGuard`, as far as history goes, on the
 * rules it runs on (`entriesBehind`, `decoyPop`, `markLeaveGuardDecoy`): the
 * decoy pushed the first time there is work to lose, and kept after it is
 * saved; each pop answered by `decoyPop`; "leave and lose them" going back past
 * the decoy, never further than there is.
 */
function guard(tab: Tab) {
  const decoy = { current: false };
  let considered = false;
  let unwinding = false;
  let armed = false;
  let asked = false;
  const stand = (standing: boolean) => {
    decoy.current = standing;
    markLeaveGuardDecoy(decoy, standing);
  };
  const pushDecoy = () => tab.bar.history.pushState(tab.bar.history.state, '', tab.at());

  tab.onPop(() => {
    switch (decoyPop({ unwinding, decoy: decoy.current, armed })) {
      case 'ours':
        unwinding = false;
        stand(false);
        return;
      case 'not-ours':
        return;
      case 'follow-through':
        stand(false);
        unwinding = true;
        tab.bar.history.go(-1);
        return;
      case 'ask':
        pushDecoy();
        stand(true);
        asked = true;
        return;
    }
  });

  return {
    /** Something is staged in the table. */
    edit() {
      armed = true;
      if (considered) return;
      considered = true;
      if (entriesBehind(tab.bar) < 1) return;
      pushDecoy();
      stand(true);
    },
    /** It was saved. */
    save() {
      armed = false;
    },
    /** "Leave and lose them". */
    leave() {
      asked = false;
      const steps = Math.min(2, entriesBehind(tab.bar));
      if (steps < 1) return;
      unwinding = true;
      tab.bar.history.go(-steps);
      tab.settle();
    },
    asked: () => asked,
    waiting: () => unwinding,
    standing: () => decoy.current,
    unmount: () => markLeaveGuardDecoy(decoy, false),
  };
}

let mounted: ReturnType<typeof guard>[] = [];
function guarded(tab: Tab) {
  const made = guard(tab);
  mounted.push(made);
  return made;
}
afterEach(() => {
  for (const made of mounted) made.unmount();
  mounted = [];
});

describe('opening the settings', () => {
  it('adds an entry of its own, on General, so Back closes the dialog', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);

    dialog.open(tab);
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general`);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, `${ENVIRONMENT}?settings=general`]);

    tab.back();
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.open()).toBeNull();
  });

  it('opens again on Forward, and closes from there without leaving the page twice', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    dialog.open(tab);
    tab.back();
    tab.forward();
    expect(tab.open()).toBe('general');

    dialog.close(tab);
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.position()).toBe(1);
  });
});

describe('moving between sections', () => {
  it('stays in the one entry, so Back closes the dialog rather than retracing the tabs', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    dialog.open(tab);

    showEnvironmentSettingsSection(tab.bar, 'policy');
    showEnvironmentSettingsSection(tab.bar, 'danger');
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=danger`);
    expect(tab.entries()).toHaveLength(3);

    tab.back();
    expect(tab.at()).toBe(ENVIRONMENT);
  });

  it('keeps the entry marked as the dialog’s own, so closing still goes back', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    dialog.open(tab);
    showEnvironmentSettingsSection(tab.bar, 'inheritance');
    expect(openedByEnvironmentSettings(tab.bar.history.state)).toBe(true);
  });

  it('keeps whatever else the entry holds, but never Next’s own keys', () => {
    const tab = browser([PROJECTS, `${ENVIRONMENT}?settings=general`]);
    tab.bar.history.replaceState({ __NA: true, scroll: 120 }, '', tab.at());

    showEnvironmentSettingsSection(tab.bar, 'policy');
    // Next copies its keys into the entry itself; handed back, they would tell
    // it the call was its own, and the router would never hear of the change.
    expect(tab.bar.history.state).toEqual({ scroll: 120 });
  });
});

describe('closing the settings', () => {
  it('returns to the environment page it opened over, with history as it was before', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    dialog.open(tab);
    showEnvironmentSettingsSection(tab.bar, 'encryption');

    dialog.close(tab);
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.position()).toBe(1);
    // Back from the page is where it was before the dialog opened.
    tab.back();
    expect(tab.at()).toBe(PROJECTS);
  });

  it('opened from a link straight to a section, lands on the page in the same entry', () => {
    // The read-alert digest, a bookmark, a link in a chat: the entry is the
    // link's, and there is nothing behind it that belongs to the dialog.
    const tab = browser([PROJECTS, `${ENVIRONMENT}?settings=policy`]);
    expect(tab.open()).toBe('policy');

    dialog.close(tab);
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT]);
  });

  it('in a tab that opened on the link, stays on the page instead of leaving the site', () => {
    const tab = browser([`${ENVIRONMENT}?settings=danger`]);
    dialog.close(tab);
    expect(tab.entries()).toEqual([ENVIRONMENT]);
  });

  it('keeps every other part of the address', () => {
    const tab = browser([PROJECTS, `${ENVIRONMENT}?view=all#DB_URL`]);
    dialog.open(tab);
    expect(tab.at()).toBe(`${ENVIRONMENT}?view=all&settings=general#DB_URL`);

    dialog.close(tab);
    expect(tab.at()).toBe(`${ENVIRONMENT}?view=all#DB_URL`);
  });
});

/**
 * The leave guard's decoy: a duplicate of the page's entry, pushed the first
 * time there is work to lose and stood on from then on, saved or not. A pop
 * that lands below it is the guard's Back press to answer.
 */
describe('with the leave guard standing on its decoy', () => {
  it('takes the current entry instead of adding one over the decoy', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);

    dialog.open(tab);
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general`);
    expect(tab.entries()).toHaveLength(3);
    expect(openedByEnvironmentSettings(tab.bar.history.state)).toBe(false);
  });

  it('and with the work saved, keeps the decoy for the next edit: open, close, edit, Back asks', () => {
    // The case that lost work: saved, so nothing is armed, but the decoy stays.
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();
    table.save();

    dialog.open(tab);
    showEnvironmentSettingsSection(tab.bar, 'policy');
    dialog.close(tab);
    // The decoy is where the guard left it, and nothing is forward of it.
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);
    expect(tab.position()).toBe(2);
    expect(table.standing()).toBe(true);

    // A new edit, then Back: asked, on the page, with the work still there.
    table.edit();
    tab.back();
    expect(table.asked()).toBe(true);
    expect(tab.at()).toBe(ENVIRONMENT);

    // And "leave and lose them" does leave, to where the page was opened from.
    table.leave();
    expect(tab.at()).toBe(PROJECTS);
  });

  it('would have spent the decoy by adding an entry over it, and the next edit left unasked', () => {
    // The same steps with the entry pushed regardless, to pin why it is not.
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();
    table.save();

    openEnvironmentSettings(tab.bar, { guardOnDecoy: false });
    dialog.close(tab);
    // The pop back onto the decoy read as Back pressed to leave: it followed
    // through to the page's entry and never pushed a decoy again.
    expect(table.standing()).toBe(false);
    expect(tab.position()).toBe(1);

    table.edit();
    tab.back();
    expect(table.asked()).toBe(false);
    expect(tab.at()).toBe(PROJECTS);
  });

  it('with work at stake, closes without a pop, and Back from the page is asked', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();

    dialog.open(tab);
    dialog.close(tab);
    expect(table.asked()).toBe(false);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);

    tab.back();
    expect(table.asked()).toBe(true);
    expect(tab.at()).toBe(ENVIRONMENT);
  });

  it('leaves Back from the open dialog to the guard, because Back from there leaves the page', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();

    dialog.open(tab);
    tab.back();
    // Asked, and the dialog closed under the question: the address has no section.
    expect(table.asked()).toBe(true);
    expect(tab.open()).toBeNull();
    expect(tab.at()).toBe(ENVIRONMENT);
  });
});

/**
 * Opening and closing with Back leaves the dialog's entry forward of the page.
 * `history.length` counts it, and a guard that armed a decoy on that count had
 * nowhere for "leave and lose them" to go.
 */
describe('the entry a closed dialog leaves forward of the page', () => {
  it('is not counted as somewhere to go back to', () => {
    const tab = browser([ENVIRONMENT]);
    dialog.open(tab);
    dialog.close(tab);
    expect(tab.position()).toBe(0);
    expect(tab.bar.history.length).toBe(2);

    expect(entriesBehind(tab.bar)).toBe(0);

    // So the guard arms no decoy, and Back is the no-op it already was.
    const table = guarded(tab);
    table.edit();
    expect(table.standing()).toBe(false);
    expect(tab.entries()).toEqual([ENVIRONMENT, `${ENVIRONMENT}?settings=general`]);
  });

  it('without the Navigation API, leaves the guard going back no further than there is', () => {
    const tab = browser([ENVIRONMENT], { navigationApi: false });
    dialog.open(tab);
    dialog.close(tab);

    // Counted by `history.length` alone, the forward entry reads as one behind.
    const table = guarded(tab);
    table.edit();
    expect(table.standing()).toBe(true);

    tab.back();
    expect(table.asked()).toBe(true);
    table.leave();
    // One step, not the two there never were, and nothing left waiting for a
    // pop that would never come to swallow the next Back press.
    expect(table.waiting()).toBe(false);
    expect(tab.position()).toBe(0);
  });
});
