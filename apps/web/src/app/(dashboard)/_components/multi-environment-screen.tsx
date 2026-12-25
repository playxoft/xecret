'use client';

import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';

import { PageHeader } from '@/components/layout';
import {
  Button,
  ChevronDownIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HistoryIcon,
  LayersIcon,
  SettingsIcon,
  UserIcon,
} from '@/components/ui';
import { PromoteDialog } from '@/components/changes/promote-dialog';
import { RestorePointDialog } from '@/components/changes/restore-point-dialog';
import { useEnvironmentKeys } from '@/components/envkeys';
import { OverridesCard } from '@/components/overrides/overrides-card';
import { usePlanFeature } from '@/components/plans/plan-entitlements';
import { LockedMenuItem } from '@/components/plans/plan-lock';
import { secretPolicyFrom } from '@/components/policies/policy-checks';
import { SecretPolicyProvider, useOrgPolicies } from '@/components/policies/secret-policy-context';
import { EnvironmentBadge } from '@/components/projects/environment-badge';
import { listNames } from '@/components/projects/environment-view';
import type { Environment, ProjectResponse } from '@/components/projects/types';
import { secretPermissions } from '@/components/secrets/environment-stack-model';
import { StackedSecretTable } from '@/components/secrets/stacked-secret-table';
import { useEnvironmentColumns } from '@/components/secrets/use-environment-columns';
import type { ApiResource } from '../_lib/use-api-resource';
import { EnvironmentSettingsDialog, SettingsCatchUpNotice } from './environment-settings-screen';
import type { EnvironmentSettingsChange } from './environment-settings-screen';
import { useOrganization } from './session';

/** What the heading says under the title, the same sentence as an environment's own page. */
export const MULTI_ENVIRONMENT_DESCRIPTION =
  'Values are masked until you reveal them, and every reveal is recorded in the audit log.';

/** Said after it where production is among the environments shown, as its own page says it. */
export const MULTI_ENVIRONMENT_PRODUCTION =
  'Production is deny-by-default: only admins and members with an explicit grant can read its values.';

/** One of the Changes menu's acts, on one environment. */
type ChangeAct = { kind: 'promote' | 'restore' | 'override'; slug: string };

/**
 * Several environments of a project together: `?envs=all`, or a set picked
 * with Shift+click. See `environment-view.ts` for the address and
 * `StackedSecretTable` for the table: the single environment's own table, with
 * the environments' values stacked under each key.
 *
 * ── The single page's heading, for several ──
 * The heading names what is on screen rather than one environment, and badges
 * production where it is among them. Its actions are the single page's: the
 * Changes menu, the Settings button and the project's Manage menu.
 *
 *  - **Changes** asks first which environment, at the top of the menu, then
 *    offers that environment's acts: promote into it, restore it to a point in
 *    time, and a personal override in it. Each opens that environment's own
 *    dialog, as on its own page, with its key read through the same door.
 *  - **Settings** opens the settings dialog on the first environment shown,
 *    with the selector at its top to move to any other.
 *
 * Import and Export are in the table's toolbar, as on a single page, each
 * asking which environment.
 */
export function MultiEnvironmentView({
  orgId,
  projectId,
  project,
  environments,
  shown,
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
  projectActions: ReactNode;
  /** Where to go once an environment is deleted from the settings, by slug. */
  onEnvironmentDeleted: (slug: string) => void;
}) {
  const organization = useOrganization(orgId);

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
  /** The single page's production mark has no counterpart here: each line reads its own. */
  const settingsRead = useCallback(() => {}, []);

  const [act, setAct] = useState<ChangeAct | null>(null);
  const first = shown[0];

  return (
    <SecretPolicyProvider policy={secretPolicy}>
      <div className="flex flex-col gap-6">
        <PageHeader
          title={all ? 'All environments' : listNames(shown.map((environment) => environment.name))}
          badge={<EnvironmentBadge isProduction={production} />}
          description={
            production
              ? `${MULTI_ENVIRONMENT_DESCRIPTION} ${MULTI_ENVIRONMENT_PRODUCTION}`
              : MULTI_ENVIRONMENT_DESCRIPTION
          }
          actions={
            <>
              <ChangesMenu
                shown={shown}
                ioMode={(slug) =>
                  data.columns.find((column) => column.slug === slug)?.io?.mode ?? null
                }
                canAct={organization !== null}
                onPick={setAct}
              />
              {first !== undefined ? (
                <EnvironmentSettingsDialog
                  orgId={orgId}
                  projectId={projectId}
                  envSlug={first.slug}
                  environmentName={first.name}
                  environments={environments}
                  onChanged={settingsChanged}
                  onEnvironmentRead={settingsRead}
                  onDeleted={onEnvironmentDeleted}
                >
                  <Button variant="ghost" size="icon" aria-label="Settings for these environments">
                    <SettingsIcon className="size-4" />
                  </Button>
                </EnvironmentSettingsDialog>
              ) : null}
              {projectActions}
            </>
          }
        />

        {switcher}

        <SettingsCatchUpNotice show={project.stale} onRetry={() => void refreshProject()} />

        <StackedSecretTable
          orgId={orgId}
          projectId={projectId}
          projectSlug={project.data?.project.slug ?? null}
          environments={shown}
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
      </div>
    </SecretPolicyProvider>
  );
}

