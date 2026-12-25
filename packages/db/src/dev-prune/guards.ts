import { isUuid } from '@xecret/core/ids';

/**
 * The command line of `scripts/dev-db-prune.ts`, and the guards that stand
 * between it and a database.
 *
 * Pure: nothing here connects to anything. The script calls {@link prepareRun}
 * and {@link confirmationMissing} before it opens a connection, so a refusal
 * here means nothing was read and nothing was written.
 *
 * ── Why the host is the guard ──
 * The `dev` branch is a copy-on-write copy of production. Its rows are
 * production's rows, so nothing *inside* the database can tell the two apart:
 * the only difference is the endpoint the connection string names. The script
 * therefore refuses unless the connection string's host is exactly the one the
 * operator typed as `--expect-host`, and unless that host is not the endpoint
 * typed as `--production-host`. Both are required, so a run can never lean on
 * a default for either.
 */

export interface PruneOptions {
  /** Organisation ids to keep. Everything else goes. */
  readonly keepOrgIds: readonly string[];
  /** Addresses of the accounts to keep, ASCII-lower-cased. Everything else goes. */
  readonly keepUserEmails: readonly string[];
  /** Kept addresses whose `workos_user_id` is cleared. A subset of {@link keepUserEmails}. */
  readonly unlinkEmails: readonly string[];
}

export interface PruneRun {
  /** The connection string. Never printed: it carries a password. */
  readonly url: string;
  readonly urlSource: 'MIGRATION_DATABASE_URL' | 'DATABASE_URL';
  readonly target: { readonly host: string; readonly database: string; readonly role: string };
  readonly expectHost: string;
  readonly productionHost: string;
  readonly options: PruneOptions;
  readonly dryRun: boolean;
  readonly yes: boolean;
}

export type Prepared = { ok: true; run: PruneRun } | { ok: false; message: string };

export const USAGE = [
  'phase run --env Development -- npm run db:dev-prune -- \\',
  '  --keep-org <uuid> [--keep-org <uuid> …] \\',
  '  --keep-user-email <address> [--keep-user-email <address> …] \\',
  '  [--unlink-email <address> …] \\',
  '  --expect-host <dev endpoint host> --production-host <production endpoint host> \\',
  '  [--dry-run | --yes]',
].join('\n');

const REPEATED = ['keep-org', 'keep-user-email', 'unlink-email'] as const;
const SINGLE = ['expect-host', 'production-host'] as const;
const SWITCHES = ['dry-run', 'yes'] as const;

type Repeated = (typeof REPEATED)[number];
type Single = (typeof SINGLE)[number];
type Switch = (typeof SWITCHES)[number];

interface ParsedArgs {
  repeated: Record<Repeated, string[]>;
  single: Partial<Record<Single, string>>;
  switches: Record<Switch, boolean>;
}

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

function parseArgs(argv: readonly string[]): ParsedArgs | string {
  const parsed: ParsedArgs = {
    repeated: { 'keep-org': [], 'keep-user-email': [], 'unlink-email': [] },
    single: {},
    switches: { 'dry-run': false, yes: false },
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith('--')) return `Unexpected argument "${token}".`;
    const name = token.slice(2);
    if (isOneOf(SWITCHES, name)) {
      parsed.switches[name] = true;
      continue;
    }
    if (!isOneOf(REPEATED, name) && !isOneOf(SINGLE, name)) return `Unknown option ${token}.`;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return `${token} needs a value.`;
    i += 1;
    if (isOneOf(REPEATED, name)) {
      parsed.repeated[name].push(value);
    } else {
      if (parsed.single[name] !== undefined) return `${token} was given twice.`;
      parsed.single[name] = value;
    }
  }
  return parsed;
}

/** ASCII only, compared the way the sign-in linker compares (`isSameAddress`). */
export function asciiAddress(value: string): string | null {
  const trimmed = value.trim();
  if (!/^[!-~]+@[!-~]+\.[!-~]+$/.test(trimmed)) return null;
  return trimmed.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** A bare host name, lower-cased; `null` for anything that is not one (a URL, a port, a path). */
export function normalizeHost(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) return null;
  return host;
}

/**
 * The compute endpoint a Neon host names: its first label without the
 * `-pooler` suffix. `ep-cool-name-123.region.aws.neon.tech` and
 * `ep-cool-name-123-pooler.region.aws.neon.tech` are one endpoint, so typing
 * one as `--expect-host` and the other as `--production-host` must not pass as
 * two different databases.
 */
