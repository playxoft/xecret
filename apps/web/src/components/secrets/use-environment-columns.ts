'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, isApiError } from '@/lib/api';
import { apiPath, withQuery } from '@/app/(dashboard)/_lib/paths';
import { readEnvironmentKeyState } from '@/components/envkeys';
import type { EnvKeyUnavailable, SecretIo } from '@/components/envkeys';
import { listOverrides } from '@/components/overrides/override-crypto';
import type { Environment } from '@/components/projects/types';
import { useVaultKeys } from '@/components/vault';
import type { VaultKeyMaterial } from '@/components/vault/key-store';
import type { EnvironmentTarget } from './environment-target';
import type { SecretListResponse, SecretSummary } from './types';
import { withOpenedNotes } from './use-opened-notes';

/**
 * What the stacked view knows about each environment on screen.
 * Each environment is still called a column here: one source of listings, keys
 * and values per environment, whichever way the screen lays them out.
 *
 * ── Three requests per environment, all on the reader's word ──
 * For each column: the masked listing (`GET …/secrets`, names and metadata, no
 * value), the key state (`GET …/keys`, opened in this browser when this
 * account holds a grant), and, in an end-to-end encrypted environment, the
 * names of the reader's own personal overrides (`GET …/overrides`, names and
 * ciphertext, never opened here). Nothing is decrypted by putting an
 * environment on screen; values arrive one at a time through the audited
 * reveal, or a whole environment at a time through `loadValues`, which is one
 * audited `pull` per environment.
 *
 * They are made when a column appears, again when the vault locks or unlocks
 * (a key may now open, or no longer), and when something on this page wrote to
 * that environment. Never on a timer: the database behind them is on a plan
 * where a poll from every open tab would be the largest load it carries.
 *
 * ── The key state goes through the screen's own door ──
 * `readEnvironmentKeyState` is what the single-environment page uses, and it
 * checks the encryption mode against what this browser has already seen before
 * believing it. A column that skipped that check could be told by a server
 * that an end-to-end encrypted environment had become a server-side one, and
 * would then send it values in plaintext. A refused downgrade is a locked
 * column, with that reason.
 *
 * ── One environment's trouble is its own ──
 * A refusal to read production does not disturb staging: the column says "No
 * access" and the others are as they were. A refetch that fails keeps the
 * listing it had and says so, rather than blanking cells that were correct a
 * moment ago.
 */

/** The API clamps `limit` to 200; most environments arrive in one request. */
const PAGE_SIZE = 200;

/** Where a column's listing stands. */
export type ColumnStatus =
  /** Nothing has arrived yet. */
  | 'loading'
  /** The listing is here. */
  | 'ready'
  /** The server will not show this environment to this person (403 or 404). */
  | 'denied'
  /** The listing could not be read for another reason. Anything read before is kept. */
  | 'failed';

/**
 * Why values cannot be read or written in a column whose names can.
 *
 * The key state's own reasons, plus `error` for a key state that could not be
 * read at all.
 */
export type ColumnLock = EnvKeyUnavailable | 'error';

export interface EnvironmentColumn extends EnvironmentTarget {
  /** The environment this one inherits from, by slug, or `null`. */
  parent: string | null;
  encryptionMode: string;
  status: ColumnStatus;
  /** How this environment's values are read and written; `null` while locked or loading. */
  io: SecretIo | null;
  /** Why `io` is `null` although the key state was read; `null` otherwise. */
  lock: ColumnLock | null;
  byName: ReadonlyMap<string, SecretSummary>;
  /**
   * Whether the environment holds more than the page read. Past it, "not set
   * here" is a horizon rather than a fact, and the editor says so.
   */
  truncated: boolean;
  /** Plaintexts from `loadValues`, name to value; `null` until then and after a write. */
  values: Readonly<Record<string, string>> | null;
  /** Names the reader has a personal override for here; `null` where unknown or not applicable. */
  overrides: ReadonlySet<string> | null;
}

/** What the hook holds for one column. Exported for `applyColumnRead`'s tests. */
export interface Entry {
  status: ColumnStatus;
  io: SecretIo | null;
  lock: ColumnLock | null;
  byName: ReadonlyMap<string, SecretSummary>;
  truncated: boolean;
  values: Readonly<Record<string, string>> | null;
  overrides: ReadonlySet<string> | null;
}

