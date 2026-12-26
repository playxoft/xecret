'use client';

import { useId } from 'react';
import type { ReactNode, Ref } from 'react';

import {
  Button,
  ChevronDownIcon,
  DownloadIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  HistoryIcon,
  LayersIcon,
  SettingsIcon,
  UploadIcon,
  UserIcon,
} from '@/components/ui';
import { useControlPlaneLock, usePlanFeature } from '@/components/plans/plan-entitlements';
import { LockedMenuItem } from '@/components/plans/plan-lock';
import type { ProjectMenuItems } from '@/components/projects/project-actions';
import type { Environment } from '@/components/projects/types';

/**
 * The environment page's one menu: "Settings", at the top of the page.
 *
 * Everything that acts on the project, or on an environment as a whole, in
 * one place, so the heading carries one button and the table's toolbar keeps
 * only what works on its rows (the filter, Reveal all, Reveal on hover, Add
 * secret). In order of what it is about:
 *
 *  - **Manage project**, first: the project's own items (its name and
 *    description, members, invite, import archive, rename, description), each
 *    shown only to a role that can use it, as the Manage button showed them.
 *  - **Environment**, second: one item per environment on screen, each opening
 *    a menu of its own with everything about that environment. Its settings
 *    (the dialog, with its selector of environments at the top), its changes
 *    (promotion and point-in-time restore, where this browser holds the key,
 *    and a personal override, in an end-to-end encrypted environment, each
 *    drawn locked, with the plan that includes it, where the plan lacks it),
 *    and its import and export (import locked while the organisation waits
 *    for a paid plan).
 *  - **Delete project**, last, apart from everything else.
 *
 * A menu built from Radix's, so it is a `menu` to a screen reader, with its
 * groups labelled, its items reached with the arrow keys, and an
 * environment's menu opened with the right arrow and closed with the left.
 */

/** The button that opens the menu, in the heading's one button style. */
function SettingsTrigger({
  label,
  triggerRef,
}: {
  label: string;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
}) {
  return (
    <DropdownMenuTrigger asChild>
      <Button
        {...(triggerRef === undefined ? {} : { ref: triggerRef })}
        variant="secondary"
        aria-label={label}
      >
        <SettingsIcon className="size-4" />
        Settings
        <ChevronDownIcon aria-hidden="true" className="size-3.5" />
      </Button>
    </DropdownMenuTrigger>
  );
}

/** A group of the menu, named by its visible label for a screen reader too. */
function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <DropdownMenuGroup aria-labelledby={id}>
      <DropdownMenuLabel id={id}>{label}</DropdownMenuLabel>
      {children}
    </DropdownMenuGroup>
  );
}

