import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@xecret/core/ids';
import { createTestDatabase, TEST_DATABASE_TIMEOUT_MS } from '../testing/pglite';
import type { TestDatabase } from '../testing/pglite';
import {
  beginNotebookRekey,
  countLiveNotePages,
  createNotebook,
  deleteNotebook,
  findNotebook,
  findNotePage,
  finishNotebookRekey,
  forgetNoteObjectDeletions,
  insertNoteFile,
  insertNotePage,
  insertShareLink,
  listNotePageGrants,
  listNotePages,
  makeNotebookRecoverable,
  markNoteFilesReferenced,
  moveNotePage,
  noteStorageBytes,
  ownedOrganizationEntitlementRows,
  pagesRestoredWith,
  countLiveNoteFolders,
  countNoteKinds,
  purgeNotePage,
  purgeNotesData,
  reserveShareAttempt,
  releaseShareAttempt,
  endShareLink,
  shareLinkStillAllowed,
  rekeyOrgPage,
  rekeyPersonalPage,
  removeMemberNoteGrants,
  setNotePageGrantRole,
  setOrgPageEscrow,
  insertNoteVersion,
  removeNotePageGrant,
  restoreNotePage,
  saveNoteOrgSettings,
  spendShareView,
  takeNoteObjectDeletions,
  trashNotePage,
  updateNotePageContent,
  upsertNotePageGrants,
} from './notes';
import type { NoteSpace } from './notes';
import { RepositoryError } from './shared';

/**
 * Secret Notes (migration 0039) against a real PostgreSQL: the constraints that
 * keep a notebook's mode honest, the tree, the Trash, the revision check, the
 * grants, the quota, the deletion queue the triggers fill, and the one-time
 * link's view counter.
 */

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase();
}, TEST_DATABASE_TIMEOUT_MS);

afterAll(async () => {
  await t.close();
});

const ascii = (value: string) => new TextEncoder().encode(value);
const key32 = () => new Uint8Array(32).fill(7);

/** An account with a vault whose public key is `key32()`, which every box here claims. */
async function user(): Promise<string> {
  const id = randomUUID();
  await t.pg.query(
    `insert into users (id, workos_user_id, email, email_verified) values ($1, $2, $3, true)`,
    [id, `user_${id.slice(0, 8)}`, `notes-${id.slice(0, 8)}@example.com`],
  );
  await t.pg.query(
    `insert into user_keys
       (user_id, enc_public_key, enc_private_key_enc, sign_public_key, sign_private_key_enc,
        kdf_salt, kdf_params, unlock_verifier_hash, uk_unlock_verifier_hash)
     values ($1, $2, $3, $4, $3, $5, $6, $4, $4)`,
    [
      id,
      key32(),
      ascii('xk2.gcm.private'),
      new Uint8Array(32),
      new Uint8Array(16),
      JSON.stringify({ alg: 'argon2id', v: 19, m: 19456, t: 1, p: 1, len: 32 }),
    ],
  );
  return id;
}

async function org(ownerId: string): Promise<string> {
  const orgId = randomUUID();
  await t.pg.query(
    `insert into organizations (id, name, slug, created_by) values ($1, 'Acme', $2, $3)`,
    [orgId, `n-${orgId.slice(0, 8)}`, ownerId],
  );
  await t.pg.query(
    `insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, 'owner')`,
    [randomUUID(), orgId, ownerId],
  );
  return orgId;
}

async function join(orgId: string, userId: string, role = 'developer'): Promise<void> {
  await t.pg.query(`insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, $4)`, [
    randomUUID(),
    orgId,
    userId,
    role,
  ]);
}

