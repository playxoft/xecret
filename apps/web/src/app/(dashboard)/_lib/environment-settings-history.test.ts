import { afterEach, describe, expect, it } from 'vitest';

import {
  backOnDecoy,
  currentEntryIndex,
  decoyPop,
  decoyState,
  entriesBehind,
  isDecoyState,
  isLeaveGuardDecoyExposed,
  isOwnPop,
  markLeaveGuardDecoyExposed,
  stepsToLeave,
} from '@/components/ui/leave-guard';
import {
  closeEnvironmentSettings,
  leaveDeletedEnvironment,
  openEnvironmentSettings,
  openedByEnvironmentSettings,
  showEnvironmentSettingsFor,
  showEnvironmentSettingsSection,
} from './environment-settings-history';
import { environmentSettingsSectionFromQuery } from './paths';

/**
 * What the environment settings dialog leaves in the browser's history, against
 * a history that behaves like one: a stack of entries, each with its address and
 * its state; pushing drops everything forward of the current entry; a traversal
 * happens later, not during the call, and fires `popstate` when it does; a
 * traversal past either end of the stack does nothing and fires nothing; and
 * the state of an entry survives a reload.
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
  const listeners = new Set<() => void>();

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
    // The Navigation API's view of the tab, when the browser has it.
    navigation: navigationApi
      ? {
          get currentEntry() {
            return { index };
          },
          entries: () => stack.map((entry) => ({ url: `https://xecret.test${entry.url}` })),
        }
      : undefined,
  };

  return {
    bar,
    /** Listens for `popstate`, as the leave guard does. Returns the way to stop. */
    onPop: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Lets the browser carry out the traversals asked for, firing `popstate` for each. */
    settle() {
      while (traversals.length > 0) {
        const target = index + traversals.shift()!;
        if (target < 0 || target >= stack.length) continue;
        index = target;
        for (const listener of [...listeners]) listener();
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
    openEnvironmentSettings(tab.bar, { decoyExposed: isLeaveGuardDecoyExposed() }),
  close: (tab: Tab) => {
    closeEnvironmentSettings(tab.bar);
    tab.settle();
  },
};

/**
 * The secret table's `UnsavedChangesGuard`, as far as history goes, on the
 * rules it runs on (`entriesBehind`, `decoyPop`, `isOwnPop`, `backOnDecoy`,
 * `stepsToLeave`, `markLeaveGuardDecoyExposed`): a decoy left by a reload
 * adopted on mount; the decoy pushed the first time there is work to lose, at
 * an index it keeps, and kept after the work is saved; each pop answered by
 * `decoyPop`; "leave and lose them" going back to the nearest other page; and
 * a traversal of its own that lands on this page again arming it again. Its
 * timers run when the test says a second has gone by.
 */
function guard(tab: Tab) {
  const decoy: { current: { at: number | null } | null } = { current: null };
  let considered = false;
  let unwinding: { target: number | null; from: string; timer: number | null } | null = null;
  let armed = false;
  let asked = false;
  const timers = new Map<number, () => void>();
  let nextTimer = 1;

  const stand = (standing: boolean) => {
    decoy.current = standing ? { at: currentEntryIndex(tab.bar) } : null;
    markLeaveGuardDecoyExposed(decoy, decoy.current !== null && decoy.current.at === null);
  };
  const pushDecoy = () => {
    tab.bar.history.pushState(decoyState(tab.bar.history.state), '', tab.at());
    stand(true);
  };
  const armDecoy = () => {
    considered = true;
    if (entriesBehind(tab.bar) < 1) return;
    pushDecoy();
  };
  const unwind = (steps: number) => {
    if (steps < 1) return;
    const index = currentEntryIndex(tab.bar);
    const pending = {
      target: index !== null && index - steps >= 0 ? index - steps : null,
      from: tab.bar.location.pathname,
      timer: null as number | null,
    };
    if (pending.target === null) {
      const id = nextTimer++;
      timers.set(id, () => {
        if (unwinding === pending) unwinding = null;
      });
      pending.timer = id;
    }
    unwinding = pending;
    tab.bar.history.go(-steps);
  };

  if (isDecoyState(tab.bar.history.state)) {
    considered = true;
    stand(true);
  }

  const stop = tab.onPop(() => {
    const landedAt = currentEntryIndex(tab.bar);
    const pending = unwinding;
    switch (
      decoyPop({
        own: isOwnPop(pending, landedAt),
        decoy: decoy.current !== null,
        backOnDecoy: backOnDecoy(decoy.current?.at ?? null, landedAt),
        armed,
      })
    ) {
      case 'ours':
        if (pending?.timer != null) timers.delete(pending.timer);
        unwinding = null;
        stand(false);
        if (pending !== null && tab.bar.location.pathname === pending.from) {
          considered = false;
          if (armed) armDecoy();
        }
        return;
      case 'not-ours':
        return;
      case 'follow-through':
        stand(false);
        unwind(1);
        return;
      case 'ask':
        pushDecoy();
        asked = true;
        return;
    }
  });

  return {
    /** Something is staged in the table. */
    edit() {
      armed = true;
      if (!considered) armDecoy();
    },
    /** It was saved. */
    save() {
      armed = false;
    },
    /** "Leave and lose them", and the browser carrying it out unless told to wait. */
    leave({ settle = true } = {}) {
      asked = false;
      unwind(stepsToLeave(tab.bar));
      if (settle) tab.settle();
    },
    asked: () => asked,
    waiting: () => unwinding !== null,
    standing: () => decoy.current !== null,
    timers: () => timers.size,
    /** A second goes by. */
    tick() {
      for (const run of [...timers.values()]) run();
      timers.clear();
    },
    unmount() {
      stop();
      markLeaveGuardDecoyExposed(decoy, false);
    },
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
 * that lands below it is the guard's Back press to answer. With the Navigation
 * API the guard knows where it is, so the dialog's entry can go over it.
 */
describe('over the leave guard’s decoy, with the Navigation API', () => {
  it('adds the dialog’s entry over the decoy, and Back closes the dialog, work saved', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();
    table.save();

    dialog.open(tab);
    expect(tab.entries()).toEqual([
      PROJECTS,
      ENVIRONMENT,
      ENVIRONMENT,
      `${ENVIRONMENT}?settings=general`,
    ]);

    // Back lands on the decoy: a return, so the page stays and the dialog closes.
    tab.back();
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.open()).toBeNull();
    expect(table.standing()).toBe(true);
    expect(table.asked()).toBe(false);
  });

  it('keeps the decoy for the next edit: Back asks, and leave goes to the page before', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();
    table.save();

    dialog.open(tab);
    showEnvironmentSettingsSection(tab.bar, 'policy');
    dialog.close(tab);
    expect(table.standing()).toBe(true);

    table.edit();
    tab.back();
    expect(table.asked()).toBe(true);
    expect(tab.at()).toBe(ENVIRONMENT);

    table.leave();
    expect(tab.at()).toBe(PROJECTS);
  });

  it('with work at stake, Back from the dialog closes it without asking', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();

    dialog.open(tab);
    tab.back();
    expect(table.asked()).toBe(false);
    expect(tab.open()).toBeNull();
    // And Back from the page is asked, as it should be.
    tab.back();
    expect(table.asked()).toBe(true);
  });
});

