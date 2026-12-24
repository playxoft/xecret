/**
 * Which environments a project's page shows, and how that is written down.
 *
 * ── One environment, or several side by side ──
 * `/app/{orgId}/{projectId}/{envSlug}` is one environment's secrets, as it has
 * always been. The same address with `?envs=all` shows every environment of the
 * project side by side, and `?envs=development,staging` just those. The view is
 * in the address so it can be shared and survives a reload, and it is a query
 * rather than a path segment because a segment would be read as an environment:
 * nothing stops a team naming one `all`, and `/…/all` must keep meaning it.
 *
 * The path's environment stays put while the query changes. It is the one this
 * person is working from: the breadcrumb names it, a plain click on its capsule
 * returns to it on its own, and the project remembers it (see below). The query
 * alone says what is on screen.
 *
 * ── Canonical spellings ──
 * A set of every environment is written `all`, whichever way it was assembled,
 * and a set of exactly one is that environment's own address with no query at
 * all. So the same view has one address, and the switcher can tell from the
 * address alone whether "All" is the thing being looked at.
 *
 * Pure, and free of React and the DOM, so the rules are tested directly.
 */

import type { Environment } from './types';

/** The query parameter a side-by-side view is written in. */
export const ENVS_PARAM = 'envs';

/** The value that means every environment, whatever the project holds. */
export const ALL_ENVIRONMENTS = 'all';

/** What `?envs=` asks for, before it is checked against the project. */
export type EnvironmentSelection =
  { kind: 'single' } | { kind: 'all' } | { kind: 'some'; slugs: readonly string[] };

/**
 * Reads `?envs=`.
 *
 * Absent or empty is the ordinary single view. `all` on its own is every
 * environment; anything else is a list of slugs. `all` inside a list is the
 * environment called `all`, which is the one way such an environment can be
 * picked alongside others.
 */
export function parseEnvsParam(value: string | null | undefined): EnvironmentSelection {
  if (value === null || value === undefined) return { kind: 'single' };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { kind: 'single' };
  if (trimmed === ALL_ENVIRONMENTS) return { kind: 'all' };

  const slugs: string[] = [];
  for (const part of trimmed.split(',')) {
    const slug = part.trim();
    if (slug.length > 0 && !slugs.includes(slug)) slugs.push(slug);
  }
  return slugs.length === 0 ? { kind: 'single' } : { kind: 'some', slugs };
}

/** The project's environments in their display order: `sortOrder`, then the listing's. */
export function inDisplayOrder<T extends Pick<Environment, 'sortOrder'>>(
  environments: readonly T[],
): T[] {
  return environments
    .map((environment, index) => ({ environment, index }))
    .sort((a, b) => a.environment.sortOrder - b.environment.sortOrder || a.index - b.index)
    .map(({ environment }) => environment);
}

/** What the page draws, once the selection is checked against the project. */
export type ResolvedView =
  /** One environment's table. `slug` is the address's own unless the query named another. */
  | { mode: 'single'; slug: string }
  /** Several side by side, in the project's order. `all` when every one is on screen. */
  | { mode: 'multi'; slugs: readonly string[]; all: boolean };

/**
 * The view an address describes.
 *
 * Slugs the project does not have are dropped, so a link to a view that names
 * an environment since deleted still opens on what is left. What is left
 * decides the mode: two or more is side by side, exactly one is that
 * environment on its own, and none at all is the address's own environment.
 */
export function resolveView(
  environments: readonly Pick<Environment, 'slug' | 'sortOrder'>[],
  anchorSlug: string,
  selection: EnvironmentSelection,
): ResolvedView {
  if (selection.kind === 'single') return { mode: 'single', slug: anchorSlug };

  const ordered = inDisplayOrder(environments).map((environment) => environment.slug);
  const wanted =
    selection.kind === 'all' ? ordered : ordered.filter((slug) => selection.slugs.includes(slug));

  if (wanted.length === 0) return { mode: 'single', slug: anchorSlug };
  if (wanted.length === 1) return { mode: 'single', slug: wanted[0]! };
  return { mode: 'multi', slugs: wanted, all: wanted.length === ordered.length };
}

/**
 * The address of a view of `slugs`, from an environment's own address builder.
 *
 * Exactly one is that environment's address with no query, and none is the
 * anchor's. Two or more keep the anchor in the path and list the set in the
 * query, as `all` when it is every environment of the project.
 */
