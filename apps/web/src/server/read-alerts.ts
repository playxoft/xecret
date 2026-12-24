import type { SightingPrincipalKind } from '@xecret/db/schema';
import {
  claimReadAlertDigest,
  findOrganizationById,
  findUserById,
  listOrgsOwedReadAlerts,
  listReadAlertRecipients,
  loadEntitlements,
  markSightingsNotEmailed,
  recordReadSighting,
  takeOwedSightings,
} from '@xecret/db/repositories';
import type { OwedSighting, SightingRecord } from '@xecret/db/repositories';
import type { Principal } from './actor';
import { publicOrigin } from './bindings';
import type { ServiceContext } from './context';
import { describeError } from './logging';
import { describeMailFailure, mailerFrom } from './mail';
import { readAlertDigestMail } from './notification-mail';
import type { ReadAlertSighting } from './notification-mail';
import { readAlertsActive } from './schemas/resources';
import type { EnvironmentScope } from './tenancy';

/**
 * New-location read alerts (P19 §7): the first read of an environment from a
 * network (or by a device) nobody had seen read it before is told to the
 * organisation's owners and admins.
 *
 * ── A read is never slower, and never refused, for being noted ──
 * `noteEnvironmentRead` is synchronous and cannot throw. Everything it does —
 * resolving a label, the upsert, the throttle, the mail — runs after the
 * response, in `services.waitUntil`. It sits on the pull, the export and the
 * reveal, the hottest paths in the product, and the only cost it may add to
 * them is a few comparisons of facts the request already holds: the address,
 * the plan, and the environment's switch. A read the plan does not cover, or an
 * environment with alerts off, costs nothing more than that.
 *
 * ── What counts as "new" ──
 * One (environment, principal, network) triple, recorded in
 * `environment_read_sightings` (migration 0032). The principal is the *device*
 * for a CLI login and a CI token (each login and each token is its own row)
 * and the *person* for a browser session, so a new laptop is a new sighting and
 * a new browser tab is not.
 *
 * The address is recorded as the network it belongs to, never whole: an IPv4
 * address as its /24 (203.0.113.5 is 203.0.113.0/24), so one office, one NAT
 * pool or one CI provider's rack is one sighting rather than one per address;
 * an IPv6 address as its /64, the unit a single host's privacy addresses rotate
 * within, so one laptop is one sighting rather than one a day. A v4 address
 * reaching us as v4-mapped v6 is recorded as the v4 network it is in. A row
 * stored whole before migration 0038 counts as its /24 (`recordReadSighting`).
 *
 * ── One mail a day, at most ──
 * A new sighting mails at once only if the organisation has not been mailed in
 * the last day (`claimReadAlertDigest`, one statement, so two reads arriving
 * together send one mail between them). Otherwise it waits, owed, for the
 * scheduled sweep, which sends one digest per organisation once its day is up.
 * A CI fleet on rotating addresses therefore produces one email a day listing
 * them, never one per runner, and the first new network after a quiet day is
 * still told straight away.
 *
 * ── Who it goes to ──
 * The organisation's active owners and admins, less each who has switched
 * "Email me about new read locations" off in their account settings
 * (`listReadAlertRecipients`, migration 0038). The switch is the person's, not
 * the organisation's: the sightings are recorded whoever is mailed, the
 * environment's policy settings list them, and the audit log is unchanged.
 * When nobody is left, nothing is mailed, the day is not spent, and what was
 * owed is recorded as not emailed (`deliverOwed`).
 *
 * ── What a digest says ──
 * Where and by whom (project and environment slugs, whether it is production,
 * the reader's email or token name, the network, when) and where to switch the
 * alerts off, for an environment or for oneself. Never a secret's name or
 * value: this mail goes to an inbox, and the question it answers is "was that
 * us?", not "what was read?".
 */

/** The throttle: at most one alert mail per organisation per this long. */
export const READ_ALERT_DIGEST_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * How much sooner than a full day the scheduled sweep may send the next
 * digest. The sweep runs at fixed times (10:17 and 22:17 UTC today), and a
 * digest it sent at 10:17:05 would otherwise hold back the next day's run at
 * 10:17:02, by three seconds, for another twelve hours: the steady state of a
 * busy organisation would be a digest every day and a half. An hour covers the
 * drift of a scheduled run and the time one sweep takes to reach its last
 * organisation. A read never claims early; only the sweep does.
 */
