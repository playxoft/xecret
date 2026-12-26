import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_SECRET_POLICY } from '@xecret/core/policy';
import type { SecretPolicy } from '@xecret/core/policy';
import { ApiError, errorMessage } from '@/lib/api';
import type { SecretIo } from '@/components/envkeys';
import { PENDING_SECRET_POLICY } from '@/components/policies/policy-checks';
import {
  allSucceeded,
  bulkSucceeded,
  COPY_TO_SERVER_REFUSAL,
  copyAllowed,
  copyValueBetween,
  CREATED,
  createDisclosure,
  createInEach,
  createProblems,
  crossingMessage,
  DELETED,
  deleteEachAcross,
  EMPTY_VALUE_REFUSAL,
  hasProblems,
  isServerReadable,
  KEY_UNAVAILABLE,
  lineWriteRefusal,
  NOT_ATTEMPTED_MESSAGE,
  RENAMED,
  renameInEach,
  renameProblems,
  renameRunnable,
  runAcross,
  summarizeAcross,
  summarizeBulkDelete,
  TRY_AGAIN_CROSSING_HINT,
  writeCellType,
  writeCellValue,
} from './across-environments';
import { CONFIRM_CROSSING_HINT } from './staged-changes';
import type { WritableColumn } from './across-environments';
import { TEMPLATE_RENAME_REFUSAL, TEMPLATE_RETYPE_NEEDS_VALUE } from './template-references';
import type { SecretSummary } from './types';

/**
 * One act across several environments: what the stacked view checks
 * before it writes, how it writes (one request per environment, each through
 * that environment's own IO), and how it reports, environment by environment.
 * A partial failure is never reported as success.
 */

/** A production-scoped rule that refuses a value containing "password". */
const PRODUCTION_RULE: SecretPolicy = {
  ...DEFAULT_SECRET_POLICY,
  enabled: true,
  scope: 'production',
  namePattern: null,
  minValueEntropyBits: null,
  forbiddenSubstrings: ['password'],
};

function secret(name: string, over: Partial<SecretSummary> = {}): SecretSummary {
  return {
    id: `id-${name}`,
    name,
    note: null,
    valueType: 'string',
    version: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'user-1',
    createdByServiceTokenId: null,
    ...over,
  };
}

/** A stand-in IO recording every write, failing where told to. */
function fakeIo(fail?: unknown, mode: 'e2ee' | 'server' = 'e2ee') {
  const calls: { method: string; args: unknown[] }[] = [];
  const record =
    (method: string, answer: unknown = { secret: { name: 'x', version: 1 } }) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      if (fail !== undefined) throw fail;
      return answer;
    };
  const io = {
    mode,
    create: record('create'),
    update: record('update'),
    patchMetadata: record('patchMetadata', {}),
    reveal: vi.fn(async () => 'revealed-value'),
  } as unknown as SecretIo;
  return { io, calls };
}

function column(slug: string, name: string, over: Partial<WritableColumn> = {}): WritableColumn {
  return {
    slug,
    name,
    isProduction: false,
    byName: new Map(),
    io: fakeIo().io,
    ...over,
  };
}

const conflict = new ApiError({
  code: 'conflict',
  message: 'A secret with that name already exists.',
  status: 409,
  requestId: 'req-1',
});
const forbidden = new ApiError({
  code: 'forbidden',
  message: 'You do not have access to this environment.',
  status: 403,
  requestId: 'req-2',
});
const rateLimited = new ApiError({
  code: 'rate_limited',
  message: 'Too many requests.',
  status: 429,
  requestId: 'req-3',
});

describe('running an act in each environment', () => {
  const targets = [
    { slug: 'development', name: 'Development', isProduction: false },
    { slug: 'staging', name: 'Staging', isProduction: false },
    { slug: 'production', name: 'Production', isProduction: true },
  ];

  it('writes to each in order, one at a time, and reports each', async () => {
    const order: string[] = [];
    const outcomes = await runAcross(targets, async (target) => {
      order.push(target.slug);
    });
    expect(order).toEqual(['development', 'staging', 'production']);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(allSucceeded(outcomes)).toBe(true);
  });

  it('carries on past a failure in one environment, and names it', async () => {
    const outcomes = await runAcross(targets, async (target) => {
      if (target.slug === 'production') throw forbidden;
    });
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true, false]);
    expect(allSucceeded(outcomes)).toBe(false);
    const failed = outcomes[2]!;
    expect(failed.ok).toBe(false);
    expect(failed.ok ? '' : failed.message).toBe('You do not have access to this environment.');
  });

  it('stops at a rate limit, and says the rest were not attempted', async () => {
    const tried: string[] = [];
    const outcomes = await runAcross(targets, async (target) => {
      tried.push(target.slug);
      if (target.slug === 'development') throw rateLimited;
    });
    expect(tried).toEqual(['development']);
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([false, false, false]);
    const rest = outcomes.slice(1);
    for (const outcome of rest) {
      expect(outcome.ok ? '' : outcome.message).toBe(NOT_ATTEMPTED_MESSAGE);
    }
  });

  it('never reads the message of something that is not an API error', async () => {
    const outcomes = await runAcross(targets.slice(0, 1), async () => {
      throw new Error('value=hunter2');
    });
    const outcome = outcomes[0]!;
    expect(outcome.ok ? '' : outcome.message).not.toContain('hunter2');
  });

  it('is not a success with nothing in it', () => {
    expect(allSucceeded([])).toBe(false);
  });
});

