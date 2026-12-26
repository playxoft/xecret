'use client';

import { useRef } from 'react';

import { cn } from '@/lib/cn';
import {
  KEY_COLUMN_DEFAULT,
  KEY_COLUMN_MAX,
  KEY_COLUMN_MIN,
  keyWidthAfterDrag,
  keyWidthAfterKey,
} from './key-column';

/**
 * The handle on the key column's edge: drag it, or focus it and press the
 * arrow keys (Shift for bigger steps, Home and End for the narrowest and the
 * widest). A double click puts the column back to its default width.
 *
 * A window splitter, as WAI-ARIA describes one: a focusable `separator` with
 * its value, so a screen reader hears how wide the column is and that the
 * arrow keys change it.
 */
export function KeyColumnResizer({
  width,
  onWidthChange,
}: {
  width: number;
  onWidthChange: (width: number) => void;
}) {
  /** Where a drag started: the pointer, and the column's width then. */
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the key column"
      aria-valuenow={width}
      aria-valuemin={KEY_COLUMN_MIN}
      aria-valuemax={KEY_COLUMN_MAX}
      aria-valuetext={`${width} pixels wide`}
      tabIndex={0}
      title="Drag to resize the key column. Double-click for the default width."
      data-key-column-resizer=""
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { startX: event.clientX, startWidth: width };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start === null) return;
        onWidthChange(keyWidthAfterDrag(start.startWidth, start.startX, event.clientX));
      }}
      onPointerUp={(event) => {
        drag.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const next = keyWidthAfterKey(width, event.key, event.shiftKey);
        if (next === null) return;
        event.preventDefault();
        onWidthChange(next);
      }}
      onDoubleClick={() => onWidthChange(KEY_COLUMN_DEFAULT)}
      // On the column's right edge, straddling it, so it is easy to catch
      // without covering the header's label. Focused, it keeps the page's own
      // focus ring, and its bar turns the accent colour as it does on hover.
      className="group/resize absolute top-0 right-0 bottom-0 z-10 flex w-3 translate-x-1/2 cursor-col-resize touch-none items-center justify-center"
    >
      <span
        aria-hidden="true"
        className={cn(
          'bg-line h-5 w-0.5 rounded-full transition-colors',
          'group-hover/resize:bg-accent group-focus-visible/resize:bg-accent group-focus-visible/resize:h-7',
        )}
      />
    </div>
  );
}