export const EMPTY: Entry = {
  status: 'loading',
  io: null,
  lock: null,
  byName: new Map(),
  truncated: false,
  values: null,
  overrides: null,
};

export interface EnvironmentColumns {
  columns: readonly EnvironmentColumn[];
  /** Re-reads these environments, or every one; plaintexts already pulled are kept. */
  reload: (slugs?: readonly string[]) => void;
  /**
   * Forgets these environments' plaintexts and re-reads them.
   *
   * What a write calls. A snapshot that outlives a write to the value it
   * describes puts the replaced credential back on screen, on the clipboard and
   * into the next edit's seed. One call rather than two at each site, because
   * a site that remembered only the second half is the bug itself.
   */
  reloadFresh: (slugs?: readonly string[]) => void;
  /** Pulls every column that can be opened and has no snapshot yet: one audited read each. */
  loadValues: () => void;
  /** Drops these columns' plaintexts, or every column's, and abandons pulls in flight. */
  forgetValues: (slugs?: readonly string[]) => void;
  /** Whether a `loadValues` pull is still arriving. */
  loadingValues: boolean;
}

export function useEnvironmentColumns(
  orgId: string,
  projectId: string,
  environments: readonly Environment[],
): EnvironmentColumns {
  const vault = useVaultKeys();
  const [entries, setEntries] = useState<Readonly<Record<string, Entry>>>({});
  const [pulling, setPulling] = useState<ReadonlySet<string>>(new Set());

  // A string, because the identity of an array prop changes on every render of
  // the parent, and as an effect dependency that is an endless fetch.
  const key = environments
    .map((environment) => `${environment.slug}:${environment.encryptionMode}`)
    .join(',');

  /** The environments as of this render, for callbacks that outlive it. */
  const latest = useRef(environments);
  useEffect(() => {
    latest.current = environments;
  });

  // Adjusted during render rather than in an effect, so an environment taken
  // off the page has nothing of its own drawn for even a frame after.
  const [renderedKey, setRenderedKey] = useState(key);
  if (renderedKey !== key) {
    setRenderedKey(key);
    setEntries((current) => {
      const next: Record<string, Entry> = {};
      for (const environment of environments) {
        const kept = current[environment.slug];
        if (kept !== undefined) next[environment.slug] = kept;
      }
      return next;
    });
  }

  /** Each column's read in flight, so a newer one replaces it rather than racing it. */
  const inflight = useRef(new Map<string, AbortController>());
  /** Which columns have been asked for, and under which vault. */
  const requested = useRef(new Map<string, VaultKeyMaterial | null>());
  /** Each column's pull in flight. */
  const pulls = useRef(new Map<string, AbortController>());

  const start = useCallback(
    (environment: Environment, vaultNow: VaultKeyMaterial | null) => {
      const slug = environment.slug;
      inflight.current.get(slug)?.abort();
      const controller = new AbortController();
      inflight.current.set(slug, controller);

      void readColumn(
        { orgId, projectId, envSlug: slug },
        environment.encryptionMode,
        vaultNow,
        controller.signal,
      ).then((read) => {
        if (controller.signal.aborted || read === null) return;
        if (inflight.current.get(slug) === controller) inflight.current.delete(slug);
        setEntries((current) => ({
          ...current,
          [slug]: applyColumnRead(current[slug] ?? EMPTY, read),
        }));
      });
    },
    [orgId, projectId],
  );

  useEffect(() => {
    const wanted = new Set(latest.current.map((environment) => environment.slug));
    for (const environment of latest.current) {
      const asked = requested.current.has(environment.slug);
      if (asked && requested.current.get(environment.slug) === vault) continue;
      requested.current.set(environment.slug, vault);
      start(environment, vault);
    }
    for (const slug of [...requested.current.keys()]) {
      if (wanted.has(slug)) continue;
      requested.current.delete(slug);
      inflight.current.get(slug)?.abort();
      inflight.current.delete(slug);
      pulls.current.get(slug)?.abort();
      pulls.current.delete(slug);
    }
  }, [key, vault, start]);

  // Everything in flight belongs to the page that asked. Leaving abandons it,
  // and forgets what was asked for, so a remount asks again.
  useEffect(() => {
    const inflightNow = inflight.current;
    const pullsNow = pulls.current;
    const requestedNow = requested.current;
    return () => {
      for (const controller of inflightNow.values()) controller.abort();
      for (const controller of pullsNow.values()) controller.abort();
      inflightNow.clear();
      pullsNow.clear();
      requestedNow.clear();
    };
  }, []);

  const reload = useCallback(
    (slugs?: readonly string[]) => {
      for (const environment of latest.current) {
        if (slugs !== undefined && !slugs.includes(environment.slug)) continue;
        start(environment, vault);
      }
    },
    [start, vault],
  );

  const forgetValues = useCallback((slugs?: readonly string[]) => {
    for (const [slug, controller] of pulls.current) {
      if (slugs !== undefined && !slugs.includes(slug)) continue;
      controller.abort();
      pulls.current.delete(slug);
    }
    setPulling((current) => {
      if (current.size === 0) return current;
      const next = new Set(
        [...current].filter((slug) => slugs !== undefined && !slugs.includes(slug)),
      );
      return next;
    });
    setEntries((current) => {
      let changed = false;
      const next: Record<string, Entry> = {};
      for (const [slug, entry] of Object.entries(current)) {
        if (entry.values === null || (slugs !== undefined && !slugs.includes(slug))) {
          next[slug] = entry;
          continue;
        }
        changed = true;
        // A new object, so the plaintexts are not left reachable through the
        // previous one.
        next[slug] = { ...entry, values: null };
      }
      return changed ? next : current;
    });
  }, []);

  const reloadFresh = useCallback(
    (slugs?: readonly string[]) => {
      forgetValues(slugs);
      reload(slugs);
    },
    [forgetValues, reload],
  );

  const loadValues = useCallback(() => {
    for (const slug of columnsToPull(entries, pulls.current)) {
      const entry = entries[slug];
      if (entry?.io == null) continue;

      const controller = new AbortController();
      pulls.current.set(slug, controller);
      setPulling((current) => new Set(current).add(slug));

      entry.io
        .pull({ signal: controller.signal })
        .then((values) => {
          if (controller.signal.aborted) return;
          setEntries((current) => {
            const previous = current[slug];
            if (previous === undefined) return current;
            return { ...current, [slug]: { ...previous, values } };
          });
        })
        .catch(() => {
          // Silent here: each cell keeps its own eye, which reports its own
          // reason where the reader is looking.
        })
        .finally(() => {
          if (pulls.current.get(slug) === controller) pulls.current.delete(slug);
          setPulling((current) => {
            if (!current.has(slug)) return current;
            const next = new Set(current);
            next.delete(slug);
            return next;
          });
        });
    }
  }, [entries]);

  const columns = useMemo(
    () =>
      environments.map((environment): EnvironmentColumn => {
        const entry = entries[environment.slug] ?? EMPTY;
        return {
          slug: environment.slug,
          name: environment.name,
          isProduction: environment.isProduction,
          parent: environment.parent ?? null,
          encryptionMode: environment.encryptionMode,
          ...entry,
        };
      }),
    [environments, entries],
  );

  return {
    columns,
    reload,
    reloadFresh,
    loadValues,
    forgetValues,
    loadingValues: pulling.size > 0,
  };
}