describe('reporting an act', () => {
  it('is success only when every environment succeeded', () => {
    const summary = summarizeAcross(CREATED, 'STRIPE_KEY', [
      { slug: 'development', name: 'Development', ok: true },
      { slug: 'staging', name: 'Staging', ok: true },
    ]);
    expect(summary).toEqual({
      variant: 'success',
      title: 'Created STRIPE_KEY in Development and Staging',
    });
  });

  it('is an error with the count and each failure for a partial result', () => {
    const summary = summarizeAcross(CREATED, 'STRIPE_KEY', [
      { slug: 'development', name: 'Development', ok: true },
      { slug: 'staging', name: 'Staging', ok: true },
      { slug: 'production', name: 'Production', ok: false, message: 'You do not have access.' },
    ]);
    expect(summary.variant).toBe('error');
    expect(summary.title).toBe('Created STRIPE_KEY in 2 of 3 environments');
    expect(summary.description).toBe(
      'Not created in Production. Production: you do not have access.',
    );
  });

  it('is an error naming every environment when none succeeded', () => {
    const summary = summarizeAcross(DELETED, 'OLD_KEY', [
      { slug: 'staging', name: 'Staging', ok: false, message: 'Not found.' },
      { slug: 'production', name: 'Production', ok: false, message: 'Forbidden.' },
    ]);
    expect(summary.variant).toBe('error');
    expect(summary.title).toBe('Could not delete OLD_KEY');
    expect(summary.description).toBe('Staging: not found. Production: forbidden.');
  });

  it('says which environments it could not check, so a success never implies full coverage', () => {
    const success = summarizeAcross(
      DELETED,
      'OLD_KEY',
      [{ slug: 'development', name: 'Development', ok: true }],
      ['Staging'],
    );
    expect(success.variant).toBe('success');
    expect(success.title).toBe('Deleted OLD_KEY from Development');
    expect(success.description).toBe(
      'Staging was not checked: only its first page of keys was read, and it may also hold OLD_KEY.',
    );

    const partial = summarizeAcross(
      RENAMED,
      'OLD_KEY',
      [
        { slug: 'development', name: 'Development', ok: true },
        { slug: 'production', name: 'Production', ok: false, message: 'Forbidden.' },
      ],
      ['Staging', 'QA'],
    );
    expect(partial.description).toContain('Staging and QA were not checked');
  });

  it('names the environments it could not read as not acted on, success or not', () => {
    const success = summarizeAcross(
      DELETED,
      'OLD_KEY',
      [{ slug: 'development', name: 'Development', ok: true }],
      [],
      ['Production'],
    );
    expect(success.variant).toBe('success');
    expect(success.description).toBe(
      'Production could not be read, so nothing was deleted from it.',
    );

    const partial = summarizeAcross(
      RENAMED,
      'OLD_KEY',
      [
        { slug: 'development', name: 'Development', ok: true },
        { slug: 'staging', name: 'Staging', ok: false, message: 'Forbidden.' },
      ],
      ['QA'],
      ['Production', 'Preview'],
    );
    expect(partial.variant).toBe('error');
    expect(partial.description).toContain('QA was not checked');
    expect(partial.description).toMatch(
      /Production and Preview could not be read, so nothing was renamed in them\.$/,
    );
  });

  it('uses each verb’s own preposition', () => {
    expect(summarizeAcross(DELETED, 'K', [{ slug: 's', name: 'Staging', ok: true }]).title).toBe(
      'Deleted K from Staging',
    );
    expect(summarizeAcross(RENAMED, 'K', [{ slug: 's', name: 'Staging', ok: true }]).title).toBe(
      'Renamed K in Staging',
    );
  });
});

