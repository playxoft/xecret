import { uuidv7 } from '../ids';
import { ACTION_REQUIREMENTS } from '../authz/roles';
import type { AccessLevel, Action, Decision } from '../authz/types';
import { WEBHOOK_EVENT_TYPES } from '../webhooks/events';
import { sanitizeMetadataString } from './redaction';
import type {
  ActorType,
  AuditAccessCeiling,
  AuditAction,
  AuditEvent,
  AuditMetadata,
  AuditOutcome,
  AuditSubscriptionStatus,
  BillingDriftField,
  SignInConfirmationKind,
  SignInMethod,
} from './types';

/**
 * The audit event builder.
 *
 * Every audit record in xecret is produced here. That is the point: redaction is
 * guaranteed by a type signature and by this one code path, never by asking a
 * route author to remember what is safe to log.
 *
 * Three properties are enforced rather than documented:
 *
 *  1. **A secret value cannot be recorded.** `metadata` is typed `AuditMetadata`,
 *     an allowlist with no `value` field and no index signature, so
 *     `{ value: plaintext }` is a compile error rather than a code review catch.
 *     `audit.test.ts` pins this with a `@ts-expect-error` so the guarantee is a
 *     verified fact and not a claim in a comment.
 *  2. **Everything attacker-influenced is sanitised on the way in.** A secret
 *     name, an invitee's email address and a user agent are all strings a
 *     stranger chose. They pass through `sanitizeMetadataString`, so none of
 *     them can carry a credential or forge a log line.
 *  3. **Refusals are recorded as loudly as successes.** A log that only holds
 *     what worked cannot show an attack in progress — a burst of `denied`
 *     `secret.read` events against production is the signal, and it only exists
 *     because the denial path writes a record too.
 *
 * The builder holds request context (who, from where) so a route passes only
 * what varies per event, and it never touches a database: persistence goes
 * through the narrow `AuditSink` below, which keeps `packages/core` free of
 * database imports.
 */

