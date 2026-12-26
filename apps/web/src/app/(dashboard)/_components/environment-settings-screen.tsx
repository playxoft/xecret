'use client';

import { useSearchParams } from 'next/navigation';
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ComponentType, ReactElement, ReactNode, RefObject } from 'react';

import { EnvironmentBadge } from '@/components/projects/environment-badge';
import {
  DeleteEnvironmentCard,
  EnvironmentSettingsForm,
} from '@/components/projects/environment-settings-form';
import { EnvironmentKeyCard, useEnvironmentKeys } from '@/components/envkeys';
import type { EnvironmentKeyHandle } from '@/components/envkeys';
import { EnvironmentPolicyCard } from '@/components/environments/environment-policy-card';
import { InheritanceCard } from '@/components/environments/inheritance-card';
import type { EnvironmentDetail, EnvironmentResponse } from '@/components/projects/types';
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/components/ui';
import { isLeaveGuardDecoyExposed } from '@/components/ui/leave-guard';
import { cn } from '@/lib/cn';
import {
  closeEnvironmentSettings,
  openEnvironmentSettings,
  showEnvironmentSettingsFor,
  showEnvironmentSettingsSection,
} from '../_lib/environment-settings-history';
import {
  apiPath,
  ENVIRONMENT_SETTINGS_ENV_PARAM,
  ENVIRONMENT_SETTINGS_PARAM,
  environmentSettingsSectionFromQuery,
  isEnvironmentSettingsSection,
  settingsEnvironmentFromQuery,
} from '../_lib/paths';
import type { EnvironmentSettingsSection } from '../_lib/paths';
import { useApiResource } from '../_lib/use-api-resource';
import { ErrorState, FormSkeleton } from './resource-states';
import { canAdminister, useOrganization } from './session';
import { environmentSettingsSections, visibleSettingsGroups } from './settings-sections';

/**
 * An environment's settings: how it is named, ordered and classified, the key
 * its values are encrypted under, what it inherits, how its values may leave
 * it, and its deletion. One section each, as tabs in a dialog over the
 * environment's own page, opened by the Settings button beside its name. See
 * `settings-sections.ts` for the list and who is shown which.
 *
 * ── Why a dialog over the page ──
 * The settings are a detour from the page they describe, and a detour is
 * cheaper when the page is still there at the end of it: closing the dialog
 * returns to the environment exactly as it was left, its filters, revealed
 * values, scroll position and any unsaved edit in the table untouched, which a
 * round trip through a settings page could not promise.
 *
 * ── Why the address still names the section ──
 * Emails and documentation link to a section, a reload should land on the one
 * that was open, and Back should close the dialog rather than leave the page.
 * So the open section is the address's, `?settings=policy` on the
 * environment's own address, written with the browser's history API (see
 * `environment-settings-history.ts`) and read back with `useSearchParams`. The
 * addresses from when the sections were pages, `…/{env}/settings` and
 * `…/{env}/settings/{section}`, redirect to it.
 */

/** What changed in the settings, for the page under them to catch up with. */
export type EnvironmentSettingsChange =
  /** The environment itself: its name, order, classification, parent or policy. */
  | 'environment'
  /** Its key: rotated, or the environment upgraded to end-to-end encryption. */
  | 'key';

interface EnvironmentSettingsValue {
  orgId: string;
  projectId: string;
  envSlug: string;
  environment: EnvironmentDetail;
  /** Whether the viewer holds `environment.update`. */
  canManage: boolean;
  /** Re-reads the environment, for a section that changed it. */
  reload: () => void;
  /**
   * The environment's key, as the page under the dialog holds it open: one
   * reader for both, so a share, a rotation or an upgrade made in either is
   * what the other shows.
   */
  keys: EnvironmentKeyHandle;
  /** For the encryption section, once the key has changed under the page. */
  keyChanged: () => void;
  /**
   * For the danger section, once the environment is gone: what the page under
   * the dialog does next, in place of the card's own move to the project's
   * address. `undefined` leaves that move to the card.
   */
  deleted: (() => void) | undefined;
}

