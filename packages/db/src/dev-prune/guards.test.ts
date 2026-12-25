import { describe, expect, it } from 'vitest';
import { confirmationMissing, describeRun, endpointOf, prepareRun } from './guards';
import type { Prepared, PruneRun } from './guards';

/**
 * The guards run before the script opens a connection, so every refusal here
 * is a run that read nothing and wrote nothing. None of these tests has a
 * database to reach: the URLs name hosts that do not exist.
 */

const DEV = 'ep-dev-branch-123456.ap-southeast-1.aws.neon.tech';
const PROD = 'ep-main-branch-654321.ap-southeast-1.aws.neon.tech';
const ORG_A = '018f3a1b-0000-7000-8000-000000000001';
const ORG_B = '018f3a1b-0000-7000-8000-000000000002';

const urlFor = (host: string) =>
  `postgresql://neondb_owner:s3cret-password@${host}/neondb?sslmode=require`;

function args(
  overrides: { expect?: string; production?: string; extra?: string[] } = {},
): string[] {
  return [
    '--keep-org',
    ORG_A,
    '--keep-org',
    ORG_B,
    '--keep-user-email',
    'Owner@Example.com',
    '--keep-user-email',
    'second@example.com',
    '--unlink-email',
    'owner@example.com',
    '--expect-host',
    overrides.expect ?? DEV,
    '--production-host',
    overrides.production ?? PROD,
    ...(overrides.extra ?? []),
  ];
}

function refusal(prepared: Prepared): string {
  if (prepared.ok) throw new Error('expected a refusal');
  return prepared.message;
}

function accepted(prepared: Prepared): PruneRun {
  if (!prepared.ok) throw new Error(`expected a run, got: ${prepared.message}`);
  return prepared.run;
}

describe('prepareRun: the host guards', () => {
  it('accepts a connection string whose host is --expect-host', () => {
    const run = accepted(prepareRun(args(), { MIGRATION_DATABASE_URL: urlFor(DEV) }));
    expect(run.target).toEqual({ host: DEV, database: 'neondb', role: 'neondb_owner' });
    expect(run.urlSource).toBe('MIGRATION_DATABASE_URL');
    expect(run.options).toEqual({
      keepOrgIds: [ORG_A, ORG_B],
      keepUserEmails: ['owner@example.com', 'second@example.com'],
      unlinkEmails: ['owner@example.com'],
    });
  });

  it('refuses a host mismatch: the connection string names another host', () => {
    const message = refusal(prepareRun(args(), { MIGRATION_DATABASE_URL: urlFor(PROD) }));
    expect(message).toContain(`connects to ${PROD}, not to --expect-host ${DEV}`);
    expect(message).toContain('Refusing before connecting');
  });

  it('refuses a host mismatch from the fallback DATABASE_URL too', () => {
    const message = refusal(
      prepareRun(args(), { DATABASE_URL: urlFor('ep-somewhere-else.aws.neon.tech') }),
    );
    expect(message).toMatch(/^DATABASE_URL connects to ep-somewhere-else/);
  });

  it('prefers MIGRATION_DATABASE_URL over DATABASE_URL', () => {
    const message = refusal(
      prepareRun(args(), { MIGRATION_DATABASE_URL: urlFor(PROD), DATABASE_URL: urlFor(DEV) }),
    );
    expect(message).toMatch(/^MIGRATION_DATABASE_URL connects to/);
  });

  it('refuses --expect-host equal to --production-host', () => {
    const message = refusal(
      prepareRun(args({ expect: PROD, production: PROD }), {
        MIGRATION_DATABASE_URL: urlFor(PROD),
      }),
    );
    expect(message).toContain('name the same endpoint');
    expect(message).toContain('this would prune production');
  });

  it('refuses the same endpoint spelled pooled and direct, or in another case', () => {
    const pooled = PROD.replace('654321', '654321-pooler');
    expect(endpointOf(pooled)).toBe(PROD);
    expect(
      refusal(prepareRun(args({ expect: pooled }), { MIGRATION_DATABASE_URL: urlFor(pooled) })),
    ).toContain('name the same endpoint');
    expect(
      refusal(
        prepareRun(args({ expect: PROD.toUpperCase() }), { MIGRATION_DATABASE_URL: urlFor(PROD) }),
      ),
    ).toContain('name the same endpoint');
  });

  it('requires both hosts', () => {
    const withoutProduction = args().filter(
      (_, i, all) => all[i] !== '--production-host' && all[i - 1] !== '--production-host',
    );
    expect(
      refusal(prepareRun(withoutProduction, { MIGRATION_DATABASE_URL: urlFor(DEV) })),
    ).toContain('Both --expect-host and --production-host are required');
    const withoutExpect = args().filter(
      (_, i, all) => all[i] !== '--expect-host' && all[i - 1] !== '--expect-host',
    );
    expect(refusal(prepareRun(withoutExpect, { MIGRATION_DATABASE_URL: urlFor(DEV) }))).toContain(
      'Both --expect-host and --production-host are required',
    );
  });

  it('refuses a URL where a host name belongs', () => {
    expect(
      refusal(prepareRun(args({ expect: urlFor(DEV) }), { MIGRATION_DATABASE_URL: urlFor(DEV) })),
    ).toContain('is not a host name');
  });

  it('refuses to run with no connection string at all', () => {
    expect(refusal(prepareRun(args(), {}))).toContain(
      'Neither MIGRATION_DATABASE_URL nor DATABASE_URL',
    );
  });
});

