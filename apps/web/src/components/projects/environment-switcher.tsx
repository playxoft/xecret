'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useId, useMemo } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';

import { cn } from '@/lib/cn';
import { useGlobalShortcuts } from '@/components/layout';
import type { ShortcutChord } from '@/components/layout';
import {
  ariaKeyShortcuts,
  Button,
  CheckIcon,
  ListIcon,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  MoreHorizontalIcon,
  PlusIcon,
  Shortcut,
} from '@/components/ui';
import { askBeforeLeaving } from '@/components/ui/leave-guard';
import { LockedAction, LockedMenuItem } from '@/components/plans/plan-lock';
import type { PlanBlock } from '@/components/plans/plan-gate';
import {
  capsuleClickIntent,
  interceptCapsuleClick,
  interceptCapsuleKey,
  toggleShown,
} from './environment-view';
import type { Environment } from './types';

/**
 * Environments as capsules, not a dropdown, in a strip no wider than they are,
 * with "All" first.
 *
 * ── Why capsules ──
 * Moving between dev, staging and production is the single most repeated act
 * on this screen. A dropdown costs two clicks and hides the options until the
 * first of them; capsules cost one click and are legible without any.
 *
 * ── One, all, or a few together ──
 *  - A **plain click** on a capsule opens that environment on its own. It is a
 *    link, so the address bar is the truth, Back works, and Ctrl+click,
 *    Cmd+click and a middle click open it in a new tab as on any link.
 *  - **All** shows every environment of the project together: the single
 *    table, with every environment's value stacked under each key.
 *  - **Shift+click** adds an environment to what is on screen, or takes it off:
 *    from Development, Shift+click Staging and the two are shown together. The
 *    click is cancelled with `preventDefault`, so the browser's own Shift+click
 *    (a new window, on Windows and on a Mac alike) never happens. See
 *    `environment-view.ts` for the rule and its tests.
 *  - **Shift+Enter** on a focused capsule is the keyboard's Shift+click, and the
 *    `⋯` menu lists every environment as a checkbox under "Show together",
 *    which is the way in for a screen reader, a touch screen, or anybody who
 *    would rather not hold a modifier.
 *
 * Which view is on screen lives in the address (`?envs=`), so the screen above
 * owns the navigation; this strip reports what was asked for through `onShow`.
 *
 * ── Two looks, and words for each ──
 * A capsule on screen is filled and ticked, in production's own colour when it
 * is production; one that is not is plain text on the strip. A screen reader
 * hears the same thing: `aria-current="page"` on the one environment of a
 * single view, or on "All" when that is the view, and "(shown)" on every
 * environment of a view of several.
 *
 * ── Why an overflow menu rather than more capsules ──
 * Three environments is the shape of almost every project. A team with nine
 * would get a row that wraps onto three lines, so the first few stay visible
 * and the rest collapse behind a `⋯`. Which few is not arbitrary: see
 * `visibleSet`.
 *
 * ── The keyboard ──
 * `⇧1` `⇧2` `⇧3` open the first three environments in the project's order,
 * and `⇧4` steps to the next one, wrapping. Shift-chords rather than bare
 * digits, because this screen is full of fields people paste into, and
 * `useGlobalShortcuts` stands down inside any text field regardless.
 */

export interface EnvironmentSwitcherProps {
  environments: readonly Environment[];
  /** The environment the address names. */
  currentSlug: string;
  /**
   * The environments on screen together, or `null` for the single view of
   * `currentSlug`.
   */
  shown?: ReadonlySet<string> | null | undefined;
  /** The address of one environment on its own. */
  href: (slug: string) => string;
  /**
   * The address of a view of these environments, for the "All" link. Absent on
   * a screen with nowhere to show several, which then draws neither "All" nor
   * the controls for showing several together.
   */
  viewHref?: ((slugs: readonly string[]) => string) | undefined;
  /**
   * Shows these environments: a shift-click, "All", or the checkboxes. The
   * screen turns it into an address and goes there.
   */
  onShow?: ((slugs: ReadonlySet<string>) => void) | undefined;
  /** Offered beside the capsules when the viewer may create an environment. */
  onCreate?: (() => void) | undefined;
  /** The plan's ceiling on environments, reached. */
  createLock?: PlanBlock | null | undefined;
  className?: string;
}

/** What a capsule is showing about its environment. */
export type CapsuleState = 'shown' | 'plain';

/**
 * Whether a capsule's environment is on screen: the single view's own
 * environment, or one of the set shown together.
 */
