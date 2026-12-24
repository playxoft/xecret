'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { PageHeader } from '@/components/layout';
import { Button, EmptyState, LayersIcon } from '@/components/ui';
import { usePlanLimit } from '@/components/plans/plan-entitlements';
import { LockedAction } from '@/components/plans/plan-lock';
import { CreateEnvironmentDialog } from '@/components/projects/create-environment-dialog';
import { landingEnvironment, rememberedEnvironment } from '@/components/projects/environment-view';
import { ProjectActions } from '@/components/projects/project-actions';
import type { ProjectResponse } from '@/components/projects/types';
import { SecretTableSkeleton } from '@/components/secrets/secret-table';
import { apiPath, appPath } from '../_lib/paths';
import { useApiResource } from '../_lib/use-api-resource';
import { ErrorState } from './resource-states';
import { canAdminister, useOrganization, useSession } from './session';

/**
 * A project's address, `/app/{orgId}/{projectId}`.
 *
 * A project has no page of its own: opening it opens one of its environments,
 * where the keys are. Which one is `landingEnvironment`'s answer: the last one
 * this person had open in this project, then `development`, then the first in
 * the project's order. The move is a `router.replace`, so Back from the
 * environment goes to wherever the project was opened from rather than
 * bouncing off this address and straight back.
 *
 * Every old link to a project, in an email, a chat or a bookmark, still works
 * through the same move.
 *
 * What the project's page used to offer lives on the environment page now:
 * the Manage menu (members, invite, import archive, rename, description and
 * delete) in its heading, "New environment" beside the environment capsules,
 * the project's description at the top of the Manage menu, and each
 * environment's secret count in the views themselves. Only a project with no
 * environment at all is drawn here, because there is nowhere else for it to
 * go: its heading, its Manage menu, and the way to create the first one.
 */
export function ProjectScreen({ orgId, projectId }: { orgId: string; projectId: string }) {
  const router = useRouter();
  const organization = useOrganization(orgId);
  const { refreshTrail } = useSession();
  const project = useApiResource<ProjectResponse>(apiPath.project(orgId, projectId));
  const [creating, setCreating] = useState(false);

  const environments = project.data?.environments;
  const canCreateEnvironment = canAdminister(organization, 'environment.create');
  // The ceiling is per project, and this screen only draws for a project with
  // none, so the count is the listing's own.
  const createLock = usePlanLimit('environmentsPerProject', environments?.length ?? null);

  // In an effect, because the memory is in this browser's storage, which a
  // server render does not have: reading it during render would draw one
  // thing on the server and another on hydration.
  useEffect(() => {
    if (environments === undefined) return;
    const slug = landingEnvironment(environments, rememberedEnvironment(projectId));
    if (slug === null) return;
    router.replace(appPath.environment(orgId, projectId, slug));
  }, [environments, orgId, projectId, router]);

  if (project.error !== null) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Project" />
        <ErrorState subject="this project" error={project.error} onRetry={project.reload} />
      </div>
    );
  }

  // Loading, or on the way to an environment: the shape of the table that is
  // about to be drawn, rather than a heading that changes a beat later.
  if (project.data === null || project.data.environments.length > 0) {
    return (
      <div className="flex flex-col gap-6">
        <p role="status" className="sr-only">
          Opening this project
        </p>
        <SecretTableSkeleton />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        // Never the id: the segment this screen is addressed by is no name.
        title={project.data.project.name}
        description={project.data.project.description ?? undefined}
        actions={
          organization !== null ? (
            // Import archive is an item of this menu (`projectMenuItems`); with
            // no environment to import into, it is not offered.
            <ProjectActions
              orgId={orgId}
              project={project.data.project}
              environments={project.data.environments}
              organization={organization}
              onChanged={() => {
                void project.reload();
                // For a rename: the breadcrumb reads the name from the shell's
                // own request, which this screen's reload does not touch.
                refreshTrail();
              }}
            />
          ) : undefined
        }
      />

      <EmptyState
        icon={<LayersIcon />}
        title="This project has no environments"
        description="An environment is where secrets live, one per deployment target. Each gets its own encryption key, so a compromise of one does not reach the others."
        action={
          canCreateEnvironment ? (
            <LockedAction lock={createLock}>
              <Button variant="primary" onClick={() => setCreating(true)}>
                Create environment
              </Button>
            </LockedAction>
          ) : undefined
        }
      />

      <CreateEnvironmentDialog
        orgId={orgId}
        projectId={projectId}
        nextSortOrder={project.data.environments.length}
        open={creating}
        onOpenChange={setCreating}
        // Straight into the environment just made: it is empty and ready for
        // its first secret, which is the next thing anybody does here.
        onCreated={(environment) =>
          router.push(appPath.environment(orgId, projectId, environment.slug))
        }
      />
    </div>
  );
}