export const READ_ALERT_SWEEP_GRACE_MS = 60 * 60_000;

/**
 * Sightings one digest lists. More wait for the next one, a day later.
 *
 * Raised from 50 when the throttle went from an hour to a day: at 50, the most
 * an organisation could be told about would have fallen from 1,200 sightings a
 * day to 50, and a CI fleet meeting more new networks than that in a day would
 * have built a backlog that only grew, each digest further behind the last.
 */
export const READ_ALERT_DIGEST_SIZE = 200;

/** Organisations one sweep serves. The rest are served by the next scheduled run. */
export const READ_ALERT_SWEEP_ORGS = 50;

/**
 * How many owed sightings of an organisation no longer entitled are cleared per
 * sweep. Bounded so one run is bounded; the backlog is only what was owed at
 * the downgrade, because nothing is recorded after it.
 */
const UNENTITLED_DRAIN = 1000;

const RECIPIENT_LIMIT = 20;

/**
 * Another environment a read delivered values from — a parent, or one a
 * template reached into — with the two facts its alert setting is decided by.
 */
export interface AlsoReadEnvironment {
  id: string;
  isProduction: boolean;
  readAlerts: boolean | null;
}

/**
 * Notes that `principal` read `scope.environment` from this request's address —
 * and every environment in `alsoRead`, which a resolved pull delivered values
 * from, each under its **own** alert setting.
 *
 * ── Why the layers count ──
 * A pull of staging that resolves `${production.DB_PASSWORD}`, or inherits
 * from production, reads production's values. Noting only staging — off by
 * default, because it is not production — meant a new laptop could read
 * production through staging and production's alert never fired. Each
 * environment is asked its own `readAlertsActive`, so production's default
 * (on) applies to production's values, and staging's default (off) still keeps
 * staging's own sighting unrecorded.
 *
 * Skips — synchronously, at no cost — when the address is unknown, when the
 * plan does not include `newIpReadAlerts`, or when no environment read has its
 * alerts on (`readAlertsActive`: its own setting, else on for production only).
 */
export function noteEnvironmentRead(
  scope: EnvironmentScope,
  services: ServiceContext,
  principal: Principal,
  alsoRead: readonly AlsoReadEnvironment[] = [],
): void {
  try {
    const ip = services.meta.ipAddress;
    if (ip === null) return;
    if (!scope.entitlements.features.newIpReadAlerts) return;

    const noted = new Set<string>();
    for (const environment of [scope.environment, ...alsoRead]) {
      if (readAlertsActive(environment)) noted.add(environment.id);
    }
    if (noted.size === 0) return;

    const address = normaliseReadAddress(ip);
    if (address === null) return;

    services.waitUntil(
      noteNow(scope, services, principal, address, [...noted]).catch((cause: unknown) => {
        services.log
          .at('readAlerts')
          .error('Could not record a read sighting; the read itself was unaffected', {
            environmentId: scope.environment.id,
            error: describeError(cause),
          });
      }),
    );
  } catch (cause) {
    try {
      services.log
        .at('readAlerts')
        .error('Could not schedule a read sighting', { error: describeError(cause) });
    } catch {
      // A logger that throws has nothing left to report to.
    }
  }
}

async function noteNow(
  scope: EnvironmentScope,
  services: ServiceContext,
  principal: Principal,
  address: string,
  environmentIds: readonly string[],
): Promise<void> {
  const orgId = scope.organization.id;
  const who = await sightingPrincipalOf(services, principal);

  // One sighting per environment read, each in its own environment's list.
  // One digest for all of them: the throttle is the organisation's.
  let anyNew = false;
  for (const environmentId of environmentIds) {
    const { isNew } = await recordReadSighting(services.db, {
      orgId,
      environmentId,
      principalKind: who.kind,
      principalId: who.id,
      principalLabel: who.label,
      ipAddress: address,
    });
    anyNew ||= isNew;
  }
  if (!anyNew) return;

  // Mailed within the day: this sighting stays owed, and the sweep includes it
  // in the next digest once the day is up.
  await deliverOwed(
    services,
    scope.organization,
    new Date(Date.now() - READ_ALERT_DIGEST_INTERVAL_MS),
  );
}

