import { describe, expect, it, vi } from 'vitest';

import {
  capsuleClickIntent,
  capsuleKeyToggles,
  defaultEnvironment,
  environmentAddress,
  interceptCapsuleClick,
  interceptCapsuleKey,
  listNames,
  parseEnvsParam,
  projectAddressEnvironment,
  resolveView,
  toggleShown,
  viewHref,
} from './environment-view';
import type { CapsuleClickFlags } from './environment-view';

/**
 * The rules behind a project's page: which environments the address shows,
 * how that is written, what a click on a capsule means, and which environment
 * a project's own address shows.
 */

const env = (slug: string, sortOrder: number) => ({ slug, sortOrder });
const DEFAULTS = [env('development', 0), env('staging', 1), env('production', 2)];
const href = (slug: string) => `/app/acme/api/${slug}`;

describe('reading ?envs=', () => {
  it('is the single view when absent or empty', () => {
    expect(parseEnvsParam(null)).toEqual({ kind: 'single' });
    expect(parseEnvsParam(undefined)).toEqual({ kind: 'single' });
    expect(parseEnvsParam('')).toEqual({ kind: 'single' });
    expect(parseEnvsParam(' , ,')).toEqual({ kind: 'single' });
  });

  it('is every environment for `all` on its own', () => {
    expect(parseEnvsParam('all')).toEqual({ kind: 'all' });
    expect(parseEnvsParam(' all ')).toEqual({ kind: 'all' });
  });

  it('is a list of slugs otherwise, once each, in which `all` is an environment', () => {
    expect(parseEnvsParam('development,staging')).toEqual({
      kind: 'some',
      slugs: ['development', 'staging'],
    });
    expect(parseEnvsParam('staging, staging ,qa')).toEqual({
      kind: 'some',
      slugs: ['staging', 'qa'],
    });
    // An environment may be called `all`, and is picked alongside others.
    expect(parseEnvsParam('all,staging')).toEqual({ kind: 'some', slugs: ['all', 'staging'] });
  });
});

describe('what the address shows', () => {
  it('is the address’s own environment without a query', () => {
    expect(resolveView(DEFAULTS, 'staging', { kind: 'single' })).toEqual({
      mode: 'single',
      slug: 'staging',
    });
  });

  it('is every environment for "All", in the project’s order', () => {
    const shuffled = [env('production', 2), env('development', 0), env('staging', 1)];
    expect(resolveView(shuffled, 'staging', { kind: 'all' })).toEqual({
      mode: 'multi',
      slugs: ['development', 'staging', 'production'],
      all: true,
    });
  });

  it('is the picked set side by side, in the project’s order, whatever order it was written in', () => {
    expect(
      resolveView(DEFAULTS, 'development', { kind: 'some', slugs: ['production', 'development'] }),
    ).toEqual({ mode: 'multi', slugs: ['development', 'production'], all: false });
  });

  it('drops slugs the project does not have, and falls back to one or to the address’s own', () => {
    expect(
      resolveView(DEFAULTS, 'development', { kind: 'some', slugs: ['staging', 'gone'] }),
    ).toEqual({ mode: 'single', slug: 'staging' });
    expect(resolveView(DEFAULTS, 'development', { kind: 'some', slugs: ['gone'] })).toEqual({
      mode: 'single',
      slug: 'development',
    });
  });

  it('is a single view for "All" in a project with one environment', () => {
    expect(resolveView([env('development', 0)], 'development', { kind: 'all' })).toEqual({
      mode: 'single',
      slug: 'development',
    });
  });

  it('keeps an environment literally called `all` reachable on its own and in a set', () => {
    const withAll = [...DEFAULTS, env('all', 3)];
    expect(resolveView(withAll, 'all', { kind: 'single' })).toEqual({
      mode: 'single',
      slug: 'all',
    });
    expect(
      resolveView(withAll, 'development', { kind: 'some', slugs: ['all', 'staging'] }),
    ).toEqual({ mode: 'multi', slugs: ['staging', 'all'], all: false });
  });
});

