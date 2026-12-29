import { Mark, mergeAttributes } from '@tiptap/core';

/**
 * Hidden text: a backup code, a password, a recovery phrase — written in a page
 * like any other words, and shown blurred until somebody means to see it.
 *
 * The mark changes how the words are *shown*, not how they are stored: the
 * whole page is already encrypted, and this is the second line against the
 * person standing behind you, or the screen you are sharing on a call. The
 * editor reveals a hidden word on hover (after a moment, so a cursor passing
 * over it does not), or all of them with the page's reveal toggle, and offers
 * to copy one — clearing the clipboard again half a minute later.
 */

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    secret: {
      /** Hides the selected words, or shows them again. */
      toggleSecret: () => ReturnType;
    };
  }
}

export const SecretMark = Mark.create({
  name: 'secret',
  // Typing at the edge of hidden words should not quietly hide the next ones.
  inclusive: false,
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
      'Mod-Shift-h': () => this.editor.commands.toggleSecret(),
    };
  },
});
