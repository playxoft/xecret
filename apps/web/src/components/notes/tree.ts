import { MAX_NOTE_FOLDER_DEPTH } from '@xecret/core/crypto/client';

import type { NotePageItem } from './types';

/**
 * The notebook as a tree: folders that hold pages and other folders, five
 * levels deep at most, and pages that hold nothing. The server is the judge of
 * every move (`requireParentInSpace`); this is what lets the sidebar, the drag
 * targets and the "Move to…" dialog offer only the moves it would accept.
 *
 * An item whose parent is not a folder this person can see — a page shared
 * with them out of somebody else's folder, or one whose folder is in the Trash
 * — sits at the top level.
 */

export interface NoteTree {
  byId: ReadonlyMap<string, NotePageItem>;
  /** Children by parent id (`null` for the top level): folders first, then pages. */
  children: ReadonlyMap<string | null, readonly NotePageItem[]>;
  /** The folder an item is shown inside, or `null` at the top level. */
  parentOf: (id: string) => string | null;
}

export const isFolder = (item: NotePageItem | undefined): boolean => item?.wire.kind === 'folder';

function byPlace(a: NotePageItem, b: NotePageItem): number {
  if (isFolder(a) !== isFolder(b)) return isFolder(a) ? -1 : 1;
  return a.wire.position - b.wire.position || a.wire.createdAt.localeCompare(b.wire.createdAt);
}

export function buildTree(items: readonly NotePageItem[]): NoteTree {
  const byId = new Map(items.map((item) => [item.wire.id, item]));
  const parentOf = (id: string): string | null => {
    const parent = byId.get(id)?.wire.parentId ?? null;
    return parent !== null && isFolder(byId.get(parent)) && parent !== id ? parent : null;
  };
  const children = new Map<string | null, NotePageItem[]>();
  for (const item of items) {
    const parent = parentOf(item.wire.id);
    children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  for (const [key, list] of children) children.set(key, [...list].sort(byPlace));
  return { byId, children, parentOf };
}

/** A folder's level: 1 at the top level, 2 inside one folder, and so on. */
export function folderLevel(tree: NoteTree, folderId: string): number {
  let level = 1;
  const seen = new Set([folderId]);
  for (let at = tree.parentOf(folderId); at !== null; at = tree.parentOf(at)) {
    if (seen.has(at)) break;
    seen.add(at);
    level += 1;
  }
  return level;
}

/** How many folder levels a folder spans, itself included: 1 with no folders inside. */
export function folderHeight(tree: NoteTree, folderId: string): number {
  const below = (id: string, depth: number): number =>
    depth > 64
      ? depth
      : Math.max(
          depth,
          ...(tree.children.get(id) ?? [])
            .filter(isFolder)
            .map((child) => below(child.wire.id, depth + 1)),
        );
  return below(folderId, 1);
}

/** An item and everything inside it. */
export function insideOf(tree: NoteTree, id: string): Set<string> {
  const found = new Set<string>();
  const walk = (at: string) => {
    if (found.has(at)) return;
    found.add(at);
    for (const child of tree.children.get(at) ?? []) walk(child.wire.id);
  };
  walk(id);
  return found;
}

/** Whether `movingId` may go inside `targetId` — or to the top level, for `null`. */
export function canMoveInto(tree: NoteTree, movingId: string, targetId: string | null): boolean {
  const moving = tree.byId.get(movingId);
  if (!moving) return false;
  if (targetId === null) return true;
  const target = tree.byId.get(targetId);
  if (!isFolder(target) || insideOf(tree, movingId).has(targetId)) return false;
  if (!isFolder(moving)) return true;
  return folderLevel(tree, targetId) + folderHeight(tree, movingId) <= MAX_NOTE_FOLDER_DEPTH;
}

/** Whether a new folder fits inside `folderId` — always, at the top level. */
export function canAddFolderInside(tree: NoteTree, folderId: string | null): boolean {
  return folderId === null || folderLevel(tree, folderId) < MAX_NOTE_FOLDER_DEPTH;
}

/** The folders above an item, outermost first. */
export function foldersAbove(tree: NoteTree, id: string): NotePageItem[] {
  const path: NotePageItem[] = [];
  const seen = new Set([id]);
  for (let at = tree.parentOf(id); at !== null && !seen.has(at); at = tree.parentOf(at)) {
    seen.add(at);
    const folder = tree.byId.get(at);
    if (folder) path.unshift(folder);
  }
  return path;
}

/** Last among the items already in `parentId`, where a drop or a new item goes. */
export function nextPosition(tree: NoteTree, parentId: string | null): number {
  return (
    (tree.children.get(parentId) ?? []).reduce(
      (max, item) => Math.max(max, item.wire.position),
      0,
    ) + 1
  );
}

/** Every page inside a folder, at any depth. */
export function pagesInside(tree: NoteTree, folderId: string): number {
  let count = 0;
  for (const id of insideOf(tree, folderId)) {
    if (id !== folderId && !isFolder(tree.byId.get(id))) count += 1;
  }
  return count;
}