export function endpointOf(host: string): string {
  const [first = '', ...rest] = host.split('.');
  return [first.replace(/-pooler$/, ''), ...rest].join('.');
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Parses the command line and applies every guard but the confirmation:
 * required options, the host checks, and the shape of every id and address.
 */
export function prepareRun(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Prepared {
  const refuse = (message: string): Prepared => ({ ok: false, message });

  const parsed = parseArgs(argv);
  if (typeof parsed === 'string') return refuse(`${parsed}\n\n${USAGE}`);

  // ── The two hosts ──
  const rawExpect = parsed.single['expect-host'];
  const rawProduction = parsed.single['production-host'];
  if (rawExpect === undefined || rawProduction === undefined) {
    return refuse(
      'Both --expect-host and --production-host are required: the dev branch is a copy of ' +
        'production, and the endpoint is the only thing that tells them apart.\n\n' +
        USAGE,
    );
  }
  const expectHost = normalizeHost(rawExpect);
  const productionHost = normalizeHost(rawProduction);
  if (expectHost === null) return refuse(`--expect-host "${rawExpect}" is not a host name.`);
  if (productionHost === null) {
    return refuse(`--production-host "${rawProduction}" is not a host name.`);
  }
  if (endpointOf(expectHost) === endpointOf(productionHost)) {
    return refuse(
      `--expect-host and --production-host name the same endpoint (${endpointOf(expectHost)}). ` +
        'Refusing: this would prune production.',
    );
  }

  // ── What to keep ──
  const keepOrgIds = dedupe(parsed.repeated['keep-org'].map((id) => id.trim().toLowerCase()));
  if (keepOrgIds.length === 0) return refuse(`At least one --keep-org is required.\n\n${USAGE}`);
  const badOrg = keepOrgIds.find((id) => !isUuid(id));
  if (badOrg !== undefined) return refuse(`--keep-org "${badOrg}" is not an organisation id.`);

  const keepUserEmails: string[] = [];
  for (const raw of parsed.repeated['keep-user-email']) {
    const address = asciiAddress(raw);
    if (address === null) return refuse(`--keep-user-email "${raw}" is not an ASCII address.`);
    keepUserEmails.push(address);
  }
  if (keepUserEmails.length === 0) {
    return refuse(`At least one --keep-user-email is required.\n\n${USAGE}`);
  }

  const unlinkEmails: string[] = [];
  for (const raw of parsed.repeated['unlink-email']) {
    const address = asciiAddress(raw);
    if (address === null) return refuse(`--unlink-email "${raw}" is not an ASCII address.`);
    if (!keepUserEmails.includes(address)) {
      return refuse(
        `--unlink-email ${address} is not also a --keep-user-email. Only a kept account can be ` +
          'unlinked: every other account is deleted.',
      );
    }
    unlinkEmails.push(address);
  }

  // ── The connection string, checked against the hosts ──
  const fromMigration = env['MIGRATION_DATABASE_URL'];
  const url = fromMigration || env['DATABASE_URL'];
  if (!url) {
    return refuse(
      'Neither MIGRATION_DATABASE_URL nor DATABASE_URL is set. Run it under Phase: ' +
        'phase run --env Development -- npm run db:dev-prune -- …',
    );
  }
  const urlSource = fromMigration ? 'MIGRATION_DATABASE_URL' : 'DATABASE_URL';
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return refuse(`${urlSource} is not a URL.`);
  }
  const host = normalizeHost(parsedUrl.hostname);
  if (host === null) return refuse(`${urlSource} names no host.`);
  if (host !== expectHost) {
    return refuse(
      `${urlSource} connects to ${host}, not to --expect-host ${expectHost}. Refusing before ` +
        'connecting. Check which Phase environment this ran under.',
    );
  }
  if (endpointOf(host) === endpointOf(productionHost)) {
    return refuse(`${urlSource} connects to the production endpoint ${host}. Refusing.`);
  }

  return {
    ok: true,
    run: {
      url,
      urlSource,
      target: {
        host,
        database: decodeURIComponent(parsedUrl.pathname.replace(/^\//, '')) || '(default)',
        role: decodeURIComponent(parsedUrl.username) || '(default)',
      },
      expectHost,
      productionHost,
      options: {
        keepOrgIds,
        keepUserEmails: dedupe(keepUserEmails),
        unlinkEmails: dedupe(unlinkEmails),
      },
      dryRun: parsed.switches['dry-run'],
      yes: parsed.switches.yes,
    },
  };
}

/** The rule printed after the summary: a run that writes needs `--yes`; a dry run never does. */
export function confirmationMissing(run: PruneRun): string | null {
  if (run.dryRun || run.yes) return null;
  return (
    `Nothing was done. This deletes from ${run.target.host} and cannot be undone. ` +
    'Run it with --dry-run first, then again with --yes.'
  );
}

/** What the script prints before it asks for `--yes`. Never the password. */
export function describeRun(run: PruneRun): string[] {
  return [
    `Target:      ${run.target.host} (database ${run.target.database}, role ${run.target.role}, from ${run.urlSource})`,
    `Production:  ${run.productionHost} (refused)`,
    `Mode:        ${run.dryRun ? 'dry run: everything is done, then rolled back' : 'COMMIT'}`,
    `Keep orgs:   ${run.options.keepOrgIds.join(', ')}`,
    `Keep users:  ${run.options.keepUserEmails.join(', ')}`,
    `Unlink:      ${run.options.unlinkEmails.length > 0 ? run.options.unlinkEmails.join(', ') : '(none)'}`,
    'Removed:     every other organisation and account, every session and token, every webhook,',
    '             every invitation, and every payment-provider link.',
  ];
}
