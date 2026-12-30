'use client';

import { useState } from 'react';

import { cn } from '@/lib/cn';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui';
import { SmileIcon } from './notes-icons';

/**
 * A page's icon: a short list of emoji grouped by what people keep here, in a
 * popover that closes on a choice, a click outside or Escape. Not every emoji
 * there is — the forty-eight that cover backup codes, banks, homes and
 * documents are easier to scan than three thousand.
 */

const GROUPS: readonly { name: string; icons: readonly string[] }[] = [
  { name: 'Security', icons: ['🔑', '🔐', '🔒', '🛡️', '🗝️', '🔏', '📱', '🪪'] },
  { name: 'Money', icons: ['🏦', '💳', '💰', '🪙', '💵', '🧾', '📈', '💼'] },
  { name: 'Home and life', icons: ['🏠', '📶', '🚗', '✈️', '🏥', '❤️', '👪', '🐾'] },
  { name: 'Work and tech', icons: ['💻', '🖥️', '☁️', '💿', '📧', '🌐', '🎮', '🧑‍💻'] },
  { name: 'Documents', icons: ['📝', '📄', '📁', '📋', '📌', '📎', '🗂️', '📜'] },
  { name: 'Marks', icons: ['⭐', '✅', '⚠️', '🆘', '🔥', '💡', '🎯', '🏷️'] },
];

export function IconPicker({
  icon,
  editable,
  onChange,
}: {
  icon: string | null;
  editable: boolean;
  onChange: (icon: string | null) => void;
}) {
  const [open, setOpen] = useState(false);

  if (!editable) {
    return icon ? <div className="mb-1 px-1 text-4xl leading-tight">{icon}</div> : null;
  }

  const choose = (next: string | null) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {icon ? (
          <button
            type="button"
            className="hover:bg-surface-hover mb-1 rounded-lg px-1 text-4xl leading-tight transition-colors"
            aria-label="Change the icon"
          >
            {icon}
          </button>
        ) : (
          <button
            type="button"
            className="text-fg-subtle hover:bg-surface-hover hover:text-fg-muted mb-1 inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm transition-colors"
          >
            <SmileIcon className="size-4" />
            Add icon
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[19rem] p-0">
        <div className="border-line flex items-center justify-between border-b px-3 py-2">
          <span className="text-fg text-sm font-medium">Choose an icon</span>
          {icon ? (
            <button
              type="button"
              onClick={() => choose(null)}
              className="text-fg-muted hover:text-danger-text text-xs font-medium"
            >
              Remove
            </button>
          ) : null}
        </div>
        <div className="max-h-80 space-y-3 overflow-y-auto p-3">
          {GROUPS.map((group) => (
            <div key={group.name}>
              <div className="text-fg-subtle mb-1 text-[0.6875rem] font-semibold tracking-wider uppercase">
                {group.name}
              </div>
              <div className="grid grid-cols-8 gap-0.5">
                {group.icons.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => choose(option)}
                    aria-label={`Use ${option}`}
                    className={cn(
                      'hover:bg-surface-hover flex size-8 items-center justify-center rounded-md text-xl transition-colors',
                      option === icon && 'bg-accent-tint ring-accent ring-1',
                    )}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