export function viewHref(
  environmentHref: (slug: string) => string,
  environments: readonly Pick<Environment, 'slug' | 'sortOrder'>[],
  anchorSlug: string,
  slugs: Iterable<string>,
): string {
  const wanted = new Set(slugs);
  const ordered = inDisplayOrder(environments)
    .map((environment) => environment.slug)
    .filter((slug) => wanted.has(slug));

  if (ordered.length === 0) return environmentHref(anchorSlug);
  if (ordered.length === 1) return environmentHref(ordered[0]!);

  const value =
    ordered.length === environments.length
      ? ALL_ENVIRONMENTS
      : ordered.map((slug) => encodeURIComponent(slug)).join(',');
  return `${environmentHref(anchorSlug)}?${ENVS_PARAM}=${value}`;
}

/**
 * The set after a shift-click on `slug`: added if it was not on screen, taken
 * off if it was. `null` when the click would leave nothing on screen, which is
 * the one change there is no view for.
 *
 * `shown` is what is on screen now; for the single view, that environment.
 */
export function toggleShown(shown: ReadonlySet<string>, slug: string): ReadonlySet<string> | null {
  const next = new Set(shown);
  if (next.has(slug)) next.delete(slug);
  else next.add(slug);
  return next.size === 0 ? null : next;
}

/* ───────────────────────────────────────────────────────────────────────────
   Clicks on a capsule.

   The capsules are links, so the browser owns every modified click on them:
   Ctrl+click and Cmd+click open the environment in a new tab, a middle click
   does the same, Alt+click downloads. Shift+click used to be one of those, and
   on a capsule it opened a new window (Chrome and Edge on Windows, Safari and
   Chrome on a Mac), which is never what anybody on this page meant by it. It is
   ours now: it adds the environment to the side-by-side view, or takes it off,
   and the handler cancels the browser's own action with `preventDefault`.

   Taken as plain data, the shape `leave-guard.ts` uses, so the rule is tested
   without a DOM.
   ─────────────────────────────────────────────────────────────────────────── */

