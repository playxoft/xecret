'use client';

import type { ReactNode } from 'react';

import { cn } from '@/lib/cn';
import { pluralize } from '@/lib/format';
import {
  Badge,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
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
 * ── The key ──
 * Plain text rather than the input a single environment's row has: the name
 * is the same in every environment on screen, and renaming it is an act on
 * all of them that is listed and confirmed first (the row's menu, below), not
 * a keystroke in one field. Styled as the input is at rest, so a stacked
 * table reads exactly as the single one does.
 *
 * Where an environment read to the end does not hold the key, the row says
 * "Missing" beside the name, and its hover hint names where it is stored, as
 * the absent row did: "which environment is missing what" is the question
 * several environments are put on screen to answer.
 *
 * ── The row's own actions ──
 * Rename in every environment that holds the key, and delete from all of
 * them, behind the `⋯` at the end of the key. Like every other action in this
 * table it comes up on hover and focus, so the column stays one line of names
 * at rest; on a touch screen, which has no hover, it is always there.
 *
 * ── Selection ──
 * The checkbox ticks the key, in every environment shown: the bar above the
 * table says which environments a bulk action reaches, and the confirmation
 * lists each before anything happens.
 */
export function StackedRow({
  name,
  selected,
  holders,
  missing,
  renamable,
  deletable,
  onSelectedChange,
  onRename,
  onDelete,
  children,
}: {
  name: string;
  selected: boolean;
  /** The environments shown that hold the key, by name. */
  holders: readonly string[];
  /** The environments shown, read to the end, that do not. */
  missing: readonly string[];
  /** Whether "Rename in every environment" is offered: a holder this browser can write to, and a role that may. */
  renamable: boolean;
  /** Whether "Delete from every environment" is offered. */
  deletable: boolean;
  onSelectedChange: (checked: boolean) => void;
  onRename: () => void;
  onDelete: () => void;
  /** A `ComparedValue` per environment on screen, in the project's order. */
  children: ReactNode;
}) {
  return (
    <TableRow
      className={cn(
        // The same fixed height as a single environment's row for one line;
        // each further environment adds a line, and a value opened for editing
        // is the one other thing allowed to make a row taller.
        'group/row h-14',
        selected && 'bg-accent-tint/40',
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
        <div className="flex h-9 min-w-0 items-center gap-1.5">
          <span
            // The single table's name field at rest, to the pixel: its
            // padding inside a transparent one-pixel border, so a key here
            // starts where a key there does.
            className="text-fg min-w-0 truncate rounded-md border border-transparent px-2 font-mono text-sm font-medium"
            title={name}
            id={`stacked-${name}`}
          >
            {name}
          </span>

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

          <span className="flex-1" />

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
      </TableCell>

      <TableCell className="align-top">
        <div className="flex flex-col gap-1.5">{children}</div>
      </TableCell>
    </TableRow>
  );
}
