'use client';

import type { ReactNode } from 'react';

import { PageHeader } from '@/components/layout';
import { Button, EmptyState, LayersIcon } from '@/components/ui';
import { LockedAction } from '@/components/plans/plan-lock';
import type { PlanBlock } from '@/components/plans/plan-gate';
import type { ProjectResponse } from '@/components/projects/types';

/**
 * A project with no environment at all, at its own address.
 *
 * `/app/{orgId}/{projectId}` is drawn by `EnvironmentScreen`, which shows the
 * project's default environment right there. A project with none has nothing
 * to show at its address but its heading, its Manage menu, and the way to
 * create the first environment, which is what this is. The screen owns the
 * create dialog, and moves into the environment once it is made: it is empty
 * and ready for its first secret, which is the next thing anybody does there.
 */
export function EmptyProjectView({
  project,
  projectActions,
  canCreateEnvironment,
  createLock,
  onCreate,
}: {
  project: ProjectResponse;
  /** The project's Manage menu, or `null` before the session says who this is. */
  projectActions: ReactNode;
  canCreateEnvironment: boolean;
  /** The plan's ceiling on environments in a project, reached. */
  createLock: PlanBlock | null;
  onCreate: () => void;
}) {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        // Never the id: the segment this screen is addressed by is no name.
        title={project.project.name}
        description={project.project.description ?? undefined}
        // Import archive is an item of this menu (`projectMenuItems`); with no
        // environment to import into, it is not offered.
        actions={projectActions ?? undefined}
      />

      <EmptyState
        icon={<LayersIcon />}
        title="This project has no environments"
        description="An environment is where secrets live, one per deployment target. Each gets its own encryption key, so a compromise of one does not reach the others."
        action={
          canCreateEnvironment ? (
            <LockedAction lock={createLock}>
              <Button variant="primary" onClick={onCreate}>
                Create environment
              </Button>
            </LockedAction>
          ) : undefined
        }
      />
    </div>
  );
}
