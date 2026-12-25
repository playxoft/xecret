'use client';

import { useId, useState } from 'react';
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
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HistoryIcon,
  LayersIcon,
  SettingsIcon,
  UploadIcon,
  UserIcon,
} from '@/components/ui';
import { useControlPlaneLock, usePlanFeature } from '@/components/plans/plan-entitlements';
import { LockedMenuItem } from '@/components/plans/plan-lock';
import type { Environment } from '@/components/projects/types';

/**
 * The environment page's one menu: "Settings", at the top of the page.
 *
 * Everything that acts on the environment as a whole, or on the project, in
 * one place, so the heading carries one button and the table's toolbar keeps
 * only what works on its rows (the filter, Reveal all, Reveal on hover, Add
 * secret). In labelled groups:
 *
 *  - **Changes**: promotion and point-in-time restore, where this browser
 *    holds the key, and a personal override, in an end-to-end encrypted
 *    environment. Each drawn locked, with the plan that includes it, where the
 *    plan lacks it.
 *  - **Import and export**: a file in, a file out. Import is locked while the
 *    organisation waits for a paid plan.
 *  - **Environment settings**: the settings dialog, with its selector of
 *    environments at the top.
 *  - **Manage**: the project's own menu (members, invite, import archive,
 *    rename, description, delete), each item shown only to a role that can
 *    use it, as the Manage button showed them.
 *
 * A menu built from Radix's, so it is a `menu` to a screen reader, with its
 * groups labelled and its items reached with the arrow keys.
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

/** The project's items, under their own label, after everything about the environment. */
function ManageGroup({ items }: { items: ReactNode }) {
  if (items === null || items === undefined || items === false) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <MenuGroup label="Manage">{items}</MenuGroup>
    </>
  );
}

