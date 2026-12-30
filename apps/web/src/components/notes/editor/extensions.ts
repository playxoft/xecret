import { Extension } from '@tiptap/core';
import Highlight from '@tiptap/extension-highlight';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Color, TextStyle } from '@tiptap/extension-text-style';
import { Placeholder } from '@tiptap/extensions';
import StarterKit from '@tiptap/starter-kit';

import { Attachment, SecureImage } from './file-nodes';
import { SecretMark } from './secret-mark';

/** Dispatched on the editor's element to open the toolbar's link field. */
export const OPEN_LINK_EVENT = 'note-open-link';

/**
 * Shortcuts that open something rather than change the text: Ctrl/⌘+K asks the
 * toolbar for its link field, as in every editor people already use.
 */
const NoteShortcuts = Extension.create({
  name: 'noteShortcuts',
  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        if (!this.editor.isEditable) return false;
        this.editor.view.dom.dispatchEvent(new CustomEvent(OPEN_LINK_EVENT));
        return true;
      },
    };
  },
});

/**
 * The editor's schema and behaviour: the same for every page, built once per
 * editor. Its own module, without the editor's stylesheet, so the templates'
 * test can load every template through exactly this schema.
 */
export function buildExtensions() {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: 'https',
        protocols: ['http', 'https', 'mailto'],
        HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
        // http, https and mailto, and nothing else: no `javascript:`, no
        // `data:`, and no scheme a pasted page might smuggle in.
        isAllowedUri: (url, context) =>
          Boolean(context.defaultValidate(url)) && /^(https?:\/\/|mailto:)/i.test(url),
      },
    }),
    Placeholder.configure({
      placeholder: ({ node }) =>
        node.type.name === 'heading' ? 'Heading' : 'Write something, or type / for options',
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    TextStyle,
    Color,
    Highlight.configure({ multicolor: false }),
    SecretMark,
    NoteShortcuts,
    SecureImage,
    Attachment,
  ];
}
