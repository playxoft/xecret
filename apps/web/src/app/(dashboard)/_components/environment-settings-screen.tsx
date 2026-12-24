'use client';

import { useSearchParams } from 'next/navigation';
import { createContext, use, useMemo, useState, useSyncExternalStore } from 'react';
import type { ComponentType, ReactElement } from 'react';

import { EnvironmentBadge } from '@/components/projects/environment-badge';
import {
  DeleteEnvironmentCard,
  EnvironmentSettingsForm,
} from '@/components/projects/environment-settings-form';
import { EnvironmentKeyCard } from '@/components/envkeys';
import type { EnvironmentKeyHandle } from '@/components/envkeys';
import { EnvironmentPolicyCard } from '@/components/environments/environment-policy-card';
import { InheritanceCard } from '@/components/environments/inheritance-card';
import type { EnvironmentDetail, EnvironmentResponse } from '@/components/projects/types';
import {
  Alert,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/components/ui';
import { isStandingOnLeaveGuardDecoy } from '@/components/ui/leave-guard';
import { cn } from '@/lib/cn';
import {
  closeEnvironmentSettings,
  openEnvironmentSettings,
  showEnvironmentSettingsSection,
} from '../_lib/environment-settings-history';
import {
  apiPath,
  ENVIRONMENT_SETTINGS_PARAM,
  environmentSettingsSectionFromQuery,
  isEnvironmentSettingsSection,
} from '../_lib/paths';
import type { EnvironmentSettingsSection } from '../_lib/paths';
import { useApiResource } from '../_lib/use-api-resource';
import { ErrorState, FormSkeleton } from './resource-states';
import { canAdminister, useOrganization, useSession } from './session';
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
 * The Settings button and the dialog it opens.
 *
 * `children` is the button, drawn by the environment page beside its other
 * actions and made the dialog's trigger here: that is what announces it as
 * opening a dialog, and what focus returns to when the dialog closes, however
 * it was opened, a link straight to a section included.
 *
 * Open whenever the address says so. The section is held here as well, so a
 * click answers in the same frame rather than when the router has caught up
 * with the address; it follows the address whenever that changes under it
 * (Back, Forward, a link), React's way of following a prop.
 */
export function EnvironmentSettingsDialog({
  orgId,
  projectId,
  envSlug,
  environmentName,
  keys,
  onChanged,
  children,
}: {
  orgId: string;
  projectId: string;
  envSlug: string;
  /** What the page under the dialog calls the environment, for the title until it loads. */
  environmentName: string;
  /**
   * The page's own reader of the environment's key, which the encryption
   * section uses rather than opening a second one that could disagree with it.
   */
  keys: EnvironmentKeyHandle;
  /** Called after each change a section makes, for the page to read what it shows again. */
  onChanged: (change: EnvironmentSettingsChange) => void;
  /** The Settings button. */
  children: ReactElement;
}) {
  const fromAddress = environmentSettingsSectionFromQuery(
    useSearchParams()?.get(ENVIRONMENT_SETTINGS_PARAM),
  );
  const [section, setSection] = useState(fromAddress);
  const [seen, setSeen] = useState(fromAddress);
  if (fromAddress !== seen) {
    setSeen(fromAddress);
    setSection(fromAddress);
  }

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
      openEnvironmentSettings(window, { guardOnDecoy: isStandingOnLeaveGuardDecoy() });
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

  return (
    <Dialog open={section !== null} onOpenChange={changeOpen}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent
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
        <EnvironmentSettingsBody
          orgId={orgId}
          projectId={projectId}
          envSlug={envSlug}
          environmentName={environmentName}
          keys={keys}
          section={section ?? shown}
          onSectionChange={show}
          onChanged={onChanged}
        />
      </DialogContent>
    </Dialog>
  );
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
  onSectionChange,
  onChanged,
}: {
  orgId: string;
  projectId: string;
  envSlug: string;
  environmentName: string;
  keys: EnvironmentKeyHandle;
  section: EnvironmentSettingsSection;
  onSectionChange: (section: string) => void;
  onChanged: (change: EnvironmentSettingsChange) => void;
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
          },
    [orgId, projectId, envSlug, loaded, canManage, reload, keys, onChanged],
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
  const { refreshTrail } = useSession();

  return (
    <EnvironmentSettingsForm
      orgId={orgId}
      projectId={projectId}
      environment={environment}
      canManage={canManage}
      onChanged={() => {
        reload();
        // The breadcrumb names this environment from the shell's own request,
        // so a rename here has to reach it too, or the title takes the new
        // name and the crumb above the page keeps the old one.
        refreshTrail();
      }}
    />
  );
}

/**
 * Encryption key: rotating it is a rarer and heavier act than renaming. The
 * card shows the key as the page under the dialog holds it open, through the
 * page's own reader, so a share, a rotation or an upgrade made here is what
 * the page shows too; a rotation or an upgrade is also reported, for the page
 * to drop the values its table holds open under the old key.
 */
export function EnvironmentEncryptionSettings() {
  const { orgId, projectId, envSlug, environment, canManage, keys, keyChanged } =
    useEnvironmentSettings();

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
  const { orgId, projectId, environment } = useEnvironmentSettings();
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

  return <DeleteEnvironmentCard orgId={orgId} projectId={projectId} environment={environment} />;
}

/** Which component draws each section. */
const SECTION_PANELS: Record<EnvironmentSettingsSection, ComponentType> = {
  general: EnvironmentGeneralSettings,
  encryption: EnvironmentEncryptionSettings,
  inheritance: EnvironmentInheritanceSettings,
  policy: EnvironmentPolicySettings,
  danger: EnvironmentDangerSettings,
};
