import { getMarkRange, Mark, mergeAttributes } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/**
 * Hidden text: a backup code, a password, a recovery phrase — written in a page
 * like any other words, and shown blurred until somebody means to see it.
 *
 * The mark changes how the words are *shown*, not how they are stored: the
 * whole page is already encrypted, and this is the second line against the
 * person standing behind you, or the screen you are sharing on a call. Hidden
 * words show on a held hover, while the caret is inside them (which is also
 * how a touch screen reveals them: a tap puts the caret there), or all of them
 * with the page's reveal toggle.
 *
 * ── Erring towards hidden ──
 * The mark is inclusive: typing at the end of hidden words goes on hiding, and
 * pressing Hide with nothing selected hides everything typed after it, until it
 * is pressed again. Typing over a selection that is all hidden — a template's
 * placeholder, say — keeps the new words hidden too. A password typed where a
 * person expected it to be hidden, and shown, is the failure that matters; a
 * word hidden that did not need to be is one click to undo.
 */

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    secret: {
      /** Hides the selected words, or shows them again; with no selection, what is typed next. */
      toggleSecret: () => ReturnType;
    };
  }
}

const REVEAL_KEY = new PluginKey('secretReveal');

export const SecretMark = Mark.create({
  name: 'secret',
  inclusive: true,
  excludes: 'code',

  parseHTML() {
    return [{ tag: 'span[data-secret]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-secret': '',
        class: 'note-secret',
        title: 'Hidden text',
      }),
      0,
    ];
  },

  addCommands() {
    return {
      toggleSecret:
        () =>
        ({ commands }) =>
          commands.toggleMark(this.name),
    };
  },

  addKeyboardShortcuts() {
    return {
      // L for lock; Shift+H is Highlight's.
      'Mod-Shift-l': () => this.editor.commands.toggleSecret(),
    };
  },

  addProseMirrorPlugins() {
    const type = this.type;
    return [
      new Plugin({
        key: REVEAL_KEY,
        props: {
          // Typing over a selection that is hidden throughout keeps it hidden.
          handleTextInput(view, from, to, text) {
            if (from === to || !view.state.doc.rangeHasMark(from, to, type)) return false;
            let allHidden = true;
            view.state.doc.nodesBetween(from, to, (node) => {
              if (node.isText && !type.isInSet(node.marks)) allHidden = false;
            });
            if (!allHidden) return false;
            const tr = view.state.tr.insertText(text, from, to);
            tr.addMark(from, from + text.length, type.create());
            view.dispatch(tr);
            return true;
          },
          // The hidden words the caret is in are shown while it is there.
          decorations(state) {
            const { $from, empty } = state.selection;
            if (!empty) return null;
            const range = getMarkRange($from, type);
            if (!range) return null;
            return DecorationSet.create(state.doc, [
              Decoration.inline(range.from, range.to, { class: 'note-secret-revealed' }),
            ]);
          },
        },
      }),
    ];
  },
});
