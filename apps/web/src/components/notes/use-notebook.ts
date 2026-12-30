'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import { uuidv7 } from '@xecret/core/ids';
import { useVaultKeys } from '@/components/vault';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import * as notesApi from './notes-api';
import { decryptTitle, newPage, pageKey, rememberPageKey, sealPageFor } from './notes-crypto';
import type {
  NotebookWire,
  NoteBody,
  NotePageItem,
  NotesTarget,
  NoteTitle,
  NoteUsage,
  OrgListResponse,
  OrgSettings,
  PageSummaryWire,
  PersonalListResponse,
} from './types';

/**
 * A notebook, loaded and opened: every page's title decrypted in this browser,
 * the plan's usage, and the actions that change the tree.
 *
 * ── The states a notebook can be in ──
 *  - `choose`: a person who has never chosen between recoverable and private,
 *    or an organisation whose owner or admin has not yet.
 *  - `waiting`: an organisation nobody has set up, seen by a member who cannot.
 *  - `recover`: the notebook key is sealed to a vault that was reset. A
 *    recoverable notebook asks the server to seal it again; a private one can
 *    only come back with the old vault, inside its seven days.
 *  - `ready`: open.
 */

export type NotebookStatus =
  | { kind: 'loading' }
  | { kind: 'error'; error: unknown }
  | { kind: 'choose' }
  | { kind: 'waiting' }
  | { kind: 'recover'; mode: 'recoverable' | 'private' }
  | { kind: 'ready' };

export interface Notebook {
  target: NotesTarget;
  status: NotebookStatus;
  notebook: NotebookWire | null;
  settings: OrgSettings | null;
  canManageSettings: boolean;
  pages: NotePageItem[];
  trash: NotePageItem[];
  usage: NoteUsage | null;
  /** True while a refresh runs behind what is on screen. */
  refreshing: boolean;
  reload: () => Promise<void>;
  loadTrash: () => Promise<void>;
  /** Creates a page, or a folder, and answers its id once the listing has it. */
  createPage: (input: {
    parentId: string | null;
    kind?: 'page' | 'folder';
    title?: NoteTitle;
    body?: NoteBody;
  }) => Promise<string>;
  /** Puts a just-saved title on the listing without a reload. */
  setLocalTitle: (pageId: string, title: NoteTitle) => void;
  vault: VaultKeyMaterial | null;
}

/** Seals a new page in an organisation folder to everybody the folder is shared with. */
async function shareLikeFolder(
  orgId: string,
  folderId: string,
  pageId: string,
  key: Uint8Array,
  vault: VaultKeyMaterial,
): Promise<void> {
  const { grants } = await notesApi.listGrants(orgId, folderId);
  const others = grants.filter(
    (grant) => grant.userId !== vault.userId && grant.publicKey !== null,
  );
  if (others.length === 0) return;
  await notesApi.writeGrants(
    orgId,
    pageId,
    await Promise.all(
      others.map(async (grant) => ({
        userId: grant.userId,
        role: grant.role,
        keyVersion: 1,
        sealedKey: await sealPageFor(pageId, 1, key as Uint8Array<ArrayBuffer>, {
          userId: grant.userId,
          publicKey: grant.publicKey!,
        }),
        sealedTo: grant.publicKey!,
      })),
    ),
  );
}

const LOCKED_TITLE: NoteTitle = { title: 'Cannot be opened', icon: '🔒' };

async function openTitles(
  vault: VaultKeyMaterial,
  pages: PageSummaryWire[],
  notebook: NotebookWire | null,
): Promise<NotePageItem[]> {
  const items: NotePageItem[] = [];
  // In chunks, so a large notebook keeps the page responsive while it opens.
  for (let start = 0; start < pages.length; start += 50) {
    const chunk = pages.slice(start, start + 50);
    const opened = await Promise.all(
      chunk.map(async (wire): Promise<NotePageItem> => {
        try {
          const key = await pageKey(vault, wire, notebook);
          const title = await decryptTitle(
            key,
            { pageId: wire.id, keyVersion: wire.keyVersion },
            wire.encTitle,
          );
          return { wire, title, locked: false };
        } catch {
          return { wire, title: LOCKED_TITLE, locked: true };
        }
      }),
    );
    items.push(...opened);
  }
  return items;
}

/** Everything one load of a notebook learns, before any of it is put on screen. */
interface Loaded {
  status: NotebookStatus;
  notebook: NotebookWire | null;
  settings: OrgSettings | null;
  canManageSettings: boolean;
  pages: NotePageItem[];
  usage: NoteUsage | null;
}

/**
 * Reads a notebook and opens every title. Pure but for the network and the
 * crypto: nothing here touches React state, so it can run from an effect and
 * from an event handler alike.
 */
