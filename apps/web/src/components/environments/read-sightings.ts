/**
 * The new-address read list (P19 §7), as `GET …/read-sightings` answers it, and
 * the words the dashboard puts around it.
 *
 * Mirrors `SightingPayload` in `server/read-alerts.ts`, restated for the usual
 * reason: that module imports the repositories and the mailer.
 *
 * ── What one row is ──
 * One (principal, network) pair that has read this environment: the *person*
 * for a browser session, the *device* for a CLI login, the token for CI. The
 * address arrives as its network, never whole: an IPv4 address as its /24, so
 * the neighbouring addresses of one office or one CI provider are one row, and
 * an IPv6 address as its /64, the unit one host's privacy addresses rotate
 * within, so a laptop is one row, not one a day.
 */

export type SightingPrincipalKind = 'user' | 'cli_token' | 'service_token';

export interface ReadSighting {
  id: string;
  principalKind: SightingPrincipalKind;
  /** An email, `email (device)`, or a token name. `null` when it could not be resolved. */
  principalLabel: string | null;
  /** The network: a v4 /24 (`203.0.113.0/24`) or a v6 /64. */
  address: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** When an alert covering it went out, or it was cleared unsent; `null` while one is owed. */
  notifiedAt: string | null;
  /**
   * Whether that alert reached an inbox: `true` emailed, `false` cleared with
   * nobody emailed, `null` while owed or when covered before this was recorded.
   */
  emailed: boolean | null;
}

export interface ReadSightingsResponse {
  sightings: readonly ReadSighting[];
  alerts: {
    /** Whether this environment's reads are noted at all: its switch, else production only. */
    active: boolean;
    /** Whether the plan includes the alert. */
    entitled: boolean;
    upgradeTo: string | null;
    /**
     * Whether a digest would reach anybody now: the deployment sends mail and
     * at least one owner or admin has "Email me about new read locations" on.
     */
    emailing: boolean;
  };
}

const KIND_LABELS: Readonly<Record<SightingPrincipalKind, string>> = {
  user: 'Browser session',
  cli_token: 'CLI device',
  service_token: 'Service token',
};

/**
 * What kind of credential read from the address, as a person says it.
 *
 * An unknown kind — a server newer than this build — is shown as "Credential"
 * rather than as an identifier, so a kind added later can never break the
 * list's render.
 */
export function principalKindLabel(kind: string): string {
  return Object.hasOwn(KIND_LABELS, kind)
    ? KIND_LABELS[kind as SightingPrincipalKind]
    : 'Credential';
}

/**
 * Who read, as one line: the label the server resolved, or the kind alone.
 *
 * A label can be missing — a token deleted since, a user record gone — and the
 * row is still worth showing: "a service token read production from an address
 * nobody recognises" is the whole point of the list, with or without a name.
 */
export function principalLine(sighting: Pick<ReadSighting, 'principalKind' | 'principalLabel'>): {
  who: string;
  kind: string;
} {
  const kind = principalKindLabel(sighting.principalKind);
  const label = sighting.principalLabel?.trim();
  return {
    who: label === undefined || label === '' ? `Unnamed ${kind.toLowerCase()}` : label,
    kind,
  };
}

export type AlertState = 'sent' | 'pending' | 'not-emailed';

/** The badge each state wears in the list. */
export const ALERT_STATE_LABELS: Readonly<Record<AlertState, string>> = {
  sent: 'Alert sent',
  pending: 'In the next digest',
  'not-emailed': 'Not emailed',
};

/**
 * Whether the alert covering a sighting has gone out, and to anybody.
 *
 *  - `sent`: a digest listing it was emailed (or it was covered before the
 *    server recorded the difference, when `emailed` is `null`).
 *  - `not-emailed`: it was cleared with nobody emailed (every owner and admin
 *    had the email off, the deployment sends no mail, every send failed, or
 *    the plan lost the alert); or it is still owed and, as things stand,
 *    nobody would be emailed about it either (`emailing` is false).
 *  - `pending`: owed, waiting for the daily digest, which will reach somebody.
 */
export function alertState(
  sighting: Pick<ReadSighting, 'notifiedAt' | 'emailed'>,
  emailing: boolean,
): AlertState {
  if (sighting.notifiedAt !== null) return sighting.emailed === false ? 'not-emailed' : 'sent';
  return emailing ? 'pending' : 'not-emailed';
}

/**
 * Why the list is empty, or why it is not growing.
 *
 * Three different answers, fixed by different people: the switch is off here
 * (an owner or admin, two lines up), the plan does not include the alert (the
 * plan), or nothing new has read the environment yet (nobody — that is good
 * news). A fourth when reads are recorded but nobody would be emailed about
 * them: every owner and admin has switched the email off, each in their own
 * account settings, or the deployment sends no mail. `null` when the list is
 * live and has nothing to explain.
 */
export function sightingsNotice(
  response: ReadSightingsResponse,
): { kind: 'inactive' | 'unentitled' | 'empty' | 'unmailed'; text: string } | null {
  const { alerts, sightings } = response;

  if (!alerts.entitled) {
    return {
      kind: 'unentitled',
      text:
        sightings.length > 0
          ? 'The plan no longer includes read alerts, so nothing new is recorded. What was seen before is kept below.'
          : 'Nothing is recorded while the plan does not include read alerts.',
    };
  }
  if (!alerts.active) {
    return {
      kind: 'inactive',
      text:
        sightings.length > 0
          ? 'Alerts are off for this environment, so nothing new is recorded. What was seen while they were on is kept below.'
          : 'Alerts are off for this environment, so its reads are not recorded. Switch them on above to start.',
    };
  }
  if (!alerts.emailing) {
    return {
      kind: 'unmailed',
      text: 'New reads are recorded here, but nobody is emailed about them: no owner or admin has “Email me about new read locations” on in their account settings, or this deployment sends no mail.',
    };
  }
  if (sightings.length === 0) {
    return {
      kind: 'empty',
      text: 'No reads of this environment have been recorded yet. The first read from each network or device will appear here.',
    };
  }
  return null;
}