export function capsuleState(
  slug: string,
  currentSlug: string,
  shown: ReadonlySet<string> | null | undefined,
): CapsuleState {
  if (shown === null || shown === undefined) return slug === currentSlug ? 'shown' : 'plain';
  return shown.has(slug) ? 'shown' : 'plain';
}

/**
 * How many capsules stay on the row before the rest collapse.
 *
 * Four rather than three: the common project has exactly three environments,
 * and a limit of three would put a `⋯` beside a row that fits perfectly.
 */
const MAX_VISIBLE = 4;

/** How many capsules carry a numbered cap. `⇧4` is "the next one" instead. */
const DIRECT_SHORTCUTS = 3;

/**
 * Each state's look. Every capsule carries a border, transparent where it is
 * not the signal, so moving between states never changes a capsule's size and
 * the row does not shuffle under the pointer.
 */
function capsuleClass(state: CapsuleState, isProduction: boolean): string {
  return cn(
    'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm font-medium whitespace-nowrap transition-colors',
    state === 'shown' &&
      (isProduction
        ? // Production's own colour, because it is the one environment where
          // acting on the wrong column costs something different in kind.
          'bg-production text-production-fg shadow-raised border-transparent'
        : 'bg-accent text-accent-fg shadow-raised border-transparent'),
    state === 'plain' && 'text-fg-muted hover:bg-surface hover:text-fg border-transparent',
  );
}