/**
 * Who read, as a sighting records them.
 *
 *  - A browser session: the person — kind `user`, their id, their email.
 *  - A CLI login: the device — kind `cli_token`, the login's own token id, and
 *    the person's email with the device's name. The CLI principal carries the
 *    user id and not the email, so this is the one case that costs a lookup,
 *    after the response.
 *  - A service token: the token — its id and its name.
 */
async function sightingPrincipalOf(
  services: ServiceContext,
  principal: Principal,
): Promise<{ kind: SightingPrincipalKind; id: string; label: string | null }> {
  switch (principal.kind) {
    case 'user':
      return { kind: 'user', id: principal.user.id, label: principal.user.email };
    case 'cliToken': {
      const user = await findUserById(services.db, principal.userId);
      const device = principal.tokenName.trim();
      const label =
        user === null
          ? `${device === '' ? 'CLI' : device} (CLI)`
          : device === ''
            ? user.email
            : `${user.email} (${device})`;
      return { kind: 'cli_token', id: principal.tokenId, label };
    }
    case 'serviceToken':
      return { kind: 'service_token', id: principal.tokenId, label: principal.tokenName };
  }
}

/**
 * Mails an organisation what it is owed, if its day is up (`notSince`) and
 * anybody is to be told. Answers how many sightings a sent digest covered:
 * none when no digest went out.
 *
 * ── Who is asked first ──
 * The recipients are looked up before anything is claimed or taken. If the
 * lookup fails, nothing has changed: the day is not spent, nothing is marked,
 * and the owed sightings wait for the next attempt. If nobody is to be told
 * (every owner and admin has switched the email off, or the deployment sends
 * no mail), the day is not spent either, so whoever switches the email back on
 * is told about the next new network at once.
 *
 * ── What is marked, and how ──
 * Owed sightings are marked notified as they are taken, before the send, so a
 * mail that fails does not repeat them in the next digest. Under-notifying on a
 * mail failure is the direction to err: the environment's settings list every
 * sighting either way, and a failed send is logged. Each records whether an
 * inbox was reached (`emailed`): yes when the digest went to at least one
 * person, no when every send failed or nobody was to be told, so the settings
 * can say "Not emailed" rather than "Alert sent".
 *
 * With nobody to tell, what was owed is cleared, not left owed, the way an
 * organisation that lost the feature has its debt cleared (see the sweep):
 * left owed, it would put the organisation on every sweep's bounded work list
 * for nothing, and whoever switched the email back on would be sent a backlog
 * of reads from before they asked for it.
 */
async function deliverOwed(
  services: ServiceContext,
  organization: { id: string; name: string; slug: string },
  notSince: Date,
): Promise<number> {
  const log = services.log.at('readAlerts');
  const mailer = mailerFrom(services.env);
  const recipients =
    mailer === null
      ? []
      : await listReadAlertRecipients(services.db, organization.id, RECIPIENT_LIMIT);

  if (mailer === null || recipients.length === 0) {
    const cleared = await takeOwedSightings(services.db, organization.id, UNENTITLED_DRAIN, false);
    if (cleared.length > 0) {
      log.info(
        mailer === null
          ? 'Mail is not configured, so a read-alert digest was not sent'
          : 'Every owner and admin has switched read-location emails off; nothing was sent',
        { orgId: organization.id, sightings: cleared.length },
      );
    }
    return 0;
  }

  if (!(await claimReadAlertDigest(services.db, organization.id, notSince))) return 0;
  const owed = await takeOwedSightings(services.db, organization.id, READ_ALERT_DIGEST_SIZE, true);
  if (owed.length === 0) return 0;

  const origin = publicOrigin(services.env);
  const settingsUrls = new Map<string, string>();
  for (const sighting of owed) {
    // Keyed by the slugs the mail prints, and linking by the organisation's and
    // the project's ids: the dashboard's canonical address for it. A slug link
    // would still arrive, by way of the redirect old addresses get, but a
    // digest is read once and the click should not cost a second load.
    settingsUrls.set(
      `${sighting.projectSlug}/${sighting.environmentSlug}`,
      // The environment's policy section: the alert switch and the list of
      // every address it has been read from, which the email points to.
      `${origin}/app/${organization.id}/${sighting.projectId}/${sighting.environmentSlug}/settings/policy`,
    );
  }
  const sightings = owed.map(toMailSighting);

  // One at a time: a mail send is an outgoing connection, and this runs beside
  // whatever else the request or the sweep holds open.
  let delivered = 0;
  for (const recipient of recipients) {
    try {
      await mailer.send(
        readAlertDigestMail({
          to: recipient.email,
          toName: recipient.displayName,
          organizationName: organization.name,
          sightings,
          settingsUrls,
          // The person's own switch, which stops this mail for them alone.
          preferencesUrl: `${origin}/app/settings/notifications`,
        }),
      );
      delivered += 1;
    } catch (cause) {
      log.error('Could not email an administrator a read-alert digest', {
        orgId: organization.id,
        ...describeMailFailure(cause),
      });
    }
  }
  if (delivered === 0) {
    await markSightingsNotEmailed(
      services.db,
      organization.id,
      owed.map((sighting) => sighting.id),
    );
  }
  return owed.length;
}

