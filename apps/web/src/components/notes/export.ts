'use client';

import { writeStoredZip } from '@xecret/core/vault-archive';
import type { ZipEntryInput } from '@xecret/core/vault-archive';
import { isApiError } from '@/lib/api';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import { plainText, toMarkdown } from './doc-markdown';
import * as notesApi from './notes-api';
import { decryptBody, decryptFile, decryptTitle, fileIdsIn, pageKey } from './notes-crypto';
import { buildTree, foldersAbove, isFolder } from './tree';
import type { NotebookWire, NoteDoc, NotePageItem, NotesTarget } from './types';

/**
 * Taking notes out: a readable archive of every page, and the body of one page
 * fetched and opened (for search, history and printing).
 *
 * The archive is plaintext by design — Markdown pages and the decrypted files
 * beside them — because the point of an export is to be readable without
 * xecret. The screen that starts one says so before it runs, and nothing here
 * runs without that click.
 */

/** A page's body, fetched and decrypted. */
export async function openPageBody(
  vault: VaultKeyMaterial,
  target: NotesTarget,
  item: NotePageItem,
  notebook: NotebookWire | null,
): Promise<{ doc: NoteDoc; revision: number }> {
  const { page } = await notesApi.getPage(target, item.wire.id);
  const key = await pageKey(vault, page, notebook);
  const body = await decryptBody(
    key,
    { pageId: page.id, keyVersion: page.keyVersion },
    page.encBody,
  );
  return { doc: body.doc, revision: page.revision };
}

/** Waits out a rate limit and tries again, so a long export finishes rather than failing. */
async function patiently<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (cause) {
      if (attempt < 6 && isApiError(cause) && cause.code === 'rate_limited') {
        await new Promise((resolve) => setTimeout(resolve, 15_000));
        continue;
      }
      throw cause;
    }
  }
}

/** An ASCII file name from a title: the zip writer refuses anything else. */
function asciiName(value: string, fallback: string): string {
  const cleaned = value
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .trim()
    .slice(0, 80);
  return cleaned === '' ? fallback : cleaned;
}

/**
 * Every live page as Markdown, with its pictures and files beside it, in one
 * `.zip`, inside the same folders as in the notebook. Reports progress as
 * pages complete.
 */
export async function exportNotebook(params: {
  vault: VaultKeyMaterial;
  target: NotesTarget;
  pages: NotePageItem[];
  notebook: NotebookWire | null;
  onProgress: (done: number, total: number) => void;
}): Promise<Blob> {
  const entries: ZipEntryInput[] = [];
  const encoder = new TextEncoder();
  const used = new Set<string>();
  const tree = buildTree(params.pages);
  const readable = params.pages.filter((page) => !page.locked && !isFolder(page));

  const unique = (name: string): string => {
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) {
      const dot = name.lastIndexOf('.');
      candidate = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  };

  let done = 0;
  for (const item of readable) {
    const { doc } = await patiently(() =>
      openPageBody(params.vault, params.target, item, params.notebook),
    );
    const base = asciiName(item.title.title, 'Untitled');
    const above = foldersAbove(tree, item.wire.id)
      .map((parent) => asciiName(parent.title.title, 'Folder'))
      .join('/');
    const folder = unique(above === '' ? base : `${above}/${base}`);
    const leaf = folder.slice(folder.lastIndexOf('/') + 1);
    const files = new Map<string, string>();

    for (const fileId of fileIdsIn(doc)) {
      const node = findFileNode(doc, fileId);
      if (!node) continue;
      const key = node.attrs?.['key'];
      if (typeof key !== 'string') continue;
      const name = asciiName(
        typeof node.attrs?.['name'] === 'string'
          ? node.attrs['name']
          : `${fileId}${extensionFor(node)}`,
        `${fileId}${extensionFor(node)}`,
      );
      const object = await patiently(() =>
        notesApi.downloadFile(params.target, item.wire.id, fileId),
      );
      const bytes = await decryptFile({ fileId, key }, object);
      const path = `${folder}/${unique(`${folder}/${name}`).slice(folder.length + 1)}`;
      entries.push({ name: path, data: bytes });
      files.set(fileId, path.slice(folder.length + 1));
    }

    const markdown = toMarkdown(item.title.title, doc, {
      fileName: (fileId) => files.get(fileId) ?? null,
    });
    entries.push({ name: `${folder}/${leaf}.md`, data: encoder.encode(markdown) });
    done += 1;
    params.onProgress(done, readable.length);
  }

  entries.unshift({
    name: 'README.txt',
    data: encoder.encode(
      'Your Secret Notes, exported from xecret.\n\n' +
        'Everything in this archive is readable by anybody who has the file: the\n' +
        'pages are Markdown and the pictures and files are as you added them.\n' +
        'Keep it somewhere safe, or delete it once you are done with it.\n',
    ),
  });
  return new Blob([writeStoredZip(entries, new Date()) as Uint8Array<ArrayBuffer>], {
    type: 'application/zip',
  });
}

function findFileNode(doc: NoteDoc, fileId: string): NoteDoc | null {
  if (doc.attrs?.['fileId'] === fileId) return doc;
  for (const child of doc.content ?? []) {
    const found = findFileNode(child, fileId);
    if (found) return found;
  }
  return null;
}

function extensionFor(node: NoteDoc): string {
  const mime = typeof node.attrs?.['mime'] === 'string' ? node.attrs['mime'] : '';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/png') return '.png';
  if (mime === 'application/pdf') return '.pdf';
  return '';
}

/** Starts a download of a blob, and lets go of it once the browser has it. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Decrypts every title in a listing again — for search after a rename elsewhere. */
export async function searchablePage(
  vault: VaultKeyMaterial,
  target: NotesTarget,
  item: NotePageItem,
  notebook: NotebookWire | null,
): Promise<string> {
  const { doc } = await openPageBody(vault, target, item, notebook);
  return plainText(doc).toLowerCase();
}

export { decryptTitle };