/**
 * The environments a "Reveal all", or turning on "Reveal on hover", pulls:
 * each one whose key is open here, once. Not one that already holds a
 * snapshot, and not one whose pull is still arriving, so pressing both
 * controls, or one of them twice, is still one audited `pull` per environment.
 */
export function columnsToPull(
  entries: Readonly<Record<string, Pick<Entry, 'io' | 'values'>>>,
  inFlight: { has: (slug: string) => boolean },
): string[] {
  return Object.entries(entries)
    .filter(([slug, entry]) => entry.io !== null && entry.values === null && !inFlight.has(slug))
    .map(([slug]) => slug);
}

/**
 * A "Reveal all" snapshot, kept only where it still describes the listing.
 *
 * A value is dropped when its key is gone, when the key of that name is now a
 * different secret (another was renamed onto it), or when its version moved
 * (somebody rotated it, from here or from the CLI). What is left is a value
 * read for exactly the version the listing now shows. Returns `null` when
 * nothing is left, and the same object when nothing changed.
 */
export function pruneSnapshot(
  values: Readonly<Record<string, string>> | null,
  previous: ReadonlyMap<string, Pick<SecretSummary, 'id' | 'version'>>,
  next: ReadonlyMap<string, Pick<SecretSummary, 'id' | 'version'>>,
): Readonly<Record<string, string>> | null {
  if (values === null) return null;
  let changed = false;
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    const before = previous.get(name);
    const now = next.get(name);
    if (
      before === undefined ||
      now === undefined ||
      before.id !== now.id ||
      before.version !== now.version
    ) {
      changed = true;
      continue;
    }
    kept[name] = value;
  }
  if (!changed) return values;
  return Object.keys(kept).length === 0 ? null : kept;
}

