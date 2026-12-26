'use client';

import { useSyncExternalStore } from 'react';

/**
 * How wide the key column of the secrets table is, in both views: the single
 * environment's table and the stacked view of several share one width.
 *
 * ── Narrow by default, and the reader's to change ──
 * The column used to take 30% of the table, which on a wide screen left most
 * of it blank beside short names and took the room the values need. It opens
 * at 16rem now, enough for a typical `STRIPE_SECRET_KEY` or `DATABASE_URL`,
 * and a handle on its edge drags it wider or narrower, between 10rem and
 * 40rem, or moves it a step at a time from the keyboard.
 *
 * ── Remembered in this browser, and only here ──
 * The width is kept in `localStorage` under `KEY_COLUMN_STORAGE_KEY`, a plain
 * number of pixels and nothing else, so the table opens at the same width next
 * time. Every read and write is guarded: a browser that refuses storage (a
 * private window, a hardened profile, a sandboxed frame) still drags the
 * column for the rest of the page, and opens at the default next time.
 *
 * Pure apart from the store at the bottom, so every rule is tested directly.
 */

/** The key the privacy policy names, under "In localStorage". */
export const KEY_COLUMN_STORAGE_KEY = 'xecret.secrets.key-column.v1';

/** 16rem: a typical key name, with room for its marks. */
export const KEY_COLUMN_DEFAULT = 256;
/** 10rem: below this a name is cut off before it can be read. */
export const KEY_COLUMN_MIN = 160;
/** 40rem: past this the values have too little room left. */
export const KEY_COLUMN_MAX = 640;
/** One arrow key's step, 1rem; with Shift held, 4rem. */
export const KEY_COLUMN_STEP = 16;
export const KEY_COLUMN_BIG_STEP = 64;

/** A width held to the limits, in whole pixels. Anything not a number is the default. */
export function clampKeyWidth(width: number): number {
  if (!Number.isFinite(width)) return KEY_COLUMN_DEFAULT;
  return Math.round(Math.min(KEY_COLUMN_MAX, Math.max(KEY_COLUMN_MIN, width)));
}

/**
 * The width after a key pressed on the focused handle, or `null` for a key
 * the handle does not answer: Left and Right move a step (four with Shift),
 * Home and End go to the narrowest and the widest.
 */
export function keyWidthAfterKey(width: number, key: string, shiftKey: boolean): number | null {
  const step = shiftKey ? KEY_COLUMN_BIG_STEP : KEY_COLUMN_STEP;
  switch (key) {
    case 'ArrowLeft':
      return clampKeyWidth(width - step);
    case 'ArrowRight':
      return clampKeyWidth(width + step);
    case 'Home':
      return KEY_COLUMN_MIN;
    case 'End':
      return KEY_COLUMN_MAX;
    default:
      return null;
  }
}

/** The width while the handle is dragged: where it started, plus how far the pointer moved. */
export function keyWidthAfterDrag(startWidth: number, startX: number, x: number): number {
  return clampKeyWidth(startWidth + (x - startX));
}

/** The part of `Storage` the width needs: a seam, because the tests have no DOM. */
export interface WidthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** This browser's `localStorage`, or `null` where there is none or it refuses access. */
export function browserWidthStorage(): WidthStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The remembered width, or the default: for no storage, storage that throws,
 * nothing kept yet, and anything kept that is not a number in pixels.
 */
export function readKeyWidth(storage: () => WidthStorage | null = browserWidthStorage): number {
  try {
    const raw = storage()?.getItem(KEY_COLUMN_STORAGE_KEY) ?? null;
    if (raw === null || !/^\d{2,4}$/.test(raw)) return KEY_COLUMN_DEFAULT;
    return clampKeyWidth(Number(raw));
  } catch {
    return KEY_COLUMN_DEFAULT;
  }
}

/** Keeps a width for next time. Whether it was kept; a refusal is dropped silently. */
export function writeKeyWidth(
  width: number,
  storage: () => WidthStorage | null = browserWidthStorage,
): boolean {
  try {
    const store = storage();
    if (store === null) return false;
    store.setItem(KEY_COLUMN_STORAGE_KEY, String(clampKeyWidth(width)));
    return true;
  } catch {
    return false;
  }
}

/* ── The store both tables read ───────────────────────────────────────────── */

/** The width this page is using: read once, then whatever was last set. */
let current: number | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab dragging the column: read the remembered width afresh.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY_COLUMN_STORAGE_KEY) return;
    current = null;
    listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

/** The width this page is using now: the remembered one until another is set. */
export function keyColumnWidthNow(): number {
  current ??= readKeyWidth();
  return current;
}

/** The server's answer, and the first paint's: the default, so both agree. */
function serverSnapshot(): number {
  return KEY_COLUMN_DEFAULT;
}

/**
 * Sets the key column's width for both tables, and keeps it for next time
 * where the browser allows. Held for the rest of the page either way.
 */
export function setKeyColumnWidth(width: number): void {
  const next = clampKeyWidth(width);
  if (next === current) return;
  current = next;
  writeKeyWidth(next);
  notify();
}

/** The key column's width, in pixels, and the way to change it. */
export function useKeyColumnWidth(): readonly [number, (width: number) => void] {
  const width = useSyncExternalStore(subscribe, keyColumnWidthNow, serverSnapshot);
  return [width, setKeyColumnWidth] as const;
}

/** Forgets the width this page holds. For tests. */
export function forgetKeyColumnWidth(): void {
  current = null;
}
