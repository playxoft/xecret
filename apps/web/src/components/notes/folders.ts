'use client';

import { isApiError } from '@/lib/api';
import * as notesApi from './notes-api';
import { encryptTitle, pageKey } from './notes-crypto';
import type { Notebook } from './use-notebook';
import type { NotePageItem, NoteTitle } from './types';

/**
 * Folders: the colours a folder can take, and saving its name and colour. Both
 * live in the folder's encrypted title, like a page's title and emoji, so the
 * server never learns what a folder is called — a folder named "Bank" says as
 * much as a page named "Bank" would.
 */

export interface FolderColor {
  id: string;
  label: string;
  /** The folder icon's colour. Literal class names, for Tailwind to find. */
  text: string;
  /** The swatch in the colour picker. */
  swatch: string;
}

export const FOLDER_COLORS: readonly FolderColor[] = [
  { id: 'gray', label: 'Grey', text: 'text-zinc-400', swatch: 'bg-zinc-400' },
  { id: 'red', label: 'Red', text: 'text-red-500', swatch: 'bg-red-500' },
  { id: 'orange', label: 'Orange', text: 'text-orange-500', swatch: 'bg-orange-500' },
  { id: 'amber', label: 'Yellow', text: 'text-amber-400', swatch: 'bg-amber-400' },
  { id: 'green', label: 'Green', text: 'text-emerald-500', swatch: 'bg-emerald-500' },
  { id: 'teal', label: 'Teal', text: 'text-teal-500', swatch: 'bg-teal-500' },
  { id: 'blue', label: 'Blue', text: 'text-blue-500', swatch: 'bg-blue-500' },
  { id: 'indigo', label: 'Indigo', text: 'text-indigo-500', swatch: 'bg-indigo-500' },
  { id: 'purple', label: 'Purple', text: 'text-purple-500', swatch: 'bg-purple-500' },
  { id: 'pink', label: 'Pink', text: 'text-pink-500', swatch: 'bg-pink-500' },
];

/** A folder that was never given a colour. */
export const DEFAULT_FOLDER_COLOR = 'amber';

export function folderColor(color: string | null | undefined): FolderColor {
  return (
    FOLDER_COLORS.find((entry) => entry.id === color) ??
    FOLDER_COLORS.find((entry) => entry.id === DEFAULT_FOLDER_COLOR)!
  );
}

/** What a new folder is called until it is renamed — which it is asked to be at once. */
export const NEW_FOLDER_TITLE: NoteTitle = { title: 'New folder', icon: null, color: null };

/**
 * Saves a folder's name and colour: its title, encrypted under its own key,
 * from the revision the listing holds. A folder renamed in another tab
 * meanwhile is a conflict, and the caller reloads.
 */
export async function saveFolderTitle(
  notebook: Notebook,
  folder: NotePageItem,
  title: NoteTitle,
): Promise<void> {
  if (notebook.vault === null) throw new Error('Unlock your vault first.');
  const key = await pageKey(notebook.vault, folder.wire, notebook.notebook);
  const encTitle = await encryptTitle(
    key,
    { pageId: folder.wire.id, keyVersion: folder.wire.keyVersion },
    {
      title: title.title.trim().slice(0, 120) || 'Untitled folder',
      icon: null,
      color: title.color ?? null,
    },
  );
  const save = (expectedRevision: number) =>
    notesApi.savePage(notebook.target, folder.wire.id, {
      expectedRevision,
      keyVersion: folder.wire.keyVersion,
      encTitle,
    });
  try {
    await save(folder.wire.revision);
  } catch (cause) {
    // Renamed, then recoloured before the listing caught up: the folder's own
    // last save is the newer revision. Once more, from the one it has now.
    if (!isApiError(cause) || cause.code !== 'conflict') throw cause;
    const { page } = await notesApi.getPage(notebook.target, folder.wire.id);
    if (page.keyVersion !== folder.wire.keyVersion) throw cause;
    await save(page.revision);
  }
  notebook.setLocalTitle(folder.wire.id, title);
  await notebook.reload();
}
