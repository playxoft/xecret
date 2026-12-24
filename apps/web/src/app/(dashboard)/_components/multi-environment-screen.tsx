'use client';

import type { ReactNode } from 'react';

import { PageHeader } from '@/components/layout';
import { secretPolicyFrom } from '@/components/policies/policy-checks';
import { SecretPolicyProvider, useOrgPolicies } from '@/components/policies/secret-policy-context';
import { listNames } from '@/components/projects/environment-view';
import type { Environment } from '@/components/projects/types';
import { EnvironmentGrid } from '@/components/secrets/environment-grid';
import { secretPermissions } from '@/components/secrets/environment-grid-model';
import { appPath } from '../_lib/paths';
import { useOrganization } from './session';

/**
 * Several environments of a project side by side: `?envs=all`, or a set picked
 * with Shift+click. See `environment-view.ts` for the address and
 * `EnvironmentGrid` for the editor.
 *
 * The heading names what is on screen rather than one environment, and carries
 * the project's Manage menu as the single view's does. What acts on one
 * environment as a whole (its settings, promotion, restore, import, export,
 * rotation, personal overrides) stays on that environment's own page, one
 * click away on its capsule or its column's heading: each of those is about a
 * single environment, and a page about several has no one environment to aim
 * them at.
 */
export function MultiEnvironmentView({
  orgId,
  projectId,
  environments,
  shown,
  all,
  switcher,
  projectActions,
}: {
  orgId: string;
  projectId: string;
  /** Every environment of the project, in its order. */
  environments: readonly Environment[];
  /** The ones on screen, in the project's order. */
  shown: readonly Environment[];
  /** Whether every environment is on screen, as `?envs=all`. */
  all: boolean;
  switcher: ReactNode;
  projectActions: ReactNode;
}) {
  const organization = useOrganization(orgId);

  /**
   * The organisation's secret policy (P19 §8), read once for every column.
   * Each cell, each new row and each copy asks it before it encrypts, against
   * its own environment's side of a production-scoped rule.
   */
  const policies = useOrgPolicies(orgId);
  const secretPolicy = secretPolicyFrom(policies);

  const permissions = secretPermissions(organization?.authority.capabilities ?? null);
  const production = shown.some((environment) => environment.isProduction);

  return (
    <SecretPolicyProvider policy={secretPolicy}>
      <div className="flex flex-col gap-6">
        <PageHeader
          title={all ? 'All environments' : listNames(shown.map((environment) => environment.name))}
          description={
            <>
              One column per environment. Values are masked until you reveal them, every reveal is
              recorded in the audit log, and each change is saved to its own environment.
              {production
                ? ' Production is deny-by-default: its column is readable only by admins and members with an explicit grant.'
                : ''}
            </>
          }
          actions={projectActions}
        />

        {switcher}

        <EnvironmentGrid
          orgId={orgId}
          projectId={projectId}
          environments={shown}
          allEnvironments={environments}
          href={(slug) => appPath.environment(orgId, projectId, slug)}
          permissions={permissions}
        />
      </div>
    </SecretPolicyProvider>
  );
}
