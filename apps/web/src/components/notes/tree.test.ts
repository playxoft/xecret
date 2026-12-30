import { describe, expect, it } from 'vitest';

import {
  buildTree,
  canAddFolderInside,
  canMoveInto,
  folderHeight,
  folderLevel,
  foldersAbove,
  insideOf,
  nextPosition,
  pagesInside,
} from './tree';
import type { NotePageItem } from './types';

/**
 * The sidebar offers only the moves the server would accept: pages and
 * folders go into folders, never into pages or into themselves, and folders
 * nest five levels deep at most, counting the folders inside a moved one.
 */

let made = 0;
function item(id: string, kind: 'page' | 'folder', parentId: string | null = null): NotePageItem {
  made += 1;
  return {
    wire: {
      id,
      kind,
      parentId,
      position: made,
      keyVersion: 1,
      notebookKeyVersion: 1,
      wrappedKey: 'xk2',
      encTitle: 'xk2',
      revision: 1,
      pinned: false,
      relock: false,
      rekeyDue: false,
      escrowed: false,
      bodyBytes: 0,
      deletedAt: null,
      createdAt: `2026-12-30T00:00:${String(made).padStart(2, '0')}Z`,
      updatedAt: '2026-12-30T00:00:00Z',
      grant: null,
    },
    title: { title: id, icon: null },
    locked: false,
  } as NotePageItem;
}

/** f1 › f2 › f3 › f4 › f5, a page in f5, and a top-level page and folder. */
function chain() {
  return buildTree([
    item('f1', 'folder'),
    item('f2', 'folder', 'f1'),
    item('f3', 'folder', 'f2'),
    item('f4', 'folder', 'f3'),
    item('f5', 'folder', 'f4'),
    item('deep', 'page', 'f5'),
    item('loose', 'page'),
    item('other', 'folder'),
    item('inner', 'folder', 'other'),
  ]);
}

describe('the notes tree', () => {
  it('shows folders before pages, and an item whose parent is not a folder at the top', () => {
    const tree = buildTree([
      item('a-page', 'page'),
      item('a-folder', 'folder'),
      item('orphan', 'page', 'a-page'),
      item('lost', 'page', 'not-listed'),
    ]);
    expect(tree.children.get(null)?.map((entry) => entry.wire.id)).toEqual([
      'a-folder',
      'a-page',
      'orphan',
      'lost',
    ]);
  });

  it('measures levels and heights', () => {
    const tree = chain();
    expect(folderLevel(tree, 'f1')).toBe(1);
    expect(folderLevel(tree, 'f5')).toBe(5);
    expect(folderHeight(tree, 'f1')).toBe(5);
    expect(folderHeight(tree, 'other')).toBe(2);
    expect(foldersAbove(tree, 'deep').map((entry) => entry.wire.id)).toEqual([
      'f1',
      'f2',
      'f3',
      'f4',
      'f5',
    ]);
    expect(pagesInside(tree, 'f1')).toBe(1);
    expect([...insideOf(tree, 'f4')].sort()).toEqual(['deep', 'f4', 'f5']);
  });

  it('never puts anything inside a page or inside itself', () => {
    const tree = chain();
    expect(canMoveInto(tree, 'deep', 'loose')).toBe(false);
    expect(canMoveInto(tree, 'f1', 'f3')).toBe(false);
    expect(canMoveInto(tree, 'f2', 'f2')).toBe(false);
    expect(canMoveInto(tree, 'deep', null)).toBe(true);
  });

  it('keeps folders five levels deep, counting what a moved folder holds', () => {
    const tree = chain();
    expect(canAddFolderInside(tree, 'f4')).toBe(true);
    expect(canAddFolderInside(tree, 'f5')).toBe(false);
    // A page goes anywhere, even into the fifth level.
    expect(canMoveInto(tree, 'loose', 'f5')).toBe(true);
    // "other" spans two levels: under f3 it reaches five, under f4 six.
    expect(canMoveInto(tree, 'other', 'f3')).toBe(true);
    expect(canMoveInto(tree, 'other', 'f4')).toBe(false);
  });

  it('puts a new or dropped item last', () => {
    const tree = chain();
    const last = Math.max(...(tree.children.get(null) ?? []).map((entry) => entry.wire.position));
    expect(nextPosition(tree, null)).toBe(last + 1);
    expect(nextPosition(tree, 'f5')).toBeGreaterThan(0);
  });
});
