'use client';

import { useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { SECRET_NAME_MAX_LENGTH } from '@xecret/core/validation';
import { cn } from '@/lib/cn';
import { pluralize } from '@/lib/format';
import {
  AlertTriangleIcon,
  Badge,
  Button,
  Checkbox,
  CloseIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  MoreHorizontalIcon,
  PencilIcon,
  TableCell,
  TableRow,
  Tooltip,
  TrashIcon,
} from '@/components/ui';
import { missingHint } from './environment-stack-model';

/**
 * One key, in every environment on screen: a row of the stacked view.
 *
 * The Compare view's absent row, restored and made the row for every key. The
 * single table's three columns, unchanged: the checkbox, the key, and the
 * value cell, which holds a line per environment stacked under each other
 * (`ComparedValue`), each with its own floating bar of actions on hover.
 *
 * ── The key is a field, as in the single table ──
 * Styled as a label until it is hovered or focused, and edited by typing in
 * it, as a single environment's row is. A name typed here renames the key in
 * every environment shown that holds it, so it is not written on the
 * keystroke: Enter opens the confirmation, which lists each of those
 * environments, refuses the whole rename while any of them has a problem
 * with it (saying which), and names the environments read only as far as
 * their first page, which it cannot vouch for. Escape puts the name back. The
 * problem the new name meets is said under the field as it is typed, as the
 * single table says it.
 *
 * Where an environment read to the end does not hold the key, the row says
 * "Missing" beside the name, and its hover hint names where it is stored, as
 * the absent row did: "which environment is missing what" is the question
 * several environments are put on screen to answer.
 *
 * ── The row's own actions ──
 * Rename and delete in every environment that holds the key, behind the `⋯`
 * at the end of the key. Like every other action in this table it comes up on
 * hover and focus, so the column stays one line of names at rest; on a touch
 * screen, which has no hover, it is always there.
 *
 * ── Selection ──
 * The checkbox ticks the key, in every environment shown: the bar above the
 * table says which environments a bulk action reaches, and the confirmation
 * lists each before anything happens.
 */
export function StackedRow({
  name,
  draftName,
  renameProblem,
  selected,
  holders,
  missing,
  renamable,
  deletable,
  onSelectedChange,
  onDraftNameChange,
  onRename,
  onDelete,
  children,
}: {
  name: string;
  /** What the key's field holds: `name` until somebody types a new one. */
  draftName: string;
  /** What stops the name typed, said under the field; `null` when it can go ahead. */
  renameProblem: string | null;
  selected: boolean;
  /** The environments shown that hold the key, by name. */
  holders: readonly string[];
  /** The environments shown, read to the end, that do not. */
  missing: readonly string[];
  /** Whether the key can be renamed: a holder this browser can write to, and a role that may. */
  renamable: boolean;
  /** Whether "Delete from every environment" is offered. */
  deletable: boolean;
  onSelectedChange: (checked: boolean) => void;
  /** The key's field was typed into. */
  onDraftNameChange: (next: string) => void;
  /** Opens the rename's confirmation, on the name typed (or the current one, from the menu). */
  onRename: () => void;
  onDelete: () => void;
  /** A `ComparedValue` per environment on screen, in the project's order. */
  children: ReactNode;
}) {
  const renaming = draftName !== name;
  /**
   * A new name typed while the key could be renamed, and that no longer can
   * be: every holder this browser could write to has gone (the key deleted,
   * its environment taken off the page or locked). Nothing can confirm it, so
   * the field stays focusable and read-only, and Escape or the button beside
   * it puts the name back; a disabled field would trap it there, holding the
   * row on screen and the unsaved-changes guard armed.
   */
  const stranded = renaming && !renamable;
  const ready = renaming && renamable && renameProblem === null && draftName.trim().length > 0;
  /** Hover only, as the single table's warning beside a name is: never over a field being typed in. */
  const [tip, setTip] = useState(false);
  const reach = `Anything reading ${name} by name stops finding it. Press Enter to rename it in ${pluralize(
    holders.length,
    'environment',
  )}.`;

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // An Enter accepting an IME candidate is not aimed at this field.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (renaming && renamable) onRename();
      return;
    }
    if (event.key === 'Escape' && renaming) {
      event.preventDefault();
      onDraftNameChange(name);
    }
  }

  return (
    <TableRow
      className={cn(
        // The same fixed height as a single environment's row for one line;
        // each further environment adds a line, and a value opened for editing
        // is the one other thing allowed to make a row taller.
        'group/row h-14',
        renaming && 'bg-warning-tint/40 hover:bg-warning-tint/50',
        renaming && '[&>td:first-child]:border-l-warning [&>td:first-child]:border-l-2',
        !renaming && selected && 'bg-accent-tint/40',
      )}
    >
      <TableCell className="pr-0 align-top">
        <span className="flex h-9 items-center">
          <Checkbox
            checked={selected}
            onCheckedChange={(checked) => onSelectedChange(checked === true)}
            aria-label={`Select ${name}`}
          />
        </span>
      </TableCell>

      <TableCell className="align-top">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {renaming ? (
              // The same mark the single table puts on a row holding a change.
              <span className="shrink-0" title="Unsaved rename">
                <span aria-hidden="true" className="bg-warning block size-1.5 rounded-full" />
                <span className="sr-only">Unsaved rename</span>
              </span>
            ) : null}

            <div className="relative flex min-w-0 flex-1 items-center">
              <Input
                value={draftName}
                onChange={(event) => onDraftNameChange(event.target.value)}
                onKeyDown={handleKeyDown}
                disabled={!renamable && !renaming}
                readOnly={stranded}
                title={draftName}
                aria-label={`Name of ${name}`}
                aria-invalid={renameProblem !== null || stranded ? true : undefined}
                maxLength={SECRET_NAME_MAX_LENGTH}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className={cn(
                  // The single table's name field, class for class: a label
                  // until it is asked to be a field.
                  'h-9 min-w-0 px-2 font-mono text-sm font-medium',
                  'border-transparent bg-transparent',
                  'hover:enabled:border-line-control hover:enabled:bg-canvas-inset',
                  'focus-visible:border-line-control focus-visible:bg-canvas-inset',
                  // Read-only for a role that may not rename: the name reads as
                  // text, not as a greyed-out field.
                  'disabled:text-fg disabled:cursor-default disabled:bg-transparent',
                  (renameProblem !== null || stranded) && 'border-danger bg-canvas-inset',
                  (ready || stranded) && 'pr-8',
                )}
              />

              {ready ? (
                // Said while the new name is typed, not after: the versions follow
                // the key through a rename, but every reader addressing it by
                // name stops finding it. An icon, as the single table has it, so
                // the row keeps one line.
                <span className="absolute right-1 flex items-center">
                  <Tooltip content={reach} open={tip}>
                    <span
                      className="text-warning-text flex size-6 shrink-0 items-center justify-center"
                      onPointerEnter={() => setTip(true)}
                      onPointerLeave={() => setTip(false)}
                    >
                      <AlertTriangleIcon aria-hidden="true" className="size-4" />
                      <span className="sr-only">{reach}</span>
                    </span>
                  </Tooltip>
                </span>
              ) : null}

              {stranded ? (
                <span className="absolute right-1 flex items-center">
                  <Tooltip content="Put the name back">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6"
                      onClick={() => onDraftNameChange(name)}
                      aria-label={`Put back the name ${name}`}
                    >
                      <CloseIcon className="size-3.5" />
                    </Button>
                  </Tooltip>
                </span>
              ) : null}
            </div>

            {missing.length > 0 ? (
              <Tooltip content={missingHint(holders)}>
                {/* The span is the trigger, so Radix has an element of its own to
                    write `data-state` onto rather than the badge's span. */}
                <span tabIndex={0} className="inline-flex shrink-0 rounded-full">
                  <Badge tone="warning">Missing</Badge>
                  <span className="sr-only">. {missingHint(holders)}</span>
                </span>
              </Tooltip>
            ) : null}

            {renamable || deletable ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'text-fg-subtle hover:text-fg size-8 shrink-0 transition-opacity',
                      // On hover and focus, as the value's bar is, and held up
                      // while its menu is open.
                      'pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100',
                      'pointer-fine:group-focus-within/row:opacity-100 pointer-fine:data-[state=open]:opacity-100',
                    )}
                    aria-label={`Actions for ${name} in every environment shown`}
                  >
                    <MoreHorizontalIcon className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-64">
                  {renamable ? (
                    <DropdownMenuItem onSelect={onRename}>
                      <PencilIcon className="size-4" />
                      Rename in {pluralize(holders.length, 'environment')}…
                    </DropdownMenuItem>
                  ) : null}
                  {deletable ? (
                    <DropdownMenuItem destructive onSelect={onDelete}>
                      <TrashIcon className="size-4" />
                      Delete from {pluralize(holders.length, 'environment')}…
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>

          {stranded ? (
            <p className="text-danger-text px-2 text-sm leading-5">
              {`${name} can no longer be renamed from here. Press Escape, or the button beside the name, to put it back.`}
            </p>
          ) : renameProblem !== null ? (
            <p className="text-danger-text px-2 text-sm leading-5">{renameProblem}</p>
          ) : null}
        </div>
      </TableCell>

      <TableCell className="align-top">
        <div className="flex flex-col gap-1.5">{children}</div>
      </TableCell>
    </TableRow>
  );
}