/** An environment the selector at the top of the dialog offers. */
export interface SettingsEnvironment {
  slug: string;
  name: string;
  isProduction: boolean;
}

/**
 * The environment, read once by the dialog and handed to whichever section is
 * open.
 *
 * Read by the dialog rather than by each section because the dialog needs it
 * anyway (its title names the environment and badges production) and because
 * it outlives the sections: moving from General to Policy re-renders the
 * section, not the dialog, so the environment is not fetched again for every
 * tab. Every section's change reloads it here, which is what keeps the title's
 * badge and the other sections describing the environment as it now is, and
 * tells the page under the dialog to catch up too.
 */
const EnvironmentSettingsContext = createContext<EnvironmentSettingsValue | null>(null);

function useEnvironmentSettings(): EnvironmentSettingsValue {
  const value = use(EnvironmentSettingsContext);
  if (value === null) {
    throw new Error('An environment settings section must be inside its settings dialog.');
  }
  return value;
}

/**
 * Opens an environment's settings over the page, from a control that is not
 * the dialog's trigger: an item of the environment page's Settings menu.
 * `null` is the page's own environment (the first shown, over several).
 */
export function openSettings(environment: string | null = null): void {
  openEnvironmentSettings(window, { decoyExposed: isLeaveGuardDecoyExposed(), environment });
}

/**
 * The page's word that it opened the dialog from somewhere other than its
 * trigger (see `openSettings`): a new `id` each time, and whose settings.
 * The dialog follows the address too; this makes it answer in the same frame.
 */
export interface SettingsOpenRequest {
  id: number;
  environment: string | null;
}

/**
 * The environment's settings dialog, and its trigger where it has one.
 *
 * `children` is the button, where the page draws one, made the dialog's
 * trigger here: that is what announces it as opening a dialog, and what focus
 * returns to when the dialog closes, however it was opened, a link straight to
 * a section included.
 *
 * Open whenever the address says so. The section is held here as well, so a
 * click answers in the same frame rather than when the router has caught up
 * with the address; it follows the address whenever that changes under it
 * (Back, Forward, a link), React's way of following a prop.
 *
 * ── Whose settings ──
 * The dialog opens on `envSlug`: the page's own environment, or over several
 * environments the first one shown. The selector at the top of the dialog
 * switches it to any environment in `environments` without closing it, and
 * the address follows (`?settingsEnv=`), so a reload or a shared link lands
 * on the same environment's section. The key reader handed in (`keys`) is the
 * page's own, used only for that page's environment; another environment's
 * key is read by the dialog itself, through the same hook.
 *
 * ── Opened from a menu ──
 * The environment page opens it from an item of its Settings menu rather than
 * from a button of its own: with no `children` the dialog has no trigger, and
 * `openSettings` (above) is what the item calls, with `openRequest`. Focus
 * returns to `returnFocusTo` when it closes, since the item that opened it has
 * gone.
 */