export function EnvironmentSwitcher({
  environments,
  currentSlug,
  shown = null,
  href,
  viewHref,
  onShow,
  onCreate,
  createLock = null,
  className,
}: EnvironmentSwitcherProps) {
  const router = useRouter();
  const hintId = useId();

  /** What is on screen now, as a set: the single view's environment, or the set shown together. */
  const onScreen = useMemo<ReadonlySet<string>>(
    () => shown ?? new Set([currentSlug]),
    [shown, currentSlug],
  );
  const sideBySide = viewHref !== undefined && onShow !== undefined && environments.length > 1;
  const showsAll = shown !== null && environments.every((entry) => shown.has(entry.slug));

  // Declared before the early return, because hooks cannot run conditionally.
  const go = useCallback(
    (target: Environment | undefined) => {
      if (target === undefined) return;
      if (shown === null && target.slug === currentSlug) return;
      const to = href(target.slug);
      // A chord is a door `UnsavedChangesGuard` cannot watch, and this screen
      // is the one holding a table of half-typed values.
      if (askBeforeLeaving(to)) return;
      router.push(to);
    },
    [currentSlug, href, router, shown],
  );

  const toggle = useCallback(
    (slug: string) => {
      if (onShow === undefined) return;
      const next = toggleShown(onScreen, slug);
      if (next !== null) onShow(next);
    },
    [onScreen, onShow],
  );

  const bindings = useMemo(() => {
    const map: Partial<Record<ShortcutChord, () => void>> = {
      'shift:Digit1': () => go(environments[0]),
      'shift:Digit2': () => go(environments[1]),
      'shift:Digit3': () => go(environments[2]),
      'shift:Digit4': () => {
        // "The next one", wrapping: the only navigation chord that reaches an
        // environment past the third, however many there are.
        const index = environments.findIndex((entry) => entry.slug === currentSlug);
        if (index === -1) return;
        go(environments[(index + 1) % environments.length]);
      },
    };
    return map;
  }, [go, environments, currentSlug]);

  useGlobalShortcuts(bindings);

  if (environments.length === 0) return null;

  const { visible, overflow } = visibleSet(environments, currentSlug);

  /**
   * A click on a capsule: Shift is ours, everything else is the link's.
   *
   * `preventDefault` is the whole fix for "Shift+click opens a new window": it
   * cancels the browser's own action, and `next/link` stands down for a click
   * that is already prevented.
   */
  function capsuleClick(event: MouseEvent<HTMLAnchorElement>, slug: string) {
    if (!sideBySide) return;
    interceptCapsuleClick(event, () => toggle(slug));
  }

  function capsuleKeyDown(event: KeyboardEvent<HTMLAnchorElement>, slug: string) {
    if (!sideBySide) return;
    interceptCapsuleKey(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isComposing: event.nativeEvent.isComposing,
        preventDefault: () => event.preventDefault(),
      },
      () => toggle(slug),
    );
  }

  function allClick(event: MouseEvent<HTMLAnchorElement>) {
    if (onShow === undefined) return;
    const intent = capsuleClickIntent(event);
    if (intent === 'browser') return;
    // A plain click and a shift-click both mean "show everything". Handled
    // here rather than by the link, so the view changes without a round trip
    // and a shift-click opens no window.
    event.preventDefault();
    if (showsAll) return;
    onShow(new Set(environments.map((entry) => entry.slug)));
  }

  const allSlugs = environments.map((entry) => entry.slug);

  return (
    <div
      className={cn(
        // `w-fit` rather than the full width of whatever column it sits in, and
        // never wider than that column, where the row wraps instead.
        'border-line bg-canvas-inset flex w-fit max-w-full flex-wrap items-center gap-1 rounded-lg border p-1.5',
        className,
      )}
    >
      {/* `group` rather than `tablist`: these are links to addresses, not tabs
          over panels in this document, and announcing them as tabs would
          promise arrow keys that move without navigating. */}
      <div role="group" aria-label="Environments" className="flex flex-wrap items-center gap-1">
        {sideBySide ? (
          <Link
            href={viewHref(allSlugs)}
            onClick={allClick}
            aria-current={showsAll ? 'page' : undefined}
            data-state={showsAll ? 'shown' : 'plain'}
            data-capsule="all"
            title="Every environment of this project, together"
            className={capsuleClass(showsAll ? 'shown' : 'plain', false)}
          >
            {showsAll ? (
              <CheckIcon className="size-3.5 shrink-0" />
            ) : (
              <ListIcon className="size-3.5 shrink-0" />
            )}
            All
          </Link>
        ) : null}

        {sideBySide ? <span aria-hidden="true" className="bg-line mx-0.5 h-5 w-px" /> : null}

        {visible.map((environment) => {
          const state = capsuleState(environment.slug, currentSlug, shown);
          // The cap belongs to the environment's position in the *project's*
          // order, not its position in this row: the row can drop an
          // environment into the overflow menu, and the chord follows it.
          const rank = environments.indexOf(environment);
          const chord = rank >= 0 && rank < DIRECT_SHORTCUTS ? `${rank + 1}` : null;
          const isPage = shown === null && environment.slug === currentSlug;

          return (
            <Link
              key={environment.slug}
              href={href(environment.slug)}
              onClick={(event) => capsuleClick(event, environment.slug)}
              onKeyDown={(event) => capsuleKeyDown(event, environment.slug)}
              aria-current={isPage ? 'page' : undefined}
              aria-keyshortcuts={
                sideBySide
                  ? ariaKeyShortcuts(['Shift', 'Enter'])
                  : chord === null
                    ? undefined
                    : ariaKeyShortcuts(['Shift', chord])
              }
              aria-describedby={sideBySide ? hintId : undefined}
              data-state={state}
              title={
                sideBySide
                  ? `Open ${environment.name}. Shift+click to ${
                      state === 'shown' ? 'take it off' : 'show it with the others'
                    }.`
                  : isPage
                    ? `You are viewing ${environment.name}`
                    : `Open ${environment.name}`
              }
              className={capsuleClass(state, environment.isProduction)}
            >
              {state === 'shown' ? <CheckIcon className="size-3.5 shrink-0" /> : null}
              {/* Production keeps its dot wherever it is not already drawn in
                  production's colour. */}
              {environment.isProduction && state !== 'shown' ? (
                <span
                  aria-hidden="true"
                  className="bg-production inline-block size-1.5 shrink-0 rounded-full"
                />
              ) : null}
              {environment.name}
              {shown !== null && state === 'shown' ? (
                <span className="sr-only"> (shown)</span>
              ) : null}
              {/* Only on the capsules a chord would move to, and hidden on
                  narrow screens, where there is usually no keyboard. */}
              {chord !== null && !isPage ? (
                <Shortcut keys={['Shift', chord]} className="hidden sm:inline-flex" />
              ) : null}
            </Link>
          );
        })}

        {overflow.length > 0 || sideBySide ? (
          <MoreEnvironmentsMenu
            environments={environments}
            overflow={overflow}
            href={href}
            onScreen={onScreen}
            sideBySide={sideBySide}
            onToggle={toggle}
            onCapsuleClick={capsuleClick}
            onCreate={onCreate}
            createLock={createLock}
          />
        ) : null}

        {onCreate !== undefined ? (
          <LockedAction lock={createLock}>
            <Button
              variant="ghost"
              size="icon"
              className="text-fg-subtle hover:text-fg size-7"
              onClick={onCreate}
              title="New environment"
            >
              <PlusIcon aria-hidden="true" className="size-4" />
              <span className="sr-only">New environment</span>
            </Button>
          </LockedAction>
        ) : null}
      </div>

      {sideBySide ? (
        <span id={hintId} className="sr-only">
          Shift+click or Shift+Enter shows it together with what is already on screen, or takes it
          off.
        </span>
      ) : null}
    </div>
  );
}

/**
 * The environments past the fourth, the checkboxes that pick several, and
 * "New environment".
 */
