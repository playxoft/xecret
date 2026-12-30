import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { blockCommands, filterCommands } from './editor/commands';
import { clearDraft, readDraft, writeDraft } from './drafts';

/**
 * Writing that never reached the server stays on the device until it does;
 * and the slash menu only opens for a command, never for "and / or".
 */

const entries = new Map<string, string>();
const fakeStorage = {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => void entries.set(key, value),
  removeItem: (key: string) => void entries.delete(key),
};

beforeEach(() => {
  entries.clear();
  (globalThis as { window?: unknown }).window = { localStorage: fakeStorage };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const draft = (savedAt: string) => ({
  keyVersion: 2,
  revision: 7,
  encTitle: 'xk2.gcm.title',
  encBody: 'xk2.gcm.body',
  savedAt,
});

describe('unsaved writing on this device', () => {
  it('is kept per page until it is cleared', () => {
    writeDraft('page-a', draft(new Date().toISOString()));
    expect(readDraft('page-a')).toMatchObject({ keyVersion: 2, revision: 7 });
    expect(readDraft('page-b')).toBeNull();
    clearDraft('page-a');
    expect(readDraft('page-a')).toBeNull();
  });

  it('is dropped after two weeks, and when it is not a draft at all', () => {
    writeDraft('old', draft(new Date(Date.now() - 15 * 24 * 3_600_000).toISOString()));
    expect(readDraft('old')).toBeNull();
    entries.set('xecret.notes.draft.v1.broken', '{"keyVersion":"two"}');
    expect(readDraft('broken')).toBeNull();
  });
});

describe('the slash menu', () => {
  const commands = blockCommands({ insertImage: () => {}, insertAttachment: () => {} });
  const ids = (query: string) => filterCommands(commands, query).map((command) => command.id);

  it('matches the start of a word, not the middle', () => {
    expect(ids('pass')).toContain('secret');
    expect(ids('or')).not.toContain('secret');
    expect(ids('head')).toEqual(expect.arrayContaining(['h1', 'h2', 'h3']));
  });
});