async function personalPage(
  space: NoteSpace,
  overrides: Partial<{
    id: string;
    kind: 'page' | 'folder';
    parentId: string | null;
    notebookKeyVersion: number;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? uuidv7();
  await insertNotePage(t.db, space, {
    id,
    kind: overrides.kind ?? 'page',
    parentId: overrides.parentId ?? null,
    position: 0,
    encTitle: ascii('xk2.gcm.title'),
    encBody: ascii('xk2.gcm.body'),
    wrappedKey: ascii('xk2.gcm.key'),
    notebookKeyVersion: overrides.notebookKeyVersion ?? 1,
  });
  return id;
}

async function attempt(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (cause) {
    return cause instanceof RepositoryError ? cause.code : (cause as Error).message;
  }
}

describe('a notebook', () => {
  it('is one per person, and its mode always matches its escrow copy', async () => {
    const userId = await user();
    await createNotebook(t.db, {
      userId,
      recoveryMode: 'private',
      sealedKey: ascii('xk2.x25519.a'),
      sealedTo: key32(),
      escrow: null,
    });
    expect(
      await attempt(() =>
        createNotebook(t.db, {
          userId,
          recoveryMode: 'private',
          sealedKey: ascii('xk2.x25519.b'),
          sealedTo: key32(),
          escrow: null,
        }),
      ),
    ).toBe('conflict');

    // The database refuses a recoverable notebook with no escrow copy.
    const refused = await attempt(() =>
      t.pg.query(`update note_notebooks set recovery_mode = 'recoverable' where user_id = $1`, [
        userId,
      ]),
    );
    expect(refused).toMatch(/note_notebooks_escrow_check/);

    const recoverable = await makeNotebookRecoverable(t.db, userId, {
      keyVersion: 1,
      escrow: { ciphertext: ascii('c'), iv: ascii('i'), keyVersion: 1 },
    });
    expect(recoverable.recoveryMode).toBe('recoverable');
  });

  it('re-keys: the escrow goes at once, and the old generation stays until no page uses it', async () => {
    const userId = await user();
    const space: NoteSpace = { kind: 'personal', userId };
    await createNotebook(t.db, {
      userId,
      recoveryMode: 'recoverable',
      sealedKey: ascii('xk2.x25519.a'),
      sealedTo: key32(),
      escrow: { ciphertext: ascii('c'), iv: ascii('i'), keyVersion: 1 },
    });
    const pageId = await personalPage(space);

    const begun = await beginNotebookRekey(t.db, userId, {
      fromKeyVersion: 1,
      sealedKey: ascii('xk2.x25519.b'),
      sealedTo: key32(),
    });
    expect(begun).toMatchObject({
      recoveryMode: 'private',
      keyVersion: 2,
      previousKeyVersion: 1,
      escrowCiphertext: null,
    });

    // Not while a page is still under generation 1.
    expect(await attempt(() => finishNotebookRekey(t.db, userId))).toBe('conflict');
    // Nor may it become recoverable again half-way.
    expect(
      await attempt(() =>
        makeNotebookRecoverable(t.db, userId, {
          keyVersion: 2,
          escrow: { ciphertext: ascii('c'), iv: ascii('i'), keyVersion: 1 },
        }),
      ),
    ).toBe('conflict');

    // A save since the client read the page is not overwritten by the re-key.
    expect(
      await attempt(() =>
        rekeyPersonalPage(t.db, userId, pageId, {
          fromNotebookKeyVersion: 1,
          toNotebookKeyVersion: 2,
          expectedRevision: 7,
          wrappedKey: ascii('xk2.gcm.k2'),
          encTitle: ascii('xk2.gcm.t2'),
          encBody: ascii('xk2.gcm.b2'),
        }),
      ),
    ).toBe('conflict');

    await rekeyPersonalPage(t.db, userId, pageId, {
      fromNotebookKeyVersion: 1,
      toNotebookKeyVersion: 2,
      expectedRevision: 1,
      wrappedKey: ascii('xk2.gcm.k2'),
      encTitle: ascii('xk2.gcm.t2'),
      encBody: ascii('xk2.gcm.b2'),
    });
    const page = await findNotePage(t.db, space, pageId);
    expect(page).toMatchObject({ keyVersion: 2, notebookKeyVersion: 2, revision: 2 });

    const finished = await finishNotebookRekey(t.db, userId);
    expect(finished.previousKeyVersion).toBeNull();
  });

  it('starting again deletes every personal page and queues their objects', async () => {
    const userId = await user();
    const space: NoteSpace = { kind: 'personal', userId };
    await createNotebook(t.db, {
      userId,
      recoveryMode: 'private',
      sealedKey: ascii('xk2.x25519.a'),
      sealedTo: key32(),
      escrow: null,
    });
    const pageId = await personalPage(space);
    const fileId = uuidv7();
    await insertNoteFile(t.db, space, { id: fileId, pageId, kind: 'image', sizeBytes: 10 });

    expect(await deleteNotebook(t.db, userId)).toBe(1);
    expect(await findNotebook(t.db, userId)).toBeNull();
    expect(await takeNoteObjectDeletions(t.db, 1000)).toContain(`files/${fileId}`);
    await forgetNoteObjectDeletions(t.db, [`files/${fileId}`]);
  });
});

describe('personal pages', () => {
  it('are seen by their owner alone', async () => {
    const owner = await user();
    const stranger = await user();
    const pageId = await personalPage({ kind: 'personal', userId: owner });

    expect(await findNotePage(t.db, { kind: 'personal', userId: owner }, pageId)).not.toBeNull();
    expect(await findNotePage(t.db, { kind: 'personal', userId: stranger }, pageId)).toBeNull();
    expect(
      await listNotePages(t.db, { kind: 'personal', userId: stranger }, { trash: false }),
    ).toEqual([]);
  });

  it('save only from the revision they were opened at', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const pageId = await personalPage(space);

    const saved = await updateNotePageContent(t.db, space, pageId, {
      expectedRevision: 1,
      keyVersion: 1,
      encBody: ascii('xk2.gcm.new'),
    });
    expect(saved.revision).toBe(2);
    expect(
      await attempt(() =>
        updateNotePageContent(t.db, space, pageId, {
          expectedRevision: 1,
          keyVersion: 1,
          encBody: ascii('xk2.gcm.stale'),
        }),
      ),
    ).toBe('conflict');
    // Nor under a key generation that is not the page's.
    expect(
      await attempt(() =>
        updateNotePageContent(t.db, space, pageId, {
          expectedRevision: 2,
          keyVersion: 2,
          encBody: ascii('xk2.gcm.wrong-key'),
        }),
      ),
    ).toBe('conflict');
  });

  it('move in the tree, but never inside themselves', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const parent = await personalPage(space, { kind: 'folder' });
    const child = await personalPage(space, { kind: 'folder', parentId: parent });
    const grandchild = await personalPage(space, { kind: 'folder', parentId: child });

    expect(
      await attempt(() => moveNotePage(t.db, space, parent, { parentId: grandchild, position: 0 })),
    ).toBe('conflict');
    await moveNotePage(t.db, space, grandchild, { parentId: null, position: 1 });
    expect((await findNotePage(t.db, space, grandchild))?.parentId).toBeNull();

    // Nor under a folder of somebody else's.
    const foreign = await personalPage(
      { kind: 'personal', userId: await user() },
      { kind: 'folder' },
    );
    expect(
      await attempt(() => moveNotePage(t.db, space, child, { parentId: foreign, position: 0 })),
    ).toBe('notFound');
  });

  it('go inside folders only, never inside pages', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const page = await personalPage(space);
    const folder = await personalPage(space, { kind: 'folder' });

    expect(await attempt(() => personalPage(space, { parentId: page }))).toBe('conflict');
    expect(await attempt(() => personalPage(space, { kind: 'folder', parentId: page }))).toBe(
      'conflict',
    );
    const inside = await personalPage(space, { parentId: folder });
    expect(
      await attempt(() => moveNotePage(t.db, space, inside, { parentId: page, position: 0 })),
    ).toBe('conflict');
  });

  it('nest folders five deep, a moved folder bringing the folders inside it', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const levels: string[] = [];
    let parentId: string | null = null;
    for (let level = 1; level <= 5; level += 1) {
      parentId = await personalPage(space, { kind: 'folder', parentId });
      levels.push(parentId);
    }
    const [, , third, fourth, fifth] = levels as [string, string, string, string, string];

    // A sixth level is refused; a page in the fifth is fine.
    expect(await attempt(() => personalPage(space, { kind: 'folder', parentId: fifth }))).toBe(
      'conflict',
    );
    expect(await attempt(() => personalPage(space, { parentId: fifth }))).toBeNull();

    // A folder with one inside it is two levels: under the fourth it would make
    // six, under the third exactly five.
    const outer = await personalPage(space, { kind: 'folder' });
    await personalPage(space, { kind: 'folder', parentId: outer });
    expect(
      await attempt(() => moveNotePage(t.db, space, outer, { parentId: fourth, position: 0 })),
    ).toBe('conflict');
    expect(
      await attempt(() => moveNotePage(t.db, space, outer, { parentId: third, position: 0 })),
    ).toBeNull();
    expect(await countLiveNoteFolders(t.db, space)).toBe(7);
  });

  it('go to the Trash with everything beneath them, and come back as one set', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const parent = await personalPage(space, { kind: 'folder' });
    const child = await personalPage(space, { parentId: parent });
    await personalPage(space);

    expect(await trashNotePage(t.db, space, parent, space.userId)).toBe(2);
    expect(await countLiveNotePages(t.db, space)).toBe(1);
    expect(await countNoteKinds(t.db, [parent, child])).toEqual({ pages: 1, folders: 1 });
    expect((await listNotePages(t.db, space, { trash: true })).map((p) => p.id).sort()).toEqual(
      [parent, child].sort(),
    );

    const set = await pagesRestoredWith(t.db, space, parent);
    expect(set.sort()).toEqual([parent, child].sort());
    await restoreNotePage(t.db, space, set, parent);
    // Pages count towards the plan; the folder does not.
    expect(await countLiveNotePages(t.db, space)).toBe(2);
    expect(await countLiveNoteFolders(t.db, space)).toBe(1);
  });

  it('restored alone, come back at the top level when their parent is still in the Trash', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const parent = await personalPage(space, { kind: 'folder' });
    const child = await personalPage(space, { parentId: parent });
    await trashNotePage(t.db, space, child, space.userId);
    await trashNotePage(t.db, space, parent, space.userId);

    await restoreNotePage(t.db, space, await pagesRestoredWith(t.db, space, child), child);
    expect((await findNotePage(t.db, space, child))?.parentId).toBeNull();
  });

  it('deleted for good, queue their files and versions for the purge', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const pageId = await personalPage(space);
    const fileId = uuidv7();
    await insertNoteFile(t.db, space, { id: fileId, pageId, kind: 'attachment', sizeBytes: 100 });

    expect(await attempt(() => purgeNotePage(t.db, space, pageId))).toBe('notFound');
    await trashNotePage(t.db, space, pageId, space.userId);
    expect(await purgeNotePage(t.db, space, pageId)).toBe(1);

    const queued = await takeNoteObjectDeletions(t.db, 1000);
    expect(queued).toContain(`files/${fileId}`);
    await forgetNoteObjectDeletions(t.db, queued);
  });
});