export function EnvironmentSettingsDialog({
  orgId,
  projectId,
  envSlug,
  environmentName,
  keys,
  environments = [],
  onChanged,
  onEnvironmentRead,
  onAnyEnvironmentRead,
  onDeleted,
  children,
  openRequest,
  returnFocusTo,
}: {
  orgId: string;
  projectId: string;
  /** The environment the dialog opens on. */
  envSlug: string;
  /** What the page under the dialog calls the environment, for the title until it loads. */
  environmentName: string;
  /**
   * The page's own reader of `envSlug`'s key, which the encryption section
   * uses rather than opening a second one that could disagree with it. Absent
   * where the page holds none, over several environments: the dialog reads it.
   */
  keys?: EnvironmentKeyHandle | undefined;
  /**
   * Every environment whose settings the selector at the top offers, in the
   * project's order. With fewer than two, there is nothing to choose and no
   * selector is drawn.
   */
  environments?: readonly SettingsEnvironment[] | undefined;
  /**
   * Called after each change a section makes, with the environment it was
   * made to, for the page to read what it shows again.
   */
  onChanged: (change: EnvironmentSettingsChange, slug: string) => void;
  /**
   * Called with every read of `envSlug` the dialog makes, each newer than
   * whatever the page read before it: see `useProductionMark`. Never with
   * another environment's, which says nothing about the page's.
   */
  onEnvironmentRead: (environment: EnvironmentDetail) => void;
  /**
   * Called with every read the dialog makes of whichever environment it is
   * showing, with its slug: for a page that confirms writes into several
   * environments by their production marks (see `useProductionMarks`).
   */
  onAnyEnvironmentRead?: ((slug: string, environment: EnvironmentDetail) => void) | undefined;
  /**
   * Once an environment has been deleted from the danger section, by slug:
   * where the page goes, which it knows and the dialog does not (see
   * `EnvironmentScreen`). Absent, the card moves to the project's address.
   */
  onDeleted?: ((slug: string) => void) | undefined;
  /** The Settings button, made the dialog's trigger. Absent where a menu item opens it. */
  children?: ReactElement | undefined;
  /** See `SettingsOpenRequest`. */
  openRequest?: SettingsOpenRequest | null | undefined;
  /** Where focus goes when the dialog closes, when it has no trigger of its own. */
  returnFocusTo?: RefObject<HTMLElement | null> | undefined;
}) {
  const params = useSearchParams();
  const fromAddress = environmentSettingsSectionFromQuery(params?.get(ENVIRONMENT_SETTINGS_PARAM));
  const [section, setSection] = useState(fromAddress);
  const [seen, setSeen] = useState(fromAddress);
  if (fromAddress !== seen) {
    setSeen(fromAddress);
    setSection(fromAddress);
  }

  // Whose settings: the address's where it names an environment on offer,
  // else the one the dialog opens on. Held here as well, so the selector
  // answers in the same frame, and following the address as the section does.
  //
  // It follows the address itself, and the page's environment while the
  // dialog is closed, but never `envSlug` moving under an open dialog. Over
  // several environments `envSlug` is the first one shown, and a reorder (this
  // dialog's own Display order, or a teammate's arriving with a re-read) makes
  // another environment first. Following it then moved an open dialog onto
  // that environment's settings, on the same section, and the next change
  // landed there.
  const addressed = params?.get(ENVIRONMENT_SETTINGS_ENV_PARAM) ?? null;
  const environmentFromAddress = settingsEnvironmentFromQuery(addressed, environments, envSlug);
  const [selected, setSelected] = useState(environmentFromAddress);
  const [seenAddressed, setSeenAddressed] = useState(addressed);
  if (addressed !== seenAddressed) {
    setSeenAddressed(addressed);
    setSelected(environmentFromAddress);
  } else if (section === null && selected !== environmentFromAddress) {
    setSelected(environmentFromAddress);
  }
  // Opened from a menu item: the section and the environment answer now,
  // rather than when the router has caught up with the address.
  const [seenRequest, setSeenRequest] = useState(openRequest ?? null);
  if ((openRequest ?? null) !== seenRequest) {
    setSeenRequest(openRequest ?? null);
    if (openRequest !== null && openRequest !== undefined) {
      setSection('general');
      setSelected(openRequest.environment ?? envSlug);
    }
  }

  /** Whose settings are drawn: the one chosen, where it is still on offer. */
  const current =
    selected === envSlug || environments.some((entry) => entry.slug === selected)
      ? selected
      : envSlug;
  const currentName =
    current === envSlug
      ? environmentName
      : (environments.find((entry) => entry.slug === current)?.name ?? current);

  // Stable, so the body's effects run on what they are about rather than on a
  // fresh closure every render.
  const changed = useCallback(
    (change: EnvironmentSettingsChange) => onChanged(change, current),
    [onChanged, current],
  );
  const read = useCallback(
    (environment: EnvironmentDetail) => {
      onAnyEnvironmentRead?.(current, environment);
      if (current === envSlug) onEnvironmentRead(environment);
    },
    [current, envSlug, onEnvironmentRead, onAnyEnvironmentRead],
  );
  const deleted = useMemo(
    () => (onDeleted === undefined ? undefined : () => onDeleted(current)),
    [onDeleted, current],
  );

  // The section the dialog shows, kept while it closes: the content stays on
  // screen for the closing animation, and an empty frame fading out reads as
  // something having gone wrong.
  const [shown, setShown] = useState<EnvironmentSettingsSection>(fromAddress ?? 'general');
  if (section !== null && section !== shown) setShown(section);

  function changeOpen(open: boolean) {
    // `seen` moves when the address does, not here: Next applies a native
    // history call in a transition after this click's own render, and moving
    // it now would have that render put the old state back.
    if (open) {
      setSection('general');
      openEnvironmentSettings(window, { decoyExposed: isLeaveGuardDecoyExposed() });
      return;
    }
    setSection(null);
    closeEnvironmentSettings(window);
  }

  function show(next: string) {
    if (!isEnvironmentSettingsSection(next)) return;
    setSection(next);
    showEnvironmentSettingsSection(window, next);
  }

  /** The selector at the top: another environment's settings, on the same section. */
  function switchTo(slug: string) {
    if (slug === current) return;
    setSelected(slug);
    showEnvironmentSettingsFor(window, slug === envSlug ? null : slug, section ?? shown);
  }

  const selector =
    environments.length > 1 ? (
      <SettingsEnvironmentSelector
        environments={environments}
        current={current}
        onChange={switchTo}
      />
    ) : null;

  const body = {
    orgId,
    projectId,
    envSlug: current,
    environmentName: currentName,
    section: section ?? shown,
    selector,
    onSectionChange: show,
    onChanged: changed,
    onEnvironmentRead: read,
    onDeleted: deleted,
  };

  return (
    <Dialog open={section !== null} onOpenChange={changeOpen}>
      {children !== undefined ? <DialogTrigger asChild>{children}</DialogTrigger> : null}
      <DialogContent
        onCloseAutoFocus={(event) => {
          // The menu item that opened it is gone: focus goes back to the
          // menu's own button, not to the top of the page.
          if (children !== undefined || returnFocusTo?.current == null) return;
          event.preventDefault();
          returnFocusTo.current.focus();
        }}
        className={cn(
          // A sheet on a narrow screen: the whole viewport, edge to edge, with
          // no frame. The primitive is a small centred box by default, so each
          // of these is an override, and `cn` settles every conflicting pair in
          // this file's favour.
          'top-0 left-0 flex h-dvh max-h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col overflow-hidden rounded-none border-0',
          // From `md`, a large dialog in the middle of the page, one height
          // whichever section is open, so moving between them never resizes it.
          'md:top-1/2 md:left-1/2 md:h-[min(46rem,calc(100dvh-4rem))] md:w-[calc(100vw-4rem)] md:max-w-5xl md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl md:border',
        )}
      >
        {/* Keyed on the environment, so switching it reads the new one afresh
            and nothing half typed for one environment is shown for another. */}
        {keys !== undefined && current === envSlug ? (
          <EnvironmentSettingsBody key={current} {...body} keys={keys} />
        ) : (
          <EnvironmentSettingsBodyReadingKey key={current} {...body} />
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The selector at the top of the dialog: whose settings are being edited.
 * A list of every environment offered, in the project's order, production
 * marked in words as well as colour.
 */
function SettingsEnvironmentSelector({
  environments,
  current,
  onChange,
}: {
  environments: readonly SettingsEnvironment[];
  current: string;
  onChange: (slug: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-2" data-settings-environment="">
      <Label htmlFor={id} className="text-fg-subtle text-sm font-normal">
        Environment
      </Label>
      <Select value={current} onValueChange={onChange}>
        <SelectTrigger id={id} className="h-8 w-auto min-w-44">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {environments.map((environment) => (
            <SelectItem key={environment.slug} value={environment.slug}>
              {environment.isProduction ? `${environment.name}, production` : environment.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * The body, for an environment whose key the page does not hold: read here,
 * through the same hook the page reads its own with, and so through the same
 * check of the encryption mode before it is believed.
 */
function EnvironmentSettingsBodyReadingKey(
  props: Omit<Parameters<typeof EnvironmentSettingsBody>[0], 'keys'>,
) {
  const keys = useEnvironmentKeys({
    orgId: props.orgId,
    projectId: props.projectId,
    envSlug: props.envSlug,
  });
  return <EnvironmentSettingsBody {...props} keys={keys} />;
}

/** The width from which the tabs are a column beside the section: Tailwind's `md`. */
const WIDE_QUERY = '(min-width: 48rem)';

function subscribeToWidth(onChange: () => void): () => void {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/**
 * Whether the tabs are laid out as a column, which decides the arrow keys that
 * move between them: Up and Down in a column, Left and Right in a row. The
 * layout itself is CSS; this only keeps the keys in step with it.
 */
function useTabsInAColumn(): boolean {
  return useSyncExternalStore(
    subscribeToWidth,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => true,
  );
}

/**
 * What the dialog holds while it is open: the environment, read once for every
 * section, its name in the title, the tabs, and the open section beside them.
 *
 * Mounted only while the dialog is, so every opening reads the environment as
 * it is now, and closing drops whatever a section had half typed, as leaving a
 * page did.
 */
function EnvironmentSettingsBody({
  orgId,
  projectId,
  envSlug,
  environmentName,
  keys,
  section,
  selector,
  onSectionChange,
  onChanged,
  onEnvironmentRead,
  onDeleted,
}: {
  orgId: string;
  projectId: string;
  envSlug: string;
  environmentName: string;
  keys: EnvironmentKeyHandle;
  section: EnvironmentSettingsSection;
  /** The selector at the top, choosing whose settings these are; `null` with nothing to choose. */
  selector: ReactNode;
  onSectionChange: (section: string) => void;
  onChanged: (change: EnvironmentSettingsChange) => void;
  onEnvironmentRead: (environment: EnvironmentDetail) => void;
  onDeleted: (() => void) | undefined;
}) {
  const organization = useOrganization(orgId);
  // The secret count comes from the environment detail endpoint only, and the
  // delete confirmation says how much is about to become unreachable: "some
  // secrets" is not an answer anybody can act on.
  const environment = useApiResource<EnvironmentResponse>(
    apiPath.environment(orgId, projectId, envSlug),
  );
  const { reload } = environment;

  const canManage = canAdminister(organization, 'environment.update');
  const groups = useMemo(
    () => visibleSettingsGroups(environmentSettingsSections(organization)),
    [organization],
  );
  const column = useTabsInAColumn();

  const loaded = environment.data?.environment ?? null;
  // Each read goes to the page as well, the one after a change above all: the
  // production mark its table confirms by must not wait on the page's own
  // re-read, which can fail (`useProductionMark`).
  useEffect(() => {
    if (loaded !== null) onEnvironmentRead(loaded);
  }, [loaded, onEnvironmentRead]);
  const value = useMemo<EnvironmentSettingsValue | null>(
    () =>
      loaded === null
        ? null
        : {
            orgId,
            projectId,
            envSlug,
            environment: loaded,
            canManage,
            reload: () => {
              void reload();
              onChanged('environment');
            },
            keys,
            keyChanged: () => onChanged('key'),
            deleted: onDeleted,
          },
    [orgId, projectId, envSlug, loaded, canManage, reload, keys, onChanged, onDeleted],
  );

  // A panel for every tab the viewer is shown, and for the open section when
  // it is not one of them: somebody sent a link to a section they are not
  // shown gets the sentence that says who can use it, with no tab claiming to
  // be where they are.
  const panels = groups.flatMap((group) => group.sections.map((tab) => tab.section));
  if (!panels.includes(section)) panels.push(section);

  return (
    <>
      <DialogHeader className="border-line-subtle shrink-0 pb-4 md:border-b">
        {selector}
        <div className="flex flex-wrap items-center gap-2.5">
          <DialogTitle className="text-lg">{`${loaded?.name ?? environmentName} settings`}</DialogTitle>
          <EnvironmentBadge isProduction={loaded?.isProduction ?? false} />
        </div>
        {/* Read by assistive technology on every screen, shown only where
            there is room for it above the section. */}
        <DialogDescription className="max-md:sr-only">
          How this environment is named, ordered and classified, the key its values are encrypted
          under, what it inherits, and how its values may leave it.
        </DialogDescription>
      </DialogHeader>

      <Tabs
        value={section}
        onValueChange={onSectionChange}
        orientation={column ? 'vertical' : 'horizontal'}
        className="flex min-h-0 flex-1 flex-col md:flex-row"
      >
        <TabsList
          aria-label="Environment settings"
          className={cn(
            // A row under the title on a narrow screen, scrolling sideways when
            // the tabs do not fit, as the tab bar does everywhere else.
            'shrink-0 px-5',
            // A column beside the section from `md`, with a hairline between.
            'md:border-line-subtle md:w-52 md:flex-col md:items-stretch md:gap-0 md:overflow-x-hidden md:overflow-y-auto md:border-r md:px-3 md:py-4 md:shadow-none',
          )}
        >
          {groups.flatMap((group, groupIndex) =>
            group.sections.map((tab, index) => (
              <TabsTrigger
                key={tab.section}
                value={tab.section}
                className={cn(
                  'md:rounded-none md:border-b-0 md:border-l-2 md:py-1.5 md:text-left',
                  // The space before a group, in the column: what still sets
                  // Danger zone apart from the sections above it.
                  groupIndex > 0 && index === 0 && 'md:mt-3',
                )}
              >
                {tab.label}
              </TabsTrigger>
            )),
          )}
        </TabsList>

        {/* The section, scrolling inside the dialog rather than the page
            behind it, its fields held to a form's measure (see
            `settings-layout.tsx`). `min-w-0` so a wide table or a long
            unbroken token shrinks this column instead of widening the dialog. */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 py-5 [&_[data-field]]:max-w-2xl">
          {environment.loading && environment.data === null ? (
            <FormSkeleton />
          ) : environment.error !== null ? (
            <ErrorState
              subject="this environment"
              error={environment.error}
              onRetry={environment.reload}
            />
          ) : value !== null ? (
            <EnvironmentSettingsContext value={value}>
              {panels.map((id) => {
                const Panel = SECTION_PANELS[id];
                return (
                  <TabsContent key={id} value={id} className="pt-0">
                    <Panel />
                  </TabsContent>
                );
              })}
            </EnvironmentSettingsContext>
          ) : null}
        </div>
      </Tabs>
    </>
  );
}

/** General: the name, the slug, the display order, and whether it is production. */
export function EnvironmentGeneralSettings() {
  const { orgId, projectId, environment, canManage, reload } = useEnvironmentSettings();

  return (
    <EnvironmentSettingsForm
      orgId={orgId}
      projectId={projectId}
      environment={environment}
      canManage={canManage}
      // The page reads the project again (`reload` tells it), which is where
      // its heading and its switcher take a new name from. The breadcrumb
      // stops at the project and names no environment.
      onChanged={reload}
    />
  );
}

/**
 * Encryption key: rotating it is a rarer and heavier act than renaming. The
 * card shows the key as the page under the dialog holds it open, through the
 * page's own reader, so a share, a rotation or an upgrade made here is what
 * the page shows too; a rotation or an upgrade is also reported, for the page
 * to drop the values its table holds open under the old key.
 *
 * The key is read again whenever the section opens, as the card used to on a
 * page of its own: the page read it when it loaded, and another administrator
 * may have rotated or shared it since.
 */
export function EnvironmentEncryptionSettings() {
  const { orgId, projectId, envSlug, environment, canManage, keys, keyChanged } =
    useEnvironmentSettings();
  const { reload: readKeyAgain } = keys;
  useEffect(() => {
    readKeyAgain();
  }, [readKeyAgain]);

  return (
    <EnvironmentKeyCard
      orgId={orgId}
      projectId={projectId}
      envSlug={envSlug}
      environmentName={environment.name}
      isProduction={environment.isProduction}
      canManage={canManage}
      keys={keys}
      onKeyChanged={keyChanged}
    />
  );
}

/**
 * Inheritance: where this environment's values come from. It reads its own
 * state and reloads the environment when it changes it, so the title's badge
 * and General stay in step.
 */
export function EnvironmentInheritanceSettings() {
  const { orgId, projectId, environment, canManage, reload } = useEnvironmentSettings();

  return (
    <InheritanceCard
      orgId={orgId}
      projectId={projectId}
      environment={environment}
      canManage={canManage}
      onChanged={reload}
    />
  );
}

/**
 * Policy: where this environment's values may go, plaintext export, and the
 * alert when it is read from somewhere new, with the list of everywhere it has
 * been read from. The read-alert emails link here.
 */
export function EnvironmentPolicySettings() {
  const { orgId, projectId, environment, canManage, reload } = useEnvironmentSettings();

  return (
    <EnvironmentPolicyCard
      orgId={orgId}
      projectId={projectId}
      environment={environment}
      canManage={canManage}
      onChanged={reload}
    />
  );
}

/**
 * Danger zone: deleting the environment, for a viewer who holds
 * `environment.delete`. The tab is not shown to anybody else; one who arrives
 * at its address anyway is told who can, rather than shown nothing.
 */
export function EnvironmentDangerSettings() {
  const { orgId, projectId, environment, deleted } = useEnvironmentSettings();
  const organization = useOrganization(orgId);

  if (!canAdminister(organization, 'environment.delete')) {
    return (
      <Alert tone="info" title="Only an owner or admin can delete this environment">
        <p>
          Deleting it makes every secret in it unreachable for everybody who reads it, so it is kept
          to the people who administer the organisation.
        </p>
      </Alert>
    );
  }

  return (
    <DeleteEnvironmentCard
      orgId={orgId}
      projectId={projectId}
      environment={environment}
      onDeleted={deleted}
    />
  );
}

/** Which component draws each section. */
const SECTION_PANELS: Record<EnvironmentSettingsSection, ComponentType> = {
  general: EnvironmentGeneralSettings,
  encryption: EnvironmentEncryptionSettings,
  inheritance: EnvironmentInheritanceSettings,
  policy: EnvironmentPolicySettings,
  danger: EnvironmentDangerSettings,
};

/** What the settings dialog last read of the production mark, and which page read it followed. */
export interface ProductionSeenInSettings {
  isProduction: boolean;
  /** The page's own read (its project's data) at the moment the dialog's arrived. */
  after: unknown;
}

/**
 * The production mark the environment page goes by: the settings dialog's,
 * when the dialog read the environment after the page's own read, and the
 * page's otherwise.
 *
 * ── Why the page cannot simply wait for its own ──
 * The table confirms a write by this mark: production asks for more before a
 * value is saved. After "Mark as production" the page re-reads its project,
 * and when that re-read failed, the page went on with the mark as it was:
 * writes into production without production's confirmation, under a heading
 * with no badge. The dialog's read after the change is newer than anything the
 * page holds until the page's next read lands, so until then it is the one.
 */
export function productionMark(
  seen: ProductionSeenInSettings | null,
  pageRead: unknown,
  fromPage: boolean,
): boolean {
  return seen !== null && seen.after === pageRead ? seen.isProduction : fromPage;
}

/**
 * `productionMark` for the environment page: the mark to go by, and the
 * callback the settings dialog hands each read of the environment to.
 */
export function useProductionMark(
  pageRead: unknown,
  fromPage: boolean,
): { isProduction: boolean; settingsRead: (environment: EnvironmentDetail) => void } {
  const [seen, setSeen] = useState<ProductionSeenInSettings | null>(null);
  // The latest-ref pattern: the callback is handed to the dialog once, and
  // reads the page's read as it stands when the dialog's arrives.
  const latestPageRead = useRef(pageRead);
  useEffect(() => {
    latestPageRead.current = pageRead;
  });
  const settingsRead = useCallback((environment: EnvironmentDetail) => {
    setSeen({ isProduction: environment.isProduction, after: latestPageRead.current });
  }, []);
  return { isProduction: productionMark(seen, pageRead, fromPage), settingsRead };
}

/**
 * `listed`, each with the production mark to go by (`productionMark`, by
 * slug), and `listed` itself where no mark differs.
 */
export function markedEnvironments<T extends { slug: string; isProduction: boolean }>(
  listed: readonly T[],
  seen: ReadonlyMap<string, ProductionSeenInSettings>,
  pageRead: unknown,
): readonly T[] {
  let differs = false;
  const next = listed.map((entry) => {
    const isProduction = productionMark(seen.get(entry.slug) ?? null, pageRead, entry.isProduction);
    if (isProduction === entry.isProduction) return entry;
    differs = true;
    return { ...entry, isProduction };
  });
  return differs ? next : listed;
}

/**
 * `productionMark` for a page over several environments: each environment's
 * mark to go by, and the callback the settings dialog hands each read of
 * whichever environment it shows to.
 *
 * The stacked table confirms a write into each environment by that
 * environment's mark, which comes from the page's read of the project. After
 * "Mark as production" in the dialog, a re-read that failed left the table
 * writing into the new production environment without production's
 * confirmation; the dialog's read is newer, so until the page's next read
 * lands it is the one, environment by environment, as on the single page.
 *
 * `listed` comes back as it was where no mark differs, so a page that keys
 * its reads on it does not read again for nothing.
 */
export function useProductionMarks<T extends { slug: string; isProduction: boolean }>(
  pageRead: unknown,
  listed: readonly T[],
): {
  marked: readonly T[];
  settingsRead: (slug: string, environment: EnvironmentDetail) => void;
} {
  const [seen, setSeen] = useState<ReadonlyMap<string, ProductionSeenInSettings>>(() => new Map());
  const latestPageRead = useRef(pageRead);
  useEffect(() => {
    latestPageRead.current = pageRead;
  });
  const settingsRead = useCallback((slug: string, environment: EnvironmentDetail) => {
    setSeen((current) =>
      new Map(current).set(slug, {
        isProduction: environment.isProduction,
        after: latestPageRead.current,
      }),
    );
  }, []);
  const marked = useMemo(
    () => markedEnvironments(listed, seen, pageRead),
    [listed, seen, pageRead],
  );
  return { marked, settingsRead };
}

/**
 * Said above the environment page's values when the page could not read the
 * environment again after a change made in its settings, twice. It does not
 * stand in anybody's way: the change was saved, the production mark comes from
 * the settings' own read (`useProductionMark`, or `useProductionMarks` over several
 * environments), and the rest is the heading and
 * the badges, which a retry or a reload puts right.
 */
export function SettingsCatchUpNotice({ show, onRetry }: { show: boolean; onRetry: () => void }) {
  if (!show) return null;
  return (
    <Alert tone="warning" title="This page has not caught up with the settings">
      <p>
        The change was saved, but this page could not read the environment again afterwards, so its
        heading and badges may still show it as it was.
      </p>
      <Button variant="secondary" size="sm" className="mt-3" onClick={onRetry}>
        Try again
      </Button>
    </Alert>
  );
}
