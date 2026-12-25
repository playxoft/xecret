'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { api } from '@/lib/api';
import { PageHeader } from '@/components/layout';
import {
  Alert,
  Badge,
  Button,
  ChevronDownIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HistoryIcon,
  LayersIcon,
  SettingsIcon,
  UserIcon,
} from '@/components/ui';
import { PromoteDialog } from '@/components/changes/promote-dialog';
import { RestorePointDialog } from '@/components/changes/restore-point-dialog';
import {
  EncryptionUpgradePanel,
  EnvKeyUnavailableState,
  NeedsRotationBanner,
  PendingSharesBanner,
  RotationDialog,
  useEnvironmentKeys,
} from '@/components/envkeys';
import { OverridesCard } from '@/components/overrides/overrides-card';
import { usePlanFeature, usePlanLimit } from '@/components/plans/plan-entitlements';
import { LockedMenuItem } from '@/components/plans/plan-lock';
import { secretPolicyFrom } from '@/components/policies/policy-checks';
import { SecretPolicyProvider, useOrgPolicies } from '@/components/policies/secret-policy-context';
import { CreateEnvironmentDialog } from '@/components/projects/create-environment-dialog';
import { EnvironmentBadge } from '@/components/projects/environment-badge';
import { EnvironmentSwitcher } from '@/components/projects/environment-switcher';
import {
  environmentAddress,
  ENVS_PARAM,
  parseEnvsParam,
  projectAddressEnvironment,
  resolveView,
  viewHref,
} from '@/components/projects/environment-view';
import { ProjectActions } from '@/components/projects/project-actions';
import type { ProjectResponse } from '@/components/projects/types';
import { ExportDialog } from '@/components/secrets/export-dialog';
import { ImportDialog } from '@/components/secrets/import-dialog';
import { SecretTable, SecretTableSkeleton } from '@/components/secrets/secret-table';
import type { SecretListResponse, SecretSummary } from '@/components/secrets/types';
import { useOpenedNotes } from '@/components/secrets/use-opened-notes';
import {
  askBeforeLeaving,
  isLeaveGuardArmed,
  subscribeLeaveGuard,
} from '@/components/ui/leave-guard';
import {
  closeEnvironmentSettings,
  leaveDeletedEnvironment,
} from '../_lib/environment-settings-history';
import {
  apiPath,
  appPath,
  ENVIRONMENT_SETTINGS_ENV_PARAM,
  ENVIRONMENT_SETTINGS_PARAM,
  withQuery,
} from '../_lib/paths';
import { listingAfterFailure } from '../_lib/secret-listing';
import type { SecretListState } from '../_lib/secret-listing';
import { useApiResource } from '../_lib/use-api-resource';
import type { ApiResource } from '../_lib/use-api-resource';
import { MultiEnvironmentView } from './multi-environment-screen';
import {
  EnvironmentSettingsDialog,
  SettingsCatchUpNotice,
  useProductionMark,
} from './environment-settings-screen';
import type { EnvironmentSettingsChange } from './environment-settings-screen';
import { EmptyProjectView } from './project-screen';
import { ErrorState } from './resource-states';
import { canAdminister, useOrganization, useSession } from './session';

/** The API clamps `limit` to 200. Most environments arrive in one request. */
const PAGE_SIZE = 200;

/**
 * A project's environments: one on its own, or several together.
 *
 * `/app/{orgId}/{projectId}/{envSlug}` is that environment's table, and the
 * same address with `?envs=all` or `?envs=development,staging` is the rows of
 * several (see `environment-view.ts` for the address, and why it is a query).
 *
 * ── The project's own address ──
 * `/app/{orgId}/{projectId}` is drawn by this screen too, with `envSlug` as
 * `null`: it is the default environment's table (`defaultEnvironment`:
 * `development`, else the first in the project's order), drawn right there,
 * with no move to another address and no second page load. Everything on it
 * works as on the environment's own address: its settings open over it as
 * `?settings=`, `?envs=` shows several, and changing what is on screen from
 * there stays on the project's address (`environmentAddress`). Moving to
 * another environment goes to that environment's own address. A project with
 * no environment at all has nothing to show there but the way to create one
 * (`EmptyProjectView`).
 *
 * ── What lives here for the whole project ──
 * A project has no page of its own any more, so its controls are on this one:
 * the Manage menu (members, invite, import archive, rename, description,
 * delete) at the end of the heading's actions, and "New environment" beside
 * the capsules and in their `⋯` menu. The project's description is at the top
 * of the Manage menu.
 *
 * ── Changing the view ──
 * Which environments are on screen is the address's query, written with the
 * browser's own history API when only the query changes, so a shift-click
 * needs no round trip and keeps this screen mounted. A change that takes work
 * off the screen (the single table and its staged edits, or an environment
 * whose lines hold a typed value) goes through the unsaved-changes guard
 * first.
 */