/** The menu of one environment's page. */
export function SingleEnvironmentMenu({
  environmentName,
  canChangeInBulk,
  offersOverride,
  onPromote,
  onRestore,
  onOverride,
  onImport,
  onExport,
  onSettings,
  projectItems,
  triggerRef,
}: {
  environmentName: string;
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
  /** The project's Manage items, or `null` where the viewer may use none. */
  projectItems: ReactNode;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
}) {
  const promoteLock = usePlanFeature('environmentPromotion');
  const restoreLock = usePlanFeature('pointInTimeRestore');
  const overrideLock = usePlanFeature('personalOverrides');
  const importLock = useControlPlaneLock();

  return (
    <DropdownMenu>
      <SettingsTrigger label={`Settings for ${environmentName}`} triggerRef={triggerRef} />
      <DropdownMenuContent align="end" className="w-72">
        {canChangeInBulk ? (
          <MenuGroup label="Changes">
            <LockedMenuItem lock={promoteLock} onSelect={onPromote}>
              <LayersIcon className="size-4" />
              Promote from another environment…
            </LockedMenuItem>
            <LockedMenuItem lock={restoreLock} onSelect={onRestore}>
              <HistoryIcon className="size-4" />
              Restore to a point in time…
            </LockedMenuItem>
          </MenuGroup>
        ) : null}
        {/* Everything above changes what the whole team reads; this changes
            what nobody else does. */}
        {offersOverride ? (
          <>
            {canChangeInBulk ? <DropdownMenuSeparator /> : null}
            <MenuGroup label="Only for you">
              <LockedMenuItem lock={overrideLock} onSelect={onOverride}>
                <UserIcon className="size-4" />
                Set a personal override…
              </LockedMenuItem>
            </MenuGroup>
          </>
        ) : null}
        {canChangeInBulk || offersOverride ? <DropdownMenuSeparator /> : null}

        <MenuGroup label="Import and export">
          <LockedMenuItem lock={importLock} onSelect={onImport}>
            <UploadIcon className="size-4" />
            Import…
          </LockedMenuItem>
          <DropdownMenuItem onSelect={onExport}>
            <DownloadIcon className="size-4" />
            Export…
          </DropdownMenuItem>
        </MenuGroup>

        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onSettings}>
          <SettingsIcon className="size-4" />
          Environment settings…
        </DropdownMenuItem>

        <ManageGroup items={projectItems} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One of the stacked view's acts, on one environment. */
export type StackedAct = {
  kind: 'promote' | 'restore' | 'override' | 'import' | 'export' | 'settings';
  slug: string;
};

/**
 * The menu over several environments: the same groups, for the environment
 * chosen at its top. Choosing it keeps the menu open on its acts.
 */
export function StackedEnvironmentMenu({
  shown,
  ioMode,
  canAct,
  canImport,
  canExport,
  onPick,
  projectItems,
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
  projectItems: ReactNode;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const environmentLabel = useId();
  const promoteLock = usePlanFeature('environmentPromotion');
  const restoreLock = usePlanFeature('pointInTimeRestore');
  const overrideLock = usePlanFeature('personalOverrides');
  const importLock = useControlPlaneLock();

  const environment = shown.find((entry) => entry.slug === chosen) ?? shown[0];
  if (environment === undefined) return null;
  const slug = environment.slug;
  // Promotion and point-in-time restore are re-encryptions made in this
  // browser under the environment's key: offered where that key is open here.
  const inBulk = canAct && ioMode(slug) === 'e2ee';
  const override = environment.encryptionMode === 'e2ee';

  return (
    <DropdownMenu>
      <SettingsTrigger label="Settings for these environments" triggerRef={triggerRef} />
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuRadioGroup
          aria-labelledby={environmentLabel}
          value={slug}
          onValueChange={setChosen}
        >
          <DropdownMenuLabel id={environmentLabel}>Environment</DropdownMenuLabel>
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
          <MenuGroup label="Changes">
            <LockedMenuItem lock={promoteLock} onSelect={() => onPick({ kind: 'promote', slug })}>
              <LayersIcon className="size-4" />
              Promote into {environment.name}…
            </LockedMenuItem>
            <LockedMenuItem lock={restoreLock} onSelect={() => onPick({ kind: 'restore', slug })}>
              <HistoryIcon className="size-4" />
              Restore {environment.name} to a point in time…
            </LockedMenuItem>
          </MenuGroup>
        ) : null}
        {override ? (
          <>
            {inBulk ? <DropdownMenuSeparator /> : null}
            <MenuGroup label="Only for you">
              <LockedMenuItem
                lock={overrideLock}
                onSelect={() => onPick({ kind: 'override', slug })}
              >
                <UserIcon className="size-4" />
                Set a personal override in {environment.name}…
              </LockedMenuItem>
            </MenuGroup>
          </>
        ) : null}
        {!inBulk && !override ? (
          <MenuGroup label="Changes">
            <p className="text-fg-subtle px-2 py-1.5 text-sm leading-5">
              {`Nothing here changes ${environment.name} in bulk: promotion and restore need its key open in this browser, and it uses server-side encryption.`}
            </p>
          </MenuGroup>
        ) : null}
        <DropdownMenuSeparator />

        <MenuGroup label="Import and export">
          {canImport(slug) ? (
            <LockedMenuItem lock={importLock} onSelect={() => onPick({ kind: 'import', slug })}>
              <UploadIcon className="size-4" />
              Import into {environment.name}…
            </LockedMenuItem>
          ) : (
            <DropdownMenuItem disabled>
              <UploadIcon className="size-4" />
              Import into {environment.name}…
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabled={!canExport(slug)}
            onSelect={() => onPick({ kind: 'export', slug })}
          >
            <DownloadIcon className="size-4" />
            Export from {environment.name}…
          </DropdownMenuItem>
        </MenuGroup>
        <DropdownMenuSeparator />

        <DropdownMenuItem onSelect={() => onPick({ kind: 'settings', slug })}>
          <SettingsIcon className="size-4" />
          Settings for {environment.name}…
        </DropdownMenuItem>

        <ManageGroup items={projectItems} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
