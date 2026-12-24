import { describe, expect, it } from 'vitest';

import {
  closeEnvironmentSettings,
  openEnvironmentSettings,
  openedByEnvironmentSettings,
  showEnvironmentSettingsSection,
} from './environment-settings-history';
import type { AddressBar } from './environment-settings-history';
import { environmentSettingsSectionFromQuery } from './paths';

/**
 * What the environment settings dialog leaves in the browser's history, against
 * a history that behaves like one: a stack of entries, each with its address and
 * its state, where pushing drops everything forward of the current entry.
 *
 * The dialog is open exactly when the address says so (`?settings=`), so where
 * each step leaves the address is where it leaves the dialog.
 */

const PROJECTS = '/app/acme';
const ENVIRONMENT = '/app/acme/payments-api/production';

function browser(entries: readonly string[]) {
  const stack = entries.map((url) => ({ url, state: null as unknown }));
  let index = stack.length - 1;
  const current = () => stack[index]!;

  const bar: AddressBar = {
    get location() {
      const url = new URL(current().url, 'https://xecret.test');
      return { pathname: url.pathname, search: url.search, hash: url.hash };
    },
    history: {
      get state() {
        return current().state;
      },
      pushState(data, _unused, url) {
        stack.splice(index + 1);
        stack.push({ url, state: data });
        index += 1;
      },
      replaceState(data, _unused, url) {
        stack[index] = { url, state: data };
      },
      back() {
        if (index > 0) index -= 1;
      },
    },
  };

  return {
    bar,
    /** The address the browser is at. */
    at: () => current().url,
    /** Every entry, in order. */
    entries: () => stack.map((entry) => entry.url),
    /** Which of them the browser is on. */
    position: () => index,
    /** The browser's own Back and Forward buttons. */
    back: () => bar.history.back(),
    forward: () => {
      if (index < stack.length - 1) index += 1;
    },
    /** The section the dialog is open on, or `null` for closed. */
    open: () =>
      environmentSettingsSectionFromQuery(new URLSearchParams(bar.location.search).get('settings')),
  };
}

describe('opening the settings', () => {
  it('adds an entry of its own, on General, so Back closes the dialog', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);

    openEnvironmentSettings(tab.bar, { guardArmed: false });
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general`);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, `${ENVIRONMENT}?settings=general`]);

    tab.back();
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.open()).toBeNull();
  });

  it('opens again on Forward, and closes from there without leaving the page twice', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    openEnvironmentSettings(tab.bar, { guardArmed: false });
    tab.back();
    tab.forward();
    expect(tab.open()).toBe('general');

    closeEnvironmentSettings(tab.bar);
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.position()).toBe(1);
  });
});

describe('moving between sections', () => {
  it('stays in the one entry, so Back closes the dialog rather than retracing the tabs', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    openEnvironmentSettings(tab.bar, { guardArmed: false });

    showEnvironmentSettingsSection(tab.bar, 'policy');
    showEnvironmentSettingsSection(tab.bar, 'danger');
    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=danger`);
    expect(tab.entries()).toHaveLength(3);

    tab.back();
    expect(tab.at()).toBe(ENVIRONMENT);
  });

  it('keeps the entry marked as the dialog’s own, so closing still goes back', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    openEnvironmentSettings(tab.bar, { guardArmed: false });
    showEnvironmentSettingsSection(tab.bar, 'inheritance');
    expect(openedByEnvironmentSettings(tab.bar.history.state)).toBe(true);
  });
});

describe('closing the settings', () => {
  it('returns to the environment page it opened over, with history as it was before', () => {
    const tab = browser([PROJECTS, ENVIRONMENT]);
    openEnvironmentSettings(tab.bar, { guardArmed: false });
    showEnvironmentSettingsSection(tab.bar, 'encryption');

    closeEnvironmentSettings(tab.bar);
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

    closeEnvironmentSettings(tab.bar);
    expect(tab.at()).toBe(ENVIRONMENT);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT]);
  });

  it('in a tab that opened on the link, stays on the page instead of leaving the site', () => {
    const tab = browser([`${ENVIRONMENT}?settings=danger`]);
    closeEnvironmentSettings(tab.bar);
    expect(tab.entries()).toEqual([ENVIRONMENT]);
  });

  it('keeps every other part of the address', () => {
    const tab = browser([PROJECTS, `${ENVIRONMENT}?view=all#DB_URL`]);
    openEnvironmentSettings(tab.bar, { guardArmed: false });
    expect(tab.at()).toBe(`${ENVIRONMENT}?view=all&settings=general#DB_URL`);

    closeEnvironmentSettings(tab.bar);
    expect(tab.at()).toBe(`${ENVIRONMENT}?view=all#DB_URL`);
  });
});

/**
 * The secret table's `UnsavedChangesGuard` stands on a duplicate entry of its
 * own while it holds staged edits, and reads a pop onto that entry as Back
 * pressed to leave the page.
 */
describe('with unsaved work on the page', () => {
  /** The page with the guard's duplicate entry on top, as the guard leaves it. */
  const guarded = () => browser([PROJECTS, ENVIRONMENT, ENVIRONMENT]);

  it('takes the current entry instead of adding one over the guard’s', () => {
    const tab = guarded();
    openEnvironmentSettings(tab.bar, { guardArmed: true });

    expect(tab.at()).toBe(`${ENVIRONMENT}?settings=general`);
    expect(tab.entries()).toHaveLength(3);
    expect(openedByEnvironmentSettings(tab.bar.history.state)).toBe(false);
  });

  it('closes without a pop, leaving the guard’s entry where the guard left it', () => {
    const tab = guarded();
    openEnvironmentSettings(tab.bar, { guardArmed: true });
    showEnvironmentSettingsSection(tab.bar, 'policy');

    closeEnvironmentSettings(tab.bar);
    expect(tab.entries()).toEqual([PROJECTS, ENVIRONMENT, ENVIRONMENT]);
    expect(tab.position()).toBe(2);
  });

  it('has to: an entry of its own closes with a pop, which lands on the guard’s entry', () => {
    const tab = guarded();
    openEnvironmentSettings(tab.bar, { guardArmed: false });
    expect(tab.position()).toBe(3);

    closeEnvironmentSettings(tab.bar);
    // A pop onto the guard's entry: what the guard reads as Back pressed to
    // leave the page, and answers with "leave and lose them?".
    expect(tab.position()).toBe(2);
  });
});
