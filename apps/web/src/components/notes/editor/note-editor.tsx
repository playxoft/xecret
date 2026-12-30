'use client';

import type { Editor } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/cn';
import {
  ariaKeyShortcuts,
  ariaModKey,
  CheckIcon,
  CopyIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  Shortcut,
  Spinner,
  Tooltip,
  UnsavedChangesGuard,
  useModKey,
} from '@/components/ui';
import {
  BoldIcon,
  BulletListIcon,
  CheckListIcon,
  CodeBlockIcon,
  CodeIcon,
  DividerIcon,
  HiddenTextIcon,
  HighlightIcon,
  ImageIcon,
  ItalicIcon,
  LinkIcon,
  NumberListIcon,
  PaperclipIcon,
  QuoteIcon,
  RedoIcon,
  StrikeIcon,
  TableIcon,
  UnderlineIcon,
  UndoIcon,
} from '../notes-icons';
import type { NoteDoc } from '../types';
import { blockCommands, filterCommands } from './commands';
import type { BlockCommand } from './commands';
import { buildExtensions, OPEN_LINK_EVENT } from './extensions';
import { FileLoaderContext } from './file-nodes';
import type { FileLoader } from './file-nodes';
import { scheduleClipboardClear } from './clipboard';
import { platformKeys, SHORTCUTS } from './shortcuts';
import type { ShortcutName } from './shortcuts';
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
 *    and the usual chords — Ctrl/⌘ + B, I, U, K for a link, Ctrl/⌘ + Shift + L
 *    to hide text. `shortcuts.ts` lists them all; every toolbar button shows
 *    its name and its chord when hovered.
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
function withoutForeignFiles(slice: Slice, known: ReadonlyMap<string, string>): [Slice, boolean] {
  let dropped = false;
  const filter = (fragment: Fragment): Fragment => {
    const kept: ProseMirrorNode[] = [];
    fragment.forEach((node) => {
      if (FILE_NODES.has(node.type.name)) {
        const fileId = node.attrs['fileId'];
        const key = typeof fileId === 'string' ? known.get(fileId) : undefined;
        if (key === undefined) {
          dropped = true;
          return;
        }
        // The clipboard never carries a file's key (`file-nodes.tsx`): it comes
        // back from what this page already holds.
        kept.push(node.type.create({ ...node.attrs, key }, node.content, node.marks));
        return;
      }
      kept.push(node.copy(filter(node.content)));
    });
    return Fragment.fromArray(kept);
  };
  return [new Slice(filter(slice.content), slice.openStart, slice.openEnd), dropped];
}

/** Every file a document shows, with its key. */
function fileKeysOf(doc: ProseMirrorNode): [string, string][] {
  const found: [string, string][] = [];
  doc.descendants((node) => {
    const { fileId, key } = node.attrs as { fileId?: unknown; key?: unknown };
    if (FILE_NODES.has(node.type.name) && typeof fileId === 'string' && typeof key === 'string') {
      found.push([fileId, key]);
    }
  });
  return found;
}

/**
 * How far below the top of the page's scroll pane the toolbar reaches — the
 * band the selection menu must not be drawn into.
 */
function toolbarClearance(editor: Editor): number {
  const dom = editor.view.dom;
  const toolbar = dom.closest('.note-editor')?.querySelector('[data-note-toolbar]');
  const pane = dom.closest('main');
  if (!toolbar || !pane) return 8;
  return Math.max(8, toolbar.getBoundingClientRect().bottom - pane.getBoundingClientRect().top + 8);
}

