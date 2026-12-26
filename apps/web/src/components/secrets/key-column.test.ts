import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  clampKeyWidth,
  forgetKeyColumnWidth,
  KEY_COLUMN_BIG_STEP,
  KEY_COLUMN_DEFAULT,
  KEY_COLUMN_MAX,
  KEY_COLUMN_MIN,
  KEY_COLUMN_STEP,
  KEY_COLUMN_STORAGE_KEY,
  keyColumnWidthNow,
  keyWidthAfterDrag,
  keyWidthAfterKey,
  readKeyWidth,
  setKeyColumnWidth,
  useKeyColumnWidth,
  writeKeyWidth,
} from './key-column';
import type { WidthStorage } from './key-column';
import { KeyColumnResizer } from './key-column-resizer';

/**
 * The key column's width: narrow by default, dragged or stepped from the
 * keyboard between its limits, and remembered in this browser where it lets
 * us, with every refusal falling back to the default rather than breaking the
 * table.
 *
 * The rules are pure and tested directly. The handle is rendered to static
 * markup for what a screen reader is told, and its handlers are called by hand
 * with stand-in events, as there is no DOM here.
 */

/** A `localStorage` stand-in: a map, or one that refuses every call. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const storage: WidthStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
  return { storage, items };
}

const refusing: WidthStorage = {
  getItem: () => {
    throw new Error('SecurityError: access denied');
  },
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
};

beforeEach(() => {
  forgetKeyColumnWidth();
});

afterEach(() => {
  vi.unstubAllGlobals();
  forgetKeyColumnWidth();
});

describe('the width', () => {
  it('opens at 16rem, between 10rem and 40rem', () => {
    expect(KEY_COLUMN_DEFAULT).toBe(256);
    expect(KEY_COLUMN_MIN).toBe(160);
    expect(KEY_COLUMN_MAX).toBe(640);
  });

  it('is held to its limits, in whole pixels, and anything not a number is the default', () => {
    expect(clampKeyWidth(10)).toBe(KEY_COLUMN_MIN);
    expect(clampKeyWidth(5000)).toBe(KEY_COLUMN_MAX);
    expect(clampKeyWidth(300.6)).toBe(301);
    expect(clampKeyWidth(Number.NaN)).toBe(KEY_COLUMN_DEFAULT);
    expect(clampKeyWidth(Number.POSITIVE_INFINITY)).toBe(KEY_COLUMN_DEFAULT);
  });
});

describe('from the keyboard', () => {
  it('moves a step with the arrow keys, four with Shift', () => {
    expect(keyWidthAfterKey(256, 'ArrowRight', false)).toBe(256 + KEY_COLUMN_STEP);
    expect(keyWidthAfterKey(256, 'ArrowLeft', false)).toBe(256 - KEY_COLUMN_STEP);
    expect(keyWidthAfterKey(256, 'ArrowRight', true)).toBe(256 + KEY_COLUMN_BIG_STEP);
    expect(keyWidthAfterKey(256, 'ArrowLeft', true)).toBe(256 - KEY_COLUMN_BIG_STEP);
  });

  it('goes to the narrowest with Home and the widest with End', () => {
    expect(keyWidthAfterKey(256, 'Home', false)).toBe(KEY_COLUMN_MIN);
    expect(keyWidthAfterKey(256, 'End', false)).toBe(KEY_COLUMN_MAX);
  });

  it('stops at the limits', () => {
    expect(keyWidthAfterKey(KEY_COLUMN_MIN, 'ArrowLeft', true)).toBe(KEY_COLUMN_MIN);
    expect(keyWidthAfterKey(KEY_COLUMN_MAX, 'ArrowRight', true)).toBe(KEY_COLUMN_MAX);
  });

  it('leaves every other key alone', () => {
    for (const key of ['ArrowUp', 'ArrowDown', 'Enter', ' ', 'Tab', 'a']) {
      expect(keyWidthAfterKey(256, key, false)).toBeNull();
    }
  });
});

describe('dragged', () => {
  it('follows the pointer from where it started, within the limits', () => {
    expect(keyWidthAfterDrag(256, 100, 164)).toBe(320);
    expect(keyWidthAfterDrag(256, 100, 36)).toBe(192);
    expect(keyWidthAfterDrag(256, 100, -500)).toBe(KEY_COLUMN_MIN);
    expect(keyWidthAfterDrag(256, 100, 2000)).toBe(KEY_COLUMN_MAX);
  });
});

describe('remembered in this browser', () => {
  it('under the key the privacy policy names, as a plain number of pixels', () => {
    const { storage, items } = memoryStorage();
    expect(writeKeyWidth(320, () => storage)).toBe(true);
    expect(items.get(KEY_COLUMN_STORAGE_KEY)).toBe('320');
    expect(readKeyWidth(() => storage)).toBe(320);
  });

  it('kept within the limits on the way in and on the way out', () => {
    const { storage, items } = memoryStorage();
    writeKeyWidth(9000, () => storage);
    expect(items.get(KEY_COLUMN_STORAGE_KEY)).toBe(String(KEY_COLUMN_MAX));
    const tampered = memoryStorage({ [KEY_COLUMN_STORAGE_KEY]: '20' }).storage;
    expect(readKeyWidth(() => tampered)).toBe(KEY_COLUMN_MIN);
  });

  it('is the default where nothing is kept, or what is kept is not a width', () => {
    expect(readKeyWidth(() => memoryStorage().storage)).toBe(KEY_COLUMN_DEFAULT);
    for (const garbage of ['', 'wide', '-300', '3e2', '300px', '12345', ' 300', '{"w":300}']) {
      const { storage } = memoryStorage({ [KEY_COLUMN_STORAGE_KEY]: garbage });
      expect(
        readKeyWidth(() => storage),
        garbage,
      ).toBe(KEY_COLUMN_DEFAULT);
    }
  });

  it('is the default, and keeps nothing, where there is no storage or it refuses', () => {
    expect(readKeyWidth(() => null)).toBe(KEY_COLUMN_DEFAULT);
    expect(writeKeyWidth(320, () => null)).toBe(false);
    expect(readKeyWidth(() => refusing)).toBe(KEY_COLUMN_DEFAULT);
    expect(writeKeyWidth(320, () => refusing)).toBe(false);
    // Even reaching `localStorage` can throw, in a sandboxed frame.
    expect(
      readKeyWidth(() => {
        throw new Error('SecurityError');
      }),
    ).toBe(KEY_COLUMN_DEFAULT);
  });
});

describe('the width both tables share', () => {
  it('opens at the width this browser remembers', () => {
    const { storage } = memoryStorage({ [KEY_COLUMN_STORAGE_KEY]: '400' });
    vi.stubGlobal('window', { localStorage: storage });
    expect(keyColumnWidthNow()).toBe(400);
  });

  it('is set for the page and kept for next time', () => {
    const { storage, items } = memoryStorage();
    vi.stubGlobal('window', { localStorage: storage });
    setKeyColumnWidth(352);
    expect(keyColumnWidthNow()).toBe(352);
    expect(items.get(KEY_COLUMN_STORAGE_KEY)).toBe('352');
    setKeyColumnWidth(10);
    expect(keyColumnWidthNow()).toBe(KEY_COLUMN_MIN);
  });

  it('is still set for the rest of the page where the browser refuses to keep it', () => {
    vi.stubGlobal('window', { localStorage: refusing });
    expect(keyColumnWidthNow()).toBe(KEY_COLUMN_DEFAULT);
    expect(() => setKeyColumnWidth(352)).not.toThrow();
    expect(keyColumnWidthNow()).toBe(352);
  });

  it('is set in memory where there is no window at all', () => {
    expect(keyColumnWidthNow()).toBe(KEY_COLUMN_DEFAULT);
    setKeyColumnWidth(288);
    expect(keyColumnWidthNow()).toBe(288);
  });

  it('is the default in a server render, whatever is remembered, so the first paint agrees', () => {
    const { storage } = memoryStorage({ [KEY_COLUMN_STORAGE_KEY]: '400' });
    vi.stubGlobal('window', { localStorage: storage });
    function Probe() {
      const [width] = useKeyColumnWidth();
      return createElement('span', null, String(width));
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<span>256</span>');
  });
});

describe('the handle', () => {
  function handle(width = 256) {
    type Handlers = Record<string, ((event: unknown) => void) | undefined>;
    const changes: number[] = [];
    const rendered: { element: ReactElement<Handlers> | null } = { element: null };
    // Called as a function inside a component, so its hook is that
    // component's, and the element it returns can be driven by hand.
    function Probe() {
      const element = KeyColumnResizer({
        width,
        onWidthChange: (next) => void changes.push(next),
      }) as ReactElement<Handlers>;
      rendered.element = element;
      return element;
    }
    const html = renderToStaticMarkup(createElement(Probe));
    if (rendered.element === null) throw new Error('the handle did not render');
    return { html, props: rendered.element.props, changes };
  }

  /** A stand-in for the element the pointer is captured by. */
  function target() {
    const captured = new Set<number>();
    return {
      setPointerCapture: (id: number) => void captured.add(id),
      hasPointerCapture: (id: number) => captured.has(id),
      releasePointerCapture: (id: number) => void captured.delete(id),
      captured,
    };
  }

  it('is a focusable vertical separator, with its width and limits said', () => {
    const { html } = handle(320);
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-label="Resize the key column"');
    expect(html).toContain('aria-valuenow="320"');
    expect(html).toContain('aria-valuemin="160"');
    expect(html).toContain('aria-valuemax="640"');
    expect(html).toContain('aria-valuetext="320 pixels wide"');
    expect(html).toContain('tabindex="0"');
    // Keeps the page's own focus ring.
    expect(html).not.toContain('outline-none');
  });

  it('steps from the keyboard, and lets every other key through', () => {
    const { props, changes } = handle(256);
    const prevented: string[] = [];
    const press = (key: string, shiftKey = false) =>
      props.onKeyDown?.({ key, shiftKey, preventDefault: () => prevented.push(key) });
    press('ArrowRight');
    press('ArrowLeft', true);
    press('End');
    press('Home');
    press('Tab');
    expect(changes).toEqual([272, 192, KEY_COLUMN_MAX, KEY_COLUMN_MIN]);
    // Tab still moves focus on: only the keys it answers are taken.
    expect(prevented).toEqual(['ArrowRight', 'ArrowLeft', 'End', 'Home']);
  });

  it('follows a drag from where it started, and stops when the pointer is let go', () => {
    const { props, changes } = handle(256);
    const el = target();
    const event = (clientX: number, button = 0) => ({
      button,
      clientX,
      pointerId: 7,
      currentTarget: el,
      preventDefault: () => {},
    });
    props.onPointerMove?.(event(150));
    expect(changes).toEqual([]);
    props.onPointerDown?.(event(100));
    expect(el.captured.has(7)).toBe(true);
    props.onPointerMove?.(event(164));
    props.onPointerMove?.(event(5000));
    props.onPointerUp?.(event(5000));
    expect(el.captured.has(7)).toBe(false);
    props.onPointerMove?.(event(120));
    expect(changes).toEqual([320, KEY_COLUMN_MAX]);
  });

  it('ignores a drag with any button but the main one', () => {
    const { props, changes } = handle(256);
    const el = target();
    props.onPointerDown?.({
      button: 2,
      clientX: 100,
      pointerId: 1,
      currentTarget: el,
      preventDefault: () => {},
    });
    props.onPointerMove?.({ clientX: 200, pointerId: 1, currentTarget: el });
    expect(changes).toEqual([]);
  });

  it('goes back to the default on a double click', () => {
    const { props, changes } = handle(500);
    props.onDoubleClick?.({});
    expect(changes).toEqual([KEY_COLUMN_DEFAULT]);
  });
});
