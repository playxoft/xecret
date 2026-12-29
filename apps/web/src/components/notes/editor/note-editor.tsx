'use client';

import type { Editor } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/cn';
import type { NoteDoc } from '../types';
import { blockCommands, filterCommands } from './commands';
import type { BlockCommand } from './commands';
import { buildExtensions } from './extensions';
import { FileLoaderContext } from './file-nodes';
import type { FileLoader } from './file-nodes';
import { scheduleClipboardClear } from './clipboard';
import './note-editor.css';

/**
 * The page editor: Notion's way of writing, for people who have never heard of
 * Notion.
 *
 * Three ways to format, all always available, because the people this is for
 * are not all the same person:
 *  - **a toolbar that is always visible**, for anybody who does not know a
 *    shortcut exists — the most important of the three, and the one Notion
 *    leaves out;
 *  - **a menu over selected text**, for the reach-for-the-mouse moment;
 *  - **Notion's own shortcuts**: `/` for any block, `# `, `- `, `[] `, `> `,
 *    and Ctrl/⌘ + B, I, U, and Ctrl/⌘ + Shift + H to hide text.
 *
 * Pasting from a web page or a word processor keeps the formatting the editor
 * understands and drops everything else — scripts, styles, and above all
 * remote images, which in a notebook of secrets would be a tracking pixel that
 * reports when the page was opened.
 */

/** What a page gives the editor to store and fetch its files with. */
export interface NoteEditorFiles {
  /** Encrypts and uploads a picture or a file; answers the block's attributes. */
  upload: (file: File, kind: 'image' | 'attachment') => Promise<Record<string, unknown>>;
  /** Fetches and decrypts a file. */
  load: FileLoader;
}

export interface NoteEditorProps {
  doc: NoteDoc;
  editable: boolean;
  /** Shows every hidden word, for as long as it is on. */
  revealSecrets: boolean;
  files: NoteEditorFiles | null;
  onChange: (doc: NoteDoc) => void;
  onError: (message: string) => void;
  /** Called with the editor once it exists — for the page's own controls. */
  onReady?: (editor: Editor) => void;
}

interface SlashState {
  from: number;
  query: string;
  top: number;
  left: number;
}

const PROSE_ATTRIBUTES = { class: 'note-prose', 'aria-label': 'Page content', spellcheck: 'true' };

const FILE_NODES = new Set(['secureImage', 'attachment']);

/**
 * A pasted slice without the pictures and files it carries from another page.
 * A file belongs to the page it was uploaded to — its object is fetched through
 * that page, and kept or purged by that page's saves — so one pasted into
 * another page would show as broken, and break for good when the first page let
 * it go. Answers the slice, and whether anything was left out.
 */
function withoutForeignFiles(slice: Slice, known: ReadonlySet<string>): [Slice, boolean] {
  let dropped = false;
  const filter = (fragment: Fragment): Fragment => {
    const kept: ProseMirrorNode[] = [];
    fragment.forEach((node) => {
      if (FILE_NODES.has(node.type.name)) {
        const fileId = node.attrs['fileId'];
        if (typeof fileId !== 'string' || !known.has(fileId)) {
          dropped = true;
          return;
        }
      }
      kept.push(node.copy(filter(node.content)));
    });
    return Fragment.fromArray(kept);
  };
  const content = filter(slice.content);
  return dropped ? [new Slice(content, slice.openStart, slice.openEnd), true] : [slice, false];
}

/** Every file id a document shows. */
function fileIdsOf(doc: ProseMirrorNode): string[] {
  const ids: string[] = [];
  doc.descendants((node) => {
    if (FILE_NODES.has(node.type.name) && typeof node.attrs['fileId'] === 'string') {
      ids.push(node.attrs['fileId']);
    }
  });
  return ids;
}

/** Uploads files, encrypted, and puts a block for each where they were dropped or pasted. */
async function insertFiles(
  editor: Editor,
  files: NoteEditorFiles | null,
  list: readonly File[],
  onError: (message: string) => void,
  position?: number,
): Promise<void> {
  if (!files) return;
  for (const file of list) {
    const kind =
      file.type.startsWith('image/') && file.type !== 'image/svg+xml' ? 'image' : 'attachment';
    try {
      const attrs = await files.upload(file, kind);
      const node = { type: kind === 'image' ? 'secureImage' : 'attachment', attrs };
      if (position === undefined) editor.chain().focus().insertContent(node).run();
      else editor.chain().focus().insertContentAt(position, node).run();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : 'That file could not be added.');
    }
  }
}

