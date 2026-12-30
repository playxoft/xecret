'use client';

import { useSyncExternalStore } from 'react';

/**
 * How wide the notes sidebar is, dragged by its edge and remembered on this
 * device — like the key column of a secrets table (`secrets/key-column.ts`),
 * whose shape this follows: one store every reader shares, `localStorage`
 * behind it when the browser allows, and the default while server rendering.
 * Five levels of folders indent a long way; this is how a person makes room.
 */

export const SIDEBAR_WIDTH_STORAGE_KEY = 'xecret.notes.sidebar-width.v1';
export const SIDEBAR_WIDTH_DEFAULT = 288;
export const SIDEBAR_WIDTH_MIN = 220;
export const SIDEBAR_WIDTH_MAX = 520;
const STEP = 16;
const BIG_STEP = 64;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.round(Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, width)));
}

/** The width after an arrow key on the resizer, or `null` for any other key. */
export function sidebarWidthAfterKey(width: number, key: string, shiftKey: boolean): number | null {
  const step = shiftKey ? BIG_STEP : STEP;
  switch (key) {
    case 'ArrowLeft':
      return clampSidebarWidth(width - step);
    case 'ArrowRight':
      return clampSidebarWidth(width + step);
    case 'Home':
      return SIDEBAR_WIDTH_MIN;
    case 'End':
      return SIDEBAR_WIDTH_MAX;
    default:
      return null;
  }
}

function readStored(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw === null || !/^\d{2,4}$/.test(raw)) return SIDEBAR_WIDTH_DEFAULT;
    return clampSidebarWidth(Number(raw));
  } catch {
    return SIDEBAR_WIDTH_DEFAULT;
  }
}

let current: number | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SIDEBAR_WIDTH_STORAGE_KEY) return;
    current = null;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

function snapshot(): number {
  current ??= readStored();
  return current;
}

function setSidebarWidth(width: number): void {
  const next = clampSidebarWidth(width);
  if (next === current) return;
  current = next;
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(next));
  } catch {
    // Not remembered on this device; still this wide for this visit.
  }
  for (const listener of listeners) listener();
}

export function useSidebarWidth(): readonly [number, (width: number) => void] {
  const width = useSyncExternalStore(subscribe, snapshot, () => SIDEBAR_WIDTH_DEFAULT);
  return [width, setSidebarWidth] as const;
}