describe('checking a new key before anything is written', () => {
  const columns = [
    column('development', 'Development'),
    column('staging', 'Staging', { byName: new Map([['STRIPE_KEY', secret('STRIPE_KEY')]]) }),
    column('production', 'Production', { isProduction: true }),
  ];

  it('needs a name, and a value for at least one environment', () => {
    expect(
      createProblems({ name: ' ', valueType: 'string', values: {}, columns, policy: null }).name,
    ).toBe('Enter a name.');
    expect(
      createProblems({ name: 'NEW_KEY', valueType: 'string', values: {}, columns, policy: null })
        .name,
    ).toBe('Enter a value for at least one environment.');
  });

  it('treats an empty value as "not in that environment", not as a problem', () => {
    const problems = createProblems({
      name: 'NEW_KEY',
      valueType: 'string',
      values: { development: 'abc', production: '' },
      columns,
      policy: null,
    });
    expect(hasProblems(problems)).toBe(false);
  });

  it('refuses a name the grammar refuses', () => {
    expect(
      createProblems({
        name: '1BAD',
        valueType: 'string',
        values: { development: 'abc' },
        columns,
        policy: null,
      }).name,
    ).not.toBeNull();
  });

  it('says which environment already has the name, under that environment', () => {
    const problems = createProblems({
      name: 'STRIPE_KEY',
      valueType: 'string',
      values: { development: 'a', staging: 'b' },
      columns,
      policy: null,
    });
    expect(problems.bySlug['staging']).toBe('Staging already has a secret called STRIPE_KEY.');
    expect(problems.bySlug['development']).toBeUndefined();
  });

  it('holds each value to the declared type, per environment', () => {
    const problems = createProblems({
      name: 'PORT',
      valueType: 'int',
      values: { development: '5432', production: 'not a number' },
      columns,
      policy: null,
    });
    expect(problems.bySlug['development']).toBeUndefined();
    expect(problems.bySlug['production']).toBeDefined();
  });

  it('asks the policy on each environment’s side of the production line', () => {
    const problems = createProblems({
      name: 'DB_PASS',
      valueType: 'string',
      values: { development: 'my-password', production: 'my-password' },
      columns,
      policy: PRODUCTION_RULE,
    });
    expect(problems.bySlug['development']).toBeUndefined();
    expect(problems.bySlug['production']).toBeDefined();
  });

  it('refuses a value while the policy has not been read, as the single table does', () => {
    const problems = createProblems({
      name: 'NEW_KEY',
      valueType: 'string',
      values: { development: 'abc' },
      columns,
      policy: PENDING_SECRET_POLICY,
    });
    expect(problems.bySlug['development']).toMatch(/still loading/);
  });
});

describe('creating a key in each environment with a value', () => {
  it('writes once per environment with a value, through that environment’s own IO', async () => {
    const development = fakeIo();
    const staging = fakeIo();
    const production = fakeIo();
    const outcomes = await createInEach(
      [
        column('development', 'Development', { io: development.io }),
        column('staging', 'Staging', { io: staging.io }),
        column('production', 'Production', { io: production.io, isProduction: true }),
      ],
      {
        name: ' NEW_KEY ',
        valueType: 'string',
        values: { development: 'dev-value', production: 'prod-value', staging: '' },
      },
    );
    expect(outcomes.map((outcome) => outcome.slug)).toEqual(['development', 'production']);
    expect(development.calls).toEqual([
      { method: 'create', args: [{ name: 'NEW_KEY', value: 'dev-value', valueType: 'string' }] },
    ]);
    expect(staging.calls).toEqual([]);
    expect(production.calls).toEqual([
      { method: 'create', args: [{ name: 'NEW_KEY', value: 'prod-value', valueType: 'string' }] },
    ]);
  });

  it('reports a partial failure as one, keeping the environment that refused', async () => {
    const outcomes = await createInEach(
      [
        column('development', 'Development'),
        column('production', 'Production', { io: fakeIo(conflict).io, isProduction: true }),
      ],
      { name: 'NEW_KEY', valueType: 'string', values: { development: 'a', production: 'b' } },
    );
    expect(allSucceeded(outcomes)).toBe(false);
    expect(outcomes[0]).toEqual({ slug: 'development', name: 'Development', ok: true });
    const failed = outcomes[1]!;
    expect(failed.ok ? '' : failed.message).toBe(
      'A secret with this name already exists in Production.',
    );
    expect(summarizeAcross(CREATED, 'NEW_KEY', outcomes)).toMatchObject({
      variant: 'error',
      title: 'Created NEW_KEY in 1 of 2 environments',
    });
  });

  it('refuses an environment whose key is not open here, without a request', async () => {
    const outcomes = await createInEach([column('production', 'Production', { io: null })], {
      name: 'NEW_KEY',
      valueType: 'string',
      values: { production: 'b' },
    });
    const outcome = outcomes[0]!;
    expect(outcome.ok ? '' : outcome.message).toBe(KEY_UNAVAILABLE);
  });
});