/**
 * Whether a digest for this organisation would reach anybody now: the
 * deployment sends mail, and at least one owner or admin has the email on. The
 * environment's settings use it to say that what is owed will not be emailed.
 */
export async function readAlertsReachAnybody(
  services: ServiceContext,
  orgId: string,
): Promise<boolean> {
  if (mailerFrom(services.env) === null) return false;
  return (await listReadAlertRecipients(services.db, orgId, 1)).length > 0;
}

function toMailSighting(sighting: OwedSighting): ReadAlertSighting {
  return {
    projectSlug: sighting.projectSlug,
    environmentSlug: sighting.environmentSlug,
    isProduction: sighting.isProduction,
    who: sighting.principalLabel ?? FALLBACK_LABEL[sighting.principalKind],
    address: sighting.ipAddress,
    firstSeenAt: sighting.firstSeenAt,
  };
}

const FALLBACK_LABEL: Readonly<Record<SightingPrincipalKind, string>> = {
  user: 'a signed-in member',
  cli_token: 'a CLI login',
  service_token: 'a service token',
};

/**
 * The scheduled sweep: every organisation owed a digest whose day is up, up to
 * {@link READ_ALERT_SWEEP_ORGS}, gets one. Answers how many were sent.
 *
 * "Up" is {@link READ_ALERT_SWEEP_GRACE_MS} short of a full day here, so that a
 * digest this sweep sent yesterday never holds today's run back by the seconds
 * the two runs drift apart. Between runs the owed wait: with the sweep at 10:17
 * and 22:17 UTC, a sighting can wait up to a day and a half after the last
 * mail, unless a later new sighting finds the day up first and takes the owed
 * ones with it.
 *
 * ── An organisation that lost the feature ──
 * Its owed sightings are cleared, not mailed and not left owed. Not mailed,
 * because the plan no longer includes the alert. Not left owed, because the
 * sweep's work list is bounded and unordered, so organisations that would never
 * be served could crowd out the ones that should — every run, for ever. The sightings themselves stay, and the environment's settings still
 * list them: the data is the customer's, and the route that reads it is not
 * gated on the plan. Nothing new is recorded for such an organisation, so what
 * is cleared is only what was owed at the downgrade.
 *
 * Each organisation's failure is its own: logged, and the next one served.
 */
export async function sweepReadAlertDigests(services: ServiceContext): Promise<number> {
  const notSince = new Date(
    Date.now() - (READ_ALERT_DIGEST_INTERVAL_MS - READ_ALERT_SWEEP_GRACE_MS),
  );
  const orgIds = await listOrgsOwedReadAlerts(services.db, notSince, READ_ALERT_SWEEP_ORGS);

  let sent = 0;
  for (const orgId of orgIds) {
    try {
      const entitlements = await loadEntitlements(services.db, orgId);
      const organization = await findOrganizationById(services.db, orgId);
      if (!entitlements.features.newIpReadAlerts || organization === null) {
        await takeOwedSightings(services.db, orgId, UNENTITLED_DRAIN, false);
        continue;
      }
      if ((await deliverOwed(services, organization, notSince)) > 0) sent += 1;
    } catch (cause) {
      services.log
        .at('readAlerts')
        .error('Could not send an organisation its read-alert digest; it is retried next run', {
          orgId,
          error: describeError(cause),
        });
    }
  }
  return sent;
}