describe('how a view is written', () => {
  it('is the environment’s own address for exactly one, and the anchor’s for none', () => {
    expect(viewHref(href, DEFAULTS, 'development', ['staging'])).toBe('/app/acme/api/staging');
    expect(viewHref(href, DEFAULTS, 'development', [])).toBe('/app/acme/api/development');
  });

  it('keeps the anchor in the path and lists a set in the query, in the project’s order', () => {
    expect(viewHref(href, DEFAULTS, 'development', ['production', 'development'])).toBe(
      '/app/acme/api/development?envs=development,production',
    );
    // The anchor need not be on screen: it is where the person is working from.
    expect(viewHref(href, DEFAULTS, 'development', ['staging', 'production'])).toBe(
      '/app/acme/api/development?envs=staging,production',
    );
  });

  it('writes every environment as `all`, however it was assembled', () => {
    expect(viewHref(href, DEFAULTS, 'staging', ['production', 'staging', 'development'])).toBe(
      '/app/acme/api/staging?envs=all',
    );
  });

  it('never writes a path segment for the view, so an environment called `all` keeps its address', () => {
    const withAll = [...DEFAULTS, env('all', 3)];
    expect(viewHref(href, withAll, 'development', ['all'])).toBe('/app/acme/api/all');
    expect(viewHref(href, withAll, 'development', ['all', 'staging'])).toBe(
      '/app/acme/api/development?envs=staging,all',
    );
  });

  it('round-trips through the reader', () => {
    const written = viewHref(href, DEFAULTS, 'development', ['development', 'staging']);
    const query = new URL(written, 'https://example.test').searchParams.get('envs');
    expect(resolveView(DEFAULTS, 'development', parseEnvsParam(query))).toEqual({
      mode: 'multi',
      slugs: ['development', 'staging'],
      all: false,
    });
  });
});

describe('a shift-click on a capsule', () => {
  it('adds an environment that is not on screen, and takes off one that is', () => {
    expect([...toggleShown(new Set(['development']), 'staging')!]).toEqual([
      'development',
      'staging',
    ]);
    expect([...toggleShown(new Set(['development', 'staging']), 'development')!]).toEqual([
      'staging',
    ]);
  });

  it('cannot take the last one off: there is no view of nothing', () => {
    expect(toggleShown(new Set(['development']), 'development')).toBeNull();
  });
});