export function EnvironmentScreen({
  orgId,
  projectId,
  envSlug,
}: {
  orgId: string;
  projectId: string;
  /** The environment the address names, or `null` on the project's own address. */
  envSlug: string | null;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const organization = useOrganization(orgId);
  const { refreshTrail } = useSession();
  // One request answers two questions: what this environment is, and what its
  // siblings are for the switcher. Asking `…/environments/{envSlug}` instead
  // would give a secret count this screen can already see, and would still need
  // a second call to populate the switcher. On the project's own address it is
  // also the one request that says which environment that address shows.
  const project = useApiResource<ProjectResponse>(apiPath.project(orgId, projectId));
  const environments = project.data?.environments ?? null;
  const [creating, setCreating] = useState(false);

  const atProjectAddress = envSlug === null;

  /**
   * On the project's own address, the environment it shows: worked out once,
   * then held, so a re-read of the project (a teammate adding `development`,
   * a change of display order) never swaps it for another under an open page.
   * Moved on from only once it has been deleted, and only once its settings
   * are closed and no unsaved work is at stake. See `projectAddressEnvironment`.
   *
   * Adjusted during render, React's way to follow a value that changes, so
   * the page is never painted on an environment it is about to leave.
   */
  const [addressShows, setAddressShows] = useState<string | null>(null);
  const unsavedWork = useSyncExternalStore(subscribeLeaveGuard, isLeaveGuardArmed, () => false);
  const settingsOpen = searchParams?.get(ENVIRONMENT_SETTINGS_PARAM) != null;
  const fromProjectAddress =
    atProjectAddress && environments !== null
      ? projectAddressEnvironment({ environments, shown: addressShows, settingsOpen, unsavedWork })
      : null;
  if (fromProjectAddress !== null && fromProjectAddress.slug !== addressShows) {
    setAddressShows(fromProjectAddress.slug);
  }

  /**
   * The environment this page is about: the address's own, or on the
   * project's address the one it shows.
   */
  const currentSlug =
    envSlug ?? (fromProjectAddress !== null ? fromProjectAddress.slug : addressShows);
  /** The environment shown on the project's address has been deleted, and is held. */
  const shownIsGone = fromProjectAddress?.gone === true;

  const selection = parseEnvsParam(searchParams?.get(ENVS_PARAM));
  const view =
    environments === null || currentSlug === null
      ? null
      : resolveView(environments, currentSlug, selection);
  const shown = view?.mode === 'multi' ? new Set(view.slugs) : null;

  const projectHref = appPath.project(orgId, projectId);
  /** An environment's own address, always: where moving to it goes. */
  const environmentHref = useCallback(
    (slug: string) => appPath.environment(orgId, projectId, slug),
    [orgId, projectId],
  );
  /** An environment on its own, as this page links to it. See `environmentAddress`. */
  const ownHref = environmentAddress(environmentHref, {
    projectHref,
    atProjectAddress,
    anchorSlug: currentSlug ?? '',
  });
  /** A view of these environments, from here. */
  const hrefOf = (slugs: Iterable<string>) =>
    viewHref(ownHref, environments ?? [], currentSlug ?? '', slugs);

  // The address says what it means once: a set of one is that environment's
  // own address, a set of every one is `all`, and slugs the project does not
  // have are dropped. Only when there is a query to tidy: any other parameter
  // on a plain address is left alone.
  const canonical =
    view === null || selection.kind === 'single'
      ? null
      : view.mode === 'single'
        ? ownHref(view.slug)
        : hrefOf(view.slugs);
  useEffect(() => {
    if (canonical === null) return;
    const target = new URL(canonical, window.location.origin);
    const here = window.location;
    if (target.pathname === here.pathname && target.search === here.search) return;
    if (target.pathname === here.pathname) window.history.replaceState(null, '', canonical);
    else router.replace(canonical);
  }, [canonical, router]);

  /**
   * Goes to a view of these environments: a shift-click, "All", or the
   * checkboxes in the switcher's menu.
   */
  function show(slugs: ReadonlySet<string>) {
    if (environments === null) return;
    const href = hrefOf(slugs);
    // Leaving the single table unmounts it and every staged edit in it, and
    // taking an environment off unmounts its lines' editors. Adding one to a
    // view of several loses nothing and asks nothing.
    const drops = shown === null || [...shown].some((slug) => !slugs.has(slug));
    if (drops && askBeforeLeaving(href)) return;
    const target = new URL(href, window.location.origin);
    if (target.pathname === window.location.pathname) window.history.pushState(null, '', href);
    else router.push(href);
  }

  /**
   * Once an environment is deleted from its settings, by slug.
   *
   * The environment on screen, from the single view: see
   * `leaveDeletedEnvironment`. The project's address closes the settings and
   * reads the project again, and an environment's own address goes to the
   * project's. Any other environment (picked in the dialog's selector, or one
   * of several on screen): the settings close and the project is read again,
   * which takes it off the switcher and off the view; the page stays where
   * it is, unless the address's own environment was the one deleted.
   */
  function environmentDeleted(slug: string) {
    const multi = view?.mode === 'multi';
    if (!multi && slug === currentSlug) {
      leaveDeletedEnvironment(window, {
        atProjectAddress,
        projectHref,
        replace: (href) => router.replace(href),
        refresh: () => void project.refresh(),
      });
      return;
    }
    if (multi && slug === envSlug && !atProjectAddress) {
      // The path names the environment that is gone: the view of the rest is
      // kept, under the project's own address, in place of the entry the
      // settings are open on, so Back does not reopen them.
      const query = new URLSearchParams(window.location.search);
      query.delete(ENVIRONMENT_SETTINGS_PARAM);
      query.delete(ENVIRONMENT_SETTINGS_ENV_PARAM);
      const rest = query.toString();
      router.replace(`${projectHref}${rest.length > 0 ? `?${rest}` : ''}`);
      return;
    }
    closeEnvironmentSettings(window);
    void project.refresh();
  }

  const canCreateEnvironment = canAdminister(organization, 'environment.create');
  const createLock = usePlanLimit('environmentsPerProject', environments?.length ?? null);

  const switcher =
    environments !== null && environments.length > 0 && currentSlug !== null ? (
      // A strip of its own under the heading rather than a cluster in its
      // actions, and only as wide as its contents. It is what says which
      // environment this is: the breadcrumb stops at the project.
      <EnvironmentSwitcher
        environments={environments}
        currentSlug={currentSlug}
        shown={shown}
        href={ownHref}
        viewHref={hrefOf}
        onShow={show}
        {...(canCreateEnvironment ? { onCreate: () => setCreating(true) } : {})}
        createLock={createLock}
      />
    ) : null;

  const projectActions =
    organization !== null && project.data !== null ? (
      <ProjectActions
        orgId={orgId}
        project={project.data.project}
        environments={project.data.environments}
        organization={organization}
        onChanged={() => {
          void project.reload();
          // For a rename: the breadcrumb reads the name from the shell's own
          // request, which this screen's reload does not touch.
          refreshTrail();
        }}
      />
    ) : null;

  let body: ReactNode;
  if (atProjectAddress && project.error !== null && project.data === null) {
    // Which environment the address shows is the project's answer, and there
    // is none: the heading cannot name one, so it names the project.
    body = (
      <div className="flex flex-col gap-6">
        <PageHeader title="Project" />
        <ErrorState subject="this project" error={project.error} onRetry={project.reload} />
      </div>
    );
  } else if (atProjectAddress && project.data === null) {
    // The shape of the table that is about to be drawn, rather than a heading
    // that changes a beat later.
    body = (
      <div className="flex flex-col gap-6">
        <p role="status" className="sr-only">
          Opening this project
        </p>
        <SecretTableSkeleton />
      </div>
    );
  } else if (atProjectAddress && project.data !== null && currentSlug === null) {
    body = (
      <EmptyProjectView
        project={project.data}
        projectActions={projectActions}
        canCreateEnvironment={canCreateEnvironment}
        createLock={createLock}
        onCreate={() => setCreating(true)}
      />
    );
  } else if (view?.mode === 'multi' && environments !== null) {
    body = (
      <MultiEnvironmentView
        orgId={orgId}
        projectId={projectId}
        project={project}
        environments={environments}
        shown={environments.filter((entry) => shown?.has(entry.slug) === true)}
        all={view.all}
        switcher={switcher}
        projectActions={projectActions}
        onEnvironmentDeleted={environmentDeleted}
      />
    );
  } else if (
    (view === null && selection.kind !== 'single') ||
    (view?.mode === 'single' && view.slug !== currentSlug)
  ) {
    // On the way to the view the address asked for: nothing of this
    // environment's is fetched for a table that is about to be replaced.
    body = <SecretTableSkeleton />;
  } else if (currentSlug !== null) {
    body = (
      <SingleEnvironmentView
        // Keyed on the environment, as the environment's own page is keyed on
        // its address, so no state that describes one environment (a filter,
        // a selection, a revealed value, an open dialog) survives into
        // another. On the project's address the default can change under a
        // mounted screen: the environment it showed deleted from its own
        // settings, and the project read again.
        key={currentSlug}
        orgId={orgId}
        projectId={projectId}
        envSlug={currentSlug}
        project={project}
        switcher={switcher}
        projectActions={projectActions}
        onEnvironmentDeleted={environmentDeleted}
      />
    );
  }

  if (shownIsGone && unsavedWork && currentSlug !== null) {
    // Held, rather than swapped for the next default under the edits staged
    // in it: they cannot be saved to an environment that no longer exists,
    // but they may be the only copy of what was typed.
    body = (
      <div className="flex flex-col gap-6">
        <Alert tone="warning" title="This environment has been deleted">
          <p>
            {`${currentSlug} no longer exists, so the changes below cannot be saved. Copy anything you need from them, then discard them to open the project's next environment.`}
          </p>
        </Alert>
        {body}
      </div>
    );
  }

  return (
    <>
      {body}
      {/* How to show several environments together, said once at the foot of
          the page in small print, rather than above the values it would push
          down. The switcher's own menu and its capsules' hover hints say it
          too. */}
      {environments !== null && environments.length > 1 && currentSlug !== null ? (
        <p data-hint="show-together" className="text-fg-subtle mt-6 text-xs">
          To show environments together, Shift+click their capsules, or pick them under &ldquo;Show
          together&rdquo; in the &hellip; menu beside them.
        </p>
      ) : null}
      {environments !== null ? (
        <CreateEnvironmentDialog
          orgId={orgId}
          projectId={projectId}
          nextSortOrder={environments.length}
          open={creating}
          onOpenChange={setCreating}
          // Into the environment just made: it is empty and ready for its first
          // secret, which is the next thing anybody does.
          onCreated={(created) => {
            void project.reload();
            router.push(environmentHref(created.slug));
          }}
        />
      ) : null}
    </>
  );
}

/** One environment's secrets, with everything that acts on that environment. */
function SingleEnvironmentView({
  orgId,
  projectId,
  envSlug,
  project,
  switcher,
  projectActions,
  onEnvironmentDeleted,
}: {
  orgId: string;
  projectId: string;
  envSlug: string;
  /** The project, read once by the screen for the heading, the switcher and this. */
  project: ApiResource<ProjectResponse>;
  /** The environment capsules, drawn under the heading. */
  switcher: ReactNode;
  /** The project's Manage menu, at the end of the heading's actions. */
  projectActions: ReactNode;
  /** Where to go once an environment is deleted from the settings, by slug. */
  onEnvironmentDeleted: (slug: string) => void;
}) {
  const environment = project.data?.environments.find((entry) => entry.slug === envSlug);

  const secrets = useSecretList(orgId, projectId, envSlug);

  const organization = useOrganization(orgId);

  /**
   * This environment's key state, and the IO that follows from it.
   *
   * Read here rather than inside the table because three different things need
   * it: the table (to read and write values), the banners above it (to say why
   * it cannot), and the rotation dialog. Fetching it in each would give them
   * three answers that can disagree about whether a rotation has landed.
   */
  const keys = useEnvironmentKeys({
    orgId,
    projectId,
    envSlug,
  });

  const [rotating, setRotating] = useState(false);

  const io = keys.state.status === 'open' || keys.state.status === 'server' ? keys.state.io : null;
  const material = keys.state.status === 'open' ? keys.state.material : null;
  const keyState =
    keys.state.status === 'open' || keys.state.status === 'server' ? keys.state.keys : null;
  // Admins only: `pendingGrants` is `null` for a caller who may not see who is
  // waiting, which is the same answer as "nobody is".
  const pendingCount = keyState?.pendingGrants?.length ?? 0;

  /**
   * The listing the table renders: the masked one, with each note readable.
   *
   * In an end-to-end encrypted environment a note arrives only as `encNote`,
   * and the table reads `note` — so this is the step that makes a saved note
   * show up as saved. See `use-opened-notes.ts`.
   */
  const { secrets: listing, remember: rememberNotes } = useOpenedNotes(secrets.data, io);

  /**
   * Whether to offer the rotation button.
   *
   * The coarse half of the answer, and deliberately so: rotation is
   * `environment.update`, which a per-project grant can also confer, and only
   * the server knows those. Showing the button to somebody the server will
   * refuse is a worse failure than hiding it from somebody who could — the
   * dialog reads the recipient list first and would fail there instead, after
   * they had read the whole ceremony.
   */
  const canRotate = canAdminister(organization, 'environment.update');

  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);

  /**
   * How many times something outside the table has written to this environment.
   *
   * The import dialog lives here rather than in the table, and it can overwrite
   * existing values. The table needs to hear about that: see `externalWrites` on
   * `SecretTable` for what a write it cannot see does to the values it is
   * holding decrypted.
   */
  const [externalWrites, setExternalWrites] = useState(0);

  /**
   * The personal-override dialog's name — `''` for a new one — or `null`.
   *
   * Held here because the "My overrides" card is drawn only once there is an
   * override to show, so the first one is set from this screen's menu; the
   * card's own buttons open the same dialog through the same state. This
   * screen remounts on a change of environment (see the page's `key`), so a
   * value typed for staging can never be saved as production's.
   */
  const [overrideFor, setOverrideFor] = useState<string | null>(null);

  // The project's, or the settings dialog's when that read is newer: the table
  // confirms production writes by it (`useProductionMark`).
  const production = useProductionMark(project.data, environment?.isProduction ?? false);
  const isProduction = production.isProduction;

  /**
   * The organisation's secret policy (P19 §8), read once for the whole screen.
   *
   * Every editor below — a stored row, a new row, a compared cell, the import
   * — asks it before it encrypts, so it is read here and handed down rather
   * than fetched per row. Until it lands, or when it cannot be read, a write
   * that carries a value is refused saying so (review round 1, M5): the value
   * rules live only in the clients, and saving without them is skipping them.
   * A rename or a note still saves — the server asks the name rule itself.
   */
  const policies = useOrgPolicies(orgId);
  const secretPolicy = secretPolicyFrom(policies);

  /**
   * What this environment inherits from (P19 §1), by name where the listing has
   * it. The table below shows this environment's *own* values — an inherited
   * one belongs to the parent and is edited there — so the heading is where a
   * reader learns that `xecret run` will hand their process more than the rows
   * on this page.
   */
  const parentSlug = environment?.parent ?? null;
  const parentEnvironment =
    parentSlug === null
      ? undefined
      : project.data?.environments.find((entry) => entry.slug === parentSlug);

  const [promoting, setPromoting] = useState(false);
  const [restoringPoint, setRestoringPoint] = useState(false);
  /** The key state's own facts, in every state that has them — an unavailable one included. */
  const keyFacts =
    keys.state.status === 'open' ||
    keys.state.status === 'server' ||
    keys.state.status === 'unavailable'
      ? keys.state.keys
      : null;
  /**
   * Promotion and point-in-time restore are re-encryptions performed here, in
   * this browser, under this environment's key — so they are offered exactly
   * when that key is open. Who may *apply* them is the server's to decide.
   */
  const canChangeInBulk = material !== null && organization !== null;

  /**
   * Offered in every end-to-end encrypted environment — the only kind an
   * override exists for. The plan, the vault and the key state are the
   * dialog's to explain, so somebody who cannot set one yet finds out why
   * rather than finding nothing.
   */
  const offersOverride = keyFacts?.encryptionMode === 'e2ee';

  // The three acts in the "Changes" menu each need a feature of the plan. The
  // items are drawn locked, with the plan that includes them, rather than
  // opening a dialog whose last step is a refusal.
  const promoteLock = usePlanFeature('environmentPromotion');
  const restoreLock = usePlanFeature('pointInTimeRestore');
  const overrideLock = usePlanFeature('personalOverrides');

  /** A write this table did not make — see `externalWrites`. */
  function wroteElsewhere() {
    setExternalWrites((current) => current + 1);
    secrets.reload();
  }

  /**
   * A change made in the settings, which open over this page: what it changes
   * here is read again. The project carries the heading, the production mark
   * the table confirms by, the parent badge and the export policy. A new key
   * (rotated, or the environment upgraded to one) is read again by the dialog
   * through `keys`, which is this page's own; what is left is the listing, and
   * the values the table holds open under the key that was retired.
   *
   * In the background (`refresh`): a re-read nobody here asked for must not
   * swap the table, and the edits staged in it, for a retry state when it
   * fails. Stable, so the open dialog is not handed a new one on every render.
   */
  const { refresh: refreshProject } = project;
  const { refresh: refreshSecrets } = secrets;
  const settingsChanged = useCallback(
    (change: EnvironmentSettingsChange, slug: string) => {
      // Once more if it fails, and then said (`SettingsCatchUpNotice`).
      void refreshProject().then((landed) => {
        if (!landed) void refreshProject();
      });
      // Another environment's key, changed from the dialog's selector, says
      // nothing about the values this table holds open.
      if (change === 'key' && slug === envSlug) {
        refreshSecrets();
        setExternalWrites((current) => current + 1);
      }
    },
    [refreshProject, refreshSecrets, setExternalWrites, envSlug],
  );

  return (
    <SecretPolicyProvider policy={secretPolicy}>
      <div className="flex flex-col gap-6">
        <PageHeader
          title={environment?.name ?? envSlug}
          // The slug and the display name differ by more than case for most
          // environments, so the heading waits for the project rather than
          // rewriting itself a beat later. The badge waits with it: `isProduction`
          // is false until the same request lands.
          titleLoading={project.data === null && project.error === null}
          badge={
            <>
              <EnvironmentBadge isProduction={isProduction} />
              {parentSlug !== null ? (
                <Link
                  href={appPath.environment(orgId, projectId, parentSlug)}
                  title={`${environment?.name ?? envSlug} inherits every value it does not set itself from ${parentEnvironment?.name ?? parentSlug}. xecret run resolves the chain; this page lists only this environment's own values.`}
                  className="rounded-full"
                >
                  <Badge tone="accent">
                    <LayersIcon aria-hidden="true" className="size-3.5" />
                    Inherits from {parentEnvironment?.name ?? parentSlug}
                  </Badge>
                </Link>
              ) : null}
            </>
          }
          description={
            <>
              {isProduction
                ? 'Production is deny-by-default: only admins and members with an explicit grant can read these values.'
                : 'Values are masked until you reveal them, and every reveal is recorded in the audit log.'}
              {parentSlug !== null
                ? ` It inherits from ${parentEnvironment?.name ?? parentSlug}: the rows below are its own values, and anything it does not set comes from there when it is read.`
                : ''}
            </>
          }
          actions={
            <>
              {canChangeInBulk || offersOverride ? (
                // Two acts on the whole environment, behind one control: both
                // rewrite many secrets at once, both preview before they write,
                // and neither is something a person reaches for every day. And
                // one act on nobody's values but yours, set apart beneath them.
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="secondary" size="sm">
                      <HistoryIcon className="size-4" />
                      Changes
                      <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    {canChangeInBulk ? (
                      <>
                        <LockedMenuItem lock={promoteLock} onSelect={() => setPromoting(true)}>
                          <LayersIcon className="size-4" />
                          Promote from another environment…
                        </LockedMenuItem>
                        <LockedMenuItem lock={restoreLock} onSelect={() => setRestoringPoint(true)}>
                          <HistoryIcon className="size-4" />
                          Restore to a point in time…
                        </LockedMenuItem>
                      </>
                    ) : null}
                    {/* Where the first override is set, now that the card it
                        used to be set from is drawn only once one exists.
                        Labelled, because everything above it changes what the
                        whole team reads and this changes what nobody else does. */}
                    {offersOverride ? (
                      <>
                        {canChangeInBulk ? <DropdownMenuSeparator /> : null}
                        <DropdownMenuLabel>Only for you</DropdownMenuLabel>
                        <LockedMenuItem lock={overrideLock} onSelect={() => setOverrideFor('')}>
                          <UserIcon className="size-4" />
                          Set a personal override…
                        </LockedMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}

              {/* Import and export moved into the table's own toolbar, beside the
                controls that also act on this environment's secrets. What is
                left here acts on the *environment*, which is what the page
                heading is about. */}
              <EnvironmentSettingsDialog
                orgId={orgId}
                projectId={projectId}
                envSlug={envSlug}
                environmentName={environment?.name ?? envSlug}
                keys={keys}
                // Every environment of the project, for the selector at the top
                // of the dialog, which switches whose settings are edited.
                environments={project.data?.environments ?? []}
                onChanged={settingsChanged}
                onEnvironmentRead={production.settingsRead}
                onDeleted={onEnvironmentDeleted}
              >
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Settings for ${environment?.name ?? envSlug}`}
                >
                  <SettingsIcon className="size-4" />
                </Button>
              </EnvironmentSettingsDialog>
              {projectActions}
            </>
          }
        />

        {/* The capsules, with "All" and "New environment". Built by the
            screen, which owns the address they change. */}
        {switcher}

        <SettingsCatchUpNotice show={project.stale} onRetry={() => void refreshProject()} />

        {/* The key banners sit above the table rather than replacing it: the
          names are plaintext in both modes, so a person waiting for a key share
          should still see what they are waiting for. */}
        {keyState?.needsRotation === true ? (
          <NeedsRotationBanner canRotate={canRotate} onRotate={() => setRotating(true)} />
        ) : null}

        {material !== null && pendingCount > 0 ? (
          <PendingSharesBanner
            target={{ orgId, projectId, envSlug }}
            material={material}
            pendingCount={pendingCount}
            onShared={keys.reload}
          />
        ) : null}

        {/* A `server`-mode environment, to somebody who may manage it: what the
          server can read here, and the upgrade — run without asking when the
          environment is empty (see `encryption-upgrade-panel.tsx`). After it
          lands, the key state is re-read and the listing with it, so the table
          switches to the end-to-end encrypted IO and the notes it now opens. */}
        {keys.state.status === 'server' ? (
          <EncryptionUpgradePanel
            target={{ orgId, projectId, envSlug }}
            environmentName={environment?.name ?? envSlug}
            isProduction={isProduction}
            canManage={canRotate}
            placement="banner"
            onUpgraded={() => {
              keys.reload();
              secrets.reload();
            }}
          />
        ) : null}

        {keys.state.status === 'unavailable' ? (
          <EnvKeyUnavailableState
            reason={keys.state.reason}
            onRetry={keys.reload}
            target={{ orgId, environmentId: keys.state.keys.environmentId }}
          />
        ) : null}

        {project.error !== null ? (
          <ErrorState subject="this project" error={project.error} onRetry={project.reload} />
        ) : secrets.error !== null ? (
          <ErrorState subject="this environment" error={secrets.error} onRetry={secrets.reload} />
        ) : listing === null ? (
          <SecretTableSkeleton />
        ) : (
          <SecretTable
            orgId={orgId}
            projectId={projectId}
            envSlug={envSlug}
            isProduction={isProduction}
            io={io}
            // Empty until the project resolves. The table reads these only for
            // `isProduction` — which decides what gets confirmed — so an empty list
            // is the safe premise to start from.
            environments={project.data?.environments ?? []}
            externalWrites={externalWrites}
            secrets={listing}
            onLoadMore={secrets.loadMore}
            loadingMore={secrets.loadingMore}
            loadMoreError={secrets.loadMoreError}
            onChanged={secrets.reload}
            onNotesWritten={rememberNotes}
            onImport={() => setImporting(true)}
            onExport={() => setExporting(true)}
          />
        )}

        <ImportDialog
          orgId={orgId}
          projectId={projectId}
          envSlug={envSlug}
          isProduction={isProduction}
          io={io}
          open={importing}
          onOpenChange={setImporting}
          onImported={() => {
            setExternalWrites((current) => current + 1);
            secrets.reload();
          }}
        />

        <ExportDialog
          orgId={orgId}
          projectId={projectId}
          projectSlug={project.data?.project.slug ?? null}
          envSlug={envSlug}
          isProduction={isProduction}
          io={io}
          // P19 §9: refused before anything is pulled where the policy says so,
          // and told what a download from here leaves out (P19 §1).
          plaintextExport={environment?.plaintextExport ?? 'allowed'}
          inheritsFrom={parentSlug}
          templateCount={
            secrets.data?.filter((secret) => secret.valueType === 'template').length ?? 0
          }
          open={exporting}
          onOpenChange={setExporting}
        />

        {/* The person's own values for this environment (P19 §2), below the
          shared ones: they change what one machine runs and nothing anybody
          else reads, so they come after the table everybody shares. Drawn
          only once there is one; the set dialog it owns is always mounted. */}
        <OverridesCard
          orgId={orgId}
          projectId={projectId}
          envSlug={envSlug}
          environmentId={keyFacts?.environmentId ?? null}
          encryptionMode={keyFacts?.encryptionMode ?? null}
          setting={overrideFor}
          onSettingChange={setOverrideFor}
        />

        {material !== null &&
        organization !== null &&
        environment !== undefined &&
        project.data !== null ? (
          <PromoteDialog
            orgId={orgId}
            projectId={projectId}
            target={environment}
            environments={project.data.environments}
            open={promoting}
            onOpenChange={setPromoting}
            onPromoted={wroteElsewhere}
          />
        ) : null}

        {material !== null && organization !== null ? (
          <RestorePointDialog
            orgId={orgId}
            projectId={projectId}
            envSlug={envSlug}
            environmentName={environment?.name ?? envSlug}
            isProduction={isProduction}
            material={material}
            open={restoringPoint}
            onOpenChange={setRestoringPoint}
            onRestored={wroteElsewhere}
          />
        ) : null}

        {material !== null ? (
          <RotationDialog
            target={{ orgId, projectId, envSlug }}
            material={material}
            environmentName={environment?.name ?? envSlug}
            isProduction={isProduction}
            open={rotating}
            onOpenChange={setRotating}
            // Re-reads the key state, which opens the new grant through the
            // ordinary path. The table's decrypted snapshot goes with it: every
            // value it holds was opened under the key that has just been retired.
            onRotated={() => {
              keys.reload();
              setExternalWrites((current) => current + 1);
            }}
          />
        ) : null}
      </div>
    </SecretPolicyProvider>
  );
}

interface SecretList {
  data: readonly SecretSummary[] | null;
  error: unknown;
  loadingMore: boolean;
  /**
   * Why the last "next page" failed, or `null`.
   *
   * Separate from `error`, which replaces the whole table with a retry state.
   * That is right for a first page nobody could read and wrong for a second: the
   * rows already on screen are still good, and losing them — along with every
   * staged change the table was holding — over a transient 429 on page two is a
   * far worse failure than the missing rows. The table reports this one beside
   * the sentinel instead, and stops asking until somebody presses Retry.
   */
  loadMoreError: unknown;
  /** `null` once every page has been read. */
  loadMore: (() => void) | null;
  reload: () => void;
  /** Re-reads in the background: a failure keeps the rows (`listingAfterFailure`). */
  refresh: () => void;
}

/**
 * The masked listing, one page at a time.
 *
 * Pages accumulate rather than replace, because the table filters and sorts what
 * it has been given: paging in place would make "sort by name" mean "sort this
 * page by name", which is a different and much less useful promise.
 *
 * `nextCursor` is treated as opaque, exactly as §5 of the contract requires. It
 * happens to be a page number today; a client that did arithmetic on it would
 * break the day the listing becomes a true keyset cursor, which the audit log
 * has already had to do.
 *
 * The state's shape, and what a failed re-read does to rows already on screen,
 * live in `_lib/secret-listing.ts`.
 */
function useSecretList(orgId: string, projectId: string, envSlug: string): SecretList {
  const [state, setState] = useState<SecretListState>({
    path: null,
    items: null,
    cursor: null,
    error: null,
    loadMoreError: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  // Each re-read, and whether it is one nobody on the page asked for.
  const [request, setRequest] = useState({ attempt: 0, background: false });

  const path = apiPath.secrets(orgId, projectId, envSlug);

  useEffect(() => {
    const controller = new AbortController();

    // No state is cleared here: writing to state synchronously inside an effect
    // cascades a render, and the outcome already carries the environment it
    // describes, so a result for a different one is discarded below rather than
    // shown for a frame under the wrong heading.
    api
      .get<SecretListResponse>(withQuery(path, { limit: PAGE_SIZE }), {
        signal: controller.signal,
      })
      .then((response) => {
        if (controller.signal.aborted) return;
        setState({
          path,
          items: response.data,
          cursor: response.nextCursor,
          error: null,
          loadMoreError: null,
        });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        // Not a plain replace: a re-read refused because the session locked
        // keeps the rows on screen, and the staged edits in the table with them,
        // and so does any background one.
        setState((current) =>
          listingAfterFailure(current, path, cause, { background: request.background }),
        );
      });

    return () => controller.abort();
  }, [path, request]);

  const describesCurrentEnvironment = state.path === path;
  const cursor = describesCurrentEnvironment ? state.cursor : null;

  const loadMore = useCallback(() => {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);

    api
      .get<SecretListResponse>(withQuery(path, { limit: PAGE_SIZE, cursor }))
      .then((response) => {
        setState((current) =>
          // Guarded: the user can navigate to another environment while a page
          // is in flight, and appending to that one's list would show rows that
          // belong somewhere else.
          current.path === path
            ? {
                path,
                items: [...(current.items ?? []), ...response.data],
                cursor: response.nextCursor,
                error: null,
                loadMoreError: null,
              }
            : current,
        );
        setLoadingMore(false);
      })
      .catch((cause: unknown) => {
        // Reported beside the sentinel rather than as this screen's `error`,
        // which would replace the table — and every staged change in it — with
        // a retry state over a transient failure on page two. The cursor is
        // kept, so the offer of more survives; what stops is the table asking
        // for it on its own. See `SecretList.loadMoreError`.
        setState((current) =>
          current.path === path ? { ...current, loadMoreError: cause } : current,
        );
        setLoadingMore(false);
      });
  }, [path, cursor, loadingMore]);

  return {
    data: describesCurrentEnvironment ? state.items : null,
    error: describesCurrentEnvironment ? state.error : null,
    loadMoreError: describesCurrentEnvironment ? state.loadMoreError : null,
    loadingMore,
    loadMore: cursor === null ? null : loadMore,
    reload: useCallback(
      () => setRequest((current) => ({ attempt: current.attempt + 1, background: false })),
      [],
    ),
    refresh: useCallback(
      () => setRequest((current) => ({ attempt: current.attempt + 1, background: true })),
      [],
    ),
  };
}