describe('deleting a key from each environment that holds it', () => {
  const holding = [
    { slug: 'development', name: 'Development', isProduction: false },
    { slug: 'production', name: 'Production', isProduction: true },
  ];

  it('deletes from each in turn, one request each, and reports a partial result as one', async () => {
    const deleted: string[] = [];
    const outcomes = await runAcross(holding, async (target) => {
      if (target.isProduction) throw forbidden;
      deleted.push(target.slug);
    });
    expect(deleted).toEqual(['development']);
    expect(allSucceeded(outcomes)).toBe(false);
    expect(summarizeAcross(DELETED, 'OLD_KEY', outcomes)).toEqual({
      variant: 'error',
      title: 'Deleted OLD_KEY from 1 of 2 environments',
      description:
        'Not deleted from Production. Production: you do not have access to this environment.',
    });
  });

  it('reports success only when every environment let it go', async () => {
    const outcomes = await runAcross(holding, async () => {});
    expect(summarizeAcross(DELETED, 'OLD_KEY', outcomes)).toEqual({
      variant: 'success',
      title: 'Deleted OLD_KEY from Development and Production',
    });
  });
});

describe('renaming a key in each environment that holds it', () => {
  const holding = (slug: string, name: string, over: Partial<SecretSummary> = {}) =>
    column(slug, name, { byName: new Map([['OLD', secret('OLD', over)]]) });

  it('refuses a template, and a name already taken, per environment', () => {
    const problems = renameProblems({
      from: 'OLD',
      to: 'NEW',
      columns: [
        holding('development', 'Development', { valueType: 'template' }),
        column('staging', 'Staging', {
          byName: new Map([
            ['OLD', secret('OLD')],
            ['NEW', secret('NEW')],
          ]),
        }),
        holding('production', 'Production'),
      ],
      policy: null,
    });
    expect(problems.name).toBeNull();
    expect(problems.bySlug['development']).toBe(TEMPLATE_RENAME_REFUSAL);
    expect(problems.bySlug['staging']).toBe('Staging already has a secret called NEW.');
    expect(problems.bySlug['production']).toBeUndefined();
  });

  it('counts a holder that cannot take part as a problem, and refuses the whole rename', () => {
    const problems = renameProblems({
      from: 'OLD',
      to: 'NEW',
      columns: [
        holding('development', 'Development'),
        { ...holding('production', 'Production'), blocked: 'Your vault is locked.' },
      ],
      policy: null,
    });
    expect(problems.bySlug['production']).toBe('Your vault is locked.');
    expect(problems.bySlug['development']).toBeUndefined();
    // One holder with a problem stops every holder, rather than renaming the
    // rest and reporting success.
    expect(renameRunnable(problems, 2)).toBe(false);
    expect(renameRunnable({ name: null, bySlug: {} }, 2)).toBe(true);
    expect(renameRunnable({ name: null, bySlug: {} }, 0)).toBe(false);
    expect(renameRunnable({ name: 'Enter a name.', bySlug: {} }, 2)).toBe(false);
  });

  it('refuses the whole rename for production’s naming rule or a template in one environment', () => {
    const named: SecretPolicy = { ...PRODUCTION_RULE, namePattern: '[A-Z][A-Z0-9_]*' };
    const byRule = renameProblems({
      from: 'OLD',
      to: 'lower_case',
      columns: [
        holding('development', 'Development'),
        { ...holding('production', 'Production'), isProduction: true },
      ],
      policy: named,
    });
    expect(renameRunnable(byRule, 2)).toBe(false);
    const byTemplate = renameProblems({
      from: 'OLD',
      to: 'NEW',
      columns: [
        holding('development', 'Development'),
        holding('staging', 'Staging', { valueType: 'template' }),
      ],
      policy: null,
    });
    expect(renameRunnable(byTemplate, 2)).toBe(false);
  });

  it('refuses no change and a name the grammar refuses', () => {
    expect(
      renameProblems({ from: 'OLD', to: 'OLD', columns: [], policy: null }).name,
    ).not.toBeNull();
    expect(
      renameProblems({ from: 'OLD', to: 'not ok', columns: [], policy: null }).name,
    ).not.toBeNull();
  });

  it('asks the naming rule on each environment’s side of the production line', () => {
    const named: SecretPolicy = { ...PRODUCTION_RULE, namePattern: '[A-Z][A-Z0-9_]*' };
    const problems = renameProblems({
      from: 'OLD',
      to: 'lower_case',
      columns: [
        holding('development', 'Development'),
        { ...holding('production', 'Production'), isProduction: true },
      ],
      policy: named,
    });
    // The grammar allows it; the organisation's rule, scoped to production, does not.
    expect(problems.name).toBeNull();
    expect(problems.bySlug['development']).toBeUndefined();
    expect(problems.bySlug['production']).toBeDefined();
  });

  it('renames through each environment’s metadata route, by that environment’s own id and version', async () => {
    const development = fakeIo();
    const production = fakeIo(forbidden);
    const outcomes = await renameInEach(
      [
        column('development', 'Development', {
          io: development.io,
          byName: new Map([['OLD', secret('OLD', { id: 'dev-id', version: 2 })]]),
        }),
        column('production', 'Production', {
          io: production.io,
          isProduction: true,
          byName: new Map([['OLD', secret('OLD', { id: 'prod-id', version: 9 })]]),
        }),
      ],
      'OLD',
      ' NEW ',
    );
    expect(development.calls).toEqual([
      {
        method: 'patchMetadata',
        args: [{ id: 'dev-id', name: 'OLD', version: 2 }, { name: 'NEW' }],
      },
    ]);
    expect(production.calls[0]?.args[0]).toEqual({ id: 'prod-id', name: 'OLD', version: 9 });
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, false]);
  });
});