/** Everything about the caller that is constant for one request. */
export interface AuditContext {
  orgId: string;
  actorType: ActorType;
  actorId: string | null;
  /**
   * How the actor should read in the log — an email address, a token name.
   * Denormalised at write time; see `resolveActorLabel`.
   */
  actorLabel: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

/**
 * The kinds of thing an event can be about.
 *
 * A closed union rather than the `string` the column stores. `resourceType` is
 * what the audit UI groups and filters by, and one route writing `'secrets'`
 * where every other writes `'secret'` splits a customer's history in half with
 * no error anywhere.
 */
export type AuditResourceType =
  | 'org'
  | 'project'
  | 'environment'
  | 'secret'
  | 'member'
  /** A custom role's definition — created, edited or deleted. */
  | 'custom_role'
  | 'invitation'
  | 'access_grant'
  | 'token'
  | 'session'
  | 'key'
  | 'user'
  /** A webhook endpoint (P19 §5). */
  | 'webhook'
  /** A personal override (P19 §2). Its id is the override row's. */
  | 'override'
  /** An organisation's subscription with the payment provider (P12). */
  | 'subscription'
  /** A Secret Notes page in an organisation's shared notebook. Its id is the page's. */
  | 'note_page'
  /** An organisation's Secret Notes settings. Its id is the organisation's. */
  | 'note_settings'
  /** A one-time share link. Its id is the link's. */
  | 'note_share_link';

/**
 * What an event is about.
 *
 * `projectId` and `environmentId` are denormalised onto the row so the audit UI
 * can answer "everything that happened in production last week" from one index
 * (`audit_logs_environment_idx`) instead of joining back to tables whose rows
 * may since have been deleted — the audit log has no foreign keys precisely so
 * that it outlives them.
 */
export interface AuditResource {
  type: AuditResourceType;
  /** `null` when the action failed before a row existed — a rejected create. */
  id: string | null;
  projectId?: string | null | undefined;
  environmentId?: string | null | undefined;
}

/**
 * An `AuditEvent` with its identifier assigned.
 *
 * The id lives here rather than in `types.ts` because `types.ts` describes the
 * agreed shape of an event, while assigning the id is the builder's job. It is a
 * UUIDv7, so the 48-bit timestamp it embeds *is* the creation instant: events
 * sort in creation order by primary key, which matters because a buffered
 * recorder writes rows after the response, and `created_at DEFAULT now()`
 * therefore records the flush, not the act.
 */
export interface AuditRecord extends AuditEvent {
  id: string;
}

/**
 * The refusal half of an authorization `Decision`.
 *
 * Typed as an `Extract` rather than `Decision` so an allowed decision cannot be
 * handed to `denied()`. There is no reason to write down.
 */
export type AuditDenial = Extract<Decision, { allowed: false }>;

/**
 * Why an operation failed, as a category.
 *
 * A closed union, not a string, because the alternative that always happens is
 * `error(action, resource, err.message)` — and an exception message is the one
 * string in the system most likely to carry a connection string, a stack path,
 * or the identifier of a row in another tenant. There is no signature here that
 * accepts one.
 *
 * camelCase to match `Decision['reason']`: both land in the same
 * `metadata.reason` field, and one column should speak one vocabulary.
 */
export type AuditErrorReason =
  | 'internal'
  | 'invalidInput'
  /**
   * A presented credential did not verify — a wrong master passphrase, a
   * recovery code that opens nothing.
   *
   * Distinct from `invalidInput`, which says the request was malformed. The
   * difference matters to whoever reads a burst of these: one is a client with
   * a bug, the other is somebody guessing. Deliberately the *only* reason the
   * vault's unlock and recovery paths ever record, so a reader cannot tell a
   * wrong passphrase from a lockout from an absent vault — the audit log must
   * not become the oracle the API refuses to be.
   */
  | 'invalidCredentials'
  | 'conflict'
  | 'notFound'
  | 'rateLimited'
  | 'decryptionFailed'
  | 'keyUnavailable'
  | 'upstreamUnavailable'
  | 'quotaExceeded'
  /**
   * An organisation or environment policy refused it (P19 §6, §8, §9) — a token
   * without the allowlist the token policy requires, a secret name the secret
   * policy forbids, a plaintext export of an environment that disabled them.
   * `policyName` says which. Distinct from `quotaExceeded`, which is the *plan*
   * refusing: one is the customer's own rule, the other is ours.
   */
  | 'policyRefused'
  | 'timeout'
  /**
   * The person was removed from the organisation and has not been invited
   * back, so a way in that would otherwise admit them — a just-in-time join —
   * does not (`member.jit_denied`).
   */
  | 'removed';

/**
 * `reason` is set from the outcome, never by the caller, so a denial always
 * carries the reason the authorization engine actually gave.
 */
type ExtraMetadata = Omit<AuditMetadata, 'reason'>;

export interface AuditBuilder {
  /** Records an action that took effect. */
  success(
    action: AuditAction,
    resource: AuditResource | null,
    metadata?: AuditMetadata,
  ): AuditRecord;

  /**
   * Records a refusal, with the reason the authorization engine gave.
   *
   * Note what a denial deliberately does *not* record: `Decision.message` is
   * presentation text whose wording changes and which may name a resource. The
   * category is what alerting groups by.
   */
  denied(
    action: AuditAction,
    resource: AuditResource | null,
    decision: AuditDenial,
    metadata?: ExtraMetadata,
  ): AuditRecord;