/** Uploads files, encrypted, and puts a block for each where they were dropped or pasted. */
async function insertFiles(
  editor: Editor,
  files: NoteEditorFiles | null,
  list: readonly File[],
  onError: (message: string) => void,
  track: (change: number) => void,
  position?: number,
): Promise<void> {
  if (!files) return;
  for (const file of list) {
    const kind =
      file.type.startsWith('image/') && file.type !== 'image/svg+xml' ? 'image' : 'attachment';
    track(1);
    try {
      const attrs = await files.upload(file, kind);
      const node = { type: kind === 'image' ? 'secureImage' : 'attachment', attrs };
      if (position === undefined) editor.chain().focus().insertContent(node).run();
      else editor.chain().focus().insertContentAt(position, node).run();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : 'That file could not be added.');
    } finally {
      track(-1);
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
  const seenFiles = useRef(new Map<string, string>());
  const [uploading, setUploading] = useState(0);
  const track = useCallback((change: number) => setUploading((count) => count + change), []);

  useEffect(() => {
    if (!editor) return;
    for (const [id, key] of fileKeysOf(editor.state.doc)) seenFiles.current.set(id, key);
    const changed = () => {
      for (const [id, key] of fileKeysOf(editor.state.doc)) seenFiles.current.set(id, key);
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
      // "/" then a word: not "/ ", so "PIN / password" and "1 / 2" stay text.
      const match = /(?:^|\s)\/([a-zA-Z0-9][a-zA-Z0-9 ]{0,23})?$/.exec(before);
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
          const data = event.clipboardData;
          const list = Array.from(data?.files ?? []);
          if (list.length === 0) return false;
          // Excel, Word and OneNote put a picture of the copied text beside the
          // text: when there is text, the text is what was meant.
          if (data && (data.types.includes('text/html') || data.getData('text/plain') !== '')) {
            return false;
          }
          event.preventDefault();
          void insertFiles(editor, files, list, onError, track);
          return true;
        },
        handleDOMEvents: {
          // Hidden text copied the ordinary way is cleared from the clipboard
          // too, as the menu's Copy button does.
          copy: (view) => {
            const { from, to } = view.state.selection;
            const secret = view.state.schema.marks['secret'];
            if (secret && from !== to && view.state.doc.rangeHasMark(from, to, secret)) {
              scheduleClipboardClear();
            }
            return false;
          },
        },
        handleDrop: (view, event) => {
          const list = Array.from(event.dataTransfer?.files ?? []);
          if (list.length === 0) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          void insertFiles(editor, files, list, onError, track, at?.pos);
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
  }, [editor, files, onError, slash, slashItems, activeIndex, choose, track]);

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
          className="z-40"
          options={{
            placement: 'top',
            offset: 8,
            // The sticky toolbar covers the top of the pane: words selected
            // just under it get the menu below them rather than behind it.
            flip: () => ({ padding: { top: toolbarClearance(editor) } }),
            shift: { padding: 8 },
          }}
          shouldShow={({ editor: current, from, to }) =>
            current.isEditable &&
            from !== to &&
            !current.isActive('secureImage') &&
            !current.isActive('attachment')
          }
        >
          <SelectionMenu editor={editor} onError={onError} />
        </BubbleMenu>

        {uploading > 0 ? (
          <div
            role="status"
            className="text-fg-muted bg-surface border-line mb-3 flex items-center gap-2 rounded-md border px-3 py-2 text-sm"
          >
            <Spinner label="Uploading" />
            Encrypting and uploading {uploading === 1 ? 'a file' : `${uploading} files`}… Stay on
            this page until it is done.
          </div>
        ) : null}
        <UnsavedChangesGuard
          when={uploading > 0}
          description="A picture or file is still being encrypted and uploaded."
        />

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
            void insertFiles(editor, files, list, onError, track);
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
            void insertFiles(editor, files, list, onError, track);
          }}
        />
      </div>
    </FileLoaderContext.Provider>
  );
}

/* ── The toolbar ───────────────────────────────────────────────────────────── */

/** A tooltip's content: the tool's name, and its shortcut as key caps. */
function Tip({ label, keys }: { label: string; keys: readonly string[] | undefined }) {
  const mod = useModKey();
  return (
    <span className="flex items-center gap-2 whitespace-nowrap">
      {label}
      {keys && mod !== null ? <Shortcut keys={platformKeys(keys, mod)} /> : null}
    </span>
  );
}