describe('editing one cell', () => {
  it('appends a version to an existing key, carrying its id, version and type', async () => {
    const { io, calls } = fakeIo();
    await writeCellValue({
      io,
      secret: secret('API_URL', { id: 'row-1', version: 4, valueType: 'url' }),
      name: 'API_URL',
      value: 'https://example.test',
      policy: null,
      isProduction: false,
    });
    expect(calls).toEqual([
      {
        method: 'update',
        args: [
          { id: 'row-1', name: 'API_URL', version: 4, valueType: 'url' },
          { value: 'https://example.test' },
        ],
      },
    ]);
  });

  it('creates the key where the environment has none', async () => {
    const { io, calls } = fakeIo();
    await writeCellValue({
      io,
      secret: null,
      name: 'NEW_KEY',
      value: 'v',
      policy: null,
      isProduction: false,
    });
    expect(calls).toEqual([
      { method: 'create', args: [{ name: 'NEW_KEY', value: 'v', valueType: 'string' }] },
    ]);
  });

  it('refuses, before anything is encrypted, what production’s policy refuses', async () => {
    const { io, calls } = fakeIo();
    const write = writeCellValue({
      io,
      secret: secret('DB_PASS'),
      name: 'DB_PASS',
      value: 'my-password',
      policy: PRODUCTION_RULE,
      isProduction: true,
    });
    await expect(write).rejects.toBeInstanceOf(ApiError);
    expect(calls).toEqual([]);
    // And says why, in words that reach the person.
    await write.catch((cause: unknown) =>
      expect(errorMessage(cause)).toMatch(/password|forbidden/i),
    );
  });

  it('refuses a locked environment, saying so', async () => {
    const write = writeCellValue({
      io: null,
      secret: null,
      name: 'K',
      value: 'v',
      policy: null,
      isProduction: false,
    });
    await write.catch((cause: unknown) => expect(errorMessage(cause)).toBe(KEY_UNAVAILABLE));
    await expect(write).rejects.toBeDefined();
  });
});

