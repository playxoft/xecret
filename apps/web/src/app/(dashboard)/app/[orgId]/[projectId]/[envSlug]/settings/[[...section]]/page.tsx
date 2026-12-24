import { notFound, redirect } from 'next/navigation';

import { isUuid } from '@xecret/core/ids';

import { appPath, environmentSettingsSectionFromPath } from '../../../../../../_lib/paths';

/**
 * The addresses an environment's settings had when they were pages:
 * `…/{env}/settings` for General and `…/{env}/settings/{section}` for the
 * rest. The settings now open in a dialog over the environment's page, but
 * these addresses are in emails (the read-alert digest links to
 * `…/settings/policy`), in the documentation, and in bookmarks, so each one
 * answers with a redirect to the environment's page with that section open
 * (`appPath.environmentSettings`). A path below `settings` that was never a
 * section is the 404 it always was.
 *
 * On the server, before anything is drawn: a hard visit gets a plain HTTP
 * redirect, and the client router follows one from a navigation without
 * drawing anything in between.
 *
 * A project named by its slug is the layout's to send on to its id first
 * (`LegacyProjectAddress`), keeping the rest of the address; the address it
 * arrives at comes back here and is redirected then. Answering it here as
 * well would only send the visit to the environment page's own copy of the
 * same lookup.
 */
export default async function EnvironmentSettingsAddressPage({
  params,
}: PageProps<'/app/[orgId]/[projectId]/[envSlug]/settings/[[...section]]'>) {
  const { orgId, projectId, envSlug, section } = await params;
  if (!isUuid(projectId)) return null;

  const open = environmentSettingsSectionFromPath(section);
  if (open === null) notFound();
  redirect(appPath.environmentSettings(orgId, projectId, envSlug, open));
}
