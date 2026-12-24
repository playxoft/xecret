import { describe, expect, it, vi } from 'vitest';

import {
  capsuleClickIntent,
  capsuleKeyToggles,
  interceptCapsuleClick,
  interceptCapsuleKey,
  LAST_ENVIRONMENT_LIMIT,
  LAST_ENVIRONMENT_STORAGE_KEY,
  landingEnvironment,
  listNames,
  parseEnvsParam,
  rememberedEnvironment,
  rememberEnvironment,
  resolveView,
  toggleShown,
  viewHref,
} from './environment-view';
import type { CapsuleClickFlags, LastEnvironmentStorage } from './environment-view';

/**
 * The rules behind a project's page: which environments the address shows,
 * how that is written, what a click on a capsule means, and where opening a
 * project lands.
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

describe('where opening a project lands', () => {
  it('is the environment last opened there, while it still exists', () => {
    expect(landingEnvironment(DEFAULTS, 'production')).toBe('production');
  });

  it('is `development` when nothing is remembered, or what is remembered is gone', () => {
    expect(landingEnvironment(DEFAULTS, null)).toBe('development');
    expect(landingEnvironment(DEFAULTS, 'deleted-since')).toBe('development');
  });

  it('is the first in the project’s order where there is no `development`', () => {
    const custom = [env('prod', 2), env('qa', 1), env('local', 0)];
    expect(landingEnvironment(custom, null)).toBe('local');
    expect(landingEnvironment(custom, 'qa')).toBe('qa');
  });

  it('is nowhere for a project with no environments', () => {
    expect(landingEnvironment([], 'development')).toBeNull();
  });
});

describe('remembering the last environment', () => {
  function memory(): LastEnvironmentStorage & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
    };
  }

  it('is per project, under the key the privacy policy names', () => {
    const store = memory();
    rememberEnvironment('project-a', 'staging', () => store);
    rememberEnvironment('project-b', 'production', () => store);
    expect(rememberedEnvironment('project-a', () => store)).toBe('staging');
    expect(rememberedEnvironment('project-b', () => store)).toBe('production');
    expect(rememberedEnvironment('project-c', () => store)).toBeNull();
    expect([...store.data.keys()]).toEqual([LAST_ENVIRONMENT_STORAGE_KEY]);
  });

  it('keeps only the most recent projects, forgetting the oldest first', () => {
    const store = memory();
    for (let index = 0; index <= LAST_ENVIRONMENT_LIMIT; index += 1) {
      rememberEnvironment(`project-${index}`, 'staging', () => store);
    }
    expect(rememberedEnvironment('project-0', () => store)).toBeNull();
    expect(rememberedEnvironment(`project-${LAST_ENVIRONMENT_LIMIT}`, () => store)).toBe('staging');
    const stored = JSON.parse(store.data.get(LAST_ENVIRONMENT_STORAGE_KEY)!) as object;
    expect(Object.keys(stored)).toHaveLength(LAST_ENVIRONMENT_LIMIT);
  });

  it('degrades to nothing remembered where storage is missing, throws, or holds rubbish', () => {
    expect(rememberedEnvironment('project-a', () => null)).toBeNull();
    const throwing: LastEnvironmentStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(rememberedEnvironment('project-a', () => throwing)).toBeNull();
    expect(() => rememberEnvironment('project-a', 'staging', () => throwing)).not.toThrow();
    expect(() =>
      rememberEnvironment('project-a', 'staging', () => {
        throw new Error('no window');
      }),
    ).not.toThrow();

    const store = memory();
    store.data.set(LAST_ENVIRONMENT_STORAGE_KEY, '{not json');
    expect(rememberedEnvironment('project-a', () => store)).toBeNull();
    store.data.set(LAST_ENVIRONMENT_STORAGE_KEY, JSON.stringify({ 'project-a': 7 }));
    expect(rememberedEnvironment('project-a', () => store)).toBeNull();
    // And a write over rubbish starts afresh rather than failing.
    rememberEnvironment('project-a', 'qa', () => store);
    expect(rememberedEnvironment('project-a', () => store)).toBe('qa');
  });

  it('lands where it was remembered, end to end', () => {
    const store = memory();
    rememberEnvironment('project-a', 'staging', () => store);
    expect(
      landingEnvironment(
        DEFAULTS,
        rememberedEnvironment('project-a', () => store),
      ),
    ).toBe('staging');
  });
});

describe('naming what is on screen', () => {
  it('reads as a sentence', () => {
    expect(listNames(['Development'])).toBe('Development');
    expect(listNames(['Development', 'Staging'])).toBe('Development and Staging');
    expect(listNames(['Development', 'Staging', 'QA'])).toBe('Development, Staging and QA');
  });
});