describe('copying a value from one environment into another', () => {
  it('reads it through the audited reveal and writes it through the target’s own IO', async () => {
    const source = fakeIo();
    const target = fakeIo();
    const result = await copyValueBetween({
      from: { io: source.io },
      to: column('staging', 'Staging', { io: target.io }),
      secret: secret('API_KEY', { id: 'src-id', version: 7 }),
      policy: null,
    });
    expect(result).toBe('created');
    expect(source.io.reveal).toHaveBeenCalledWith({ id: 'src-id', name: 'API_KEY', version: 7 });
    expect(target.calls).toEqual([
      {
        method: 'create',
        args: [{ name: 'API_KEY', value: 'revealed-value', valueType: 'string' }],
      },
    ]);
  });

  it('reads the source afresh every time, never from a snapshot that may be stale', async () => {
    const source = fakeIo();
    const target = fakeIo();
    const copy = () =>
      copyValueBetween({
        // A snapshot handed in anyway is not a parameter the copy reads.
        from: { io: source.io, values: { API_KEY: 'stale-snapshot' } } as never,
        to: column('staging', 'Staging', {
          io: target.io,
          byName: new Map([['API_KEY', secret('API_KEY', { id: 'tgt-id', version: 2 })]]),
        }),
        secret: secret('API_KEY'),
        policy: null,
      });
    await copy();
    await copy();
    expect(source.io.reveal).toHaveBeenCalledTimes(2);
    expect(target.calls[0]).toEqual({
      method: 'update',
      args: [
        { id: 'tgt-id', name: 'API_KEY', version: 2, valueType: 'string' },
        { value: 'revealed-value' },
      ],
    });
  });

  it('holds the value to the target’s policy and type before writing', async () => {
    const target = fakeIo();
    const leaking = fakeIo();
    (leaking.io.reveal as ReturnType<typeof vi.fn>).mockResolvedValue('my-password');
    await expect(
      copyValueBetween({
        from: { io: leaking.io },
        to: column('production', 'Production', { io: target.io, isProduction: true }),
        secret: secret('DB_PASS'),
        policy: PRODUCTION_RULE,
      }),
    ).rejects.toBeInstanceOf(ApiError);
    const wordy = fakeIo();
    (wordy.io.reveal as ReturnType<typeof vi.fn>).mockResolvedValue('eighty');
    await expect(
      copyValueBetween({
        from: { io: wordy.io },
        to: column('staging', 'Staging', {
          io: target.io,
          byName: new Map([['PORT', secret('PORT', { valueType: 'int' })]]),
        }),
        secret: secret('PORT'),
        policy: null,
      }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(target.calls).toEqual([]);
  });

  it('refuses when either key is not open here', async () => {
    await expect(
      copyValueBetween({
        from: { io: null },
        to: column('staging', 'Staging'),
        secret: secret('K'),
        policy: null,
      }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('refuses to send an end-to-end encrypted value to a server-encrypted environment, before reading it', async () => {
    const source = fakeIo();
    const target = fakeIo(undefined, 'server');
    const copy = copyValueBetween({
      from: { io: source.io },
      to: column('legacy', 'Legacy', { io: target.io }),
      secret: secret('API_KEY'),
      policy: null,
    });
    await copy.catch((cause: unknown) => expect(errorMessage(cause)).toBe(COPY_TO_SERVER_REFUSAL));
    await expect(copy).rejects.toBeInstanceOf(ApiError);
    expect(source.io.reveal).not.toHaveBeenCalled();
    expect(target.calls).toEqual([]);
  });

  it('allows a copy that makes nothing more readable than it was', () => {
    const e2ee = { mode: 'e2ee' as const };
    const server = { mode: 'server' as const };
    expect(copyAllowed(e2ee, server)).toBe(false);
    expect(copyAllowed(e2ee, e2ee)).toBe(true);
    expect(copyAllowed(server, server)).toBe(true);
    expect(copyAllowed(server, e2ee)).toBe(true);
    expect(copyAllowed(null, e2ee)).toBe(false);
  });

  it('confirms a link to production only when asked to, after the warning', async () => {
    const target = fakeIo();
    await copyValueBetween({
      from: { io: fakeIo().io },
      to: column('production', 'Production', { io: target.io, isProduction: true }),
      secret: secret('DSN', { valueType: 'template' }),
      policy: null,
      confirmCrossesProtection: true,
    });
    expect(target.calls[0]?.args[0]).toMatchObject({ confirmCrossesProtection: true });
  });
});

describe('writing to a server-encrypted environment', () => {
  it('is said before a create, naming every such environment and production apart', () => {
    const disclosure = createDisclosure([
      { slug: 'development', name: 'Development', isProduction: false, io: { mode: 'e2ee' } },
      { slug: 'legacy', name: 'Legacy', isProduction: false, io: { mode: 'server' } },
      { slug: 'production', name: 'Production', isProduction: true, io: { mode: 'e2ee' } },
    ]);
    expect(disclosure).toEqual({
      production: ['Production'],
      serverReadable: ['Legacy'],
      confirm: true,
    });
  });

  it('asks nothing of a create that reaches neither', () => {
    expect(
      createDisclosure([
        { slug: 'development', name: 'Development', isProduction: false, io: { mode: 'e2ee' } },
      ]).confirm,
    ).toBe(false);
  });

  it('knows the server can read what goes through a server-mode IO, and only that', () => {
    expect(isServerReadable({ mode: 'server' })).toBe(true);
    expect(isServerReadable({ mode: 'e2ee' })).toBe(false);
    expect(isServerReadable(null)).toBe(false);
  });
});

describe('a link to production the server warns about', () => {
  const crossing = new ApiError({
    code: 'conflict',
    message:
      'link_crosses_protection: Production would read DSN from Development, which more people can write.',
    status: 409,
    requestId: 'req-4',
  });

  it('is said in the server’s words with the way on, not as a raw refusal', () => {
    expect(crossingMessage(crossing)).toBe(
      `Production would read DSN from Development, which more people can write. ${CONFIRM_CROSSING_HINT}`,
    );
    expect(crossingMessage(conflict)).toBeNull();
  });

  it('marks the environment in a create, and only a confirmed retry sends the confirmation', async () => {
    const production = fakeIo(crossing);
    const first = await createInEach(
      [column('production', 'Production', { io: production.io, isProduction: true })],
      { name: 'DSN', valueType: 'template', values: { production: '${DSN}' } },
    );
    const outcome = first[0]!;
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? undefined : outcome.crossing).toBe(true);
    expect(outcome.ok ? '' : outcome.message).toContain(TRY_AGAIN_CROSSING_HINT);
    expect(production.calls[0]?.args[0]).not.toHaveProperty('confirmCrossesProtection');

    const retry = fakeIo();
    await createInEach(
      [
        column('production', 'Production', { io: retry.io, isProduction: true }),
        column('staging', 'Staging', { io: fakeIo().io }),
      ],
      {
        name: 'DSN',
        valueType: 'template',
        values: { production: '${DSN}' },
        confirmCrossingIn: new Set(['production']),
      },
    );
    expect(retry.calls[0]?.args[0]).toMatchObject({ confirmCrossesProtection: true });
  });

  it('is confirmed on a cell’s write only when the cell says so', async () => {
    const plain = fakeIo();
    await writeCellValue({
      io: plain.io,
      secret: secret('DSN', { valueType: 'template' }),
      name: 'DSN',
      value: '${DSN}',
      policy: null,
      isProduction: true,
    });
    expect(plain.calls[0]?.args[1]).toEqual({ value: '${DSN}' });

    const confirmed = fakeIo();
    await writeCellValue({
      io: confirmed.io,
      secret: secret('DSN', { valueType: 'template' }),
      name: 'DSN',
      value: '${DSN}',
      policy: null,
      isProduction: true,
      confirmCrossesProtection: true,
    });
    expect(confirmed.calls[0]?.args[1]).toEqual({
      value: '${DSN}',
      confirmCrossesProtection: true,
    });
  });
});

describe('a type picked on one environment’s line', () => {
  it('is the type a key created there starts as', async () => {
    const { io, calls } = fakeIo();
    await writeCellValue({
      io,
      secret: null,
      name: 'PORT',
      value: '8080',
      policy: null,
      isProduction: false,
      valueType: 'int',
    });
    expect(calls).toEqual([
      { method: 'create', args: [{ name: 'PORT', value: '8080', valueType: 'int' }] },
    ]);
  });

  it('rides with a value written to a stored key, which keeps its stored type as the target', async () => {
    const { io, calls } = fakeIo();
    await writeCellValue({
      io,
      secret: secret('GREETING', { id: 'row-7', version: 2, valueType: 'string' }),
      name: 'GREETING',
      value: 'Hello ${NAME}',
      policy: null,
      isProduction: false,
      valueType: 'template',
    });
    expect(calls[0]?.args).toEqual([
      { id: 'row-7', name: 'GREETING', version: 2, valueType: 'string' },
      { value: 'Hello ${NAME}', valueType: 'template' },
    ]);
  });

  it('changes alone through the metadata route, appending no version', async () => {
    const { io, calls } = fakeIo();
    await writeCellType({
      io,
      secret: secret('PORT', { id: 'row-2', version: 5 }),
      valueType: 'int',
    });
    expect(calls).toEqual([
      {
        method: 'patchMetadata',
        args: [{ id: 'row-2', name: 'PORT', version: 5 }, { valueType: 'int' }],
      },
    ]);
  });

  it('refuses a change to or from a template without the value, before any request', async () => {
    const { io, calls } = fakeIo();
    const write = writeCellType({ io, secret: secret('DSN'), valueType: 'template' });
    await write.catch((cause: unknown) =>
      expect(errorMessage(cause)).toBe(TEMPLATE_RETYPE_NEEDS_VALUE),
    );
    await expect(write).rejects.toBeDefined();
    expect(calls).toEqual([]);
  });

  it('refuses a locked environment, saying so', async () => {
    const write = writeCellType({ io: null, secret: secret('PORT'), valueType: 'int' });
    await write.catch((cause: unknown) => expect(errorMessage(cause)).toBe(KEY_UNAVAILABLE));
    await expect(write).rejects.toBeDefined();
  });
});

describe('what a line will not write over a stored value', () => {
  const stored = { valueType: 'string' };

  it('refuses a template retype when nothing was read and nothing typed, in the single table’s words', () => {
    // The seed reveal failed: the box is empty because nothing was read, and
    // writing it would put an empty string over the credential.
    expect(
      lineWriteRefusal({ stored, seeded: false, draft: '', baseline: '', pendingType: 'template' }),
    ).toBe(TEMPLATE_RETYPE_NEEDS_VALUE);
    expect(
      lineWriteRefusal({
        stored: { valueType: 'template' },
        seeded: false,
        draft: '',
        baseline: '',
        pendingType: 'string',
      }),
    ).toBe(TEMPLATE_RETYPE_NEEDS_VALUE);
  });

  it('lets a retype through once the value is read, an empty stored value included', () => {
    expect(
      lineWriteRefusal({
        stored,
        seeded: true,
        draft: 'v',
        baseline: 'v',
        pendingType: 'template',
      }),
    ).toBeNull();
    expect(
      lineWriteRefusal({ stored, seeded: true, draft: '', baseline: '', pendingType: 'template' }),
    ).toBeNull();
  });

  it('lets a retype through with a new value typed, read or not', () => {
    expect(
      lineWriteRefusal({
        stored,
        seeded: false,
        draft: 'Hello ${NAME}',
        baseline: '',
        pendingType: 'template',
      }),
    ).toBeNull();
  });

  it('refuses an emptied value, which the single table never writes', () => {
    expect(
      lineWriteRefusal({ stored, seeded: true, draft: '', baseline: 'secret', pendingType: null }),
    ).toBe(EMPTY_VALUE_REFUSAL);
    expect(
      lineWriteRefusal({ stored, seeded: true, draft: '', baseline: 'secret', pendingType: 'int' }),
    ).toBe(EMPTY_VALUE_REFUSAL);
  });

  it('leaves a type change within plain text, and a key not stored here, alone', () => {
    // A type-only change takes the metadata route and writes no value.
    expect(
      lineWriteRefusal({ stored, seeded: false, draft: '', baseline: '', pendingType: 'int' }),
    ).toBeNull();
    expect(
      lineWriteRefusal({
        stored: null,
        seeded: false,
        draft: '',
        baseline: '',
        pendingType: 'template',
      }),
    ).toBeNull();
  });

  it('says what to do, with no dash in it', () => {
    expect(EMPTY_VALUE_REFUSAL).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('deleting the selected keys from the environments chosen', () => {
  const targets = [
    { slug: 'development', name: 'Development', isProduction: false, names: ['A', 'B'] },
    { slug: 'production', name: 'Production', isProduction: true, names: ['A'] },
  ];

  it('deletes each key in each environment, one request each, in order', async () => {
    const asked: string[] = [];
    const outcomes = await deleteEachAcross(targets, async (target, name) => {
      asked.push(`${target.slug}/${name}`);
    });
    expect(asked).toEqual(['development/A', 'development/B', 'production/A']);
    expect(bulkSucceeded(outcomes)).toBe(true);
    expect(summarizeBulkDelete(outcomes)).toEqual({
      variant: 'success',
      title: 'Deleted 3 secrets from Development and Production',
    });
  });

  it('reports a partial result per environment, never as success', async () => {
    const outcomes = await deleteEachAcross(targets, async (target) => {
      if (target.slug === 'production') throw forbidden;
    });
    expect(bulkSucceeded(outcomes)).toBe(false);
    expect(outcomes[1]).toMatchObject({ slug: 'production', deleted: [], notAttempted: [] });
    expect(outcomes[1]?.failed.map((entry) => entry.name)).toEqual(['A']);
    const summary = summarizeBulkDelete(outcomes);
    expect(summary.variant).toBe('error');
    expect(summary.title).toBe('Deleted 2 of 3 secrets');
    expect(summary.description).toMatch(/^Production: not deleted A \(/);
  });

  it('stops at a rate limit, and says what was not attempted', async () => {
    const outcomes = await deleteEachAcross(targets, async (target, name) => {
      if (target.slug === 'development' && name === 'B') throw rateLimited;
    });
    expect(outcomes[0]?.failed.map((entry) => entry.name)).toEqual(['B']);
    expect(outcomes[1]?.notAttempted).toEqual(['A']);
    expect(summarizeBulkDelete(outcomes).description).toContain('Not attempted: A.');
  });

  it('names the environments it could not check, success or not', async () => {
    const outcomes = await deleteEachAcross(targets.slice(0, 1), async () => {});
    expect(summarizeBulkDelete(outcomes, ['Staging']).description).toBe(
      'Staging was not checked: only its first page of keys was read, and it may also hold some of these.',
    );
  });

  it('names a chosen environment that could not be read as not deleted from', async () => {
    // Ticked in the selection bar, but unread: the delete never reached it, so
    // a green "Deleted 2 secrets from Development" must say so as well.
    const outcomes = await deleteEachAcross(targets.slice(0, 1), async () => {});
    const summary = summarizeBulkDelete(outcomes, [], ['Production']);
    expect(summary.title).toBe('Deleted 2 secrets from Development');
    expect(summary.description).toBe(
      'Production could not be read, so nothing was deleted from it.',
    );

    const failed = await deleteEachAcross(targets.slice(0, 1), async () => {
      throw forbidden;
    });
    expect(summarizeBulkDelete(failed, [], ['Production', 'QA']).description).toMatch(
      /Production and QA could not be read, so nothing was deleted from them\.$/,
    );
  });
});
