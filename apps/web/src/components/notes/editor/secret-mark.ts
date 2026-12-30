import { getMarkRange, Mark, mergeAttributes } from '@tiptap/core';
import type { Mark as ProseMirrorMark, Node as ProseMirrorNode } from '@tiptap/pm/model';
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
 * is pressed again. Typing or pasting over a selection that is all hidden — a
 * template's placeholder, say — keeps the new words hidden too, and so does
 * typing where hidden words were just deleted. A password typed where a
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
    const allHidden = (doc: ProseMirrorNode, from: number, to: number): boolean => {
      if (from === to || !doc.rangeHasMark(from, to, type)) return false;
      let hidden = true;
      doc.nodesBetween(from, to, (node) => {
        if (node.isText && !type.isInSet(node.marks)) hidden = false;
      });
      return hidden;
    };
    return [
      new Plugin({
        key: REVEAL_KEY,
        // Deleting the last of some hidden words leaves the caret beside them:
        // what is typed next stays hidden, rather than taking the marks of the
        // visible label before it — clearing a template's placeholder and
        // typing the password is how most people fill it in.
        appendTransaction(transactions, before, after) {
          if (!transactions.some((tr) => tr.docChanged) || after.storedMarks) return null;
          const now = after.selection;
          if (!now.empty || type.isInSet(now.$from.marks())) return null;
          const was = before.selection;
          let kept: readonly ProseMirrorMark[] | null = null;
          if (!was.empty) {
            if (now.from === was.from && allHidden(before.doc, was.from, was.to)) {
              kept = before.doc.nodeAt(was.from)?.marks ?? null;
            }
          } else if (now.from === was.from - 1 || now.from === was.from) {
            const gone = now.from < was.from ? was.$from.nodeBefore : was.$from.nodeAfter;
            if (gone?.isText && type.isInSet(gone.marks)) kept = gone.marks;
          }
          return kept ? after.tr.setStoredMarks(kept) : null;
        },
        props: {
          // Typing over a selection that is hidden throughout keeps it hidden.
          handleTextInput(view, from, to, text) {
            if (!allHidden(view.state.doc, from, to)) return false;
            const tr = view.state.tr.insertText(text, from, to);
            tr.addMark(from, from + text.length, type.create());
            view.dispatch(tr);
            return true;
          },
          // So does pasting over it: the clipboard's text, hidden. Pasted as
          // one line — a password, a code — whatever line breaks it carried.
          handlePaste(view, event) {
            const { from, to } = view.state.selection;
            if (!allHidden(view.state.doc, from, to)) return false;
            const text = (event.clipboardData?.getData('text/plain') ?? '').replace(
              /\s*\r?\n\s*/g,
              ' ',
            );
            if (text === '') return false;
            const tr = view.state.tr.insertText(text, from, to);
            tr.addMark(from, from + text.length, type.create());
            view.dispatch(tr.scrollIntoView());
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