  /** Records an action that failed for a reason that is not authorization. */
  error(
    action: AuditAction,
    resource: AuditResource | null,
    reason: AuditErrorReason,
    metadata?: ExtraMetadata,
  ): AuditRecord;
}

/**
 * Per-field length limits, in characters.
 *
 * Bounded because these strings are chosen by whoever is being audited, and an
 * attacker who can write a megabyte into `secretName` can inflate the audit
 * partition, slow every query over it, and push the interesting rows off the
 * screen. `secretName` mirrors `SECRET_NAME_MAX_LENGTH` from the validation
 * module and is restated rather than imported so this path stays free of that
 * module's schema dependency.
 */
const LIMITS = {
  secretName: 256,
  slug: 128,
  email: 320,
  role: 64,
  customRoleId: 64,
  customRoleName: 128,
  accessLevel: 32,
  tokenPrefix: 32,
  deviceName: 128,
  valueType: 32,
  reason: 256,
  plan: 32,
  addonName: 64,
  limitName: 64,
  operator: 128,
  restoredTo: 40,
  endpointHost: 253,
  billingEvent: 64,
  actorLabel: 320,
  userAgent: 512,
  requestId: 128,
} as const;

/**
 * How an actor with an id but no label is described.
 *
 * Per actor type, because `(deleted user)` on a row whose actor was a CI service
 * token would be an invented fact, and an audit log that invents facts is worse
 * than one that omits them.
 */
const UNLABELLED_ACTOR: Readonly<Record<ActorType, string>> = {
  user: '(deleted user)',
  cli_token: '(deleted CLI token)',
  service_token: '(deleted service token)',
  system: 'system',
};

export function createAuditBuilder(context: AuditContext): AuditBuilder {
  // Resolved once: these are properties of the request, not of the event, and a
  // request emitting twenty `secret.read` events should not sanitise the same
  // user agent twenty times.
  const actorLabel = resolveActorLabel(context);
  const userAgent = sanitizeOrNull(context.userAgent, LIMITS.userAgent);
  const requestId = sanitizeOrNull(context.requestId, LIMITS.requestId);

  function build(
    action: AuditAction,
    resource: AuditResource | null,
    outcome: AuditOutcome,
    metadata: AuditMetadata,
  ): AuditRecord {
    return {
      id: uuidv7(),
      orgId: context.orgId,
      actorType: context.actorType,
      actorId: context.actorId,
      actorLabel,
      action,
      resourceType: resource?.type ?? null,
      resourceId: resource?.id ?? null,
      projectId: resource?.projectId ?? null,
      environmentId: resource?.environmentId ?? null,
      outcome,
      // Not sanitised: the column is `inet`, which rejects anything that is not
      // an address outright — a stronger guarantee than any string cleaning, and
      // one that string cleaning could only weaken by quietly reshaping a value
      // into something that still parses.
      ipAddress: context.ipAddress,
      userAgent,
      requestId,
      metadata: sanitizeMetadata(metadata),
    };
  }

  return {
    success(action, resource, metadata = {}) {
      return build(action, resource, 'success', metadata);
    },

    denied(action, resource, decision, metadata = {}) {
      return build(action, resource, 'denied', { ...metadata, reason: decision.reason });
    },

    error(action, resource, reason, metadata = {}) {
      return build(action, resource, 'error', { ...metadata, reason });
    },
  };
}

/**
 * Decides what the actor column will say for the rest of time.
 *
 * The label is denormalised at write time because the row it came from will be
 * deleted eventually, and "who did this" must still be answerable afterwards. A
 * caller that knows the id but not the label — a token used long after the user
 * left — gets an honest placeholder instead of a `null` that renders as an empty
 * cell and reads like a bug.
 */
function resolveActorLabel(context: AuditContext): string | null {
  const label =
    context.actorLabel === null
      ? ''
      : sanitizeMetadataString(context.actorLabel, LIMITS.actorLabel);
  if (label !== '') return label;

  // A genuinely anonymous event — a failed login before any identity is known —
  // keeps a null actor. Inventing a label there would assert more than we know.
  return context.actorId === null ? null : UNLABELLED_ACTOR[context.actorType];
}

/**
 * Rebuilds `metadata` field by field.
 *
 * The repetition is the feature. `AuditMetadata` has no index signature, so
 * there is no loop that could copy an unknown key through, and adding a field to
 * the contract forces someone to decide here how it is sanitised and how long it
 * may be. A `for (const [k, v] of Object.entries(metadata))` would be shorter
 * and would quietly accept whatever a future caller passed through a cast.
 */
function sanitizeMetadata(metadata: AuditMetadata): AuditMetadata {
  const clean: AuditMetadata = {};

  if (metadata.secretName !== undefined) {
    clean.secretName = sanitizeMetadataString(metadata.secretName, LIMITS.secretName);
  }
  if (metadata.previousSecretName !== undefined) {
    clean.previousSecretName = sanitizeMetadataString(
      metadata.previousSecretName,
      LIMITS.secretName,
    );
  }
  if (metadata.environmentSlug !== undefined) {
    clean.environmentSlug = sanitizeMetadataString(metadata.environmentSlug, LIMITS.slug);
  }
  if (metadata.projectSlug !== undefined) {
    clean.projectSlug = sanitizeMetadataString(metadata.projectSlug, LIMITS.slug);
  }
  if (metadata.targetEmail !== undefined) {
    clean.targetEmail = sanitizeMetadataString(metadata.targetEmail, LIMITS.email);
  }
  if (metadata.previousRole !== undefined) {
    clean.previousRole = sanitizeMetadataString(metadata.previousRole, LIMITS.role);
  }
  if (metadata.newRole !== undefined) {
    clean.newRole = sanitizeMetadataString(metadata.newRole, LIMITS.role);
  }
  // An organisation names its own roles, so the name is as attacker-influenced
  // as a secret name and is cleaned the same way.
  if (metadata.previousCustomRoleId !== undefined) {
    clean.previousCustomRoleId = sanitizeMetadataString(
      metadata.previousCustomRoleId,
      LIMITS.customRoleId,
    );
  }
  if (metadata.previousCustomRoleName !== undefined) {
    clean.previousCustomRoleName = sanitizeMetadataString(
      metadata.previousCustomRoleName,
      LIMITS.customRoleName,
    );
  }
  if (metadata.customRoleId !== undefined) {
    clean.customRoleId = sanitizeMetadataString(metadata.customRoleId, LIMITS.customRoleId);
  }
  if (metadata.customRoleName !== undefined) {
    clean.customRoleName = sanitizeMetadataString(metadata.customRoleName, LIMITS.customRoleName);
  }
  if (metadata.baseRole !== undefined) {
    clean.baseRole = sanitizeMetadataString(metadata.baseRole, LIMITS.role);
  }
  if (metadata.previousBaseRole !== undefined) {
    clean.previousBaseRole = sanitizeMetadataString(metadata.previousBaseRole, LIMITS.role);
  }
  // Closed vocabularies checked against the vocabulary rather than cleaned as
  // strings: a list that could carry anything but an action name, or a ceiling
  // anything but a level, would be a free-text field in disguise.
  if (metadata.allowedActions !== undefined) {
    clean.allowedActions = actionList(metadata.allowedActions);
  }
  if (metadata.previousAllowedActions !== undefined) {
    clean.previousAllowedActions = actionList(metadata.previousAllowedActions);
  }
  if (metadata.accessCeiling !== undefined) {
    const ceiling = accessCeiling(metadata.accessCeiling);
    if (ceiling !== undefined) clean.accessCeiling = ceiling;
  }
  if (metadata.previousAccessCeiling !== undefined) {
    const ceiling = accessCeiling(metadata.previousAccessCeiling);
    if (ceiling !== undefined) clean.previousAccessCeiling = ceiling;
  }
  if (metadata.previousAccessLevel !== undefined) {
    clean.previousAccessLevel = sanitizeMetadataString(
      metadata.previousAccessLevel,
      LIMITS.accessLevel,
    );
  }
  if (metadata.newAccessLevel !== undefined) {
    clean.newAccessLevel = sanitizeMetadataString(metadata.newAccessLevel, LIMITS.accessLevel);
  }
  if (metadata.tokenPrefix !== undefined) {
    clean.tokenPrefix = sanitizeMetadataString(metadata.tokenPrefix, LIMITS.tokenPrefix);
  }
  if (metadata.deviceName !== undefined) {
    clean.deviceName = sanitizeMetadataString(metadata.deviceName, LIMITS.deviceName);
  }
  if (metadata.valueType !== undefined) {
    clean.valueType = sanitizeMetadataString(metadata.valueType, LIMITS.valueType);
  }
  if (metadata.reason !== undefined) {
    clean.reason = sanitizeMetadataString(metadata.reason, LIMITS.reason);
  }
  if (metadata.plan !== undefined) {
    clean.plan = sanitizeMetadataString(metadata.plan, LIMITS.plan);
  }
  if (metadata.previousPlan !== undefined) {
    clean.previousPlan = sanitizeMetadataString(metadata.previousPlan, LIMITS.plan);
  }
  if (metadata.addonName !== undefined) {
    clean.addonName = sanitizeMetadataString(metadata.addonName, LIMITS.addonName);
  }
  if (metadata.limitName !== undefined) {
    clean.limitName = sanitizeMetadataString(metadata.limitName, LIMITS.limitName);
  }
  // An operator names themselves from a shell environment variable, so it is as
  // attacker-influenced as any other string here and gets the same treatment.
  if (metadata.operator !== undefined) {
    clean.operator = sanitizeMetadataString(metadata.operator, LIMITS.operator);
  }

  // Non-finite numbers are dropped rather than stored: `JSON.stringify(NaN)` is
  // `null`, and a `null` in the column is indistinguishable from a field nobody
  // set. Omitting it says "not recorded", which is true.
  if (metadata.secretCount !== undefined && Number.isFinite(metadata.secretCount)) {
    clean.secretCount = metadata.secretCount;
  }
  if (metadata.keyVersion !== undefined && Number.isFinite(metadata.keyVersion)) {
    clean.keyVersion = metadata.keyVersion;
  }
  if (metadata.sessionCount !== undefined && Number.isFinite(metadata.sessionCount)) {
    clean.sessionCount = metadata.sessionCount;
  }
  if (metadata.grantCount !== undefined && Number.isFinite(metadata.grantCount)) {
    clean.grantCount = metadata.grantCount;
  }
  if (metadata.seatCount !== undefined && Number.isFinite(metadata.seatCount)) {
    clean.seatCount = metadata.seatCount;
  }
  if (metadata.holderCount !== undefined && Number.isFinite(metadata.holderCount)) {
    clean.holderCount = metadata.holderCount;
  }
  if (metadata.partCount !== undefined && Number.isFinite(metadata.partCount)) {
    clean.partCount = metadata.partCount;
  }
  if (metadata.environmentCount !== undefined && Number.isFinite(metadata.environmentCount)) {
    clean.environmentCount = metadata.environmentCount;
  }
  // The upgrade to end-to-end encryption. Decided here when the fields were
  // added to the contract, not afterwards — see the note on `principalKind`
  // below for what happens otherwise.
  for (const field of [
    'versionCount',
    'noteCount',
    'purgedSecretCount',
    'revokedTokenCount',
  ] as const) {
    const value = metadata[field];
    if (value !== undefined && Number.isFinite(value)) clean[field] = value;
  }

  // Closed unions of literals; there is nothing to sanitise.
  if (metadata.source !== undefined) clean.source = metadata.source;
  // `principalKind` and `grantCount` above were declared on `AuditMetadata` and
  // never copied here, so every caller that set them — the key-reconciliation
  // records, the environment-creation record — wrote a row with the field
  // silently missing. The doc comment above says the repetition is the feature
  // precisely because a field added to the contract has to be decided *here*;
  // these two were added to the contract and the decision was never made, which
  // is the failure mode that argument predicts rather than an exception to it.
  if (metadata.principalKind !== undefined) clean.principalKind = metadata.principalKind;
  // `wrapKind` and `method` were the same oversight, found the same way: the
  // device-PIN work needed `method: 'pin'` to distinguish a PIN unlock from a
  // passphrase one in the trail, and discovered that no unlock had ever recorded
  // a method at all. `recoveryCodeCount` is the third — a number the recovery
  // and regeneration records were written to carry and never did.
  if (metadata.wrapKind !== undefined) clean.wrapKind = metadata.wrapKind;
  if (metadata.method !== undefined) clean.method = metadata.method;
  // A boolean or nothing: a value that reached past the type with a cast is
  // dropped, never coerced, so "on" cannot be read from a truthy string.
  if (typeof metadata.enabled === 'boolean') clean.enabled = metadata.enabled;
  // Checked against the vocabulary rather than copied: the value is derived
  // from a provider's answer, and a free string here would be a provider-chosen
  // field in the one table this product promises is truthful.
  if (metadata.signInMethod !== undefined && SIGN_IN_METHODS.has(metadata.signInMethod)) {
    clean.signInMethod = metadata.signInMethod;
  }
  // The same: a closed set, checked rather than copied.
  if (
    metadata.confirmation !== undefined &&
    SIGN_IN_CONFIRMATION_KINDS.has(metadata.confirmation)
  ) {
    clean.confirmation = metadata.confirmation;
  }
  if (metadata.recoveryCodeCount !== undefined && Number.isFinite(metadata.recoveryCodeCount)) {
    clean.recoveryCodeCount = metadata.recoveryCodeCount;
  }

  // P19. Slugs and names are as attacker-influenced as any other; `null` on a
  // parent is a statement ("inherits from nothing") and is kept as one.
  if (metadata.parentEnvironmentSlug !== undefined) {
    clean.parentEnvironmentSlug =
      metadata.parentEnvironmentSlug === null
        ? null
        : sanitizeMetadataString(metadata.parentEnvironmentSlug, LIMITS.slug);
  }
  if (metadata.previousParentEnvironmentSlug !== undefined) {
    clean.previousParentEnvironmentSlug =
      metadata.previousParentEnvironmentSlug === null
        ? null
        : sanitizeMetadataString(metadata.previousParentEnvironmentSlug, LIMITS.slug);
  }
  if (metadata.contextEnvironmentSlug !== undefined) {
    clean.contextEnvironmentSlug = sanitizeMetadataString(
      metadata.contextEnvironmentSlug,
      LIMITS.slug,
    );
  }
  if (metadata.referringSecretName !== undefined) {
    clean.referringSecretName = sanitizeMetadataString(
      metadata.referringSecretName,
      LIMITS.secretName,
    );
  }
  if (metadata.sourceEnvironmentSlug !== undefined) {
    clean.sourceEnvironmentSlug = sanitizeMetadataString(
      metadata.sourceEnvironmentSlug,
      LIMITS.slug,
    );
  }
  if (metadata.sourceProjectSlug !== undefined) {
    clean.sourceProjectSlug = sanitizeMetadataString(metadata.sourceProjectSlug, LIMITS.slug);
  }
  for (const field of ['createdCount', 'updatedCount', 'deletedCount'] as const) {
    const value = metadata[field];
    if (value !== undefined && Number.isFinite(value)) clean[field] = value;
  }
  // A timestamp, re-rendered from what it parses as rather than copied: a free
  // string here would be a free-text field in disguise.
  if (metadata.restoredTo !== undefined) {
    const parsed = Date.parse(metadata.restoredTo);
    if (!Number.isNaN(parsed)) {
      clean.restoredTo = sanitizeMetadataString(new Date(parsed).toISOString(), LIMITS.restoredTo);
    }
  }
  if (metadata.endpointHost !== undefined) {
    clean.endpointHost = sanitizeMetadataString(metadata.endpointHost, LIMITS.endpointHost);
  }
  if (metadata.eventTypes !== undefined) {
    clean.eventTypes = [...new Set(metadata.eventTypes.filter((type) => WEBHOOK_EVENTS.has(type)))];
  }
  if (metadata.policyName !== undefined && POLICY_NAMES.has(metadata.policyName)) {
    clean.policyName = metadata.policyName;
  }

  // ── Payments (P12) ──
  // Every one a count or a closed vocabulary. The provider's payloads are full
  // of identifiers and amounts that must never reach this table, so nothing
  // here is a free string: a value that is not one of the expected shapes is
  // dropped, never cleaned into one.
  if (metadata.previousSeatCount !== undefined && Number.isFinite(metadata.previousSeatCount)) {
    clean.previousSeatCount = metadata.previousSeatCount;
  }
  if (metadata.unitCount !== undefined && Number.isFinite(metadata.unitCount)) {
    clean.unitCount = metadata.unitCount;
  }
  if (metadata.billingInterval !== undefined && BILLING_INTERVALS.has(metadata.billingInterval)) {
    clean.billingInterval = metadata.billingInterval;
  }
  if (
    metadata.previousBillingInterval !== undefined &&
    BILLING_INTERVALS.has(metadata.previousBillingInterval)
  ) {
    clean.previousBillingInterval = metadata.previousBillingInterval;
  }
  if (
    metadata.subscriptionStatus !== undefined &&
    SUBSCRIPTION_STATUSES.has(metadata.subscriptionStatus)
  ) {
    clean.subscriptionStatus = metadata.subscriptionStatus;
  }
  if (
    metadata.previousSubscriptionStatus !== undefined &&
    SUBSCRIPTION_STATUSES.has(metadata.previousSubscriptionStatus)
  ) {
    clean.previousSubscriptionStatus = metadata.previousSubscriptionStatus;
  }
  if (typeof metadata.currency === 'string' && CURRENCY.test(metadata.currency)) {
    clean.currency = metadata.currency;
  }
  if (
    typeof metadata.billingEvent === 'string' &&
    metadata.billingEvent.length <= LIMITS.billingEvent &&
    BILLING_EVENT.test(metadata.billingEvent)
  ) {
    clean.billingEvent = metadata.billingEvent;
  }
  if (metadata.driftFields !== undefined) {
    // Typed as unknown on the way in: the type says a list of field names, and
    // what this defends is a caller that reached past it with a cast.
    const listed: unknown = metadata.driftFields;
    if (Array.isArray(listed)) {
      clean.driftFields = [
        ...new Set(
          (listed as readonly unknown[]).filter(
            (field): field is BillingDriftField =>
              typeof field === 'string' && DRIFT_FIELDS.has(field),
          ),
        ),
      ];
    }
  }

  return clean;
}

const WEBHOOK_EVENTS: ReadonlySet<string> = new Set<string>(WEBHOOK_EVENT_TYPES);

const POLICY_NAMES: ReadonlySet<string> = new Set<NonNullable<AuditMetadata['policyName']>>([
  'tokens',
  'secrets',
  'plaintextExport',
  'readAlerts',
]);

const BILLING_INTERVALS: ReadonlySet<string> = new Set(['monthly', 'yearly']);

const SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set<AuditSubscriptionStatus>([
  'active',
  'trialing',
  'past_due',
  'on_hold',
  'cancelled',
  'expired',
]);

const DRIFT_FIELDS: ReadonlySet<string> = new Set<BillingDriftField>([
  'plan',
  'interval',
  'status',
  'seats',
  'periodEnd',
  'trialEnd',
  'cancelAtPeriodEnd',
  'product',
  'addon',
  'missing',
]);

/** ISO-4217: three capital letters, and nothing that could be an amount. */
const CURRENCY = /^[A-Z]{3}$/;

/** A provider event name: `subscription.renewed`, `payment.failed`. */
const BILLING_EVENT = /^[a-z_]+\.[a-z_]+$/;

const SIGN_IN_METHODS: ReadonlySet<string> = new Set<SignInMethod>([
  'password',
  'oauth',
  'sso',
  'magic_auth',
  'passkey',
  'other',
]);

const SIGN_IN_CONFIRMATION_KINDS: ReadonlySet<string> = new Set<SignInConfirmationKind>([
  'organization',
  'not-member',
  'reused-session',
]);

/** Every action name there is — the only strings an action list may hold. */
const KNOWN_ACTIONS: ReadonlySet<string> = new Set(Object.keys(ACTION_REQUIREMENTS));

const ACCESS_LEVELS: ReadonlySet<string> = new Set<AccessLevel>(['none', 'read', 'write', 'admin']);

/**
 * An action list, kept to action names, de-duplicated, in the order given.
 *
 * Filtered rather than sanitised: the type already says `Action[]`, and what
 * this defends is a caller that reached past it with a cast. An entry that is
 * not an action is dropped, never cleaned into one.
 */
function actionList(actions: readonly Action[]): Action[] {
  return [...new Set(actions.filter((action) => KNOWN_ACTIONS.has(action)))];
}

/**
 * A ceiling, copied only when both halves are levels. `null` — "no ceiling" —
 * is kept as the statement it is; anything malformed is dropped whole rather
 * than recorded as half a ceiling.
 */
function accessCeiling(ceiling: AuditAccessCeiling | null): AuditAccessCeiling | null | undefined {
  if (ceiling === null) return null;
  if (!ACCESS_LEVELS.has(ceiling.nonProduction) || !ACCESS_LEVELS.has(ceiling.production)) {
    return undefined;
  }
  return { nonProduction: ceiling.nonProduction, production: ceiling.production };
}

function sanitizeOrNull(value: string | null, maxLength: number): string | null {
  if (value === null) return null;
  const sanitized = sanitizeMetadataString(value, maxLength);
  return sanitized === '' ? null : sanitized;
}

/**
 * Where audit records go.
 *
 * Deliberately one method wide. `packages/core` is runtime-agnostic (ADR 0005)
 * and must not import a database driver, so persistence is supplied from
 * outside: `packages/db` implements this with a batched INSERT, and tests use
 * `InMemoryAuditSink`.
 */
export interface AuditSink {
  write(events: readonly AuditRecord[]): Promise<void>;
}

/**
 * Collects the events of one request and writes them in a single batch.
 *
 * A Cloudflare Worker may only have six outgoing connections in flight at once,
 * and `xecret pull` can emit an event per secret. A round trip per event would
 * spend that budget on bookkeeping and add it to the time the user waits.
 * Buffering, then flushing from `ctx.waitUntil()` after the response has been
 * sent, keeps audit writes off the user-visible latency path entirely.
 *
 * What buffering must never become is a way to lose records:
 *
 * - `flush()` **propagates** whatever the sink throws. An audit write that
 *   fails silently is worse than one that fails loudly — the log would look
 *   complete while missing exactly the events an attacker caused.
 * - Events are dropped from the buffer only after the sink has accepted them,
 *   so a failed flush leaves the buffer intact and a retry is possible.
 * - Concurrent calls share one in-flight write, because a route that flushes
 *   explicitly and also hands `flush` to `waitUntil` must not write the same
 *   rows twice.
 *
 * The events themselves are still ordered by their UUIDv7 ids regardless of when
 * the flush lands.
 */
export class BufferedAuditRecorder {
  readonly #sink: AuditSink;
  #pending: AuditRecord[] = [];
  #inFlight: Promise<void> | null = null;

