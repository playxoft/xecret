import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as SelectPrimitive from '@radix-ui/react-select';

import { matchShortcut, ownsPlainKeys, parseChord } from './use-nav-shortcuts';
import type { ShortcutChord, ShortcutKeyEvent } from './use-nav-shortcuts';

/**
 * The guard that decides whether an unmodified letter is ours to act on.
 *
 * This is the half of the shortcut hook worth pinning down in a test: getting
 * it wrong does not fail loudly, it navigates the user off the page they were
 * working on, and only for the one keystroke that happened to collide. The
 * regression that prompted these cases was a role filter on the Members page —
 * tab to the `Select`, press `M` to reach "Member", and the letter went to the
 * router instead, because the trigger is a `<button>` and the tag was all this
 * looked at.
 *
 * The first block below asserts the guard's own behaviour against roles typed
 * in by hand; the second asserts the premise those roles rest on. Only the
 * second can catch the regression happening again, and the note on it says
 * why.
 */

describe('ownsPlainKeys', () => {
  it('stands down on a widget that only announces itself through its role', () => {
    // The Radix `Select` trigger, exactly as it renders while closed. Radix
    // typeaheads on the letter and never calls `preventDefault`, so there is
    // no second signal to fall back on if this one is missed.
    expect(ownsPlainKeys('BUTTON', 'combobox')).toBe(true);
    expect(ownsPlainKeys('DIV', 'listbox')).toBe(true);
    expect(ownsPlainKeys('DIV', 'menu')).toBe(true);
  });

  it('stands down on the item inside a widget, not just its container', () => {
    // Composites move focus onto their children, so the child is what
    // `event.target` reports once the user is navigating within one.
    expect(ownsPlainKeys('DIV', 'option')).toBe(true);
    expect(ownsPlainKeys('DIV', 'menuitem')).toBe(true);
    expect(ownsPlainKeys('BUTTON', 'tab')).toBe(true);
    expect(ownsPlainKeys('LI', 'treeitem')).toBe(true);
  });

  it('still stands down for the text controls that never regressed', () => {
    expect(ownsPlainKeys('INPUT', null)).toBe(true);
    expect(ownsPlainKeys('TEXTAREA', null)).toBe(true);
    expect(ownsPlainKeys('SELECT', null)).toBe(true);
    // A `<div role="textbox">` is a text field to everyone but the tag check.
    expect(ownsPlainKeys('DIV', 'textbox')).toBe(true);
  });

  it('reads role as the token list it is', () => {
    // `role="combobox listbox"` is a fallback chain, not a typo: a user agent
    // takes the first token it recognises. Either one landing on a widget is
    // reason enough to leave the keystroke alone.
    expect(ownsPlainKeys('DIV', 'combobox listbox')).toBe(true);
    expect(ownsPlainKeys('DIV', 'doc-subtitle  menuitem')).toBe(true);
    expect(ownsPlainKeys('DIV', 'ComboBox')).toBe(true);
  });

  it('leaves the shortcut alone for anything that does not read letters', () => {
    // The point of the guard is to be narrow. A page of ordinary content and
    // ordinary buttons is where the key caps in the sidebar have to work, so
    // over-suppressing here would quietly delete the feature.
    expect(ownsPlainKeys('BUTTON', null)).toBe(false);
    expect(ownsPlainKeys('BODY', null)).toBe(false);
    expect(ownsPlainKeys('A', null)).toBe(false);
    expect(ownsPlainKeys('DIV', 'button')).toBe(false);
    expect(ownsPlainKeys('DIV', 'checkbox')).toBe(false);
    expect(ownsPlainKeys('DIV', 'presentation')).toBe(false);
    expect(ownsPlainKeys('TD', 'none')).toBe(false);
  });
});

/**
 * The premise the block above rests on, asserted against Radix itself.
 *
 * Every case above hands `ownsPlainKeys` a role string typed by hand, so they
 * all agree with `SELF_MANAGED_ROLES` for the uninteresting reason that both
 * were written from the same belief. If Radix stopped rendering the closed
 * trigger as `role="combobox"` — a major bump, or a `SelectTrigger` given
 * `asChild` over an element that does not carry the role — every one of them
 * would still pass while the Members page regressed exactly as before. The
 * belief is the fragile part, so it is the part worth pinning.
 *
 * There is no DOM in this suite (`vitest.config.mts` sets `environment:
 * 'node'`, and neither jsdom nor happy-dom is installed) and this does not add
 * one: a role is an attribute, and `react-dom/server` puts attributes into a
 * string without a browser anywhere. What the guard is fed below is therefore
 * the role Radix actually emits, not the role we assume it emits.
 *
 * The one thing this still cannot see is our own wrapper: `SelectTrigger` in
 * `components/ui/select.tsx` is a `.tsx` module and `tsconfig.json` sets `jsx:
 * "preserve"`, which Vite cannot parse, so the component that ships is out of
 * reach here without changing the build. It forwards to the primitive rendered
 * below and adds no `asChild`; if that ever changes, this suite will not
 * notice.
 */