/**
 * The single page's Changes menu, for several environments: which
 * environment first, at the top, then that environment's acts.
 *
 * Promotion and point-in-time restore are re-encryptions made in this browser
 * under the environment's key, so they are offered where that key is open
 * here (an end-to-end encrypted environment this browser can read); a
 * personal override, in any end-to-end encrypted environment, whose own
 * dialog explains what stands in the way. Who may apply them is the server's
 * to decide. Each is drawn locked, with the plan that includes it, where the
 * plan lacks it.
 */
function ChangesMenu({
  shown,
  ioMode,
  canAct,
  onPick,
}: {
  shown: readonly Environment[];
  /** How the environment's values are written here, once its key is read: `null` while it cannot be. */
  ioMode: (slug: string) => 'server' | 'e2ee' | null;
  canAct: boolean;
  onPick: (act: ChangeAct) => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const promoteLock = usePlanFeature('environmentPromotion');
  const restoreLock = usePlanFeature('pointInTimeRestore');
  const overrideLock = usePlanFeature('personalOverrides');

  const environment = shown.find((entry) => entry.slug === chosen) ?? shown[0];
  if (environment === undefined) return null;
  const inBulk = canAct && ioMode(environment.slug) === 'e2ee';
  const override = environment.encryptionMode === 'e2ee';

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" size="sm">
          <HistoryIcon className="size-4" />
          Changes
          <ChevronDownIcon aria-hidden="true" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-72">
        <DropdownMenuLabel>Environment</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={environment.slug} onValueChange={setChosen}>
          {shown.map((entry) => (
            <DropdownMenuRadioItem
              key={entry.slug}
              value={entry.slug}
              // Choosing the environment is the first of two steps, so the
              // menu stays open on the acts for it.
              onSelect={(event) => event.preventDefault()}
            >
              {entry.name}
              {entry.isProduction ? <span className="sr-only">, production</span> : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {inBulk ? (
          <>
            <LockedMenuItem
              lock={promoteLock}
              onSelect={() => onPick({ kind: 'promote', slug: environment.slug })}
            >
              <LayersIcon className="size-4" />
              Promote into {environment.name}…
            </LockedMenuItem>
            <LockedMenuItem
              lock={restoreLock}
              onSelect={() => onPick({ kind: 'restore', slug: environment.slug })}
            >
              <HistoryIcon className="size-4" />
              Restore {environment.name} to a point in time…
            </LockedMenuItem>
          </>
        ) : null}
        {override ? (
          <>
            {inBulk ? <DropdownMenuSeparator /> : null}
            <DropdownMenuLabel>Only for you</DropdownMenuLabel>
            <LockedMenuItem
              lock={overrideLock}
              onSelect={() => onPick({ kind: 'override', slug: environment.slug })}
            >
              <UserIcon className="size-4" />
              Set a personal override in {environment.name}…
            </LockedMenuItem>
          </>
        ) : null}
        {!inBulk && !override ? (
          <p className="text-fg-subtle px-2 py-1.5 text-sm leading-5">
            {`Nothing here changes ${environment.name} in bulk: promotion and restore need its key open in this browser, and it uses server-side encryption.`}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One environment's act from the Changes menu: its own dialog, exactly as on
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
  kind: ChangeAct['kind'];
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