  constructor(sink: AuditSink) {
    this.#sink = sink;
  }

  record(...events: AuditRecord[]): void {
    this.#pending.push(...events);
  }

  /** How many events are waiting. Non-zero after a failed flush, by design. */
  get size(): number {
    return this.#pending.length;
  }

  flush(): Promise<void> {
    this.#inFlight ??= this.#drain();
    return this.#inFlight;
  }

  async #drain(): Promise<void> {
    try {
      const batch = [...this.#pending];
      // Nothing to write: a second flush after a successful one is a no-op
      // rather than an empty INSERT.
      if (batch.length === 0) return;

      await this.#sink.write(batch);

      // Only what the sink accepted is discarded. Anything recorded while the
      // write was in flight stays queued for the next flush.
      this.#pending = this.#pending.slice(batch.length);
    } finally {
      // Cleared even on failure, so a caller that catches the error can retry.
      this.#inFlight = null;
    }
  }
}

/** An `AuditSink` that keeps everything in memory. For tests. */
export class InMemoryAuditSink implements AuditSink {
  readonly #batches: AuditRecord[][] = [];

  write(events: readonly AuditRecord[]): Promise<void> {
    // Copied, so that a caller reusing its array cannot rewrite history here.
    this.#batches.push([...events]);
    return Promise.resolve();
  }

  /** One entry per `write` call, in call order. */
  get batches(): readonly (readonly AuditRecord[])[] {
    return this.#batches;
  }

  /** Every event written, flattened, in write order. */
  get events(): readonly AuditRecord[] {
    return this.#batches.flat();
  }
}