describe('the Radix contract ownsPlainKeys depends on', () => {
  /** The closed trigger, reduced to the two things the guard looks at. */
  function renderClosedSelectTrigger(): { tagName: string; role: string | null } {
    const html = renderToStaticMarkup(
      createElement(
        SelectPrimitive.Root,
        null,
        createElement(SelectPrimitive.Trigger, null, 'Member'),
      ),
    );

    // Radix renders a hidden native `<select>` as a sibling for form
    // submission, so match the first element only — the trigger is what takes
    // focus and what `event.target` will be.
    const element = /^<([a-z]+)([^>]*)>/i.exec(html);
    if (element === null) throw new Error(`Radix rendered no element: ${html}`);

    const role = /\brole="([^"]*)"/.exec(element[2] as string);

    return {
      tagName: (element[1] as string).toUpperCase(),
      role: role === null ? null : (role[1] as string),
    };
  }

  it('renders the closed trigger as a button that announces itself as a combobox', () => {
    const { tagName, role } = renderClosedSelectTrigger();

    // Both halves are the regression. `BUTTON` is why looking at the tag alone
    // let the keystroke through, and `combobox` is the only thing on the
    // element that says it typeaheads — Radix consumes the letter without
    // calling `preventDefault`, so there is no second signal to fall back on.
    expect(tagName).toBe('BUTTON');
    expect(role).toBe('combobox');
  });

  it('stands down for the role that trigger actually carries', () => {
    const { tagName, role } = renderClosedSelectTrigger();

    // The end of the chain: whatever Radix emitted above is what the guard is
    // asked about here, so a Radix upgrade that renames the role fails this
    // even if `SELF_MANAGED_ROLES` is never touched.
    expect(ownsPlainKeys(tagName, role)).toBe(true);
  });
});

/**
 * Which modifiers a chord asks for, and — the part that matters — which it
 * refuses.
 *
 * Two chords on the same key are only distinguishable because a chord is exact
 * about the modifiers it does *not* want: a parser that treated `mod` or
 * `shift` as "don't care" would make one keystroke fire both. Nothing about
 * that fails loudly; it just occasionally moves somebody off the page they
 * were working on. The environment switcher's bare digits rest on it: `⇧1`
 * must not open the first environment.
 */
describe('parsing a shortcut chord', () => {
  it('reads a bare key as wanting no modifiers at all', () => {
    expect(parseChord('KeyG')).toEqual({ code: 'KeyG', shift: false, mod: false });
  });

  it('reads each single-modifier prefix', () => {
    expect(parseChord('shift:KeyR')).toEqual({ code: 'KeyR', shift: true, mod: false });
    expect(parseChord('mod:KeyK')).toEqual({ code: 'KeyK', shift: false, mod: true });
  });

  it('reads both modifiers', () => {
    expect(parseChord('mod+shift:Digit2')).toEqual({
      code: 'Digit2',
      shift: true,
      mod: true,
    });
  });

  it('gives the chords on one digit different modifier requirements', () => {
    const bare = parseChord('Digit2');
    const shifted = parseChord('shift:Digit2');
    const both = parseChord('mod+shift:Digit2');

    expect(bare.code).toBe(shifted.code);
    expect(bare.shift).toBe(false);
    expect(shifted.shift).toBe(true);
    expect(shifted.mod).toBe(false);
    expect(both.mod).toBe(true);
  });

  it('reads a key that is not a letter or a digit by its code, as the backtick', () => {
    expect(parseChord('Backquote')).toEqual({ code: 'Backquote', shift: false, mod: false });
  });
});

/**
 * Which chord a keystroke fires: the rule every global shortcut is held to,
 * the environment switcher's bare digits and backtick among them.
 */