function MoreEnvironmentsMenu({
  environments,
  overflow,
  href,
  onScreen,
  sideBySide,
  onToggle,
  onCapsuleClick,
  onCreate,
  createLock,
}: {
  environments: readonly Environment[];
  overflow: readonly Environment[];
  href: (slug: string) => string;
  onScreen: ReadonlySet<string>;
  sideBySide: boolean;
  onToggle: (slug: string) => void;
  onCapsuleClick: (event: MouseEvent<HTMLAnchorElement>, slug: string) => void;
  onCreate: (() => void) | undefined;
  createLock: PlanBlock | null;
}) {
  return (
    <DropdownMenu>
      {/* `⋯` alone tells a screen reader user nothing; the label says what is
          behind it. */}
      <DropdownMenuTrigger
        className="text-fg-subtle hover:text-fg hover:bg-surface data-[state=open]:bg-surface grid size-7 shrink-0 place-items-center rounded-md transition-colors"
        aria-label={
          overflow.length > 0
            ? `${overflow.length} more environments, and views of several`
            : 'Pick environments to show together'
        }
      >
        <MoreHorizontalIcon className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {/* Where `⇧4` is advertised: it has no capsule of its own, because
            what it goes to changes with where you are. */}
        <DropdownMenuLabel className="flex items-center justify-between gap-3 font-normal">
          <span>Next environment</span>
          <Shortcut keys={['Shift', '4']} />
        </DropdownMenuLabel>

        {overflow.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>More environments</DropdownMenuLabel>
            {overflow.map((environment) => (
              <DropdownMenuItem key={environment.slug} asChild>
                <Link
                  href={href(environment.slug)}
                  // The same Shift rule as a capsule: these are links too, and
                  // a shifted click on one would otherwise open a window.
                  onClick={(event) => onCapsuleClick(event, environment.slug)}
                >
                  {environment.isProduction ? (
                    <span
                      aria-hidden="true"
                      className="bg-production inline-block size-1.5 shrink-0 rounded-full"
                    />
                  ) : null}
                  {environment.name}
                </Link>
              </DropdownMenuItem>
            ))}
          </>
        ) : null}

        {sideBySide ? (
          <>
            <DropdownMenuSeparator />
            {/* The label alone: how Shift+click does the same is said once,
                in small print at the foot of the page. */}
            <DropdownMenuLabel>Show together</DropdownMenuLabel>
            {environments.map((environment) => {
              const checked = onScreen.has(environment.slug);
              return (
                <DropdownMenuCheckboxItem
                  key={environment.slug}
                  checked={checked}
                  // The last one on screen cannot be taken off: there is no
                  // view of nothing.
                  disabled={checked && onScreen.size === 1}
                  onCheckedChange={() => onToggle(environment.slug)}
                  // Kept open, because the point of the list is to turn on more
                  // than one. Radix closes a menu on select by default.
                  onSelect={(event) => event.preventDefault()}
                >
                  {environment.isProduction ? (
                    <span
                      aria-hidden="true"
                      className="bg-production inline-block size-1.5 shrink-0 rounded-full"
                    />
                  ) : null}
                  <span className="min-w-0 flex-1 truncate">{environment.name}</span>
                </DropdownMenuCheckboxItem>
              );
            })}
          </>
        ) : null}

        {onCreate ? (
          <>
            <DropdownMenuSeparator />
            <LockedMenuItem lock={createLock} onSelect={onCreate}>
              <PlusIcon className="size-4" />
              New environment
            </LockedMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Which environments stay on the row.
 *
 * The current one is **always** visible, even when it would have been the
 * seventh: a switcher that hides the thing you are looking at is worse than no
 * switcher. Otherwise the server's order is kept, which is `sort_order`.
 */
function visibleSet(
  environments: readonly Environment[],
  currentSlug: string,
): { visible: readonly Environment[]; overflow: readonly Environment[] } {
  if (environments.length <= MAX_VISIBLE) return { visible: environments, overflow: [] };

  const head = environments.slice(0, MAX_VISIBLE);
  if (head.some((environment) => environment.slug === currentSlug)) {
    return { visible: head, overflow: environments.slice(MAX_VISIBLE) };
  }

  // The current environment is past the cut, so it takes the last visible slot
  // and the one it displaced moves into the menu.
  const current = environments.find((environment) => environment.slug === currentSlug);
  if (!current) return { visible: head, overflow: environments.slice(MAX_VISIBLE) };

  const visible = [...head.slice(0, MAX_VISIBLE - 1), current];
  const overflow = environments.filter(
    (environment) => !visible.some((shown) => shown.slug === environment.slug),
  );

  return { visible, overflow };
}