function ToolButton({
  label,
  shortcut,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  shortcut?: ShortcutName;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const keys = shortcut === undefined ? undefined : SHORTCUTS[shortcut];
  const mod = useModKey();
  return (
    <Tooltip content={<Tip label={label} keys={keys} />} side="bottom">
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        aria-keyshortcuts={
          keys && mod !== null
            ? ariaKeyShortcuts(keys.map((key) => (key === 'Mod' ? ariaModKey(mod) : key)))
            : undefined
        }
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
        className={cn(
          'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-sm transition-colors',
          'disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-[1.05rem]',
          active
            ? 'bg-accent-tint text-accent-text'
            : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}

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

  // Ctrl/⌘+K, bound in `extensions.ts`, asks for the link field here.
  useEffect(() => {
    const dom = editor.view.dom;
    const open = () => setLinking(true);
    dom.addEventListener(OPEN_LINK_EVENT, open);
    return () => dom.removeEventListener(OPEN_LINK_EVENT, open);
  }, [editor]);

  const chain = () => editor.chain().focus();

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      data-note-toolbar=""
      className="border-line bg-canvas/95 sticky top-0 z-10 -mx-1 mb-4 border-b backdrop-blur print:hidden"
    >
      {/* One line, always: on a narrow window it scrolls sideways instead of wrapping. */}
      <div className="flex [scrollbar-width:none] flex-nowrap items-center gap-px overflow-x-auto px-1 py-1.5">
        <ToolButton
          label="Undo"
          shortcut="undo"
          disabled={!state.canUndo}
          onClick={() => chain().undo().run()}
        >
          <UndoIcon />
        </ToolButton>
        <ToolButton
          label="Redo"
          shortcut="redo"
          disabled={!state.canRedo}
          onClick={() => chain().redo().run()}
        >
          <RedoIcon />
        </ToolButton>
        <Divider />
        <ToolButton
          label="Heading 1"
          shortcut="h1"
          active={state.h1}
          onClick={() => chain().toggleHeading({ level: 1 }).run()}
        >
          <span className="text-[0.8125rem] font-semibold">H1</span>
        </ToolButton>
        <ToolButton
          label="Heading 2"
          shortcut="h2"
          active={state.h2}
          onClick={() => chain().toggleHeading({ level: 2 }).run()}
        >
          <span className="text-[0.8125rem] font-semibold">H2</span>
        </ToolButton>
        <ToolButton
          label="Heading 3"
          shortcut="h3"
          active={state.h3}
          onClick={() => chain().toggleHeading({ level: 3 }).run()}
        >
          <span className="text-[0.8125rem] font-semibold">H3</span>
        </ToolButton>
        <Divider />
        <ToolButton
          label="Bold"
          shortcut="bold"
          active={state.bold}
          onClick={() => chain().toggleBold().run()}
        >
          <BoldIcon />
        </ToolButton>
        <ToolButton
          label="Italic"
          shortcut="italic"
          active={state.italic}
          onClick={() => chain().toggleItalic().run()}
        >
          <ItalicIcon />
        </ToolButton>
        <ToolButton
          label="Underline"
          shortcut="underline"
          active={state.underline}
          onClick={() => chain().toggleUnderline().run()}
        >
          <UnderlineIcon />
        </ToolButton>
        <ToolButton
          label="Strikethrough"
          shortcut="strike"
          active={state.strike}
          onClick={() => chain().toggleStrike().run()}
        >
          <StrikeIcon />
        </ToolButton>
        <ToolButton
          label="Highlight"
          shortcut="highlight"
          active={state.highlight}
          onClick={() => chain().toggleHighlight().run()}
        >
          <HighlightIcon />
        </ToolButton>
        <Divider />
        <ToolButton
          label="Hidden text"
          shortcut="secret"
          active={state.secret}
          onClick={() => chain().toggleSecret().run()}
        >
          <HiddenTextIcon />
        </ToolButton>
        <ToolButton
          label="Link"
          shortcut="link"
          active={state.link || linking}
          onClick={() => setLinking((open) => !open)}
        >
          <LinkIcon />
        </ToolButton>
        <Divider />
        <ToolButton
          label="Bulleted list"
          shortcut="bullets"
          active={state.bullets}
          onClick={() => chain().toggleBulletList().run()}
        >
          <BulletListIcon />
        </ToolButton>
        <ToolButton
          label="Numbered list"
          shortcut="numbers"
          active={state.numbers}
          onClick={() => chain().toggleOrderedList().run()}
        >
          <NumberListIcon />
        </ToolButton>
        <ToolButton
          label="Checklist"
          shortcut="todo"
          active={state.todo}
          onClick={() => chain().toggleTaskList().run()}
        >
          <CheckListIcon />
        </ToolButton>
        <Divider />

        <ToolButton label="Add a picture" disabled={!filesEnabled} onClick={onImage}>
          <ImageIcon />
        </ToolButton>
        <ToolButton label="Attach a file or PDF" disabled={!filesEnabled} onClick={onFile}>
          <PaperclipIcon />
        </ToolButton>
        <MoreTools editor={editor} active={state} />
      </div>
      {linking ? <LinkField editor={editor} onDone={() => setLinking(false)} /> : null}
    </div>
  );
}

/**
 * The tools reached for least — inline code, quote, code block, table, divider
 * — in one menu at the toolbar's end, so the toolbar keeps to one line on a
 * laptop beside both sidebars. Each still shows its shortcut, and the shortcuts
 * work whether the menu is open or not.
 */
function MoreTools({
  editor,
  active,
}: {
  editor: Editor;
  active: { code: boolean; quote: boolean; codeBlock: boolean };
}) {
  const mod = useModKey();
  const chain = () => editor.chain().focus();
  const items: {
    label: string;
    icon: ReactNode;
    shortcut?: ShortcutName;
    on?: boolean;
    run: () => void;
  }[] = [
    {
      label: 'Inline code',
      icon: <CodeIcon />,
      shortcut: 'code',
      on: active.code,
      run: () => chain().toggleCode().run(),
    },
    {
      label: 'Quote',
      icon: <QuoteIcon />,
      shortcut: 'quote',
      on: active.quote,
      run: () => chain().toggleBlockquote().run(),
    },
    {
      label: 'Code block',
      icon: <CodeBlockIcon />,
      shortcut: 'codeBlock',
      on: active.codeBlock,
      run: () => chain().toggleCodeBlock().run(),
    },
    {
      label: 'Table',
      icon: <TableIcon />,
      run: () => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
    },
    { label: 'Divider', icon: <DividerIcon />, run: () => chain().setHorizontalRule().run() },
  ];
  return (
    <DropdownMenu>
      <Tooltip content="More tools" side="bottom">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="More tools"
            onMouseDown={(event) => event.preventDefault()}
            className={cn(
              'inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors [&_svg]:size-[1.05rem]',
              items.some((item) => item.on)
                ? 'bg-accent-tint text-accent-text'
                : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
            )}
          >
            <MoreHorizontalIcon />
          </button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-60">
        {items.map((item) => (
          <DropdownMenuItem key={item.label} onSelect={item.run}>
            <span
              className={cn('mr-2 [&_svg]:size-4', item.on ? 'text-accent-text' : 'text-fg-muted')}
            >
              {item.icon}
            </span>
            {item.label}
            {item.shortcut && mod !== null ? (
              <Shortcut className="ml-auto" keys={platformKeys(SHORTCUTS[item.shortcut], mod)} />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Divider() {
  return <span aria-hidden className="bg-line mx-1 h-5 w-px shrink-0" />;
}

/** The link field, under the toolbar: paste a link, Enter to set it, empty to remove it. */
function LinkField({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const current = editor.getAttributes('link')['href'];
  const [value, setValue] = useState(typeof current === 'string' ? current : '');
  return (
    <form
      className="border-line bg-surface absolute top-full left-1 z-20 mt-1 flex items-center gap-2 rounded-lg border p-1.5 shadow-lg"
      onSubmit={(event) => {
        event.preventDefault();
        const href = value.trim();
        if (href === '') editor.chain().focus().extendMarkRange('link').unsetLink().run();
        else {
          const withScheme = /^(https?:\/\/|mailto:)/i.test(href) ? href : `https://${href}`;
          if (editor.state.selection.empty && typeof current !== 'string') {
            // Nothing selected: the link goes in as its own text.
            editor
              .chain()
              .focus()
              .insertContent({
                type: 'text',
                text: href,
                marks: [{ type: 'link', attrs: { href: withScheme } }],
              })
              .insertContent(' ')
              .run();
          } else {
            editor.chain().focus().extendMarkRange('link').setLink({ href: withScheme }).run();
          }
        }
        onDone();
      }}
    >
      <input
        autoFocus
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Paste a link"
        aria-label="Link address"
        className="border-line-control bg-surface text-fg h-8 w-64 rounded-md border px-2 text-sm"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            onDone();
            editor.commands.focus();
          }
        }}
      />
      <button
        type="submit"
        className="bg-accent text-accent-fg h-8 rounded-md px-3 text-sm font-medium"
      >
        {value.trim() === '' && typeof current === 'string' ? 'Remove' : 'Save'}
      </button>
      {typeof current === 'string' && /^(https?:\/\/|mailto:)/i.test(current) ? (
        <a
          href={current}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="text-fg-muted hover:bg-surface-hover hover:text-fg inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm"
        >
          <ExternalLinkIcon className="size-4" />
          Open
        </a>
      ) : null}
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
      link: current.isActive('link'),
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
      scheduleClipboardClear();
    } catch {
      onError('Your browser did not allow copying. Select the text and copy it yourself.');
    }
  }

  const chain = () => editor.chain().focus();

  return (
    <div className="border-line bg-surface flex items-center gap-px rounded-lg border p-1 shadow-lg">
      <ToolButton
        label="Bold"
        shortcut="bold"
        active={state.bold}
        onClick={() => chain().toggleBold().run()}
      >
        <BoldIcon />
      </ToolButton>
      <ToolButton
        label="Italic"
        shortcut="italic"
        active={state.italic}
        onClick={() => chain().toggleItalic().run()}
      >
        <ItalicIcon />
      </ToolButton>
      <ToolButton
        label="Underline"
        shortcut="underline"
        active={state.underline}
        onClick={() => chain().toggleUnderline().run()}
      >
        <UnderlineIcon />
      </ToolButton>
      <ToolButton
        label="Strikethrough"
        shortcut="strike"
        active={state.strike}
        onClick={() => chain().toggleStrike().run()}
      >
        <StrikeIcon />
      </ToolButton>
      <ToolButton
        label="Highlight"
        shortcut="highlight"
        active={state.highlight}
        onClick={() => chain().toggleHighlight().run()}
      >
        <HighlightIcon />
      </ToolButton>
      <ToolButton
        label="Link"
        shortcut="link"
        active={state.link}
        onClick={() => editor.view.dom.dispatchEvent(new CustomEvent(OPEN_LINK_EVENT))}
      >
        <LinkIcon />
      </ToolButton>
      <Divider />
      <ToolButton
        label={state.secret ? 'Show this text' : 'Hide this text'}
        shortcut="secret"
        active={state.secret}
        onClick={() => chain().toggleSecret().run()}
      >
        <HiddenTextIcon />
      </ToolButton>
      <ToolButton label={copied ? 'Copied' : 'Copy'} onClick={() => void copySelection()}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </ToolButton>
    </div>
  );
}