describe('a keystroke against the bound chords', () => {
  const CHORDS: ShortcutChord[] = ['Digit1', 'Digit2', 'Backquote', 'shift:KeyN', 'mod:KeyK'];

  function press(over: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent {
    return {
      code: 'Digit1',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      defaultPrevented: false,
      ...over,
    };
  }

  const calm = { overlayOpen: () => false, focusOwnsPlainKeys: () => false };

  it('fires a bare digit and the backtick on their own', () => {
    expect(matchShortcut(CHORDS, press(), calm)).toBe('Digit1');
    expect(matchShortcut(CHORDS, press({ code: 'Digit2' }), calm)).toBe('Digit2');
    expect(matchShortcut(CHORDS, press({ code: 'Backquote' }), calm)).toBe('Backquote');
  });

  it('fires nothing for a key nobody bound', () => {
    expect(matchShortcut(CHORDS, press({ code: 'Digit7' }), calm)).toBeNull();
    expect(matchShortcut(CHORDS, press({ code: 'Numpad1' }), calm)).toBeNull();
  });

  it('fires the backtick by what the key types, wherever the browser says it is', () => {
    // A Mac with an ISO keyboard, in Safari or Firefox: the key left of 1
    // reported as IntlBackslash, typing ` or, on the Indian layouts, ₹.
    for (const key of ['`', '₹']) {
      expect(matchShortcut(CHORDS, press({ code: 'IntlBackslash', key }), calm), key).toBe(
        'Backquote',
      );
      expect(matchShortcut(CHORDS, press({ code: 'Backquote', key }), calm), key).toBe('Backquote');
    }
    // A key a remapping tool reports with no place at all.
    expect(matchShortcut(CHORDS, press({ code: '', key: '₹' }), calm)).toBe('Backquote');
    // And not for anything else that key position might type.
    expect(matchShortcut(CHORDS, press({ code: 'IntlBackslash', key: '§' }), calm)).toBeNull();
    // Only the backtick is matched by what it types: a digit is its place.
    expect(matchShortcut(CHORDS, press({ code: 'Numpad1', key: '1' }), calm)).toBeNull();
  });

  it('fires a shifted backtick, typing ~, where Shift+backtick is bound', () => {
    const both: ShortcutChord[] = [...CHORDS, 'shift:Backquote'];
    expect(matchShortcut(both, press({ code: 'Backquote', shiftKey: true }), calm)).toBe(
      'shift:Backquote',
    );
    expect(
      matchShortcut(both, press({ code: 'IntlBackslash', key: '~', shiftKey: true }), calm),
    ).toBe('shift:Backquote');
    // The bare chord still wants Shift up, and the shifted one down.
    expect(
      matchShortcut(CHORDS, press({ code: 'Backquote', key: '~', shiftKey: true }), calm),
    ).toBeNull();
    expect(
      matchShortcut(['shift:Backquote'], press({ code: 'Backquote', key: '₹' }), calm),
    ).toBeNull();
  });

  it('takes no other key for the backtick for typing the same character', () => {
    const both: ShortcutChord[] = [...CHORDS, 'shift:Backquote'];
    // A UK keyboard's Shift+#, which types ~.
    expect(
      matchShortcut(both, press({ code: 'Backslash', key: '~', shiftKey: true }), calm),
    ).toBeNull();
    // A German keyboard's AltGr++, typing ~, as Linux reports it: no altKey.
    const altGraph = (key: string) => key === 'AltGraph';
    expect(
      matchShortcut(
        both,
        press({ code: 'BracketRight', key: '~', getModifierState: altGraph }),
        calm,
      ),
    ).toBeNull();
  });

  it('fires nothing with AltGr held, which types a character rather than pressing a key', () => {
    const altGraph = (key: string) => key === 'AltGraph';
    // AltGr+7 is { on a German keyboard.
    expect(
      matchShortcut(CHORDS, press({ code: 'Digit7', key: '{', getModifierState: altGraph }), calm),
    ).toBeNull();
    expect(
      matchShortcut(CHORDS, press({ code: 'Digit1', getModifierState: altGraph }), calm),
    ).toBeNull();
    // And a modifier state without AltGr changes nothing.
    expect(
      matchShortcut(CHORDS, press({ code: 'Digit1', getModifierState: () => false }), calm),
    ).toBe('Digit1');
  });

  it('fires no bare chord with a modifier held: Shift, Ctrl, Cmd or Alt', () => {
    for (const held of [
      { shiftKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true, ctrlKey: true },
    ]) {
      expect(matchShortcut(CHORDS, press(held), calm), JSON.stringify(held)).toBeNull();
      expect(
        matchShortcut(CHORDS, press({ code: 'Backquote', ...held }), calm),
        JSON.stringify(held),
      ).toBeNull();
    }
  });

  it('fires once for a key held down, not for its repeats', () => {
    expect(matchShortcut(CHORDS, press({ repeat: true }), calm)).toBeNull();
  });

  it('fires nothing for a key something else has handled', () => {
    expect(matchShortcut(CHORDS, press({ defaultPrevented: true }), calm)).toBeNull();
  });

  it('stands down under an open dialog or menu', () => {
    const overlay = { overlayOpen: () => true, focusOwnsPlainKeys: () => false };
    expect(matchShortcut(CHORDS, press(), overlay)).toBeNull();
    expect(matchShortcut(CHORDS, press({ code: 'Backquote' }), overlay)).toBeNull();
    expect(matchShortcut(CHORDS, press({ code: 'KeyK', ctrlKey: true }), overlay)).toBeNull();
  });

  it('stands down for a bare or shifted key while typing, but not for a mod chord', () => {
    const typing = { overlayOpen: () => false, focusOwnsPlainKeys: () => true };
    expect(matchShortcut(CHORDS, press(), typing)).toBeNull();
    expect(matchShortcut(CHORDS, press({ code: 'Backquote' }), typing)).toBeNull();
    expect(matchShortcut(CHORDS, press({ code: 'KeyN', shiftKey: true }), typing)).toBeNull();
    expect(matchShortcut(CHORDS, press({ code: 'KeyK', ctrlKey: true }), typing)).toBe('mod:KeyK');
  });

  it('asks about the page only once a chord matches', () => {
    let asked = 0;
    const counting = {
      overlayOpen: () => {
        asked += 1;
        return false;
      },
      focusOwnsPlainKeys: () => {
        asked += 1;
        return false;
      },
    };
    matchShortcut(CHORDS, press({ code: 'KeyZ' }), counting);
    expect(asked).toBe(0);
    matchShortcut(CHORDS, press(), counting);
    expect(asked).toBe(2);
  });
});
