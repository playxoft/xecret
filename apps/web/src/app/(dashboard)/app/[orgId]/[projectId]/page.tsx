import type { Metadata } from 'next';

import { isUuid } from '@xecret/core/ids';

import { EnvironmentScreen } from '../../../_components/environment-screen';
import { LegacyProjectAddress } from '../../../_components/legacy-project-address';

/**
 * Titled generically. The segment is the project's id, which is no title, and
 * the name lives behind an authenticated request this Server Component cannot
 * make. The screen's own heading says which environment is shown.
 */
export const metadata: Metadata = { title: 'Project' };

/**
 * A project, named by its id: its default environment's secrets, drawn at this
 * address with no move to another (`development`, else the first in the
 * project's order; see `defaultEnvironment`). A slug in the same place is an
 * address from before projects were named that way, and is sent on to the id;
 * see `canonicalProjectAddress`. Told apart by shape alone, which no slug can
 * take.
 */
export default async function ProjectPage({ params }: PageProps<'/app/[orgId]/[projectId]'>) {
  const { orgId, projectId } = await params;
  if (!isUuid(projectId)) return <LegacyProjectAddress orgId={orgId} projectSlug={projectId} />;
  return (
    <EnvironmentScreen
      // Keyed on the project, as an environment's page is keyed on its
      // address, so nothing that describes one project survives into another.
      key={`${orgId}/${projectId}`}
      orgId={orgId}
      projectId={projectId}
      envSlug={null}
    />
  );
}