describe('which clicks are ours', () => {
  const click = (over: Partial<CapsuleClickFlags> = {}): CapsuleClickFlags => ({
    button: 0,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...over,
  });

  it('takes Shift+click, on Windows and on a Mac alike', () => {
    expect(capsuleClickIntent(click({ shiftKey: true }))).toBe('toggle');
  });

  it('leaves a plain click to the link', () => {
    expect(capsuleClickIntent(click())).toBe('navigate');
  });

  it('leaves Ctrl+click and Cmd+click to the browser, with or without Shift', () => {
    expect(capsuleClickIntent(click({ ctrlKey: true }))).toBe('browser');
    expect(capsuleClickIntent(click({ metaKey: true }))).toBe('browser');
    expect(capsuleClickIntent(click({ ctrlKey: true, shiftKey: true }))).toBe('browser');
    expect(capsuleClickIntent(click({ metaKey: true, shiftKey: true }))).toBe('browser');
  });

  it('leaves a middle click, and Alt, to the browser', () => {
    expect(capsuleClickIntent(click({ button: 1 }))).toBe('browser');
    expect(capsuleClickIntent(click({ button: 1, shiftKey: true }))).toBe('browser');
    expect(capsuleClickIntent(click({ altKey: true, shiftKey: true }))).toBe('browser');
  });

  it('cancels a Shift+click, so no new tab or window opens, and toggles instead', () => {
    const preventDefault = vi.fn();
    const onToggle = vi.fn();
    expect(interceptCapsuleClick({ ...click({ shiftKey: true }), preventDefault }, onToggle)).toBe(
      true,
    );
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('never cancels Ctrl+click, Cmd+click, a middle click or a plain click', () => {
    for (const flags of [
      click({ ctrlKey: true }),
      click({ metaKey: true }),
      click({ button: 1 }),
      click(),
    ]) {
      const preventDefault = vi.fn();
      const onToggle = vi.fn();
      expect(interceptCapsuleClick({ ...flags, preventDefault }, onToggle)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(onToggle).not.toHaveBeenCalled();
    }
  });
});

describe('the keyboard’s Shift+click', () => {
  const key = (over: Partial<Parameters<typeof capsuleKeyToggles>[0]> = {}) => ({
    key: 'Enter',
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...over,
  });

  it('is Shift+Enter, and nothing else', () => {
    expect(capsuleKeyToggles(key())).toBe(true);
    expect(capsuleKeyToggles(key({ shiftKey: false }))).toBe(false);
    expect(capsuleKeyToggles(key({ key: ' ' }))).toBe(false);
    expect(capsuleKeyToggles(key({ ctrlKey: true }))).toBe(false);
    expect(capsuleKeyToggles(key({ metaKey: true }))).toBe(false);
    expect(capsuleKeyToggles(key({ isComposing: true }))).toBe(false);
  });

  it('cancels the key, so the browser’s Shift+Enter (a new window) never happens', () => {
    const preventDefault = vi.fn();
    const onToggle = vi.fn();
    expect(interceptCapsuleKey({ ...key(), preventDefault }, onToggle)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledTimes(1);

    const plainEnter = vi.fn();
    expect(
      interceptCapsuleKey({ ...key({ shiftKey: false }), preventDefault: plainEnter }, onToggle),
    ).toBe(false);
    expect(plainEnter).not.toHaveBeenCalled();
  });
});

describe('what a project’s own address shows', () => {
  it('is `development`, wherever it sits in the project’s order', () => {
    expect(defaultEnvironment(DEFAULTS)).toBe('development');
    expect(defaultEnvironment([env('production', 0), env('development', 5)])).toBe('development');
  });

  it('is the first in the project’s order where there is no `development`', () => {
    const custom = [env('prod', 2), env('qa', 1), env('local', 0)];
    expect(defaultEnvironment(custom)).toBe('local');
    // Ties keep the listing's own order.
    expect(defaultEnvironment([env('b', 0), env('a', 0)])).toBe('b');
  });

  it('is nothing for a project with no environments', () => {
    expect(defaultEnvironment([])).toBeNull();
  });
});

describe('what an open page on the project’s address keeps showing', () => {
  // A project with no `development`: staging first, then production.
  const before = [env('staging', 0), env('production', 1)];
  const calm = { settingsOpen: false, unsavedWork: false };

  it('starts on the default', () => {
    expect(projectAddressEnvironment({ environments: before, shown: null, ...calm })).toEqual({
      slug: 'staging',
      gone: false,
    });
  });

  it('keeps it when the display order changes and another becomes the default', () => {
    // Staging moved to the end: production is the default for the next visit.
    const reordered = [env('staging', 5), env('production', 1)];
    expect(defaultEnvironment(reordered)).toBe('production');
    for (const settingsOpen of [false, true]) {
      expect(
        projectAddressEnvironment({
          environments: reordered,
          shown: 'staging',
          settingsOpen,
          unsavedWork: false,
        }),
      ).toEqual({ slug: 'staging', gone: false });
    }
  });

  it('keeps it when a teammate adds `development`', () => {
    const added = [...before, env('development', 2)];
    expect(projectAddressEnvironment({ environments: added, shown: 'staging', ...calm })).toEqual({
      slug: 'staging',
      gone: false,
    });
  });

  it('moves on to the next default once the one shown is deleted, and nothing is at stake', () => {
    expect(
      projectAddressEnvironment({
        environments: [env('production', 1)],
        shown: 'staging',
        ...calm,
      }),
    ).toEqual({ slug: 'production', gone: false });
  });

  it('holds a deleted one while its settings are open, or unsaved work is kept', () => {
    const left = [env('production', 1)];
    expect(
      projectAddressEnvironment({
        environments: left,
        shown: 'staging',
        settingsOpen: true,
        unsavedWork: false,
      }),
    ).toEqual({ slug: 'staging', gone: true });
    expect(
      projectAddressEnvironment({
        environments: left,
        shown: 'staging',
        settingsOpen: false,
        unsavedWork: true,
      }),
    ).toEqual({ slug: 'staging', gone: true });
  });

  it('is nothing once the last environment is gone', () => {
    expect(projectAddressEnvironment({ environments: [], shown: 'staging', ...calm })).toEqual({
      slug: null,
      gone: false,
    });
  });
});

describe('an environment’s address, seen from the page drawn', () => {
  const projectHref = '/app/acme/api';

  it('on the project’s own address, keeps the environment shown there on that address', () => {
    const own = environmentAddress(href, {
      projectHref,
      atProjectAddress: true,
      anchorSlug: 'development',
    });
    expect(own('development')).toBe(projectHref);
    // Moving to another environment goes to its own address.
    expect(own('staging')).toBe('/app/acme/api/staging');
  });

  it('writes a view of several from there under the project’s address, so it stays on the page', () => {
    const own = environmentAddress(href, {
      projectHref,
      atProjectAddress: true,
      anchorSlug: 'development',
    });
    expect(viewHref(own, DEFAULTS, 'development', ['development', 'staging', 'production'])).toBe(
      '/app/acme/api?envs=all',
    );
    expect(viewHref(own, DEFAULTS, 'development', ['staging', 'production'])).toBe(
      '/app/acme/api?envs=staging,production',
    );
    // A set of one is that environment on its own: the project's address for
    // the one it shows, its own address for any other.
    expect(viewHref(own, DEFAULTS, 'development', ['development'])).toBe(projectHref);
    expect(viewHref(own, DEFAULTS, 'development', ['staging'])).toBe('/app/acme/api/staging');
  });

  it('on an environment’s own address, is every environment’s own address', () => {
    const own = environmentAddress(href, {
      projectHref,
      atProjectAddress: false,
      anchorSlug: 'development',
    });
    expect(own('development')).toBe('/app/acme/api/development');
    expect(viewHref(own, DEFAULTS, 'development', ['development', 'staging'])).toBe(
      '/app/acme/api/development?envs=development,staging',
    );
  });
});

describe('naming what is on screen', () => {
  it('reads as a sentence', () => {
    expect(listNames(['Development'])).toBe('Development');
    expect(listNames(['Development', 'Staging'])).toBe('Development and Staging');
    expect(listNames(['Development', 'Staging', 'QA'])).toBe('Development, Staging and QA');
  });
});