describe('the storage quota', () => {
  it('counts every stored file until the purge deletes it', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const pageId = await personalPage(space);
    const named = uuidv7();
    const removed = uuidv7();
    await insertNoteFile(t.db, space, { id: named, pageId, kind: 'image', sizeBytes: 1000 });
    await insertNoteFile(t.db, space, { id: removed, pageId, kind: 'image', sizeBytes: 500 });

    // Uploads count before any save names them, and after one stops naming
    // them: otherwise a quota could be filled, forgotten, and filled again.
    // (On top of the page's own title and body, which count too.)
    const page = 'xk2.gcm.title'.length + 'xk2.gcm.body'.length;
    expect(await noteStorageBytes(t.db, space)).toBe(page + 1500);
    await markNoteFilesReferenced(t.db, pageId, [named]);
    expect(await noteStorageBytes(t.db, space)).toBe(page + 1500);

    await t.pg.query(
      `update note_files set unreferenced_since = now() - interval '25 hours' where id = $1`,
      [removed],
    );
    await purgeNotesData(t.db, new Date());
    expect(await noteStorageBytes(t.db, space)).toBe(page + 1000);
  });

  it('counts pages’ text towards storage, the Trash’s included, until it is purged', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const big = 'x'.repeat(10_000);
    const pageId = uuidv7();
    await insertNotePage(t.db, space, {
      id: pageId,
      parentId: null,
      position: 0,
      encTitle: ascii('t'),
      encBody: ascii(big),
      wrappedKey: ascii('xk2.gcm.key'),
      notebookKeyVersion: 1,
    });
    expect(await noteStorageBytes(t.db, space)).toBe(1 + big.length);
    // Trashed, it no longer counts as a page — but its bytes are still stored.
    await trashNotePage(t.db, space, pageId, space.userId);
    expect(await countLiveNotePages(t.db, space)).toBe(0);
    expect(await noteStorageBytes(t.db, space)).toBe(1 + big.length);
    await t.pg.query(
      `update note_pages set deleted_at = now() - interval '31 days' where id = $1`,
      [pageId],
    );
    await purgeNotesData(t.db, new Date());
    expect(await noteStorageBytes(t.db, space)).toBe(0);
  });

  it('keeps a file a kept version still shows', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const pageId = await personalPage(space);
    const fileId = uuidv7();
    await insertNoteFile(t.db, space, { id: fileId, pageId, kind: 'image', sizeBytes: 10 });
    await insertNoteVersion(t.db, {
      id: uuidv7(),
      pageId,
      keyVersion: 1,
      revision: 1,
      sizeBytes: 10,
      createdBy: space.userId,
      fileIds: [fileId],
    });
    await t.pg.query(
      `update note_files set unreferenced_since = now() - interval '25 hours' where id = $1`,
      [fileId],
    );
    await purgeNotesData(t.db, new Date());
    // The file, beside the page's own title and body.
    expect(await noteStorageBytes(t.db, space)).toBe(
      10 + 'xk2.gcm.title'.length + 'xk2.gcm.body'.length,
    );
  });
});