describe('prepareRun: what to keep', () => {
  const env = { MIGRATION_DATABASE_URL: urlFor(DEV) };

  it('requires an organisation and an account to keep', () => {
    const noOrgs = args().filter(
      (_, i, all) => all[i] !== '--keep-org' && all[i - 1] !== '--keep-org',
    );
    expect(refusal(prepareRun(noOrgs, env))).toContain('At least one --keep-org');
    const noUsers = args().filter(
      (_, i, all) =>
        !['--keep-user-email', '--unlink-email'].includes(all[i]!) &&
        !['--keep-user-email', '--unlink-email'].includes(all[i - 1]!),
    );
    expect(refusal(prepareRun(noUsers, env))).toContain('At least one --keep-user-email');
  });

  it('refuses an organisation id that is not one, and an address that is not ASCII', () => {
    expect(refusal(prepareRun([...args(), '--keep-org', 'playxoft'], env))).toContain(
      '"playxoft" is not an organisation id',
    );
    expect(
      refusal(prepareRun([...args(), '--keep-user-email', 'ówner@example.com'], env)),
    ).toContain('is not an ASCII address');
  });

  it('refuses an unlink of an account that is not kept', () => {
    expect(
      refusal(prepareRun([...args(), '--unlink-email', 'stranger@example.com'], env)),
    ).toContain('is not also a --keep-user-email');
  });

  it('refuses an unknown option, a missing value and a stray argument', () => {
    expect(refusal(prepareRun([...args(), '--keep-everything'], env))).toContain(
      'Unknown option --keep-everything',
    );
    expect(refusal(prepareRun([...args(), '--keep-org'], env))).toContain(
      '--keep-org needs a value',
    );
    expect(refusal(prepareRun([...args(), 'yes'], env))).toContain('Unexpected argument "yes"');
    expect(refusal(prepareRun([...args(), '--expect-host', DEV], env))).toContain(
      'was given twice',
    );
  });
});

describe('the confirmation', () => {
  const env = { MIGRATION_DATABASE_URL: urlFor(DEV) };

  it('refuses a run that writes without --yes', () => {
    const run = accepted(prepareRun(args(), env));
    expect(confirmationMissing(run)).toContain('Nothing was done');
    expect(confirmationMissing(run)).toContain('--dry-run first, then again with --yes');
  });

  it('accepts --yes, and never asks a dry run for it', () => {
    expect(confirmationMissing(accepted(prepareRun(args({ extra: ['--yes'] }), env)))).toBeNull();
    expect(
      confirmationMissing(accepted(prepareRun(args({ extra: ['--dry-run'] }), env))),
    ).toBeNull();
  });

  it('prints the target and the plan, and never the password', () => {
    const lines = describeRun(accepted(prepareRun(args({ extra: ['--dry-run'] }), env))).join('\n');
    expect(lines).toContain(DEV);
    expect(lines).toContain(PROD);
    expect(lines).toContain('dry run');
    expect(lines).toContain(ORG_A);
    expect(lines).not.toContain('s3cret-password');
  });
});
