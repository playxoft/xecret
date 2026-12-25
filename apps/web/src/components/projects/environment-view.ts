/**
 * Which environments a project's page shows, and how that is written down.
 *
 * ── One environment, or several together ──
 * `/app/{orgId}/{projectId}/{envSlug}` is one environment's secrets, as it has
 * always been, and the project's own address, `/app/{orgId}/{projectId}`, is
 * its default environment's (see `defaultEnvironment` below). Either address
 * with `?envs=all` shows every environment of the project together, a row per
 * key and a line per environment in it, and `?envs=development,staging` just
 * those. The view is in the address so it can be shared and survives a reload,
 * and it is a query rather than a path segment because a segment would be read
 * as an environment: nothing stops a team naming one `all`, and `/…/all` must
 * keep meaning it.
 *
 * The address's environment stays put while the query changes. It is the one
 * this person is working from: the switcher marks it, and a plain click on its
 * capsule returns to it on its own. The query alone says what is on screen.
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

/** The query parameter a view of several environments is written in. */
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
  /** Several together, in the project's order. `all` when every one is on screen. */
  | { mode: 'multi'; slugs: readonly string[]; all: boolean };

/**
 * The view an address describes.
 *
 * Slugs the project does not have are dropped, so a link to a view that names
 * an environment since deleted still opens on what is left. What is left
 * decides the mode: two or more are shown together, exactly one is that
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
 * The address of one environment on its own, as the page being drawn links to
 * it.
 *
 * On the project's own address, the environment drawn there is that address:
 * its capsule, a view of it alone, and the path a view of several is written
 * under all stay on `/app/{orgId}/{projectId}`, so changing what is on screen
 * from there never moves to another page. Every other environment, and every
 * environment seen from an environment's own address, is
 * `/app/{orgId}/{projectId}/{envSlug}`.
 */
export function environmentAddress(
  environmentHref: (slug: string) => string,
  page: { projectHref: string; atProjectAddress: boolean; anchorSlug: string },
): (slug: string) => string {
  return (slug) =>
    page.atProjectAddress && slug === page.anchorSlug ? page.projectHref : environmentHref(slug);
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
   ours now: it adds the environment to the view of several, or takes it off,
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
   What opening a project shows.

   The project's own address, `/app/{orgId}/{projectId}`, is the secrets of
   its default environment, drawn at that address with no move to another:
   the environment called `development` where the project has one, and
   otherwise the first in the project's order. The same for everybody, every
   time, so the address a teammate sends and the one in a bookmark open on the
   same thing. Nothing about it is kept in the browser.
   ─────────────────────────────────────────────────────────────────────────── */

/** The slug a project usually develops in, where it has one. */
export const DEFAULT_ENVIRONMENT_SLUG = 'development';

/**
 * Which environment the project's own address shows now, on a page already
 * open on it.
 *
 * The default is worked out once, when the page first knows the project, and
 * then held: re-reading the project never swaps the environment on screen for
 * another, which would drop whatever it held (a staged edit, a revealed value,
 * an open settings section) and reopen the settings on an environment nobody
 * chose. Changing the display order, or a teammate adding `development`, makes
 * a different default for the next visit and leaves this one where it is.
 *
 * Only an environment that has left the listing, deleted, is moved on from,
 * to the default of what is left, and not while that would take something
 * with it: while its settings are open over the page (`settingsOpen`), or
 * while the page holds work the unsaved-changes guard is keeping
 * (`unsavedWork`). Then it is held, `gone`, until the settings close or the
 * work is discarded.
 *
 * `shown` is what the page shows now, `null` before it has shown anything.
 */
export function projectAddressEnvironment(input: {
  environments: readonly Pick<Environment, 'slug' | 'sortOrder'>[];
  shown: string | null;
  settingsOpen: boolean;
  unsavedWork: boolean;
}): { slug: string | null; gone: boolean } {
  const { environments, shown } = input;
  if (shown === null) return { slug: defaultEnvironment(environments), gone: false };
  if (environments.some((entry) => entry.slug === shown)) return { slug: shown, gone: false };
  if (input.settingsOpen || input.unsavedWork) return { slug: shown, gone: true };
  return { slug: defaultEnvironment(environments), gone: false };
}

/** The environment a project's own address shows, or `null` when it has none. */
export function defaultEnvironment(
  environments: readonly Pick<Environment, 'slug' | 'sortOrder'>[],
): string | null {
  if (environments.some((entry) => entry.slug === DEFAULT_ENVIRONMENT_SLUG)) {
    return DEFAULT_ENVIRONMENT_SLUG;
  }
  return inDisplayOrder(environments)[0]?.slug ?? null;
}

/** "Development", "Development and Staging", "Development, Staging and QA". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