describe('organisation pages', () => {
  it('are seen only by members they are shared with, and lose a member cleanly', async () => {
    const ownerId = await user();
    const orgId = await org(ownerId);
    const editorId = await user();
    const outsiderId = await user();
    await join(orgId, editorId);
    await join(orgId, outsiderId);

    const space: NoteSpace = { kind: 'org', orgId, userId: ownerId };
    const pageId = uuidv7();
    await insertNotePage(
      t.db,
      space,
      {
        id: pageId,
        parentId: null,
        position: 0,
        encTitle: ascii('xk2.gcm.t'),
        encBody: ascii('xk2.gcm.b'),
      },
      { sealedKey: ascii('xk2.x25519.owner'), sealedTo: key32() },
    );

    await upsertNotePageGrants(
      t.db,
      orgId,
      pageId,
      [
        {
          userId: editorId,
          role: 'editor',
          keyVersion: 1,
          sealedKey: ascii('xk2.x25519.e'),
          sealedTo: key32(),
        },
      ],
      ownerId,
    );

    const asEditor: NoteSpace = { kind: 'org', orgId, userId: editorId };
    const asOutsider: NoteSpace = { kind: 'org', orgId, userId: outsiderId };
    expect((await findNotePage(t.db, asEditor, pageId))?.grant?.role).toBe('editor');
    expect(await findNotePage(t.db, asOutsider, pageId)).toBeNull();
    expect(await listNotePageGrants(t.db, pageId)).toHaveLength(2);

    // A stranger to the organisation cannot be given a grant.
    expect(
      await attempt(() =>
        upsertNotePageGrants(
          t.db,
          orgId,
          pageId,
          [
            {
              userId: randomUUID(),
              role: 'viewer',
              keyVersion: 1,
              sealedKey: ascii('x'),
              sealedTo: key32(),
            },
          ],
          ownerId,
        ),
      ),
    ).toBe('notFound');

    // The last manager stays.
    expect(await attempt(() => removeNotePageGrant(t.db, orgId, pageId, ownerId))).toBe('conflict');

    // The editor leaves the organisation: the grant goes and the page is due a re-key.
    expect(await removeMemberNoteGrants(t.db, orgId, editorId)).toBe(1);
    expect(await findNotePage(t.db, asEditor, pageId)).toBeNull();
    expect((await findNotePage(t.db, space, pageId))?.rekeyDue).toBe(true);
    expect(
      await attempt(() =>
        updateNotePageContent(t.db, space, pageId, {
          expectedRevision: 1,
          keyVersion: 1,
          encBody: ascii('xk2.gcm.n'),
        }),
      ),
    ).toBe('conflict');
  });

  it('a manager leaving passes management to an editor', async () => {
    const ownerId = await user();
    const orgId = await org(ownerId);
    const editorId = await user();
    await join(orgId, editorId);
    const pageId = uuidv7();
    await insertNotePage(
      t.db,
      { kind: 'org', orgId, userId: ownerId },
      { id: pageId, parentId: null, position: 0, encTitle: ascii('t'), encBody: ascii('b') },
      { sealedKey: ascii('xk2.x25519.o'), sealedTo: key32() },
    );
    await upsertNotePageGrants(
      t.db,
      orgId,
      pageId,
      [
        {
          userId: editorId,
          role: 'editor',
          keyVersion: 1,
          sealedKey: ascii('e'),
          sealedTo: key32(),
        },
      ],
      ownerId,
    );

    await removeMemberNoteGrants(t.db, orgId, ownerId);
    const [grant] = await listNotePageGrants(t.db, pageId);
    expect(grant).toMatchObject({ userId: editorId, role: 'manager' });
  });

  it('switching the organisation to private drops every escrow copy and marks every page', async () => {
    const ownerId = await user();
    const orgId = await org(ownerId);
    await saveNoteOrgSettings(t.db, {
      orgId,
      recoveryMode: 'recoverable',
      allowShareLinks: true,
      updatedBy: ownerId,
    });
    const pageId = uuidv7();
    const space: NoteSpace = { kind: 'org', orgId, userId: ownerId };
    await insertNotePage(
      t.db,
      space,
      {
        id: pageId,
        parentId: null,
        position: 0,
        encTitle: ascii('t'),
        encBody: ascii('b'),
        escrow: { ciphertext: ascii('c'), iv: ascii('i'), keyVersion: 1 },
      },
      { sealedKey: ascii('xk2.x25519.o'), sealedTo: key32() },
    );
    expect((await findNotePage(t.db, space, pageId))?.escrowed).toBe(true);

    const { becamePrivate } = await saveNoteOrgSettings(t.db, {
      orgId,
      recoveryMode: 'private',
      allowShareLinks: true,
      updatedBy: ownerId,
    });
    expect(becamePrivate).toBe(true);
    expect(await findNotePage(t.db, space, pageId)).toMatchObject({
      escrowed: false,
      rekeyDue: true,
    });
  });
});