/* ── addresses ────────────────────────────────────────────────────────────── */

/**
 * The network a sighting records, never the whole address: an IPv4 address as
 * its /24 (`203.0.113.0/24`); an IPv6 address as its /64, in RFC 5952 canonical
 * compressed form with the prefix length (`2001:db8:1:2::/64`); a v4-mapped v6
 * address (`::ffff:203.0.113.5`) as the /24 of the v4 address it carries.
 * `null` for anything that is not an address: the read is then simply not
 * noted, rather than recorded under a string the `inet` column would refuse.
 *
 * ── Why a /24, and why IPv6 stays at /64 ──
 * A /24 is the smallest block routed between networks on the internet, so the
 * addresses of one office, one NAT pool or one cloud provider's rack sit in
 * one; a reader moving inside it is the same reader in the same place. An IPv6
 * /64 is already the equivalent: one link, the unit a host's privacy addresses
 * rotate within. A /48 or /56 would be a whole site or customer, which is
 * coarser than the v4 rule and was not needed to stop one device repeating.
 */
export function normaliseReadAddress(raw: string): string | null {
  const value = raw.trim();
  if (value === '') return null;
  if (!value.includes(':')) {
    const v4 = normaliseIpv4(value);
    return v4 === null ? null : ipv4Network(v4.split('.').map(Number));
  }

  const hextets = parseIpv6(value.replace(/%.*$/, ''));
  if (hextets === null) return null;

  if (hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff) {
    const high = hextets[6]!;
    const low = hextets[7]!;
    return ipv4Network([high >> 8, high & 0xff, low >> 8]);
  }

  return `${compressIpv6([...hextets.slice(0, 4), 0, 0, 0, 0])}/64`;
}

/** The /24 an IPv4 address is in, from its octets: the first three, then `.0/24`. */
function ipv4Network(octets: readonly number[]): string {
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

function normaliseIpv4(value: string): string | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (match === null) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return octets.join('.');
}

function parseIpv6(value: string): number[] | null {
  let text = value.toLowerCase();

  // A dotted-quad tail is the last 32 bits, written as v4.
  const tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
  if (tail !== null) {
    const v4 = normaliseIpv4(tail[1]!);
    if (v4 === null) return null;
    const [a, b, c, d] = v4.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };

  const head = parse(halves[0]!);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;

  const rest = parse(halves[1]!);
  if (rest === null) return null;
  const missing = 8 - head.length - rest.length;
  // `::` stands for at least one group of zeros (RFC 4291 §2.2).
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...rest];
}

/** RFC 5952: lowercase, no leading zeros, the longest run of two or more zero groups as `::`. */
function compressIpv6(hextets: readonly number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < hextets.length;) {
    if (hextets[start] !== 0) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < hextets.length && hextets[end] === 0) end += 1;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }

  const groups = hextets.map((hextet) => hextet.toString(16));
  if (bestLength < 2) return groups.join(':');
  const head = groups.slice(0, bestStart).join(':');
  const tail = groups.slice(bestStart + bestLength).join(':');
  return `${head}::${tail}`;
}

/* ── the listing ─────────────────────────────────────────────────────────── */

export interface SightingPayload {
  id: string;
  principalKind: SightingPrincipalKind;
  /** An email, `email (device)`, or a token name. */
  principalLabel: string | null;
  /** The network: a v4 /24 or a v6 /64. */
  address: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** When an alert covering it was sent, or it was cleared unsent; `null` while one is owed. */
  notifiedAt: string | null;
  /**
   * Whether that alert reached an inbox: `true` emailed, `false` cleared with
   * nobody emailed, `null` while owed or when covered before migration 0038.
   */
  emailed: boolean | null;
}

export function toSightingPayload(record: SightingRecord): SightingPayload {
  return {
    id: record.id,
    principalKind: record.principalKind,
    principalLabel: record.principalLabel,
    address: record.ipAddress,
    firstSeenAt: record.firstSeenAt.toISOString(),
    lastSeenAt: record.lastSeenAt.toISOString(),
    notifiedAt: record.notifiedAt === null ? null : record.notifiedAt.toISOString(),
    emailed: record.emailed,
  };
}
