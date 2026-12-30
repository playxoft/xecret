'use client';

import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import type { NodeViewProps } from '@tiptap/react';
import { createContext, use, useEffect, useState } from 'react';

import { DownloadIcon, ExternalLinkIcon, FileTextIcon, Spinner } from '@/components/ui';
import { canPreview, RASTER_IMAGE_TYPES } from '../files';
import { formatBytes } from '../image-processing';
import type { FileRef } from '../notes-crypto';

/**
 * The two blocks a page holds files in: a picture (`secureImage`) and an
 * attachment (`attachment`). Each carries the file's id and its own key in its
 * attributes — inside the page body, which is encrypted under the page key —
 * so the object in storage is opaque without the page. The view fetches the
 * object, decrypts it here, and shows it from a `blob:` URL that is revoked as
 * soon as the block leaves the screen.
 */

/** Fetches and decrypts a file the page shows. */
export type FileLoader = (ref: FileRef, mime: string) => Promise<Blob>;

/**
 * The page's file loader, handed to every picture and attachment the editor
 * draws. A context rather than an extension option, because the loader belongs
 * to the page around the editor — it knows the notebook and the page — and a
 * node view rendered by the editor sits inside that page's React tree.
 */
export const FileLoaderContext = createContext<FileLoader | null>(null);

/** A decrypted file as a `blob:` URL, revoked when the view unmounts or the file changes. */
function useDecryptedUrl(
  load: FileLoader | null,
  ref: FileRef | null,
  mime: string,
): { url: string | null; error: boolean } {
  const [state, setState] = useState<{ url: string | null; error: boolean }>({
    url: null,
    error: false,
  });
  const fileId = ref?.fileId ?? null;
  const key = ref?.key ?? null;

  useEffect(() => {
    if (load === null || fileId === null || key === null) return;
    let url: string | null = null;
    let cancelled = false;
    load({ fileId, key }, mime)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setState({ url, error: false });
      })
      .catch(() => {
        if (!cancelled) setState({ url: null, error: true });
      });
    return () => {
      cancelled = true;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [load, fileId, key, mime]);

  return state;
}

/**
 * A file's key: never written into the block's markup, which is what the
 * clipboard carries and clipboard managers keep. A picture cut and pasted back
 * on its page gets its key again from the editor, which knows every file the
 * page has shown (`note-editor.tsx`).
 */
const keyAttribute = {
  default: null,
  parseHTML: () => null,
  renderHTML: () => ({}),
};

/** A string attribute carried as `data-<name>` in the block's markup. */
function dataAttribute(name: string, fallback: string | null) {
  const attribute = `data-${name}`;
  const camel = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return {
    default: fallback,
    parseHTML: (element: HTMLElement) => element.getAttribute(attribute) ?? fallback,
    renderHTML: (attributes: Record<string, unknown>) => {
      const value = attributes[camel];
      return value === null || value === undefined ? {} : { [attribute]: String(value) };
    },
  };
}

function refOf(attrs: Record<string, unknown>): FileRef | null {
  const fileId = attrs['fileId'];
  const key = attrs['key'];
  return typeof fileId === 'string' && typeof key === 'string' ? { fileId, key } : null;
}

/* ── Pictures ──────────────────────────────────────────────────────────────── */

const IMAGE_WIDTHS = ['small', 'medium', 'full'] as const;
type ImageWidth = (typeof IMAGE_WIDTHS)[number];

const WIDTH_CLASS: Record<ImageWidth, string> = {
  small: 'max-w-[18rem]',
  medium: 'max-w-[32rem]',
  full: 'max-w-full',
};