export interface CapsuleClickFlags {
  button: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/**
 * - `toggle`: Shift with the primary button and no other modifier. Ours.
 * - `browser`: any other modified click, or another button. Left alone.
 * - `navigate`: a plain click. The link follows itself.
 *
 * Ctrl or Cmd with Shift stays the browser's: that chord opens a new tab in
 * the foreground everywhere, and someone holding Ctrl has asked for a tab.
 */
export type CapsuleClickIntent = 'toggle' | 'browser' | 'navigate';

export function capsuleClickIntent(flags: CapsuleClickFlags): CapsuleClickIntent {
  if (flags.button !== 0) return 'browser';
  if (flags.ctrlKey || flags.metaKey || flags.altKey) return 'browser';
  if (flags.shiftKey) return 'toggle';
  return 'navigate';
}

export interface CapsuleKeyFlags {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** An Enter accepting an IME candidate is not aimed at the capsule. */
  isComposing?: boolean | undefined;
}

/**
 * The keyboard's way to do what Shift+click does: Shift+Enter on a focused
 * capsule. Enter on its own follows the link, as on any link. Shift+Enter on a
 * link is also "open in a new window" to a browser, so the handler cancels it
 * exactly as it does the click.
 */
export function capsuleKeyToggles(flags: CapsuleKeyFlags): boolean {
  if (flags.isComposing === true) return false;
  return (
    flags.key === 'Enter' && flags.shiftKey && !flags.ctrlKey && !flags.metaKey && !flags.altKey
  );
}

/** A click, as the capsule's handler sees it: the flags, and the way to cancel it. */
export interface CapsuleClickEvent extends CapsuleClickFlags {
  preventDefault(): void;
}

/**
 * The capsule's click handler, apart from React: a Shift+click is cancelled
 * and becomes a toggle; every other click is left to the link and the browser.
 * Returns whether it took the click.
 */
export function interceptCapsuleClick(event: CapsuleClickEvent, onToggle: () => void): boolean {
  if (capsuleClickIntent(event) !== 'toggle') return false;
  event.preventDefault();
  onToggle();
  return true;
}

/** A key press, as the capsule's handler sees it. */
export interface CapsuleKeyEvent extends CapsuleKeyFlags {
  preventDefault(): void;
}

/** The same for the keyboard: Shift+Enter is cancelled and becomes a toggle. */
export function interceptCapsuleKey(event: CapsuleKeyEvent, onToggle: () => void): boolean {
  if (!capsuleKeyToggles(event)) return false;
  // Cancelled on the way down, so the activation click a browser synthesises
  // from Enter, which would carry Shift and open a window, never happens.
  event.preventDefault();
  onToggle();
  return true;
}

/* ───────────────────────────────────────────────────────────────────────────
   Where opening a project lands.

   A project has no page of its own any more: its address opens one of its
   environments. Which one is, in order, the environment this person last had
   open in this project, then the one called `development`, then the first in
   the project's order. The memory is a hint about where somebody was, kept in
   this browser and nowhere else, and it is checked against the project's
   environments before it is used, so one since deleted or renamed is passed
   over rather than followed to a 404.
   ─────────────────────────────────────────────────────────────────────────── */

/** The slug a project usually develops in, where it has one. */
export const DEFAULT_ENVIRONMENT_SLUG = 'development';

/** The environment opening a project should land on, or `null` when it has none. */
export function landingEnvironment(
  environments: readonly Pick<Environment, 'slug' | 'sortOrder'>[],
  remembered: string | null,
): string | null {
  if (environments.length === 0) return null;
  if (remembered !== null && environments.some((entry) => entry.slug === remembered)) {
    return remembered;
  }
  if (environments.some((entry) => entry.slug === DEFAULT_ENVIRONMENT_SLUG)) {
    return DEFAULT_ENVIRONMENT_SLUG;
  }
  return inDisplayOrder(environments)[0]?.slug ?? null;
}

/**
 * The key the privacy policy names. One entry for every project, holding a
 * map of project id to environment slug, rather than a key per project: one
 * line in the policy, and one place to bound.
 */
export const LAST_ENVIRONMENT_STORAGE_KEY = 'xecret.environments.last.v1';

/**
 * How many projects it remembers. The oldest is forgotten first, so somebody
 * who opens hundreds of projects keeps a small entry rather than a growing one.
 */
export const LAST_ENVIRONMENT_LIMIT = 50;

/** The subset of `Storage` the memory uses: a seam, because the tests have no DOM. */
export interface LastEnvironmentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** This browser's `localStorage`, or `null` where there is none or it refuses access. */
export function browserLastEnvironmentStorage(): LastEnvironmentStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The stored map, or an empty one for anything that is not a map of strings. */
function readMap(storage: LastEnvironmentStorage): Record<string, string> {
  const raw = storage.getItem(LAST_ENVIRONMENT_STORAGE_KEY);
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const map: Record<string, string> = {};
  for (const [project, slug] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof slug === 'string') map[project] = slug;
  }
  return map;
}

/**
 * The environment this browser last had open in `projectId`, or `null`.
 *
 * Every failure is `null`: no storage (a hardened browser, Safari's private
 * mode, a sandboxed frame), storage that throws on read, or an entry somebody
 * edited into something else. Opening a project then lands where it would for
 * somebody who had never been there.
 */
export function rememberedEnvironment(
  projectId: string,
  storage: () => LastEnvironmentStorage | null = browserLastEnvironmentStorage,
): string | null {
  try {
    const store = storage();
    if (store === null) return null;
    return readMap(store)[projectId] ?? null;
  } catch {
    return null;
  }
}

/**
 * Remembers `slug` as the environment last opened in `projectId`.
 *
 * Re-inserted rather than updated in place, so the map's own order is the
 * order of use and the oldest entry is the first one dropped past the limit.
 * A write that fails is dropped silently: the next visit lands on the default,
 * which is a smaller loss than an error on a page that was otherwise fine.
 */
export function rememberEnvironment(
  projectId: string,
  slug: string,
  storage: () => LastEnvironmentStorage | null = browserLastEnvironmentStorage,
): void {
  try {
    const store = storage();
    if (store === null) return;
    let map: Record<string, string>;
    try {
      map = readMap(store);
    } catch {
      map = {};
    }
    if (map[projectId] === slug && Object.keys(map).at(-1) === projectId) return;

    delete map[projectId];
    map[projectId] = slug;
    const entries = Object.entries(map);
    const kept = entries.slice(Math.max(0, entries.length - LAST_ENVIRONMENT_LIMIT));
    store.setItem(LAST_ENVIRONMENT_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Not remembered. See above.
  }
}

/** "Development", "Development and Staging", "Development, Staging and QA". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