describe('over a decoy the guard cannot recognise, without the Navigation API', () => {
  const unseen = () => browser([PROJECTS, ENVIRONMENT], { navigationApi: false });

  it('takes the current entry instead of adding one over the decoy', () => {
    const tab = unseen();
    const table = guarded(tab);
    table.edit();
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);

    dialog.open(tab);
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general`);
    expect(tab.entries()).toHaveLength(3);
    expect(openedByEnvironmentSettings(tab.bar.history.state)).toBe(false);
    // The guard's mark on its decoy is kept through the replace.
    expect(isDecoyState(tab.bar.history.state)).toBe(true);
  });

  it('and with the work saved, keeps the decoy for the next edit: open, close, edit, Back asks', () => {
    const tab = unseen();
    const table = guarded(tab);
    table.edit();
    table.save();

    dialog.open(tab);
    showEnvironmentSettingsSection(tab.bar, 'policy');
    dialog.close(tab);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);
    expect(table.standing()).toBe(true);

    table.edit();
    tab.back();
    expect(table.asked()).toBe(true);
    table.leave();
    expect(tab.at()).toBe(PROJECTS);
  });

  it('would have been asked "leave and lose them?" for closing the dialog, had it added its entry', () => {
    // The same steps with the entry pushed regardless, to pin why it is not:
    // the pop back onto a decoy the guard cannot recognise reads as Back off it.
    const tab = unseen();
    const table = guarded(tab);
    table.edit();

    openEnvironmentSettings(tab.bar, { decoyExposed: false });
    dialog.close(tab);
    expect(table.asked()).toBe(true);
  });

  it('and even so never leaves the next edit unguarded, the work saved or not', () => {
    // Pushed regardless with the work saved: the guard follows through onto
    // this page, which arms it again rather than standing it down for good.
    const tab = unseen();
    const table = guarded(tab);
    table.edit();
    table.save();

    openEnvironmentSettings(tab.bar, { decoyExposed: false });
    dialog.close(tab);
    expect(tab.at()).toBe(ENVIRONMENT);

    table.edit();
    tab.back();
    expect(table.asked()).toBe(true);
  });
});

/**
 * A duplicate of the page left behind in history: by a reload while standing
 * on the decoy, or by a decoy whose mark was lost. "Leave and lose them" that
 * landed on one left the page standing with nothing guarding it.
 */
describe('a duplicate of the page left in history', () => {
  it('is adopted as the decoy by the guard that comes back up on it after a reload', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const before = guarded(tab);
    before.edit();
    before.save();
    before.unmount();

    // Reloaded on the decoy: a new guard, the same entry, its mark intact.
    const table = guarded(tab);
    expect(table.standing()).toBe(true);

    table.edit();
    // Adopted, not doubled.
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);
    tab.back();
    expect(table.asked()).toBe(true);
    table.leave();
    expect(tab.at()).toBe(PROJECTS);
  });

  it('is gone past when leaving, to the nearest entry that is another page', () => {
    const tab = browser([PROJECTS, ENVIRONMENT, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();

    tab.back();
    expect(table.asked()).toBe(true);
    table.leave();
    expect(tab.at()).toBe(PROJECTS);
  });

  it('without the Navigation API, arms the guard again when leaving lands on it with work at stake', () => {
    const tab = browser([PROJECTS, ENVIRONMENT, ENVIRONMENT], { navigationApi: false });
    const table = guarded(tab);
    table.edit();

    tab.back();
    table.leave();
    // Two back landed on the duplicate, still this page: armed again, not
    // stood down, so the next Back is asked rather than leaving the work.
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(table.standing()).toBe(true);
    tab.back();
    expect(table.asked()).toBe(true);
  });
});

describe('a traversal of the guard’s own', () => {
  it('with the Navigation API, is known by where it lands, however late, with no timer', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    const table = guarded(tab);
    table.edit();
    tab.back();

    table.leave({ settle: false });
    expect(table.timers()).toBe(0);
    // The pop arrives long after: still the guard's, so nothing is pushed or asked.
    table.tick();
    tab.settle();
    expect(tab.at()).toBe(PROJECTS);
    expect(table.asked()).toBe(false);
    expect(table.waiting()).toBe(false);
  });

  it('without it, stops its timer when its pop arrives, so the timer cannot end a later one', () => {
    const tab = browser([PROJECTS, ENVIRONMENT], { navigationApi: false });
    const table = guarded(tab);
    table.edit();
    tab.back();

    table.leave({ settle: false });
    expect(table.timers()).toBe(1);
    tab.settle();
    expect(table.timers()).toBe(0);
    expect(table.waiting()).toBe(false);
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
    // pop that would never come to swallow the next Back press. It landed on
    // this page, with the work still at stake, so the guard stands again.
    expect(table.waiting()).toBe(false);
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(table.standing()).toBe(true);
  });
});

describe('leaving the settings of an environment just deleted', () => {
  // The project's own address shows its default environment, and stays
  // mounted when the environment it showed is deleted from its settings.
  const PROJECT = '/app/acme/payments-api';
  const ORGANISATION = '/app/acme';

  function leave(tab: Tab, atProjectAddress: boolean) {
    const calls: string[] = [];
    leaveDeletedEnvironment(tab.bar, {
      atProjectAddress,
      projectHref: PROJECT,
      replace: (href) => void calls.push(`replace ${href}`),
      refresh: () => void calls.push('refresh'),
    });
    return calls;
  }

  it('on the project’s address, closes the settings and only then reads the project again', () => {
    const tab = browser([ORGANISATION, PROJECT]);
    dialog.open(tab);
    tab.bar.history.replaceState(tab.bar.history.state, '', `${PROJECT}?settings=danger`);

    const calls = leave(tab, true);
    // The close is asked for before the re-read, so the environment the
    // address moves on to never mounts under `?settings=danger`.
    expect(calls).toEqual(['refresh']);
    tab.settle();
    expect(tab.at()).toBe(PROJECT);
    expect(tab.open()).toBeNull();
  });

  it('leaves no entry behind that Back would reopen the danger section from', () => {
    const tab = browser([ORGANISATION, PROJECT]);
    dialog.open(tab);
    tab.bar.history.replaceState(tab.bar.history.state, '', `${PROJECT}?settings=danger`);
    leave(tab, true);
    tab.settle();

    // Nothing at or behind where the browser is has the settings open. (The
    // entry the close stepped back off is forward of it, as after any close:
    // only Forward reaches it.)
    const behind = tab.entries().slice(0, tab.position() + 1);
    expect(behind.filter((entry) => entry.includes('settings='))).toEqual([]);
    tab.back();
    expect(tab.at()).toBe(ORGANISATION);
    expect(tab.open()).toBeNull();
  });

  it('when the settings were opened by a link, takes them off the address in place', () => {
    const tab = browser([ORGANISATION, `${PROJECT}?settings=danger`]);
    leave(tab, true);
    tab.settle();
    expect(tab.entries()).toEqual([ORGANISATION, PROJECT]);
    expect(tab.open()).toBeNull();
  });

  it('from the deleted environment’s own address, goes to the project’s in place', () => {
    const tab = browser([ORGANISATION, ENVIRONMENT]);
    dialog.open(tab);
    expect(leave(tab, false)).toEqual([`replace ${PROJECT}`]);
  });
});

describe('switching whose settings are open, from the selector at the top', () => {
  it('stays in the one entry, keeping the section, so Back still closes the dialog', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    dialog.open(tab);
    showEnvironmentSettingsSection(tab.bar, 'policy');

    showEnvironmentSettingsFor(tab.bar, 'staging', 'policy');
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=policy&settingsEnv=staging`);
    expect(tab.entries()).toHaveLength(3);
    expect(openedByEnvironmentSettings(tab.bar.history.state)).toBe(true);

    // Back to the page's own environment, which the address then does not name.
    showEnvironmentSettingsFor(tab.bar, null, 'policy');
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=policy`);

    tab.back();
    expect(tab.at()).toBe(ENVIRONMENT);
  });

  it('keeps the environment when the section moves, and drops it when the dialog closes', () => {
    const tab = browser([PROJECTS, `${ENVIRONMENT}?envs=all&settings=general&settingsEnv=staging`]);
    showEnvironmentSettingsSection(tab.bar, 'danger');
    expect(tab.at()).toBe(`${ENVIRONMENT}?envs=all&settings=danger&settingsEnv=staging`);
    dialog.close(tab);
    expect(tab.at()).toBe(`${ENVIRONMENT}?envs=all`);
  });

  it('opens on the page’s own environment, dropping one an older entry left behind', () => {
    const tab = browser([PROJECTS, `${ENVIRONMENT}?settingsEnv=staging`]);
    openEnvironmentSettings(tab.bar, { decoyExposed: false });
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general`);
    openEnvironmentSettings(tab.bar, { decoyExposed: false, environment: 'staging' });
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general&settingsEnv=staging`);
  });
});