/** The project's items, first, under their own label. */
function ManageProjectGroup({ project }: { project: ProjectMenuItems | null }) {
  if (project === null || project.manage === null) return null;
  return (
    <>
      <MenuGroup label="Manage project">{project.manage}</MenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}

/** Delete project, last in the menu, apart from everything else. */
function DeleteProjectItem({ project }: { project: ProjectMenuItems | null }) {
  if (project === null || project.remove === null) return null;
  return (
    <>
      <DropdownMenuSeparator />
      {project.remove}
    </>
  );
}

/** One environment's item: its name, opening the menu of everything about it. */
function EnvironmentSubmenu({
  name,
  isProduction,
  children,
}: {
  name: string;
  isProduction: boolean;
  children: ReactNode;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {isProduction ? (
          <span
            aria-hidden="true"
            className="bg-production inline-block size-1.5 shrink-0 rounded-full"
          />
        ) : (
          <LayersIcon className="size-4" />
        )}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {isProduction ? <span className="sr-only">, production</span> : null}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-72">{children}</DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** One of the acts on an environment. */
export type EnvironmentActKind =
  'promote' | 'restore' | 'override' | 'import' | 'export' | 'settings';

/** Everything about one environment, in its own menu: its settings, its changes, its files. */
function EnvironmentActions({
  inBulk,
  override,
  canImport,
  canExport,
  bulkNote,
  onAct,
}: {
  /** Promotion and restore are re-encryptions here, offered where the key is open. */
  inBulk: boolean;
  /** A personal override exists only in an end-to-end encrypted environment. */
  override: boolean;
  canImport: boolean;
  canExport: boolean;
  /** Said in place of the changes where neither applies, or `null` to say nothing. */
  bulkNote: string | null;
  onAct: (kind: EnvironmentActKind) => void;
}) {
  const promoteLock = usePlanFeature('environmentPromotion');
  const restoreLock = usePlanFeature('pointInTimeRestore');
  const overrideLock = usePlanFeature('personalOverrides');
  const importLock = useControlPlaneLock();

  return (
    <>
      <DropdownMenuItem onSelect={() => onAct('settings')}>
        <SettingsIcon className="size-4" />
        Environment settings…
      </DropdownMenuItem>
      <DropdownMenuSeparator />

      {inBulk ? (
        <MenuGroup label="Changes">
          <LockedMenuItem lock={promoteLock} onSelect={() => onAct('promote')}>
            <LayersIcon className="size-4" />
            Promote from another environment…
          </LockedMenuItem>
          <LockedMenuItem lock={restoreLock} onSelect={() => onAct('restore')}>
            <HistoryIcon className="size-4" />
            Restore to a point in time…
          </LockedMenuItem>
        </MenuGroup>
      ) : null}
      {/* Everything above changes what the whole team reads; this changes
          what nobody else does. */}
      {override ? (
        <>
          {inBulk ? <DropdownMenuSeparator /> : null}
          <MenuGroup label="Only for you">
            <LockedMenuItem lock={overrideLock} onSelect={() => onAct('override')}>
              <UserIcon className="size-4" />
              Set a personal override…
            </LockedMenuItem>
          </MenuGroup>
        </>
      ) : null}
      {!inBulk && !override && bulkNote !== null ? (
        <MenuGroup label="Changes">
          <p className="text-fg-subtle px-2 py-1.5 text-sm leading-5">{bulkNote}</p>
        </MenuGroup>
      ) : null}
      {inBulk || override || bulkNote !== null ? <DropdownMenuSeparator /> : null}

      <MenuGroup label="Import and export">
        {canImport ? (
          <LockedMenuItem lock={importLock} onSelect={() => onAct('import')}>
            <UploadIcon className="size-4" />
            Import…
          </LockedMenuItem>
        ) : (
          <DropdownMenuItem disabled>
            <UploadIcon className="size-4" />
            Import…
          </DropdownMenuItem>
        )}
        <DropdownMenuItem disabled={!canExport} onSelect={() => onAct('export')}>
          <DownloadIcon className="size-4" />
          Export…
        </DropdownMenuItem>
      </MenuGroup>
    </>
  );
}

/** The menu of one environment's page. */
export function SingleEnvironmentMenu({
  environmentName,
  isProduction,
  canChangeInBulk,
  offersOverride,
  onPromote,
  onRestore,
  onOverride,
  onImport,
  onExport,
  onSettings,
  project,
  triggerRef,
}: {
  environmentName: string;
  isProduction: boolean;
  /** Promotion and restore are re-encryptions here, offered where the key is open. */
  canChangeInBulk: boolean;
  /** A personal override exists only in an end-to-end encrypted environment. */
  offersOverride: boolean;
  onPromote: () => void;
  onRestore: () => void;
  onOverride: () => void;
  onImport: () => void;
  onExport: () => void;
  onSettings: () => void;
  /** The project's items, or `null` where the viewer may use none. */
  project: ProjectMenuItems | null;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
}) {
  const acts: Record<EnvironmentActKind, () => void> = {
    promote: onPromote,
    restore: onRestore,
    override: onOverride,
    import: onImport,
    export: onExport,
    settings: onSettings,
  };

  return (
    <DropdownMenu>
      <SettingsTrigger label={`Settings for ${environmentName}`} triggerRef={triggerRef} />
      <DropdownMenuContent align="end" className="w-72">
        <ManageProjectGroup project={project} />
        <MenuGroup label="Environment">
          <EnvironmentSubmenu name={environmentName} isProduction={isProduction}>
            <EnvironmentActions
              inBulk={canChangeInBulk}
              override={offersOverride}
              canImport
              canExport
              bulkNote={null}
              onAct={(kind) => acts[kind]()}
            />
          </EnvironmentSubmenu>
        </MenuGroup>
        <DeleteProjectItem project={project} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One of the stacked view's acts, on one environment. */
export type StackedAct = { kind: EnvironmentActKind; slug: string };

/**
 * The menu over several environments: the same menu, with an item for each
 * environment on screen, each opening the same acts for that environment.
 */
export function StackedEnvironmentMenu({
  shown,
  ioMode,
  canAct,
  canImport,
  canExport,
  onPick,
  project,
  triggerRef,
}: {
  shown: readonly Environment[];
  /** How the environment's values are written here, once its key is read: `null` while it cannot be. */
  ioMode: (slug: string) => 'server' | 'e2ee' | null;
  /** Whether the session lets this viewer act at all, before the server decides. */
  canAct: boolean;
  /** Whether a file can be imported into this environment from here. */
  canImport: (slug: string) => boolean;
  /** Whether this environment can be exported from here. */
  canExport: (slug: string) => boolean;
  onPick: (act: StackedAct) => void;
  project: ProjectMenuItems | null;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
}) {
  if (shown.length === 0) return null;

  return (
    <DropdownMenu>
      <SettingsTrigger label="Settings for these environments" triggerRef={triggerRef} />
      <DropdownMenuContent align="end" className="w-72">
        <ManageProjectGroup project={project} />
        <MenuGroup label="Environments">
          {shown.map((environment) => {
            const slug = environment.slug;
            // Promotion and point-in-time restore are re-encryptions made in
            // this browser under the environment's key: offered where that key
            // is open here.
            const inBulk = canAct && ioMode(slug) === 'e2ee';
            const override = environment.encryptionMode === 'e2ee';
            return (
              <EnvironmentSubmenu
                key={slug}
                name={environment.name}
                isProduction={environment.isProduction}
              >
                <EnvironmentActions
                  inBulk={inBulk}
                  override={override}
                  canImport={canImport(slug)}
                  canExport={canExport(slug)}
                  bulkNote={`Nothing here changes ${environment.name} in bulk: promotion and restore need its key open in this browser, and it uses server-side encryption.`}
                  onAct={(kind) => onPick({ kind, slug })}
                />
              </EnvironmentSubmenu>
            );
          })}
        </MenuGroup>
        <DeleteProjectItem project={project} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
