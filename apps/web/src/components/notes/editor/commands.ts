import type { Editor } from '@tiptap/core';

/**
 * Every block a page can hold, as the slash menu and the toolbar's "Insert"
 * offer them. One list, so the two menus can never disagree about what exists
 * or what it is called.
 */

export interface BlockCommand {
  id: string;
  label: string;
  /** Extra words the slash menu matches, so `/todo` finds the checklist. */
  keywords: string;
  hint: string;
  run: (editor: Editor) => void;
}

export interface BlockCommandContext {
  insertImage: () => void;
  insertAttachment: () => void;
}

export function blockCommands(context: BlockCommandContext): BlockCommand[] {
  return [
    {
      id: 'text',
      label: 'Text',
      keywords: 'paragraph plain',
      hint: 'Plain writing',
      run: (editor) => editor.chain().focus().setParagraph().run(),
    },
    {
      id: 'h1',
      label: 'Heading 1',
      keywords: 'title big h1',
      hint: 'A big section title',
      run: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
    },
    {
      id: 'h2',
      label: 'Heading 2',
      keywords: 'subtitle h2',
      hint: 'A medium heading',
      run: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      id: 'h3',
      label: 'Heading 3',
      keywords: 'small h3',
      hint: 'A small heading',
      run: (editor) => editor.chain().focus().toggleHeading({ level: 3 }).run(),
    },
    {
      id: 'secret',
      label: 'Hidden text',
      keywords: 'secret password code mask blur private',
      hint: 'Blurred until you mean to see it',
      run: (editor) => {
        const { empty } = editor.state.selection;
        if (empty) {
          editor
            .chain()
            .focus()
            .insertContent({ type: 'text', text: 'hidden', marks: [{ type: 'secret' }] })
            .run();
        } else {
          editor.chain().focus().toggleSecret().run();
        }
      },
    },
    {
      id: 'todo',
      label: 'Checklist',
      keywords: 'todo task check box',
      hint: 'Things to tick off',
      run: (editor) => editor.chain().focus().toggleTaskList().run(),
    },
    {
      id: 'bullets',
      label: 'Bulleted list',
      keywords: 'unordered ul list',
      hint: 'A simple list',
      run: (editor) => editor.chain().focus().toggleBulletList().run(),
    },
    {
      id: 'numbers',
      label: 'Numbered list',
      keywords: 'ordered ol list 1.',
      hint: 'A list with numbers',
      run: (editor) => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      id: 'quote',
      label: 'Quote',
      keywords: 'blockquote',
      hint: 'Set a passage apart',
      run: (editor) => editor.chain().focus().toggleBlockquote().run(),
    },
    {
      id: 'code',
      label: 'Code block',
      keywords: 'monospace pre snippet',
      hint: 'Text exactly as typed',
      run: (editor) => editor.chain().focus().toggleCodeBlock().run(),
    },
    {
      id: 'table',
      label: 'Table',
      keywords: 'grid rows columns',
      hint: 'Rows and columns',
      run: (editor) =>
        editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
    },
    {
      id: 'divider',
      label: 'Divider',
      keywords: 'line separator hr rule',
      hint: 'A line across the page',
      run: (editor) => editor.chain().focus().setHorizontalRule().run(),
    },
    {
      id: 'image',
      label: 'Picture',
      keywords: 'image photo screenshot scan',
      hint: 'Encrypted before it leaves your device',
      run: () => context.insertImage(),
    },
    {
      id: 'file',
      label: 'File or PDF',
      keywords: 'attachment pdf document upload',
      hint: 'Encrypted before it leaves your device',
      run: () => context.insertAttachment(),
    },
  ];
}

/** The commands whose label or keywords contain every word of `query`. */
export function filterCommands(commands: BlockCommand[], query: string): BlockCommand[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return commands;
  return commands.filter((command) => {
    const haystack = `${command.label} ${command.keywords}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}