export function NoteEditor({
  doc,
  editable,
  revealSecrets,
  files,
  onChange,
  onError,
  onReady,
}: NoteEditorProps) {
  const inputId = useId();
  const imageInputId = `${inputId}-image`;
  const fileInputId = `${inputId}-file`;
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [extensions] = useState(buildExtensions);

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    content: doc,
    editable,
    editorProps: { attributes: PROSE_ATTRIBUTES },
  });

  useEffect(() => {
    if (editor) onReady?.(editor);
  }, [editor, onReady]);

  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  // Every file this editor has shown — what it opened with and what was added
  // since — so a picture cut and pasted back on this page is still its own, and
  // one pasted from another page is not.
  const seenFiles = useRef(new Set<string>());

  useEffect(() => {
    if (!editor) return;
    for (const id of fileIdsOf(editor.state.doc)) seenFiles.current.add(id);
    const changed = () => {
      for (const id of fileIdsOf(editor.state.doc)) seenFiles.current.add(id);
      onChange(editor.getJSON() as NoteDoc);
    };
    editor.on('update', changed);
    return () => {
      editor.off('update', changed);
    };
  }, [editor, onChange]);

  // The slash menu: open while the text before the caret, in this block, is a
  // `/` at the start or after a space, followed by what is being typed.
  useEffect(() => {
    if (!editor) return;
    let lastQuery: string | null = null;
    const update = () => {
      const { $from, empty } = editor.state.selection;
      const before =
        empty && editor.isEditable && $from.parent.type.name !== 'codeBlock'
          ? $from.parent.textBetween(0, $from.parentOffset, undefined, '￼')
          : '';
      const match = /(?:^|\s)\/([a-zA-Z0-9 ]{0,24})$/.exec(before);
      const query = match ? (match[1] ?? '') : null;
      if (query !== lastQuery) {
        lastQuery = query;
        setSlashIndex(0);
      }
      if (query === null) {
        setSlash(null);
        return;
      }
      const coords = editor.view.coordsAtPos($from.pos);
      setSlash({
        from: $from.pos - query.length - 1,
        query,
        top: coords.bottom + 6,
        left: coords.left,
      });
    };
    editor.on('update', update);
    editor.on('selectionUpdate', update);
    return () => {
      editor.off('update', update);
      editor.off('selectionUpdate', update);
    };
  }, [editor]);

  const commands = useMemo(
    () =>
      blockCommands({
        insertImage: () => document.getElementById(imageInputId)?.click(),
        insertAttachment: () => document.getElementById(fileInputId)?.click(),
      }),
    [imageInputId, fileInputId],
  );
  const slashItems = useMemo(
    () => (slash ? filterCommands(commands, slash.query) : []),
    [slash, commands],
  );
  const activeIndex = Math.min(slashIndex, Math.max(0, slashItems.length - 1));

  const choose = useCallback(
    (command: BlockCommand) => {
      if (!editor || !slash) return;
      editor
        .chain()
        .focus()
        .deleteRange({ from: slash.from, to: editor.state.selection.from })
        .run();
      setSlash(null);
      command.run(editor);
    },
    [editor, slash],
  );

  // What the editor does with a paste, a drop and the slash menu's keys, set
  // on it whenever what they read changes — so each always acts on the menu
  // and the files handler of this render.
  useEffect(() => {
    if (!editor) return;
    editor.setOptions({
      editorProps: {
        attributes: PROSE_ATTRIBUTES,
        transformPasted: (slice) => {
          const [cleaned, dropped] = withoutForeignFiles(slice, seenFiles.current);
          if (dropped) {
            onError(
              'Pictures and files can’t be copied from one page to another yet. Add them again on this page.',
            );
          }
          return cleaned;
        },
        handlePaste: (_view, event) => {
          const list = Array.from(event.clipboardData?.files ?? []);
          if (list.length === 0) return false;
          event.preventDefault();
          void insertFiles(editor, files, list, onError);
          return true;
        },
        handleDrop: (view, event) => {
          const list = Array.from(event.dataTransfer?.files ?? []);
          if (list.length === 0) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          void insertFiles(editor, files, list, onError, at?.pos);
          return true;
        },
        handleKeyDown: (_view, event) => {
          if (slash === null || slashItems.length === 0) return false;
          if (event.key === 'ArrowDown') {
            setSlashIndex((index) => (index + 1) % slashItems.length);
            return true;
          }
          if (event.key === 'ArrowUp') {
            setSlashIndex((index) => (index - 1 + slashItems.length) % slashItems.length);
            return true;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            const chosen = slashItems[activeIndex];
            if (!chosen) return false;
            choose(chosen);
            return true;
          }
          if (event.key === 'Escape') {
            setSlash(null);
            return true;
          }
          return false;
        },
      },
    });
  }, [editor, files, onError, slash, slashItems, activeIndex, choose]);

  if (!editor) return <div className="note-prose text-fg-subtle">Opening…</div>;

  return (
    <FileLoaderContext.Provider value={files?.load ?? null}>
      <div className={cn('note-editor', revealSecrets && 'note-reveal')}>
        {editable ? (
          <Toolbar
            editor={editor}
            onImage={() => document.getElementById(imageInputId)?.click()}
            onFile={() => document.getElementById(fileInputId)?.click()}
            filesEnabled={files !== null}
          />
        ) : null}

        <BubbleMenu
          editor={editor}
          shouldShow={({ editor: current, from, to }) =>
            from !== to && !current.isActive('secureImage') && !current.isActive('attachment')
          }
        >
          <SelectionMenu editor={editor} onError={onError} />
        </BubbleMenu>

        <EditorContent editor={editor} />

        {slash && slashItems.length > 0 ? (
          <div
            role="listbox"
            aria-label="Insert a block"
            aria-activedescendant={`${inputId}-slash-${activeIndex}`}
            className="border-line bg-surface fixed z-50 max-h-80 w-72 overflow-y-auto rounded-lg border p-1 shadow-lg"
            style={{ top: slash.top, left: slash.left }}
          >
            {slashItems.map((command, index) => (
              <button
                key={command.id}
                id={`${inputId}-slash-${index}`}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={cn(
                  'flex w-full flex-col items-start rounded-md px-2.5 py-1.5 text-left',
                  index === activeIndex ? 'bg-surface-hover' : 'hover:bg-surface-hover',
                )}
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(command);
                }}
              >
                <span className="text-fg text-sm font-medium">{command.label}</span>
                <span className="text-fg-subtle text-xs">{command.hint}</span>
              </button>
            ))}
          </div>
        ) : null}

        <input
          id={imageInputId}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/heic"
          multiple
          hidden
          onChange={(event) => {
            const list = Array.from(event.target.files ?? []);
            event.target.value = '';
            void insertFiles(editor, files, list, onError);
          }}
        />
        <input
          id={fileInputId}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const list = Array.from(event.target.files ?? []);
            event.target.value = '';
            void insertFiles(editor, files, list, onError);
          }}
        />
      </div>
    </FileLoaderContext.Provider>
  );
}

