import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CSRF_COOKIE_NAME } from '@/lib/session-hint';
import { SIGN_IN_SHORTCUT_KEYS, SIGN_IN_SHORTCUTS } from '@/lib/site';
import { SIGN_IN_CHORDS, SignInShortcut } from './sign-in-shortcut';
import { shortcutListener } from './use-nav-shortcuts';
import type { ShortcutChord, ShortcutListenerEvent } from './use-nav-shortcuts';

/**
 * The landing page's sign-in keys: `S`, the one the header prints, and `O`,
 * which does exactly the same and is never printed.
 *
 * This suite has no DOM (`vitest.config.mts`), so nothing here dispatches a
 * real keystroke. What it drives instead is the real thing at both ends: the
 * bindings `SignInShortcut` hands to `useGlobalShortcuts`, captured as it
 * renders, and `shortcutListener`, the very listener that hook subscribes,
 * with every guard it runs under. Only the subscription itself is left out.
 */

const { push, bound } = vi.hoisted(() => ({
  push: vi.fn<(href: string) => void>(),
  bound: { current: {} as Partial<Record<ShortcutChord, () => void>> },
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

vi.mock('./use-nav-shortcuts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-nav-shortcuts')>()),
  useGlobalShortcuts: (bindings: Partial<Record<ShortcutChord, () => void>>) => {
    bound.current = bindings;
  },
}));

/**
 * The two things the guards read from the page, stood up by hand: an element
 * with a tag and a role, and a document with cookies and maybe an open dialog.
 */
class FakeElement {
  constructor(
    readonly tagName: string,
    private readonly role: string | null = null,
    readonly isContentEditable = false,
  ) {}

  getAttribute(name: string): string | null {
    return name === 'role' ? this.role : null;
  }
}

function page({ cookie = '', overlay = false }: { cookie?: string; overlay?: boolean } = {}) {
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    cookie,
    querySelector: () => (overlay ? new FakeElement('DIV', 'dialog') : null),
  });
}

/** Renders the listener, then presses `code` on it, as a keydown would. */
function press(
  code: string,
  event: Partial<Omit<ShortcutListenerEvent, 'target'>> & { target?: unknown } = {},
) {
  renderToStaticMarkup(createElement(SignInShortcut));
  const listener = shortcutListener(
    Object.keys(bound.current) as ShortcutChord[],
    (chord) => bound.current[chord],
  );

  const preventDefault = vi.fn();
  listener({
    code,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    preventDefault,
    ...event,
    target: (event.target ?? new FakeElement('BODY')) as EventTarget,
  });
  return { preventDefault };
}

const BOTH_KEYS = ['KeyS', 'KeyO'] as const;

beforeEach(() => {
  push.mockClear();
  bound.current = {};
  page();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the keys that open sign-in', () => {
  it('are S, the printed one, and O beside it', () => {
    expect(SIGN_IN_SHORTCUTS).toEqual([['S'], ['O']]);
    expect(SIGN_IN_CHORDS).toEqual(['KeyS', 'KeyO']);
  });

  it('print S alone: O is bound but never drawn', () => {
    expect(SIGN_IN_SHORTCUT_KEYS).toEqual(['S']);
    expect(SIGN_IN_SHORTCUTS[0]).toBe(SIGN_IN_SHORTCUT_KEYS);
  });

  it('are both bound by the one listener, to the one action, and nothing else is', () => {
    expect(renderToStaticMarkup(createElement(SignInShortcut))).toBe('');
    expect(Object.keys(bound.current).sort()).toEqual(['KeyO', 'KeyS']);
    expect(bound.current.KeyO).toBe(bound.current.KeyS);
  });
});

describe('pressing S or O', () => {
  it.each(BOTH_KEYS)('%s sends a visitor to sign in', (code) => {
    const { preventDefault } = press(code);
    expect(push).toHaveBeenCalledExactlyOnceWith('/sign-in');
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it.each(BOTH_KEYS)('%s sends a visitor who looks signed in to the dashboard', (code) => {
    page({ cookie: `theme=dark; ${CSRF_COOKIE_NAME}=abc123` });
    press(code);
    expect(push).toHaveBeenCalledExactlyOnceWith('/app');
  });

  it('decides where to go at the keypress, for either key', () => {
    press('KeyO');
    page({ cookie: `${CSRF_COOKIE_NAME}=abc123` });
    press('KeyO');
    press('KeyS');
    expect(push.mock.calls).toEqual([['/sign-in'], ['/app'], ['/app']]);
  });

  it('does nothing for any other letter', () => {
    for (const code of ['KeyP', 'KeyD', 'KeyI', 'Digit0']) press(code);
    expect(push).not.toHaveBeenCalled();
  });
});

describe('S and O stand down', () => {
  it.each(BOTH_KEYS)('%s, held with Ctrl, Cmd, Alt or Shift', (code) => {
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey'] as const) {
      const { preventDefault } = press(code, { [modifier]: true });
      expect(preventDefault).not.toHaveBeenCalled();
    }
    expect(push).not.toHaveBeenCalled();
  });

  it.each(BOTH_KEYS)('%s, while somebody is typing', (code) => {
    const fields = [
      new FakeElement('INPUT'),
      new FakeElement('TEXTAREA'),
      new FakeElement('SELECT'),
      new FakeElement('DIV', null, true),
      new FakeElement('DIV', 'textbox'),
      new FakeElement('BUTTON', 'combobox'),
    ];
    for (const target of fields) {
      const { preventDefault } = press(code, { target });
      expect(preventDefault).not.toHaveBeenCalled();
    }
    expect(push).not.toHaveBeenCalled();
  });

  it.each(BOTH_KEYS)('%s, under an open dialog', (code) => {
    page({ overlay: true });
    press(code);
    expect(push).not.toHaveBeenCalled();
  });

  it.each(BOTH_KEYS)('%s, held down, or already handled', (code) => {
    press(code, { repeat: true });
    press(code, { defaultPrevented: true });
    expect(push).not.toHaveBeenCalled();
  });

  it.each(BOTH_KEYS)('%s, but only there: on a plain button it still works', (code) => {
    press(code, { target: new FakeElement('BUTTON') });
    press(code, { target: new FakeElement('A') });
    expect(push).toHaveBeenCalledTimes(2);
  });
});
