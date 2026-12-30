'use client';

import { Fragment, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/cn';
import { RASTER_IMAGE_TYPES } from './files';
import { formatBytes } from './image-processing';
import type { FileRef } from './notes-crypto';
import type { NoteDoc } from './types';
import './editor/note-editor.css';

/**
 * A page, read-only, without the editor: what a one-time link's recipient sees,
 * what a version in the history looks like, and what prints.
 *
 * Rendered from the document's JSON by hand rather than by booting the editor,
 * so a recipient of a link downloads none of it, and so nothing in a document —
 * however it was made — is ever handed to the browser as HTML: every node
 * below becomes a React element, every text a text node, every link an `<a>`
 * whose address is checked again here.
 */

export interface DocViewProps {
  doc: NoteDoc;
  /** Fetches and decrypts a file the document shows. Absent: files are listed, not shown. */
  load?: ((ref: FileRef, mime: string) => Promise<Blob>) | undefined;
  revealSecrets?: boolean;
  className?: string;
}

export function DocView({ doc, load, revealSecrets = false, className }: DocViewProps) {
  return (
    <div className={cn('note-prose', revealSecrets && 'note-reveal', className)}>
      {renderChildren(doc, load)}
    </div>
  );
}

function renderChildren(node: NoteDoc, load: DocViewProps['load']): ReactNode {
  return node.content?.map((child, index) => (
    <Fragment key={index}>{renderNode(child, load)}</Fragment>
  ));
}

function safeHref(value: unknown): string | null {
  return typeof value === 'string' && /^(https?:\/\/|mailto:)/i.test(value) ? value : null;
}

function renderText(node: NoteDoc): ReactNode {
  let out: ReactNode = node.text ?? '';
  for (const mark of node.marks ?? []) {
    switch (mark.type) {
      case 'bold':
        out = <strong>{out}</strong>;
        break;
      case 'italic':
        out = <em>{out}</em>;
        break;
      case 'underline':
        out = <u>{out}</u>;
        break;
      case 'strike':
        out = <s>{out}</s>;
        break;
      case 'code':
        out = <code>{out}</code>;
        break;
      case 'highlight':
        out = <mark>{out}</mark>;
        break;
      case 'secret':
        out = <SecretText>{out}</SecretText>;
        break;
      case 'link': {
        const href = safeHref(mark.attrs?.['href']);
        out = href ? (
          <a href={href} target="_blank" rel="noopener noreferrer nofollow">
            {out}
          </a>
        ) : (
          out
        );
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** Hidden text, read-only: blurred until tapped, which suits a phone as well as a mouse. */
function SecretText({ children }: { children: ReactNode }) {
  const [revealed, setRevealed] = useState(false);
  return (
    <span
      role="button"
      tabIndex={0}
      className={cn('note-secret', revealed && 'is-revealed')}
      onClick={() => setRevealed((value) => !value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          setRevealed((value) => !value);
        }
      }}
      title={revealed ? 'Hide' : 'Tap to reveal'}
    >
      {children}
    </span>
  );
}

function renderNode(node: NoteDoc, load: DocViewProps['load']): ReactNode {
  const children = renderChildren(node, load);
  switch (node.type) {
    case 'text':
      return renderText(node);
    case 'paragraph':
      return <p>{children}</p>;
    case 'heading': {
      const level = node.attrs?.['level'];
      if (level === 1) return <h1>{children}</h1>;
      if (level === 2) return <h2>{children}</h2>;
      return <h3>{children}</h3>;
    }
    case 'bulletList':
      return <ul>{children}</ul>;
    case 'orderedList':
      return <ol>{children}</ol>;
    case 'listItem':
      return <li>{children}</li>;
    case 'taskList':
      return <ul data-type="taskList">{children}</ul>;
    case 'taskItem': {
      const checked = node.attrs?.['checked'] === true;
      return (
        <li data-checked={checked ? 'true' : 'false'}>
          <label>
            <input
              type="checkbox"
              checked={checked}
              readOnly
              aria-label={checked ? 'Done' : 'Not done'}
            />
          </label>
          <div>{children}</div>
        </li>
      );
    }
    case 'blockquote':
      return <blockquote>{children}</blockquote>;
    case 'codeBlock':
      return (
        <pre>
          <code>{children}</code>
        </pre>
      );
    case 'horizontalRule':
      return <hr />;
    case 'hardBreak':
      return <br />;
    case 'table':
      return (
        <table>
          <tbody>{children}</tbody>
        </table>
      );
    case 'tableRow':
      return <tr>{children}</tr>;
    case 'tableHeader':
      return <th>{children}</th>;
    case 'tableCell':
      return <td>{children}</td>;
    case 'secureImage':
      return <ImageBlock node={node} load={load} />;
    case 'attachment':
      return <AttachmentBlock node={node} load={load} />;
    default:
      return children;
  }
}

function refOf(node: NoteDoc): FileRef | null {
  const fileId = node.attrs?.['fileId'];
  const key = node.attrs?.['key'];
  return typeof fileId === 'string' && typeof key === 'string' ? { fileId, key } : null;
}

function ImageBlock({ node, load }: { node: NoteDoc; load: DocViewProps['load'] }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const ref = refOf(node);
  const fileId = ref?.fileId;
  const key = ref?.key;
  // Shown as a raster image whatever type the body claims for it.
  const claimed = typeof node.attrs?.['mime'] === 'string' ? node.attrs['mime'] : 'image/webp';
  const mime = RASTER_IMAGE_TYPES.has(claimed) ? claimed : 'image/webp';
  const caption = typeof node.attrs?.['caption'] === 'string' ? node.attrs['caption'] : '';

  useEffect(() => {
    if (!load || !fileId || !key) return;
    let created: string | null = null;
    let cancelled = false;
    load({ fileId, key }, mime)
      .then((blob) => {
        if (cancelled) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [load, fileId, key, mime]);

  return (
    <figure className="mx-auto my-3 max-w-[32rem]">
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={caption}
          className="border-line block h-auto w-full rounded-md border"
        />
      ) : (
        <div className="border-line bg-canvas-inset text-fg-muted flex h-32 items-center justify-center rounded-md border text-sm">
          {failed || !load ? 'Picture' : 'Decrypting picture…'}
        </div>
      )}
      {caption ? (
        <figcaption className="text-fg-muted mt-1.5 text-center text-sm">{caption}</figcaption>
      ) : null}
    </figure>
  );
}

function AttachmentBlock({ node, load }: { node: NoteDoc; load: DocViewProps['load'] }) {
  const ref = refOf(node);
  const name = typeof node.attrs?.['name'] === 'string' ? node.attrs['name'] : 'Attachment';
  const size = typeof node.attrs?.['size'] === 'number' ? node.attrs['size'] : 0;
  const mime =
    typeof node.attrs?.['mime'] === 'string' ? node.attrs['mime'] : 'application/octet-stream';

  const [failed, setFailed] = useState(false);

  async function download(): Promise<void> {
    if (!load || !ref) return;
    setFailed(false);
    try {
      const url = URL.createObjectURL(await load(ref, mime));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      setFailed(true);
    }
  }

  return (
    <div className="border-line bg-surface my-2 flex items-center gap-3 rounded-md border px-3 py-2.5">
      <span aria-hidden>📎</span>
      <div className="min-w-0 flex-1">
        <div className="text-fg truncate text-sm font-medium">{name}</div>
        <div className="text-fg-subtle text-xs">
          {failed ? 'Could not be downloaded' : formatBytes(size)}
        </div>
      </div>
      {load && ref ? (
        <button
          type="button"
          className="text-accent-text text-sm font-medium hover:underline"
          onClick={() => void download()}
        >
          Download
        </button>
      ) : null}
    </div>
  );
}