/* ── The toolbar ───────────────────────────────────────────────────────────── */

function ToolButton({
  label,
  active,
  disabled,
  onClick,
  children,
  shortcut,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
  shortcut?: string;
}) {
  return (
    <button
      type="button"
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        'inline-flex h-8 min-w-8 items-center justify-center rounded-md px-1.5 text-sm transition-colors',
        'disabled:pointer-events-none disabled:opacity-40',
        active
          ? 'bg-accent-tint text-accent-text'
          : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
      )}
    >
      {children}
    </button>
  );
}

const MOD =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

function Toolbar({
  editor,
  onImage,
  onFile,
  filesEnabled,
}: {
  editor: Editor;
  onImage: () => void;
  onFile: () => void;
  filesEnabled: boolean;
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      underline: current.isActive('underline'),
      strike: current.isActive('strike'),
      code: current.isActive('code'),
      secret: current.isActive('secret'),
      highlight: current.isActive('highlight'),
      h1: current.isActive('heading', { level: 1 }),
      h2: current.isActive('heading', { level: 2 }),
      h3: current.isActive('heading', { level: 3 }),
      bullets: current.isActive('bulletList'),
      numbers: current.isActive('orderedList'),
      todo: current.isActive('taskList'),
      quote: current.isActive('blockquote'),
      codeBlock: current.isActive('codeBlock'),
      link: current.isActive('link'),
      canUndo: current.can().undo(),
      canRedo: current.can().redo(),
    }),
  });
  const [linking, setLinking] = useState(false);

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className="border-line bg-canvas/95 sticky top-0 z-10 -mx-1 mb-4 flex flex-wrap items-center gap-0.5 border-b px-1 py-1.5 backdrop-blur"
    >
      <ToolButton
        label="Undo"
        shortcut={`${MOD}+Z`}
        disabled={!state.canUndo}
        onClick={() => editor.chain().focus().undo().run()}
      >
        ↶
      </ToolButton>
      <ToolButton
        label="Redo"
        shortcut={`${MOD}+Shift+Z`}
        disabled={!state.canRedo}
        onClick={() => editor.chain().focus().redo().run()}
      >
        ↷
      </ToolButton>
      <Divider />
      <ToolButton
        label="Heading 1"
        active={state.h1}
        onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
      >
        <span className="font-semibold">H1</span>
      </ToolButton>
      <ToolButton
        label="Heading 2"
        active={state.h2}
        onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
      >
        <span className="font-semibold">H2</span>
      </ToolButton>
      <ToolButton
        label="Heading 3"
        active={state.h3}
        onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
      >
        <span className="font-semibold">H3</span>
      </ToolButton>
      <Divider />
      <ToolButton
        label="Bold"
        shortcut={`${MOD}+B`}
        active={state.bold}
        onClick={() => editor.chain().focus().toggleBold().run()}
      >
        <span className="font-bold">B</span>
      </ToolButton>
      <ToolButton
        label="Italic"
        shortcut={`${MOD}+I`}
        active={state.italic}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      >
        <span className="font-serif italic">I</span>
      </ToolButton>
      <ToolButton
        label="Underline"
        shortcut={`${MOD}+U`}
        active={state.underline}
        onClick={() => editor.chain().focus().toggleUnderline().run()}
      >
        <span className="underline">U</span>
      </ToolButton>
      <ToolButton
        label="Strikethrough"
        shortcut={`${MOD}+Shift+S`}
        active={state.strike}
        onClick={() => editor.chain().focus().toggleStrike().run()}
      >
        <span className="line-through">S</span>
      </ToolButton>
      <ToolButton
        label="Highlight"
        active={state.highlight}
        onClick={() => editor.chain().focus().toggleHighlight().run()}
      >
        <span className="rounded-sm bg-yellow-200 px-0.5 text-black">A</span>
      </ToolButton>
      <ToolButton
        label="Inline code"
        shortcut={`${MOD}+E`}
        active={state.code}
        onClick={() => editor.chain().focus().toggleCode().run()}
      >
        <span className="font-mono text-xs">{'</>'}</span>
      </ToolButton>
      <ToolButton
        label="Hidden text"
        shortcut={`${MOD}+Shift+H`}
        active={state.secret}
        onClick={() => editor.chain().focus().toggleSecret().run()}
      >
        <span className="flex items-center gap-1 text-xs font-medium">🔒 Hide</span>
      </ToolButton>
      <ToolButton label="Link" active={state.link} onClick={() => setLinking((open) => !open)}>
        <span className="text-xs font-medium">Link</span>
      </ToolButton>
      <Divider />
      <ToolButton
        label="Bulleted list"
        active={state.bullets}
        onClick={() => editor.chain().focus().toggleBulletList().run()}
      >
        •≡
      </ToolButton>
      <ToolButton
        label="Numbered list"
        active={state.numbers}
        onClick={() => editor.chain().focus().toggleOrderedList().run()}
      >
        <span className="text-xs">1.</span>
      </ToolButton>
      <ToolButton
        label="Checklist"
        active={state.todo}
        onClick={() => editor.chain().focus().toggleTaskList().run()}
      >
        ☑
      </ToolButton>
      <ToolButton
        label="Quote"
        active={state.quote}
        onClick={() => editor.chain().focus().toggleBlockquote().run()}
      >
        ❝
      </ToolButton>
      <ToolButton
        label="Code block"
        active={state.codeBlock}
        onClick={() => editor.chain().focus().toggleCodeBlock().run()}
      >
        <span className="font-mono text-xs">{'{ }'}</span>
      </ToolButton>
      <ToolButton
        label="Table"
        onClick={() =>
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
      >
        ▦
      </ToolButton>
      <ToolButton label="Divider" onClick={() => editor.chain().focus().setHorizontalRule().run()}>
        ―
      </ToolButton>
      <Divider />
      <ToolButton label="Add a picture" disabled={!filesEnabled} onClick={onImage}>
        <span className="text-xs font-medium">🖼 Picture</span>
      </ToolButton>
      <ToolButton label="Attach a file or PDF" disabled={!filesEnabled} onClick={onFile}>
        <span className="text-xs font-medium">📎 File</span>
      </ToolButton>
      {linking ? <LinkField editor={editor} onDone={() => setLinking(false)} /> : null}
    </div>
  );
}

