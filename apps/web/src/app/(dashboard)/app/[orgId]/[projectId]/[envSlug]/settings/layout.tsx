import { isUuid } from '@xecret/core/ids';

import { LegacyProjectAddress } from '../../../../../_components/legacy-project-address';

/**
 * Every address under an environment's `settings`, from when its sections
 * were pages. Each one now redirects to the environment's page with that
 * section open in the settings dialog: see `[[...section]]/page.tsx`.
 *
 * An address from before projects were named by id is moved to the id here,
 * once for every section, keeping whichever section the address named, and
 * then redirected like any other.
 */
export default async function EnvironmentSettingsAreaLayout({
  children,
  params,
}: LayoutProps<'/app/[orgId]/[projectId]/[envSlug]/settings'>) {
  const { orgId, projectId } = await params;
  if (!isUuid(projectId)) return <LegacyProjectAddress orgId={orgId} projectSlug={projectId} />;
  return children;
}