function ImageView({ node, selected, updateAttributes, editor }: NodeViewProps) {
  const load = use(FileLoaderContext);
  const attrs = node.attrs as Record<string, unknown>;
  const ref = refOf(attrs);
  // A picture is always shown as a raster image: a claimed SVG or HTML type is
  // never given to the browser, whatever the page body says.
  const claimed = typeof attrs['mime'] === 'string' ? attrs['mime'] : 'image/webp';
  const mime = RASTER_IMAGE_TYPES.has(claimed) ? claimed : 'image/webp';
  const { url, error } = useDecryptedUrl(load, ref, mime);
  const width = (IMAGE_WIDTHS as readonly string[]).includes(String(attrs['width']))
    ? (attrs['width'] as ImageWidth)
    : 'medium';
  const caption = typeof attrs['caption'] === 'string' ? attrs['caption'] : '';
  const [zoomed, setZoomed] = useState(false);

  return (
    <NodeViewWrapper className="note-file my-3" data-drag-handle="">
      <figure className={`group ${WIDTH_CLASS[width]} mx-auto`}>
        <div
          className={`border-line bg-canvas-inset relative overflow-hidden rounded-md border ${
            selected ? 'ring-accent ring-2' : ''
          }`}
        >
          {url ? (
            // A decrypted `blob:` URL: never a remote address, so CSP's
            // `img-src 'self' data: blob:` is all this needs.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={url}
              alt={typeof attrs['alt'] === 'string' ? attrs['alt'] : caption}
              className="block h-auto w-full cursor-zoom-in"
              onDoubleClick={() => setZoomed(true)}
              draggable={false}
            />
          ) : (
            <div className="text-fg-muted flex h-40 items-center justify-center gap-2 text-sm">
              {error ? 'This picture could not be opened.' : <Spinner label="Decrypting picture" />}
            </div>
          )}
          {editor.isEditable && url ? (
            <div className="bg-surface/90 border-line absolute top-2 right-2 flex gap-1 rounded-md border p-0.5 text-xs opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              {IMAGE_WIDTHS.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`rounded px-2 py-1 capitalize ${
                    option === width
                      ? 'bg-accent-tint text-accent-text'
                      : 'text-fg-muted hover:bg-surface-hover'
                  }`}
                  onClick={() => updateAttributes({ width: option })}
                >
                  {option}
                </button>
              ))}
              <button
                type="button"
                className="text-fg-muted hover:bg-surface-hover rounded px-2 py-1"
                onClick={() => setZoomed(true)}
              >
                View
              </button>
            </div>
          ) : null}
        </div>
        {editor.isEditable ? (
          <input
            className="text-fg-muted placeholder:text-fg-subtle mt-1.5 w-full bg-transparent text-center text-sm outline-none"
            placeholder="Add a caption"
            value={caption}
            onChange={(event) => updateAttributes({ caption: event.target.value.slice(0, 300) })}
          />
        ) : caption ? (
          <figcaption className="text-fg-muted mt-1.5 text-center text-sm">{caption}</figcaption>
        ) : null}
      </figure>
      {zoomed && url ? (
        <div
          role="dialog"
          aria-label="Picture"
          className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-black/80 p-6"
          onClick={() => setZoomed(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setZoomed(false);
          }}
          tabIndex={-1}
          ref={(element) => element?.focus()}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt="" className="max-h-full max-w-full rounded-md object-contain" />
        </div>
      ) : null}
    </NodeViewWrapper>
  );
}

export const SecureImage = Node.create({
  name: 'secureImage',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      fileId: dataAttribute('file-id', null),
      key: keyAttribute,
      mime: dataAttribute('mime', 'image/webp'),
      width: dataAttribute('width', 'medium'),
      caption: dataAttribute('caption', ''),
      alt: dataAttribute('alt', ''),
    };
  },

  // Parsed only from our own markup, so a page pasted from the web can never
  // bring in an `<img>` pointing at somebody's server — a tracking pixel in a
  // notebook of secrets. Pictures arrive as files, and are encrypted first.
  // The markup carries every attribute, so a picture cut and pasted back on its
  // page round-trips through the clipboard whole.
  parseHTML() {
    return [{ tag: 'div[data-secure-image]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-secure-image': '' }, HTMLAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageView);
  },
});

/* ── Attachments ───────────────────────────────────────────────────────────── */

function AttachmentView({ node, selected }: NodeViewProps) {
  const load = use(FileLoaderContext);
  const attrs = node.attrs as Record<string, unknown>;
  const ref = refOf(attrs);
  const name = typeof attrs['name'] === 'string' ? attrs['name'] : 'Attachment';
  const mime = typeof attrs['mime'] === 'string' ? attrs['mime'] : 'application/octet-stream';
  const size = typeof attrs['size'] === 'number' ? attrs['size'] : 0;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function open(download: boolean): Promise<void> {
    if (load === null || ref === null) return;
    setBusy(true);
    setFailed(false);
    // Opened now, on the click, and filled once the file is decrypted: a tab
    // opened after an await is one a popup blocker stops without a word.
    const tab = download ? null : window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
      const blob = await load(ref, mime);
      const url = URL.createObjectURL(blob);
      if (download || tab === null) {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        anchor.click();
      } else {
        tab.location.href = url;
      }
      // Long enough for the new tab or the download to take the bytes.
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      tab?.close();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  // Only what a browser shows without running anything opens in a tab; the
  // rest downloads. See `files.ts`.
  const previewable = canPreview(mime);

  return (
    <NodeViewWrapper className="note-file my-2" data-drag-handle="">
      <div
        className={`border-line bg-surface flex items-center gap-3 rounded-md border px-3 py-2.5 ${
          selected ? 'ring-accent ring-2' : ''
        }`}
      >
        <FileTextIcon className="text-fg-muted size-5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-fg truncate text-sm font-medium">{name}</div>
          <div className="text-fg-subtle text-xs">
            {failed ? 'Could not be opened' : `${formatBytes(size)} · encrypted`}
          </div>
        </div>
        {busy ? <Spinner label="Decrypting" /> : null}
        {previewable ? (
          <button
            type="button"
            className="text-fg-muted hover:bg-surface-hover hover:text-fg rounded p-1.5"
            onClick={() => void open(false)}
            aria-label={`Open ${name}`}
            title="Open"
          >
            <ExternalLinkIcon className="size-4" />
          </button>
        ) : null}
        <button
          type="button"
          className="text-fg-muted hover:bg-surface-hover hover:text-fg rounded p-1.5"
          onClick={() => void open(true)}
          aria-label={`Download ${name}`}
          title="Download"
        >
          <DownloadIcon className="size-4" />
        </button>
      </div>
    </NodeViewWrapper>
  );
}

export const Attachment = Node.create({
  name: 'attachment',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      fileId: dataAttribute('file-id', null),
      key: keyAttribute,
      name: dataAttribute('name', 'Attachment'),
      mime: dataAttribute('mime', 'application/octet-stream'),
      size: {
        default: 0,
        parseHTML: (element: HTMLElement) => Number(element.getAttribute('data-size') ?? 0) || 0,
        renderHTML: (attributes: Record<string, unknown>) => ({
          'data-size': String(attributes['size'] ?? 0),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-attachment]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-attachment': '' }, HTMLAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(AttachmentView);
  },
});