function Divider() {
  return <span aria-hidden className="bg-line mx-1 h-5 w-px" />;
}

function LinkField({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const current = editor.getAttributes('link')['href'];
  const [value, setValue] = useState(typeof current === 'string' ? current : '');
  return (
    <form
      className="flex w-full items-center gap-2 pt-1.5 sm:w-auto sm:pt-0 sm:pl-2"
      onSubmit={(event) => {
        event.preventDefault();
        const href = value.trim();
        if (href === '') editor.chain().focus().extendMarkRange('link').unsetLink().run();
        else {
          const withScheme = /^(https?:\/\/|mailto:)/i.test(href) ? href : `https://${href}`;
          editor.chain().focus().extendMarkRange('link').setLink({ href: withScheme }).run();
        }
        onDone();
      }}
    >
      <input
        autoFocus
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Paste a link"
        className="border-line-control bg-surface text-fg h-8 w-56 rounded-md border px-2 text-sm"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onDone();
        }}
      />
      <button
        type="submit"
        className="bg-accent text-accent-fg h-8 rounded-md px-3 text-sm font-medium"
      >
        Save
      </button>
    </form>
  );
}

/* ── Over selected text ────────────────────────────────────────────────────── */

function SelectionMenu({
  editor,
  onError,
}: {
  editor: Editor;
  onError: (message: string) => void;
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      underline: current.isActive('underline'),
      strike: current.isActive('strike'),
      secret: current.isActive('secret'),
      highlight: current.isActive('highlight'),
    }),
  });
  const [copied, setCopied] = useState(false);

  async function copySelection(): Promise<void> {
    const { from, to } = editor.state.selection;
    const text = editor.state.doc.textBetween(from, to, '\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
      scheduleClipboardClear(text);
    } catch {
      onError('Your browser did not allow copying. Select the text and copy it yourself.');
    }
  }

  return (
    <div className="border-line bg-surface flex items-center gap-0.5 rounded-lg border p-1 shadow-lg">
      <ToolButton
        label="Bold"
        active={state.bold}
        onClick={() => editor.chain().focus().toggleBold().run()}
      >
        <span className="font-bold">B</span>
      </ToolButton>
      <ToolButton
        label="Italic"
        active={state.italic}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      >
        <span className="font-serif italic">I</span>
      </ToolButton>
      <ToolButton
        label="Underline"
        active={state.underline}
        onClick={() => editor.chain().focus().toggleUnderline().run()}
      >
        <span className="underline">U</span>
      </ToolButton>
      <ToolButton
        label="Strikethrough"
        active={state.strike}
        onClick={() => editor.chain().focus().toggleStrike().run()}
      >
        <span className="line-through">S</span>
      </ToolButton>
      <ToolButton
        label="Highlight"
        active={state.highlight}
        onClick={() => editor.chain().focus().toggleHighlight().run()}
      >
        <span className="rounded-sm bg-yellow-200 px-0.5 text-black">A</span>
      </ToolButton>
      <ToolButton
        label={state.secret ? 'Show this text' : 'Hide this text'}
        active={state.secret}
        onClick={() => editor.chain().focus().toggleSecret().run()}
      >
        <span className="text-xs font-medium">🔒 {state.secret ? 'Unhide' : 'Hide'}</span>
      </ToolButton>
      <ToolButton label="Copy" onClick={() => void copySelection()}>
        <span className="text-xs font-medium">{copied ? 'Copied' : 'Copy'}</span>
      </ToolButton>
    </div>
  );
}
