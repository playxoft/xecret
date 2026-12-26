'use client';

import { useCallback, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { PageHeader } from '@/components/layout';
import { PromoteDialog } from '@/components/changes/promote-dialog';
import { RestorePointDialog } from '@/components/changes/restore-point-dialog';
import { useEnvironmentKeys } from '@/components/envkeys';
import { OverridesCard } from '@/components/overrides/overrides-card';
import { secretPolicyFrom } from '@/components/policies/policy-checks';
import { SecretPolicyProvider, useOrgPolicies } from '@/components/policies/secret-policy-context';
import { EnvironmentBadge } from '@/components/projects/environment-badge';
import { listNames } from '@/components/projects/environment-view';
import { ProjectActions } from '@/components/projects/project-actions';
import type { ProjectActionsProps, ProjectMenuItems } from '@/components/projects/project-actions';
import type { Environment, ProjectResponse } from '@/components/projects/types';
import { secretPermissions } from '@/components/secrets/environment-stack-model';
import { ExportDialog } from '@/components/secrets/export-dialog';
import { ImportDialog } from '@/components/secrets/import-dialog';
import { StackedSecretTable } from '@/components/secrets/stacked-secret-table';
import { useEnvironmentColumns } from '@/components/secrets/use-environment-columns';
import type { ApiResource } from '../_lib/use-api-resource';
import { StackedEnvironmentMenu } from './environment-menus';
import type { StackedAct } from './environment-menus';
import {
  EnvironmentSettingsDialog,
  openSettings,
  SettingsCatchUpNotice,
  useProductionMarks,
} from './environment-settings-screen';
import type { EnvironmentSettingsChange, SettingsOpenRequest } from './environment-settings-screen';
import { useOrganization } from './session';

/** The acts of the Settings menu that open a dialog of the environment's own. */
type ChangeKind = 'promote' | 'restore' | 'override';

/**
 * Several environments of a project together: `?envs=all`, or a set picked
 * with Shift+click. See `environment-view.ts` for the address and
 * `StackedSecretTable` for the table: the single environment's own table, with
 * the environments' values stacked under each key.
 *
 * ── The single page's heading, for several ──
 * The heading names what is on screen rather than one environment, and badges
 * production where it is among them, with no standing sentence under it. Its
 * one button is the single page's Settings menu (`environment-menus.tsx`):
 * the project's Manage items first, then an item for each environment on
 * screen opening that environment's acts (its settings, promote into it,
 * restore it to a point in time, a personal override in it, import a file
 * into it, export it), and Delete project last. Each opens that environment's
 * own dialog, as on its own page, with its key read through the same door.
 */
export function MultiEnvironmentView({
  orgId,
  projectId,
  project,
  environments,
  shown: listed,
  all,
  switcher,
  projectActions,
  onEnvironmentDeleted,
}: {
  orgId: string;
  projectId: string;
  /** The project, read once by the screen for the heading, the switcher and this. */
  project: ApiResource<ProjectResponse>;
  /** Every environment of the project, in its order. */
  environments: readonly Environment[];
  /** The ones on screen, in the project's order. */
  shown: readonly Environment[];
  /** Whether every environment is on screen, as `?envs=all`. */
  all: boolean;
  switcher: ReactNode;
  /** The project's Manage menu, whose items go in the Settings menu; `null` until known. */
  projectActions: ProjectActionsProps | null;
  /** Where to go once an environment is deleted from the settings, by slug. */
  onEnvironmentDeleted: (slug: string) => void;
}) {
  const organization = useOrganization(orgId);

  /**
   * The ones on screen, each with the production mark to go by: the settings
   * dialog's, where it read that environment after the project's read did,
   * so a production mark set there is confirmed by even when the project
   * could not be read again (`useProductionMarks`).
   */
  const productionMarks = useProductionMarks(project.data, listed);
  const shown = productionMarks.marked;

  /**
   * The organisation's secret policy (P19 §8), read once for every
   * environment. Each line, each new row and each copy asks it before it
   * encrypts, against its own environment's side of a production-scoped rule.
   */
  const policies = useOrgPolicies(orgId);
  const secretPolicy = secretPolicyFrom(policies);

  const permissions = secretPermissions(organization?.authority.capabilities ?? null);
  const production = shown.some((environment) => environment.isProduction);

  /**
   * Every environment's listing, key state and snapshot, read here so the
   * table, the Changes menu and the settings see one answer. See
   * `use-environment-columns.ts` for what is read, and how the key state is
   * checked before it is believed.
   */
  const data = useEnvironmentColumns(orgId, projectId, shown);
  const { reloadFresh } = data;
  const [writes, setWrites] = useState<Readonly<Record<string, number>>>({});
  /** Something on this page wrote to these environments. See `StackedSecretTable.onWrote`. */
  const wrote = useCallback(
    (slugs: readonly string[]) => {
      reloadFresh(slugs);
      setWrites((current) => {
        const next: Record<string, number> = { ...current };
        for (const slug of slugs) next[slug] = (next[slug] ?? 0) + 1;
        return next;
      });
    },
    [reloadFresh],
  );

  const { refresh: refreshProject } = project;
  /**
   * A change made in the settings: the project is read again (the heading,
   * the switcher and the production marks come from it), and a new key for an
   * environment shown drops the values its lines hold open under the old one.
   */
  const settingsChanged = useCallback(
    (change: EnvironmentSettingsChange, slug: string) => {
      void refreshProject().then((landed) => {
        if (!landed) void refreshProject();
      });
      if (change === 'key') wrote([slug]);
    },
    [refreshProject, wrote],
  );
  /** The single page's one mark has no counterpart here: `productionMarks` holds one per environment. */
  const settingsRead = useCallback(() => {}, []);

  /** The menu's act on one environment, while its dialog is open. */
  const [act, setAct] = useState<{ kind: ChangeKind; slug: string } | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  /** The Settings menu's button, where focus returns when the settings dialog closes. */
  const menuButton = useRef<HTMLButtonElement>(null);
  const [settingsRequest, setSettingsRequest] = useState<SettingsOpenRequest | null>(null);
  const first = shown[0];

  const columnOf = (slug: string) => data.columns.find((column) => column.slug === slug);

  function pick({ kind, slug }: StackedAct) {
    if (kind === 'import') setImporting(slug);
    else if (kind === 'export') setExporting(slug);
    else if (kind === 'settings') {
      // On the environment chosen in the menu: the first shown is the
      // dialog's own, which the address then does not name.
      const environment = slug === first?.slug ? null : slug;
      openSettings(environment);
      setSettingsRequest((current) => ({ id: (current?.id ?? 0) + 1, environment }));
    } else setAct({ kind, slug });
  }

  /** The one menu at the top of the page, with the project's items in it. */
  const settingsMenu = (project: ProjectMenuItems | null) => (
    <StackedEnvironmentMenu
      shown={shown}
      ioMode={(slug) => columnOf(slug)?.io?.mode ?? null}
      canAct={organization !== null}
      canImport={(slug) => {
        const column = columnOf(slug);
        return permissions.create && column?.status === 'ready' && column.io !== null;
      }}
      canExport={(slug) => {
        const column = columnOf(slug);
        return column?.status === 'ready' && column.io !== null;
      }}
      onPick={pick}
      project={project}
      triggerRef={menuButton}
    />
  );

  return (
    <SecretPolicyProvider policy={secretPolicy}>
      <div className="flex flex-col gap-6">
        <PageHeader
          title={all ? 'All environments' : listNames(shown.map((environment) => environment.name))}
          badge={<EnvironmentBadge isProduction={production} />}
          actions={
            projectActions === null ? (
              settingsMenu(null)
            ) : (
              <ProjectActions {...projectActions}>{settingsMenu}</ProjectActions>
            )
          }
        />

        {/* Opened from the menu's settings item, on the first environment shown
            or the one chosen in the menu, with the selector at its top. */}
        {first !== undefined ? (
          <EnvironmentSettingsDialog
            orgId={orgId}
            projectId={projectId}
            envSlug={first.slug}
            environmentName={first.name}
            environments={environments}
            onChanged={settingsChanged}
            onEnvironmentRead={settingsRead}
            onAnyEnvironmentRead={productionMarks.settingsRead}
            onDeleted={onEnvironmentDeleted}
            openRequest={settingsRequest}
            returnFocusTo={menuButton}
          />
        ) : null}

        {switcher}

        <SettingsCatchUpNotice show={project.stale} onRetry={() => void refreshProject()} />

        <StackedSecretTable
          orgId={orgId}
          projectId={projectId}
          allEnvironments={environments}
          permissions={permissions}
          data={data}
          writes={writes}
          onWrote={wrote}
        />

        {act !== null
          ? (() => {
              const environment = shown.find((entry) => entry.slug === act.slug);
              return environment === undefined ? null : (
                <EnvironmentChange
                  key={`${act.kind}:${act.slug}`}
                  orgId={orgId}
                  projectId={projectId}
                  environment={environment}
                  environments={environments}
                  kind={act.kind}
                  onClose={() => setAct(null)}
                  onWrote={() => wrote([environment.slug])}
                />
              );
            })()
          : null}

        {/* Each environment's own import and export, with its key as the
            stacked view read it, exactly as on its own page. */}
        {importing !== null
          ? (() => {
              const column = columnOf(importing);
              return column === undefined ? null : (
                <ImportDialog
                  orgId={orgId}
                  projectId={projectId}
                  envSlug={column.slug}
                  isProduction={column.isProduction}
                  io={column.io}
                  open
                  onOpenChange={(open) => (open ? undefined : setImporting(null))}
                  onImported={() => wrote([column.slug])}
                />
              );
            })()
          : null}

        {exporting !== null
          ? (() => {
              const column = columnOf(exporting);
              const environment = shown.find((entry) => entry.slug === exporting);
              return column === undefined ? null : (
                <ExportDialog
                  orgId={orgId}
                  projectId={projectId}
                  projectSlug={project.data?.project.slug ?? null}
                  envSlug={column.slug}
                  isProduction={column.isProduction}
                  io={column.io}
                  plaintextExport={environment?.plaintextExport ?? 'allowed'}
                  inheritsFrom={column.parent}
                  templateCount={
                    [...column.byName.values()].filter((secret) => secret.valueType === 'template')
                      .length
                  }
                  open
                  onOpenChange={(open) => (open ? undefined : setExporting(null))}
                />
              );
            })()
          : null}
      </div>
    </SecretPolicyProvider>
  );
}

/**
 * One environment's act from the Settings menu's Changes: its own dialog, exactly as on
 * its own page, with its key read through the same hook that page reads it
 * with (`useEnvironmentKeys`, and so `readEnvironmentKeyState`).
 */
function EnvironmentChange({
  orgId,
  projectId,
  environment,
  environments,
  kind,
  onClose,
  onWrote,
}: {
  orgId: string;
  projectId: string;
  environment: Environment;
  environments: readonly Environment[];
  kind: ChangeKind;
  onClose: () => void;
  onWrote: () => void;
}) {
  const keys = useEnvironmentKeys({ orgId, projectId, envSlug: environment.slug });
  const material = keys.state.status === 'open' ? keys.state.material : null;
  const facts =
    keys.state.status === 'open' ||
    keys.state.status === 'server' ||
    keys.state.status === 'unavailable'
      ? keys.state.keys
      : null;
  const [setting, setSetting] = useState<string | null>('');

  if (kind === 'override') {
    return (
      <OverridesCard
        orgId={orgId}
        projectId={projectId}
        envSlug={environment.slug}
        environmentId={facts?.environmentId ?? null}
        encryptionMode={facts?.encryptionMode ?? null}
        setting={setting}
        onSettingChange={(next) => {
          setSetting(next);
          if (next === null) onClose();
        }}
      />
    );
  }

  if (kind === 'promote') {
    return (
      <PromoteDialog
        orgId={orgId}
        projectId={projectId}
        target={environment}
        environments={environments}
        open
        onOpenChange={(open) => (open ? undefined : onClose())}
        onPromoted={onWrote}
      />
    );
  }

  return (
    <RestorePointDialog
      orgId={orgId}
      projectId={projectId}
      envSlug={environment.slug}
      environmentName={environment.name}
      isProduction={environment.isProduction}
      material={material}
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      onRestored={onWrote}
    />
  );
}