async function fetchNotebook(vault: VaultKeyMaterial, target: NotesTarget): Promise<Loaded> {
  if (target.kind === 'personal') {
    const listing = await notesApi.listAll<PersonalListResponse>(target, false);
    const base = {
      notebook: listing.notebook,
      settings: null,
      canManageSettings: false,
      usage: listing.usage,
    };
    if (listing.notebook === null) return { ...base, status: { kind: 'choose' }, pages: [] };
    if (!listing.notebook.sealedToCurrent) {
      return {
        ...base,
        status: { kind: 'recover', mode: listing.notebook.recoveryMode },
        pages: [],
      };
    }
    const pages = await openTitles(vault, listing.pages, listing.notebook);
    return { ...base, status: { kind: 'ready' }, pages };
  }

  const listing = await notesApi.listAll<OrgListResponse>(target, false);
  const base = {
    notebook: null,
    settings: listing.settings,
    canManageSettings: listing.canManageSettings,
    usage: listing.usage,
  };
  if (listing.settings === null) {
    return {
      ...base,
      status: { kind: listing.canManageSettings ? 'choose' : 'waiting' },
      pages: [],
    };
  }
  const pages = await openTitles(vault, listing.pages, null);
  return { ...base, status: { kind: 'ready' }, pages };
}

export function useNotebook(target: NotesTarget): Notebook {
  const vault = useVaultKeys();
  const [loaded, setLoaded] = useState<(Loaded & { key: string }) | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const [trash, setTrash] = useState<NotePageItem[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  // Fixed for the life of the hook: `target` is a new object every render, and
  // each notebook's screen is its own mount (the organisation page is keyed by
  // the organisation), so the first one is the one this hook serves.
  const [stableTarget] = useState(target);
  const targetKey = stableTarget.kind === 'personal' ? 'personal' : `org:${stableTarget.orgId}`;

  // The first read, and a fresh one whenever the vault or the notebook changes.
  // State is written only in the promise's callbacks, never in the effect
  // itself, as `useApiResource` does it.
  useEffect(() => {
    if (vault === null) return;
    let cancelled = false;
    fetchNotebook(vault, stableTarget)
      .then((result) => {
        if (!cancelled) setLoaded({ ...result, key: targetKey });
      })
      .catch((error: unknown) => {
        if (!cancelled) setFailure({ key: targetKey, error });
      });
    return () => {
      cancelled = true;
    };
  }, [vault, stableTarget, targetKey]);

  const reload = useCallback(async () => {
    if (vault === null) return;
    setRefreshing(true);
    try {
      const result = await fetchNotebook(vault, stableTarget);
      setLoaded({ ...result, key: targetKey });
      setFailure(null);
    } catch (error) {
      setFailure({ key: targetKey, error });
    } finally {
      setRefreshing(false);
    }
  }, [vault, stableTarget, targetKey]);

  const current = loaded?.key === targetKey ? loaded : null;
  const failed = failure?.key === targetKey ? failure : null;
  const status: NotebookStatus =
    failed !== null && current === null
      ? { kind: 'error', error: failed.error }
      : (current?.status ?? { kind: 'loading' });
  const notebook = current?.notebook ?? null;
  const settings = current?.settings ?? null;
  const pages = useMemo(() => current?.pages ?? [], [current]);

  const loadTrash = useCallback(async () => {
    if (vault === null) return;
    const listing = await notesApi.listAll<PersonalListResponse | OrgListResponse>(
      stableTarget,
      true,
    );
    setTrash(await openTitles(vault, listing.pages, notebook));
  }, [vault, stableTarget, notebook]);

  const createPage = useCallback<Notebook['createPage']>(
    async ({ parentId, kind, title, body }) => {
      if (vault === null) throw new Error('Unlock your vault first.');
      const id = uuidv7();
      const siblings = pages.filter((page) => page.wire.parentId === parentId);
      const position = siblings.reduce((max, page) => Math.max(max, page.wire.position), 0) + 1;
      const material = await newPage({
        vault,
        target: stableTarget,
        pageId: id,
        ...(kind === 'folder' ? { kind } : {}),
        parentId,
        position,
        title: title ?? { title: '', icon: null },
        ...(body === undefined ? {} : { body }),
        notebook,
        escrow: stableTarget.kind === 'org' && settings?.recoveryMode === 'recoverable',
      });
      await notesApi.createPage(stableTarget, material.body);
      rememberPageKey(vault, id, 1, material.pageKey);
      if (stableTarget.kind === 'org' && parentId !== null) {
        // Made in a folder shared with others: shared with them too, with the
        // role they hold on the folder. Best effort — the page exists either
        // way, and can be shared by hand.
        await shareLikeFolder(stableTarget.orgId, parentId, id, material.pageKey, vault).catch(
          () => undefined,
        );
      }
      await reload();
      return id;
    },
    [vault, stableTarget, pages, notebook, settings, reload],
  );

  const setLocalTitle = useCallback((pageId: string, title: NoteTitle) => {
    setLoaded((state) =>
      state === null
        ? state
        : {
            ...state,
            pages: state.pages.map((page) => (page.wire.id === pageId ? { ...page, title } : page)),
          },
    );
  }, []);

  return {
    target: stableTarget,
    status,
    notebook,
    settings,
    canManageSettings: current?.canManageSettings ?? false,
    pages,
    trash,
    usage: current?.usage ?? null,
    refreshing,
    reload,
    loadTrash,
    createPage,
    setLocalTitle,
    vault,
  };
}