describe('what one organisation member can do to another’s pages', () => {
  async function orgWithMembers() {
    const ownerId = await user();
    const orgId = await org(ownerId);
    const editorId = await user();
    await join(orgId, editorId);
    return { ownerId, orgId, editorId };
  }

  async function orgPageAs(
    orgId: string,
    userId: string,
    parentId: string | null = null,
    kind: 'page' | 'folder' = 'page',
  ) {
    const id = uuidv7();
    await insertNotePage(
      t.db,
      { kind: 'org', orgId, userId },
      { id, kind, parentId, position: 0, encTitle: ascii('t'), encBody: ascii('b') },
      { sealedKey: ascii('xk2.x25519.k'), sealedTo: key32() },
    );
    return id;
  }

  async function share(
    orgId: string,
    pageId: string,
    by: string,
    to: string,
    role: 'viewer' | 'editor' | 'manager',
  ) {
    await upsertNotePageGrants(
      t.db,
      orgId,
      pageId,
      [{ userId: to, role, keyVersion: 1, sealedKey: ascii('xk2.x25519.g'), sealedTo: key32() }],
      by,
    );
  }

  it('deleting a page never reaches a page beneath it the deleter does not manage', async () => {
    const { ownerId, orgId, editorId } = await orgWithMembers();
    const parent = await orgPageAs(orgId, ownerId, null, 'folder');
    await share(orgId, parent, ownerId, editorId, 'editor');
    // The editor puts a page of their own under it, shared with nobody else.
    const theirs = await orgPageAs(orgId, editorId, parent);

    const asOwner: NoteSpace = { kind: 'org', orgId, userId: ownerId };
    expect(await trashNotePage(t.db, asOwner, parent, ownerId)).toBe(1);
    expect(await purgeNotePage(t.db, asOwner, parent)).toBe(1);

    const survivor = await findNotePage(t.db, { kind: 'org', orgId, userId: editorId }, theirs);
    expect(survivor).toMatchObject({ deletedAt: null, parentId: null });
  });

  it('a page goes under another only for somebody who may edit the other', async () => {
    const { ownerId, orgId, editorId } = await orgWithMembers();
    const viewed = await orgPageAs(orgId, ownerId, null, 'folder');
    await share(orgId, viewed, ownerId, editorId, 'viewer');
    const asEditor: NoteSpace = { kind: 'org', orgId, userId: editorId };
    const own = await orgPageAs(orgId, editorId);

    expect(
      await attempt(() => moveNotePage(t.db, asEditor, own, { parentId: viewed, position: 0 })),
    ).toBe('notFound');
    expect(await attempt(() => orgPageAs(orgId, editorId, viewed))).toBe('notFound');
  });

  it('a share is refused when the box is not sealed to the member’s real key', async () => {
    const { ownerId, orgId, editorId } = await orgWithMembers();
    const pageId = await orgPageAs(orgId, ownerId);
    const refused = await attempt(() =>
      upsertNotePageGrants(
        t.db,
        orgId,
        pageId,
        [
          {
            userId: editorId,
            role: 'editor',
            keyVersion: 1,
            sealedKey: ascii('xk2.x25519.g'),
            sealedTo: new Uint8Array(32).fill(9),
          },
        ],
        ownerId,
      ),
    );
    expect(refused).toBe('conflict');
  });

  it('the last manager cannot be demoted', async () => {
    const { ownerId, orgId, editorId } = await orgWithMembers();
    const pageId = await orgPageAs(orgId, ownerId);
    await share(orgId, pageId, ownerId, editorId, 'editor');
    expect(await attempt(() => setNotePageGrantRole(t.db, orgId, pageId, ownerId, 'viewer'))).toBe(
      'conflict',
    );
    await setNotePageGrantRole(t.db, orgId, pageId, editorId, 'manager');
    await setNotePageGrantRole(t.db, orgId, pageId, ownerId, 'viewer');
  });

  it('a grants update cannot leave a page without a manager', async () => {
    const { ownerId, orgId } = await orgWithMembers();
    const pageId = await orgPageAs(orgId, ownerId);
    expect(await attempt(() => share(orgId, pageId, ownerId, ownerId, 'viewer'))).toBe('conflict');
    const [row] = (
      await t.pg.query<{ role: string }>(
        `select role from note_page_grants where page_id = $1 and user_id = $2`,
        [pageId, ownerId],
      )
    ).rows;
    expect(row?.role).toBe('manager');
  });

  it('a re-key by an editor needs the page to be due one, checked on the locked row', async () => {
    const { ownerId, orgId, editorId } = await orgWithMembers();
    const pageId = await orgPageAs(orgId, ownerId);
    const input = {
      fromKeyVersion: 1,
      expectedRevision: 1,
      encTitle: ascii('t2'),
      encBody: ascii('b2'),
      grants: [{ userId: ownerId, sealedKey: ascii('xk2.x25519.n'), sealedTo: key32() }],
      escrow: null,
    };
    // The sealed-to key check needs real keys: give the owner the one used.
    await t.pg.query(`update user_keys set enc_public_key = $1 where user_id = $2`, [
      input.grants[0]!.sealedTo,
      ownerId,
    ]);
    expect(
      await attempt(() => rekeyOrgPage(t.db, orgId, pageId, { ...input, onlyIfDue: true })),
    ).toBe('conflict');
    expect(await rekeyOrgPage(t.db, orgId, pageId, input)).toBe(2);
    void editorId;
  });

  it('a page made while the organisation turned private is due a new key', async () => {
    const { ownerId, orgId } = await orgWithMembers();
    await saveNoteOrgSettings(t.db, {
      orgId,
      recoveryMode: 'private',
      allowShareLinks: true,
      updatedBy: ownerId,
    });
    const id = uuidv7();
    await insertNotePage(
      t.db,
      { kind: 'org', orgId, userId: ownerId },
      {
        id,
        parentId: null,
        position: 0,
        encTitle: ascii('t'),
        encBody: ascii('b'),
        // The request carried the key for escrow, from before the switch.
        escrow: { ciphertext: ascii('c'), iv: ascii('i'), keyVersion: 1 },
      },
      { sealedKey: ascii('xk2.x25519.k'), sealedTo: key32() },
    );
    const page = await findNotePage(t.db, { kind: 'org', orgId, userId: ownerId }, id);
    expect(page).toMatchObject({ rekeyDue: true, escrowed: false });
  });

  it('counts an organisation’s folders per member', async () => {
    const { ownerId, orgId, editorId } = await orgWithMembers();
    await orgPageAs(orgId, ownerId, null, 'folder');
    await orgPageAs(orgId, ownerId, null, 'folder');
    await orgPageAs(orgId, editorId, null, 'folder');
    expect(await countLiveNoteFolders(t.db, { kind: 'org', orgId, userId: ownerId })).toBe(2);
    expect(await countLiveNoteFolders(t.db, { kind: 'org', orgId, userId: editorId })).toBe(1);
  });

  it('a page shared with a departing member alone goes to the Trash, theirs again on return', async () => {
    const { orgId, editorId } = await orgWithMembers();
    const theirs = await orgPageAs(orgId, editorId);
    await removeMemberNoteGrants(t.db, orgId, editorId);

    // Out of the plan's count, kept with its grant, for the purge's 30 days.
    const space: NoteSpace = { kind: 'org', orgId, userId: editorId };
    expect(await countLiveNotePages(t.db, space)).toBe(0);
    const page = await findNotePage(t.db, space, theirs);
    expect(page?.deletedAt).not.toBeNull();
    expect(page?.grant?.role).toBe('manager');
    // Back within the 30 days, they restore it themselves.
    await restoreNotePage(t.db, space, await pagesRestoredWith(t.db, space, theirs), theirs);
    expect(await countLiveNotePages(t.db, space)).toBe(1);
  });

  it('an escrow copy is written once, and never while the organisation is private', async () => {
    const { ownerId, orgId } = await orgWithMembers();
    await saveNoteOrgSettings(t.db, {
      orgId,
      recoveryMode: 'recoverable',
      allowShareLinks: true,
      updatedBy: ownerId,
    });
    const pageId = await orgPageAs(orgId, ownerId);
    const copy = { ciphertext: ascii('c1'), iv: ascii('i'), keyVersion: 1 };
    expect(await setOrgPageEscrow(t.db, orgId, pageId, 1, copy)).toBe(true);
    expect(
      await setOrgPageEscrow(t.db, orgId, pageId, 1, { ...copy, ciphertext: ascii('planted') }),
    ).toBe(false);

    await saveNoteOrgSettings(t.db, {
      orgId,
      recoveryMode: 'private',
      allowShareLinks: true,
      updatedBy: ownerId,
    });
    expect(await setOrgPageEscrow(t.db, orgId, pageId, 1, copy)).toBe(false);
  });
});

