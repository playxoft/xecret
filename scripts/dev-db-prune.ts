#!/usr/bin/env -S npx tsx
/**
 * Trims the Neon `dev` branch, a copy-on-write copy of production, down to the
 * owner's own organisations and accounts, so localhost and staging can use it.
 *
 *   phase run --env Development -- npm run db:dev-prune -- \
 *     --keep-org <uuid> --keep-org <uuid> \
 *     --keep-user-email rnithin133@gmail.com [--keep-user-email …] \
 *     --unlink-email rnithin133@gmail.com \
 *     --expect-host <dev endpoint host> --production-host <prod endpoint host> \
 *     [--dry-run | --yes]
 *
 * Run it with `--dry-run` first: it does everything, prints what it did and the
 * counts of every table before and after, then rolls back. Then run it again
 * with `--yes`. The procedure around it (resetting the branch from `main`
 * first) is `docs/operations/dev-branch.md`.
 *
 * ## Guards, before anything is read or written
 *
 * The connection string (`MIGRATION_DATABASE_URL`, the owner role, else
 * `DATABASE_URL`) must name exactly `--expect-host`, and `--expect-host` must
 * not be the endpoint `--production-host` names (pooled or direct). Both are
 * required. The target and a summary are printed, and nothing connects
 * without `--yes` unless it is a dry run. See `packages/db/src/dev-prune/guards.ts`.
 *
 * ## What it does
 *
 * One transaction (`packages/db/src/dev-prune/prune.ts`, where `TABLE_PLAN`
 * says what happens to each table):
 *
 *  - every organisation not kept goes, with everything that belongs to it;
 *  - every account not kept goes, with everything that belongs to it;
 *  - every session, CLI token, CLI sign-in, service token and invitation goes,
 *    kept accounts' included: a token hash copied from production must never
 *    authenticate against dev or staging;
 *  - every webhook goes, so dev and staging can never deliver to a real endpoint;
 *  - kept organisations are taken off their Dodo ids (`detachFromProvider`), and
 *    every Dodo record (checkouts, seat pushes, trials, events, licence keys)
 *    goes; plans stay as data;
 *  - each `--unlink-email` has its `workos_user_id` cleared, so the next sign-in
 *    through WorkOS Staging adopts the account by its verified address, with its
 *    vault, keys and memberships as they were;
 *  - the result is checked (no orphan behind any foreign key, nothing but what
 *    was kept, every token table empty, every trigger enabled) before it commits.
 *
 * It never connects to anything but the database the guards accepted.
 */

import { createDatabaseHandle } from '../packages/db/src/client.ts';
import {
  confirmationMissing,
  describeRun,
  prepareRun,
} from '../packages/db/src/dev-prune/guards.ts';
import {
  KNOWN_TABLES,
  PruneIntegrityError,
  PruneRefusal,
  runDevPrune,
} from '../packages/db/src/dev-prune/prune.ts';
import type { KnownTable, PruneReport } from '../packages/db/src/dev-prune/prune.ts';

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const SUMMARY_TABLES: readonly KnownTable[] = [
  'organizations',
  'users',
  'projects',
  'environments',
  'secrets',
  'sessions',
  'cli_tokens',
  'cli_auth_codes',
  'service_tokens',
];
const TOKEN_TABLES: readonly KnownTable[] = [
  'sessions',
  'cli_tokens',
  'cli_auth_codes',
  'service_tokens',
];

function printReport(report: PruneReport): void {
  console.log('Kept organisations:');
  for (const org of report.keptOrganizations) console.log(`  ${org.name}  (${org.id})`);
  console.log('Kept accounts:');
  for (const user of report.keptUsers) {
    console.log(`  ${user.email}${user.unlink ? '  (unlinked from WorkOS)' : ''}`);
  }
  if (report.warnings.length > 0) {
    console.log('Notes:');
    for (const warning of report.warnings) console.log(`  ! ${warning}`);
  }
  console.log(
    report.triggersDisabled.length > 0
      ? `Triggers disabled for the deletes, then re-enabled: ${report.triggersDisabled.join(', ')}`
      : 'No trigger needed disabling.',
  );
  if (report.detached.length > 0) {
    console.log('Dodo links cleared (production’s ids; nothing was sent to Dodo):');
    for (const d of report.detached) {
      console.log(
        `  ${d.orgId}  subscription ${d.dodoSubscriptionId ?? '-'}  customer ${d.dodoCustomerId ?? '-'}`,
      );
    }
  }

  console.log('');
  console.log('Steps, in order:');
  const tableWidth = Math.max(...report.steps.map((s) => s.table.length));
  for (const s of report.steps) {
    console.log(
      `  ${s.table.padEnd(tableWidth)}  ${s.action.padEnd(11)}  ${String(s.rows).padStart(7)}  ${s.note}`,
    );
  }

  console.log('');
  console.log('Rows per table:');
  const width = Math.max(...KNOWN_TABLES.map((t) => t.length));
  console.log(`  ${'table'.padEnd(width)}  ${'before'.padStart(8)}  ${'after'.padStart(8)}`);
  for (const table of KNOWN_TABLES) {
    console.log(
      `  ${table.padEnd(width)}  ${String(report.before[table]).padStart(8)}  ${String(report.after[table]).padStart(8)}`,
    );
  }

  console.log('');
  console.log('Remaining:');
  for (const table of SUMMARY_TABLES) console.log(`  ${table.padEnd(16)} ${report.after[table]}`);
  const leftover = TOKEN_TABLES.filter((t) => report.after[t] !== 0);
  console.log(
    leftover.length === 0
      ? '  Every token table is empty.'
      : `  ✗ Token tables not empty: ${leftover.join(', ')}`,
  );
}

async function main(): Promise<void> {
  const prepared = prepareRun(process.argv.slice(2), process.env);
  if (!prepared.ok) fail(prepared.message);
  const { run } = prepared;

  for (const line of describeRun(run)) console.log(`  ${line}`);
  console.log('');
  const missing = confirmationMissing(run);
  if (missing !== null) fail(missing);

  const { db, end } = createDatabaseHandle({ connectionString: run.url });
  try {
    const { report, committed } = await runDevPrune(db, run.options, { dryRun: run.dryRun });
    printReport(report);
    console.log('');
    console.log(
      committed
        ? `✓ Committed to ${run.target.host}.`
        : '✓ Dry run: rolled back, nothing was changed. Run again with --yes to commit.',
    );
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof PruneRefusal || error instanceof PruneIntegrityError) {
      console.error(`✗ ${error.message}`);
    } else {
      console.error(error);
    }
    console.error('✗ Rolled back: nothing was changed.');
  } finally {
    await end();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