/**
 * Merges one column's read into what the hook holds for it.
 *
 *  - A refused read is "No access", with nothing of the column kept.
 *  - A failed read keeps the listing that is still good, with the reason, and
 *    takes the key state as just read: if that now says the column cannot be
 *    used, the cells lock with the heading.
 *  - A good read replaces the listing, and keeps only the part of a snapshot
 *    that still matches it (`pruneSnapshot`).
 */
export function applyColumnRead(previous: Entry, read: ColumnRead): Entry {
  if (read.status === 'denied') return { ...EMPTY, status: 'denied' };
  if (read.status === 'failed') {
    return { ...previous, status: 'failed', io: read.keys.io, lock: read.keys.lock };
  }
  return {
    status: 'ready',
    io: read.io,
    lock: read.lock,
    byName: read.byName,
    truncated: read.truncated,
    overrides: read.overrides,
    values: pruneSnapshot(previous.values, previous.byName, read.byName),
  };
}

/** One column's read, before it is merged with what was already there. */
export type ColumnRead =
  | { status: 'denied' }
  | { status: 'failed'; keys: Pick<Entry, 'io' | 'lock'> }
  | {
      status: 'ready';
      io: SecretIo | null;
      lock: ColumnLock | null;
      byName: ReadonlyMap<string, SecretSummary>;
      truncated: boolean;
      overrides: ReadonlySet<string> | null;
    };

/**
 * The three reads for one environment, together, so a cell never renders one
 * environment's names against another moment's key. `null` once aborted.
 */
async function readColumn(
  target: { orgId: string; projectId: string; envSlug: string },
  encryptionMode: string,
  vault: VaultKeyMaterial | null,
  signal: AbortSignal,
): Promise<ColumnRead | null> {
  const { orgId, projectId, envSlug } = target;
  const [listing, keyState, overrides] = await Promise.allSettled([
    api.get<SecretListResponse>(
      withQuery(apiPath.secrets(orgId, projectId, envSlug), { limit: PAGE_SIZE }),
      { signal },
    ),
    readEnvironmentKeyState(target, vault, signal),
    encryptionMode === 'e2ee' ? listOverrides(target, { signal }) : Promise.resolve(null),
  ]);
  if (signal.aborted) return null;

  let io: SecretIo | null = null;
  let lock: ColumnLock | null = null;
  if (keyState.status === 'fulfilled' && keyState.value !== null) {
    const state = keyState.value;
    if (state.status === 'open' || state.status === 'server') io = state.io;
    else if (state.status === 'unavailable') lock = state.reason;
    else if (state.status === 'error') lock = 'error';
  } else {
    lock = 'error';
  }

  if (listing.status === 'rejected') {
    const cause: unknown = listing.reason;
    // 403 and 404 both mean "not for you" here, made deliberately hard to tell
    // apart by the API, so both are "No access". Production with no grant is
    // the common case, and it is an answer, not a fault.
    if (isApiError(cause) && (cause.code === 'forbidden' || cause.code === 'not_found')) {
      return { status: 'denied' };
    }
    // The key state as just read, whatever it says: a column whose key read
    // now says it must not be used locks, as its heading does, rather than
    // keeping an IO from an earlier read.
    return { status: 'failed', keys: { io, lock } };
  }

  // Each note made readable by that environment's own key. Where there is no
  // key, or opening fails, each sealed note is marked `sealed` rather than
  // shown as absent.
  const sealed = withOpenedNotes(listing.value.data, new Map());
  const opened = io === null ? sealed : await io.openNotes(listing.value.data).catch(() => sealed);
  if (signal.aborted) return null;

  return {
    status: 'ready',
    io,
    lock,
    byName: new Map(opened.map((secret) => [secret.name, secret])),
    truncated: listing.value.nextCursor !== null,
    overrides:
      overrides.status === 'fulfilled' && overrides.value !== null
        ? new Set(overrides.value.overrides.map((entry) => entry.name))
        : null,
  };
}