describe('a one-time link', () => {
  it('gives exactly its views, then nothing', async () => {
    const creator = await user();
    const id = uuidv7();
    await insertShareLink(t.db, {
      id,
      createdBy: creator,
      orgId: null,
      pageId: null,
      sizeBytes: 10,
      passcodeSalt: null,
      openVerifierHash: new Uint8Array(32).fill(1),
      passcodeVerifierHash: null,
      maxViews: 2,
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    expect(await spendShareView(t.db, id)).toMatchObject({ consumed: false, viewCount: 1 });
    expect(await spendShareView(t.db, id)).toMatchObject({ consumed: true, viewCount: 2 });
    expect(await spendShareView(t.db, id)).toBeNull();
  });

  it('ends after five wrong verifiers', async () => {
    const creator = await user();
    const id = uuidv7();
    await insertShareLink(t.db, {
      id,
      createdBy: creator,
      orgId: null,
      pageId: null,
      sizeBytes: 10,
      passcodeSalt: new Uint8Array(16),
      openVerifierHash: new Uint8Array(32).fill(2),
      passcodeVerifierHash: new Uint8Array(32).fill(3),
      maxViews: 1,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    // Taken before each comparison; a right one gives its attempt back.
    expect(await reserveShareAttempt(t.db, id)).toBe(1);
    await releaseShareAttempt(t.db, id);
    for (const used of [1, 2, 3, 4, 5]) expect(await reserveShareAttempt(t.db, id)).toBe(used);
    // Five are taken: a sixth guess — however soon it arrives — is not compared.
    expect(await reserveShareAttempt(t.db, id)).toBeNull();
    await endShareLink(t.db, id);
    expect(await spendShareView(t.db, id)).toBeNull();
  });

  it('from an organisation, opens only while it allows links and its maker is a member', async () => {
    const ownerId = await user();
    const orgId = await org(ownerId);
    const link = { orgId, createdBy: ownerId };
    expect(await shareLinkStillAllowed(t.db, link)).toBe(true);
    await saveNoteOrgSettings(t.db, {
      orgId,
      recoveryMode: 'private',
      allowShareLinks: false,
      updatedBy: ownerId,
    });
    expect(await shareLinkStillAllowed(t.db, link)).toBe(false);
    expect(await shareLinkStillAllowed(t.db, { orgId, createdBy: await user() })).toBe(false);
    expect(await shareLinkStillAllowed(t.db, { orgId: null, createdBy: ownerId })).toBe(true);
  });

  it('expired, gives nothing, and the purge queues its payload', async () => {
    const creator = await user();
    const id = uuidv7();
    await insertShareLink(t.db, {
      id,
      createdBy: creator,
      orgId: null,
      pageId: null,
      sizeBytes: 10,
      passcodeSalt: null,
      openVerifierHash: new Uint8Array(32).fill(1),
      passcodeVerifierHash: null,
      maxViews: 1,
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await spendShareView(t.db, id)).toBeNull();

    const report = await purgeNotesData(t.db, new Date());
    expect(report.expiredLinkPayloads).toBeGreaterThanOrEqual(1);
    expect(await takeNoteObjectDeletions(t.db, 1000)).toContain(`shares/${id}`);
  });
});

describe('the purge', () => {
  it('deletes pages thirty days in the Trash and uploads a day unnamed', async () => {
    const space: NoteSpace = { kind: 'personal', userId: await user() };
    const old = await personalPage(space);
    const recent = await personalPage(space);
    const fileId = uuidv7();
    await insertNoteFile(t.db, space, { id: fileId, pageId: recent, kind: 'image', sizeBytes: 9 });
    await trashNotePage(t.db, space, old, space.userId);
    await t.pg.query(
      `update note_pages set deleted_at = now() - interval '31 days' where id = $1`,
      [old],
    );
    await t.pg.query(
      `update note_files set unreferenced_since = now() - interval '25 hours' where id = $1`,
      [fileId],
    );

    const report = await purgeNotesData(t.db, new Date());
    expect(report.trashedPages).toBeGreaterThanOrEqual(1);
    expect(report.unreferencedFiles).toBeGreaterThanOrEqual(1);
    expect(await findNotePage(t.db, space, old)).toBeNull();
    expect(await findNotePage(t.db, space, recent)).not.toBeNull();
  });

  it('removes a deleted account’s notebook', async () => {
    const userId = await user();
    const space: NoteSpace = { kind: 'personal', userId };
    await createNotebook(t.db, {
      userId,
      recoveryMode: 'private',
      sealedKey: ascii('xk2.x25519.a'),
      sealedTo: key32(),
      escrow: null,
    });
    await personalPage(space);
    await t.pg.query(`update users set deleted_at = now() where id = $1`, [userId]);

    await purgeNotesData(t.db, new Date());
    expect(await findNotebook(t.db, userId)).toBeNull();
    expect(await countLiveNotePages(t.db, space)).toBe(0);
  });
});

describe('the plan a personal notebook takes', () => {
  it('is read from every live organisation the person owns', async () => {
    const userId = await user();
    await org(userId);
    const second = await org(userId);
    await t.pg.query(
      `insert into org_subscriptions (org_id, plan, status, billing_interval)
       values ($1, 'pro', 'active', 'monthly')
       on conflict (org_id) do update set plan = 'pro', billing_interval = 'monthly'`,
      [second],
    );
    const rows = await ownedOrganizationEntitlementRows(t.db, userId);
    expect(rows.map((row) => row.plan).sort()).toEqual(['free', 'pro']);
  });
});
