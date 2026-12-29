import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { createTestDatabase, TEST_DATABASE_TIMEOUT_MS } from '../testing/pglite';
import type { TestDatabase } from '../testing/pglite';
import { KNOWN_TABLES, MUST_BE_EMPTY, PruneRefusal, TABLE_PLAN, runDevPrune } from './prune';
import type { KnownTable } from './prune';
import type { PruneOptions } from './guards';

/**
 * The dev-branch prune against real rows, real foreign keys and the real 0020
 * triggers: three organisations and four accounts with a row in every table,
 * two organisations and two accounts kept, one of them unlinked.
 *
 *   owner     kept, unlinked     creator of Playxoft; admin of Personal; developer of Other
 *   second    kept               creator and owner of Personal; admin of Playxoft
 *   teammate  removed            developer of Playxoft, and the author of most of it
 *   stranger  removed            creator and owner of Other
 */

const bytes = (length = 32) => new Uint8Array(randomBytes(length));
const ascii = (value: string) => new TextEncoder().encode(value);
const hex = () => randomBytes(6).toString('hex');
const DAY = 24 * 60 * 60 * 1000;

interface Users {
  owner: string;
  second: string;
  teammate: string;
  stranger: string;
}

interface SeededOrg {
  orgId: string;
  projectId: string;
  prodEnv: string;
  devEnv: string;
  prodEdk: string;
  devEdk: string;
  memberIds: Map<string, string>;
  serviceTokenId: string;
  tokenSecretId: string;
}

interface World {
  users: Users;
  emails: Record<keyof Users, string>;
  playxoft: SeededOrg;
  personal: SeededOrg;
  other: SeededOrg;
  promoCodeId: string;
  ancientOrgId: string;
}

async function query(t: TestDatabase, text: string, params: unknown[] = []) {
  return t.pg.query<Record<string, unknown>>(text, params);
}

async function count(t: TestDatabase, text: string, params: unknown[] = []): Promise<number> {
  const result = await query(t, text, params);
  return Number(result.rows[0]?.['n'] ?? 0);
}

async function tableCounts(t: TestDatabase): Promise<Record<KnownTable, number>> {
  const counts = {} as Record<KnownTable, number>;
  for (const table of KNOWN_TABLES) {
    counts[table] = await count(t, `select count(*)::int as n from "${table}"`);
  }
  return counts;
}

async function triggerStates(t: TestDatabase): Promise<Record<string, string>> {
  const result = await query(
    t,
    `select c.relname || '.' || t.tgname as name, t.tgenabled::text as state
       from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and not t.tgisinternal order by 1`,
  );
  return Object.fromEntries(result.rows.map((r) => [String(r['name']), String(r['state'])]));
}

async function seedUser(t: TestDatabase, email: string, firebase: boolean): Promise<string> {
  const userId = randomUUID();
  await query(
    t,
    `insert into users (id, email, email_verified, workos_user_id, firebase_uid) values ($1, $2, true, $3, $4)`,
    [userId, email, `user_${hex()}`, firebase ? `fb${hex()}` : null],
  );
  await query(
    t,
    `insert into user_keys (user_id, enc_public_key, enc_private_key_enc, sign_public_key, sign_private_key_enc,
       kdf_salt, kdf_params, unlock_verifier_hash, uk_unlock_verifier_hash)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      userId,
      bytes(),
      ascii('xk2.gcm.enc'),
      bytes(),
      ascii('xk2.gcm.sign'),
      bytes(16),
      JSON.stringify({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1, len: 32 }),
      bytes(),
      bytes(),
    ],
  );
  const passkeyId = randomUUID();
  await query(
    t,
    `insert into user_passkeys (id, user_id, credential_id, label) values ($1, $2, $3, 'laptop')`,
    [passkeyId, userId, bytes(16)],
  );
  await query(
    t,
    `insert into user_key_wraps (id, user_id, kind, wrap, lookup_hash, passkey_id) values
       ($1, $4, 'passphrase', $5, null, null),
       ($2, $4, 'recovery', $5, $6, null),
       ($3, $4, 'prf', $5, null, $7)`,
    [randomUUID(), randomUUID(), randomUUID(), userId, ascii('xk2.gcm.wrap'), bytes(), passkeyId],
  );
  await query(
    t,
    `insert into vault_pin_peppers (user_id, device_id, pepper, verifier_hash) values ($1, $2, $3, $4)`,
    [userId, randomUUID(), bytes(), bytes()],
  );
  await query(t, `insert into user_notification_preferences (user_id) values ($1)`, [userId]);
  // Secret Notes: a notebook, one page in it, a picture on the page and an
  // earlier version of it, and a one-time link made from it.
  await query(
    t,
    `insert into note_notebooks (user_id, recovery_mode, sealed_key, sealed_to) values ($1, 'private', $2, $3)`,
    [userId, ascii('xk2.x25519.nk'), bytes()],
  );
  const notePageId = randomUUID();
  await query(
    t,
    `insert into note_pages (id, owner_user_id, created_by, enc_title, enc_body, wrapped_key, notebook_key_version)
     values ($1, $2, $2, $3, $3, $3, 1)`,
    [notePageId, userId, ascii('xk2.gcm.page')],
  );
  await query(
    t,
    `insert into note_files (id, page_id, owner_user_id, kind, size_bytes, created_by) values ($1, $2, $3, 'image', 10, $3)`,
    [randomUUID(), notePageId, userId],
  );
  await query(
    t,
    `insert into note_versions (id, page_id, key_version, revision, size_bytes, created_by) values ($1, $2, 1, 1, 10, $3)`,
    [randomUUID(), notePageId, userId],
  );
  await query(t, `insert into note_object_deletions (object_key) values ($1)`, [
    `files/${randomUUID()}`,
  ]);
  await query(
    t,
    `insert into note_share_links (id, created_by, page_id, size_bytes, open_verifier_hash, max_views, expires_at)
     values ($1, $2, $3, 10, $4, 1, now() + interval '1 day')`,
    [randomUUID(), userId, notePageId, bytes()],
  );
  await query(
    t,
    `insert into sign_in_confirmations (nonce_hash, user_id, expires_at) values ($1, $2, now() + interval '5 minutes')`,
    [bytes(), userId],
  );
  const sessionId = randomUUID();
  await query(
    t,
    `insert into sessions (id, user_id, token_hash, expires_at, workos_session_id)
     values ($1, $2, $3, now() + interval '30 days', $4)`,
    [sessionId, userId, bytes(), `session_${hex()}`],
  );
  await query(
    t,
    `insert into reauthentications (id, user_id, session_id, signed_in_at) values ($1, $2, $3, now())`,
    [randomUUID(), userId, sessionId],
  );
  return userId;
}

/** An organisation with one row in every organisation-scoped table. */
async function seedOrg(
  t: TestDatabase,
  spec: {
    name: string;
    creator: string;
    /** Who made the project, keys, secrets, invitation, grants and policies. */
    author: string;
    members: readonly (readonly [string, 'owner' | 'admin' | 'developer' | 'viewer'])[];
    promoCodeId: string;
    /** Who redeemed the promo code for this organisation. */
    redeemer: string;
    plan: { plan: 'free' | 'team'; interval: 'yearly' | null };
  },
): Promise<SeededOrg> {
  const orgId = randomUUID();
  const slug = `${spec.name.toLowerCase()}-${hex()}`;
  await query(t, `insert into organizations (id, name, slug, created_by) values ($1, $2, $3, $4)`, [
    orgId,
    spec.name,
    slug,
    spec.creator,
  ]);

  const roleId = randomUUID();
  await query(
    t,
    `insert into custom_roles (id, org_id, name, base_role, created_by) values ($1, $2, 'Deployer', 'developer', $3)`,
    [roleId, orgId, spec.author],
  );
  const memberIds = new Map<string, string>();
  for (const [userId, role] of spec.members) {
    const memberId = randomUUID();
    memberIds.set(userId, memberId);
    await query(
      t,
      `insert into org_members (id, org_id, user_id, role, invited_by, custom_role_id) values ($1, $2, $3, $4, $5, $6)`,
      [
        memberId,
        orgId,
        userId,
        role,
        role === 'owner' ? null : spec.author,
        role === 'developer' ? roleId : null,
      ],
    );
  }

  const orgKeyId = randomUUID();
  await query(
    t,
    `insert into org_keys (id, org_id, version, wrapped_key, wrap_iv, root_key_version) values ($1, $2, 1, $3, $4, 1)`,
    [orgKeyId, orgId, bytes(), bytes(12)],
  );

  const projectId = randomUUID();
  await query(
    t,
    `insert into projects (id, org_id, name, slug, created_by) values ($1, $2, 'API', 'api', $3)`,
    [projectId, orgId, spec.author],
  );
  const prodEnv = randomUUID();
  const devEnv = randomUUID();
  await query(
    t,
    `insert into environments (id, project_id, name, slug, encryption_mode, is_production) values ($1, $2, 'Production', 'production', 'e2ee', true)`,
    [prodEnv, projectId],
  );
  await query(
    t,
    `insert into environments (id, project_id, name, slug, encryption_mode, parent_environment_id) values ($1, $2, 'Development', 'development', 'e2ee', $3)`,
    [devEnv, projectId, prodEnv],
  );

  const envKeyId = randomUUID();
  await query(
    t,
    `insert into env_keys (id, environment_id, org_key_id, version, wrapped_key, wrap_iv) values ($1, $2, $3, 1, $4, $5)`,
    [envKeyId, prodEnv, orgKeyId, bytes(), bytes(12)],
  );
  const prodEdk = randomUUID();
  const devEdk = randomUUID();
  for (const [edk, env] of [
    [prodEdk, prodEnv],
    [devEdk, devEnv],
  ] as const) {
    await query(
      t,
      `insert into env_data_keys (id, environment_id, version, status, created_by) values ($1, $2, 1, 'active', $3)`,
      [edk, env, spec.author],
    );
    await query(
      t,
      `insert into env_hmac_keys (id, environment_id, created_by) values ($1, $2, $3)`,
      [randomUUID(), env, spec.author],
    );
  }

  const serviceTokenId = randomUUID();
  await query(
    t,
    `insert into service_tokens (id, org_id, project_id, environment_id, name, token_hash, token_prefix, access_level, created_by)
     values ($1, $2, $3, $4, 'ci', $5, 'xst_abcd', 'read', $6)`,
    [serviceTokenId, orgId, projectId, prodEnv, bytes(), spec.author],
  );

  // A secret written by a person (one e2ee version, one server-side), and one by the token.
  const userSecretId = randomUUID();
  const tokenSecretId = randomUUID();
  await query(
    t,
    `insert into secrets (id, environment_id, name, created_by) values ($1, $2, 'DATABASE_URL', $3)`,
    [userSecretId, prodEnv, spec.author],
  );
  await query(
    t,
    `insert into secrets (id, environment_id, name, created_by_service_token_id) values ($1, $2, 'API_KEY', $3)`,
    [tokenSecretId, prodEnv, serviceTokenId],
  );
  await query(
    t,
    `insert into secret_versions (id, secret_id, version, ciphertext, env_data_key_id, client_algorithm, created_by)
     values ($1, $2, 1, $3, $4, 'xk2', $5)`,
    [randomUUID(), userSecretId, ascii('xk2.gcm.v1'), prodEdk, spec.author],
  );
  await query(
    t,
    `insert into secret_versions (id, secret_id, version, ciphertext, iv, env_key_id, algorithm, created_by)
     values ($1, $2, 2, $3, $4, $5, 'aes-256-gcm', $6)`,
    [randomUUID(), userSecretId, bytes(), bytes(12), envKeyId, spec.author],
  );
  await query(
    t,
    `insert into secret_versions (id, secret_id, version, ciphertext, env_data_key_id, client_algorithm, created_by_service_token_id)
     values ($1, $2, 1, $3, $4, 'xk2', $5)`,
    [randomUUID(), tokenSecretId, ascii('xk2.gcm.v1'), prodEdk, serviceTokenId],
  );

  const invitationId = randomUUID();
  await query(
    t,
    `insert into invitations (id, org_id, email, role, token_hash, invited_by, expires_at)
     values ($1, $2, $3, 'developer', $4, $5, now() + interval '7 days')`,
    [invitationId, orgId, `invitee-${hex()}@example.com`, bytes(), spec.author],
  );

  // Key grants: every member's on Production, signed by the organisation's creator,
  // plus the token's and the invitation's.
  const grant = (
    principal: 'member_user_id' | 'service_token_id' | 'invitation_id',
    who: string,
    edk: string,
    signer: string,
  ) =>
    query(
      t,
      `insert into env_key_grants (id, env_data_key_id, ${principal}, edk_sealed, ehk_sealed, signature, signed_by_user_id, recipient_public_key)
       values ($1, $2, $3, $4, $4, $5, $6, $7)`,
      [
        randomUUID(),
        edk,
        who,
        ascii('xk2.x25519.sealed'),
        ascii('xk2.ed25519.sig'),
        signer,
        bytes(),
      ],
    );
  for (const [userId] of spec.members) await grant('member_user_id', userId, prodEdk, spec.creator);
  await grant('service_token_id', serviceTokenId, prodEdk, spec.creator);
  await grant('invitation_id', invitationId, prodEdk, spec.creator);

  for (const [userId, role] of spec.members) {
    if (role !== 'owner') {
      await query(
        t,
        `insert into access_grants (id, org_member_id, project_id, environment_id, access_level, granted_by)
         values ($1, $2, $3, $4, 'write', $5)`,
        [randomUUID(), memberIds.get(userId), projectId, prodEnv, spec.author],
      );
    }
    await query(
      t,
      `insert into personal_overrides (id, org_id, environment_id, user_id, name, ciphertext) values ($1, $2, $3, $4, 'LOCAL_PORT', $5)`,
      [randomUUID(), orgId, prodEnv, userId, ascii('xk2.gcm.override')],
    );
    await query(
      t,
      `insert into environment_read_sightings (id, org_id, environment_id, principal_kind, principal_id, ip_address)
       values ($1, $2, $3, 'user', $4, '203.0.113.0/24')`,
      [randomUUID(), orgId, prodEnv, userId],
    );
  }
  const firstNonCreator = spec.members.find(([userId]) => userId !== spec.creator)![0];
  await query(
    t,
    `insert into pending_key_grants (id, environment_id, target_user_id, requested_by) values ($1, $2, $3, $4)`,
    [randomUUID(), devEnv, firstNonCreator, spec.author],
  );
  for (const [kind, principal] of [
    ['service_token', serviceTokenId],
    ['cli_token', randomUUID()],
  ] as const) {
    await query(
      t,
      `insert into environment_read_sightings (id, org_id, environment_id, principal_kind, principal_id, ip_address)
       values ($1, $2, $3, $4, $5, '198.51.100.0/24')`,
      [randomUUID(), orgId, prodEnv, kind, principal],
    );
  }
  await query(t, `insert into read_alert_digests (org_id, last_sent_at) values ($1, now())`, [
    orgId,
  ]);
  await query(t, `insert into org_policies (org_id, updated_by) values ($1, $2)`, [
    orgId,
    spec.author,
  ]);

  // Billing: a Dodo-linked subscription and every provider record around it.
  await query(
    t,
    `insert into org_subscriptions (org_id, plan, billing_interval, status, seats, dodo_customer_id, dodo_subscription_id,
       dodo_product_id, dodo_mode, dodo_event_at, dodo_event_id, dodo_currency, dodo_billing_country, renewal_amount_minor, metered_from)
     values ($1, $2, $3, 'active', 5, $4, $5, 'pdt_team', 'live_mode', now(), 'evt_1', 'USD', 'IN', 9900, now())`,
    [orgId, spec.plan.plan, spec.plan.interval, `cus_${hex()}`, `sub_${hex()}`],
  );
  await query(
    t,
    `insert into org_usage_counters (org_id, period_start) values ($1, date_trunc('month', now()))`,
    [orgId],
  );
  await query(
    t,
    `insert into billing_reminders (org_id, kind, occasion) values ($1, 'grant_ending_7d', 'grant-2027')`,
    [orgId],
  );
  await query(
    t,
    `insert into billing_requests (org_id, kind, idempotency_key, fingerprint, result) values ($1, 'checkout', $2, 'fp', '{"url":"https://checkout.dodo"}')`,
    [orgId, `key_${hex()}${hex()}`],
  );
  await query(t, `insert into billing_seat_syncs (org_id) values ($1)`, [orgId]);
  await query(
    t,
    `insert into billing_checkouts (session_id, org_id, plan, billing_interval, quantity, created_by)
     values ($1, $2, 'team', 'monthly', 1, $3)`,
    [`cks_${hex()}`, orgId, spec.creator],
  );
  await query(
    t,
    `insert into billing_trials (subscription_id, org_id, user_id, dodo_mode) values ($1, $2, $3, 'live_mode')`,
    [`sub_${hex()}`, orgId, spec.creator],
  );
  await query(
    t,
    `insert into billing_webhook_events (webhook_id, event_type, org_id) values ($1, 'subscription.active', $2)`,
    [`wh_${hex()}`, orgId],
  );
  await query(
    t,
    `insert into promo_code_redemptions (code_id, org_id, user_id) values ($1, $2, $3)`,
    [spec.promoCodeId, orgId, spec.redeemer],
  );

  await query(
    t,
    `insert into note_org_settings (org_id, recovery_mode, updated_by) values ($1, 'private', $2)`,
    [orgId, spec.author],
  );
  const orgNotePageId = randomUUID();
  await query(
    t,
    `insert into note_pages (id, org_id, created_by, enc_title, enc_body) values ($1, $2, $3, $4, $4)`,
    [orgNotePageId, orgId, spec.author, ascii('xk2.gcm.shared')],
  );
  for (const [userId] of spec.members) {
    await query(
      t,
      `insert into note_page_grants (page_id, user_id, role, key_version, sealed_key, sealed_to, granted_by)
       values ($1, $2, 'editor', 1, $3, $4, $5)`,
      [orgNotePageId, userId, ascii('xk2.x25519.grant'), bytes(), spec.author],
    );
  }

  const webhookId = randomUUID();
  await query(
    t,
    `insert into webhooks (id, org_id, url, event_types, secret_ciphertext, secret_iv, secret_key_version, created_by)
     values ($1, $2, 'https://hooks.example.com/xecret', '{secret.updated}', $3, $4, 1, $5)`,
    [webhookId, orgId, bytes(), bytes(12), spec.author],
  );
  await query(
    t,
    `insert into webhook_deliveries (id, webhook_id, org_id, event_type, body) values ($1, $2, $3, 'secret.updated', '{}')`,
    [randomUUID(), webhookId, orgId],
  );
  await query(
    t,
    `insert into audit_logs (id, org_id, actor_type, actor_id, actor_label, action, outcome)
     values ($1, $2, 'user', $3, 'someone@example.com', 'secret.updated', 'success')`,
    [randomUUID(), orgId, spec.author],
  );

  await query(
    t,
    `insert into cli_tokens (id, user_id, org_id, name, token_hash, token_prefix) values ($1, $2, $3, 'laptop', $4, 'xct_abcd')`,
    [randomUUID(), spec.creator, orgId, bytes()],
  );
  await query(
    t,
    `insert into cli_auth_codes (id, user_id, org_id, device_name, token_hash, code_challenge, expires_at)
     values ($1, $2, $3, 'laptop', $4, 'challenge', now() + interval '10 minutes')`,
    [randomUUID(), spec.creator, orgId, bytes()],
  );

  return {
    orgId,
    projectId,
    prodEnv,
    devEnv,
    prodEdk,
    devEdk,
    memberIds,
    serviceTokenId,
    tokenSecretId,
  };
}

async function seedRetainedVault(
  t: TestDatabase,
  userId: string,
  grants: readonly { edk: string; signer: string }[],
): Promise<string> {
  const vaultId = randomUUID();
  const retainedAt = new Date(Date.now() - DAY);
  await query(
    t,
    `insert into retained_vaults (id, user_id, enc_algorithm, enc_public_key, enc_private_key_enc, sign_algorithm,
       sign_public_key, sign_private_key_enc, kdf_salt, kdf_params, unlock_verifier_hash, uk_unlock_verifier_hash,
       vault_created_at, retained_at, purge_after)
     values ($1, $2, 'X25519', $3, $4, 'Ed25519', $5, $6, $7, $8, $9, $10, $11, $11, $12)`,
    [
      vaultId,
      userId,
      bytes(),
      ascii('xk2.gcm.enc'),
      bytes(),
      ascii('xk2.gcm.sign'),
      bytes(16),
      JSON.stringify({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1, len: 32 }),
      bytes(),
      bytes(),
      retainedAt,
      new Date(retainedAt.getTime() + 7 * DAY),
    ],
  );
  await query(
    t,
    `insert into retained_vault_wraps (id, retained_vault_id, kind, wrap, created_at) values ($1, $2, 'passphrase', $3, now())`,
    [randomUUID(), vaultId, ascii('xk2.gcm.wrap')],
  );
  for (const { edk, signer } of grants) {
    await query(
      t,
      `insert into retained_vault_grants (id, retained_vault_id, env_data_key_id, edk_sealed, ehk_sealed,
         recipient_public_key, signature, signed_by_user_id, granted_at)
       values ($1, $2, $3, $4, $4, $5, $6, $7, now())`,
      [
        randomUUID(),
        vaultId,
        edk,
        ascii('xk2.x25519.sealed'),
        bytes(),
        ascii('xk2.ed25519.sig'),
        signer,
      ],
    );
  }
  return vaultId;
}

async function seedWorld(t: TestDatabase): Promise<World> {
  const run = hex();
  const emails = {
    owner: `owner-${run}@example.com`,
    second: `second-${run}@example.com`,
    teammate: `teammate-${run}@example.com`,
    stranger: `stranger-${run}@example.com`,
  };
  const users: Users = {
    owner: await seedUser(t, emails.owner, true),
    second: await seedUser(t, emails.second, false),
    teammate: await seedUser(t, emails.teammate, true),
    stranger: await seedUser(t, emails.stranger, true),
  };

  const promoCodeId = randomUUID();
  await query(
    t,
    `insert into promo_codes (id, code, kind, grant_plan, created_by, revoked_at, revoked_by)
     values ($1, $2, 'grant', 'team', $3, now(), $3)`,
    [promoCodeId, `P${hex().toUpperCase()}`.slice(0, 12), users.teammate],
  );

  const playxoft = await seedOrg(t, {
    name: 'Playxoft',
    creator: users.owner,
    author: users.teammate,
    members: [
      [users.owner, 'owner'],
      [users.second, 'admin'],
      [users.teammate, 'developer'],
    ],
    promoCodeId,
    redeemer: users.teammate,
    plan: { plan: 'team', interval: 'yearly' },
  });
  const personal = await seedOrg(t, {
    name: 'Personal',
    creator: users.second,
    author: users.second,
    members: [
      [users.second, 'owner'],
      [users.owner, 'admin'],
      [users.teammate, 'viewer'],
    ],
    promoCodeId,
    redeemer: users.second,
    plan: { plan: 'free', interval: null },
  });
  const other = await seedOrg(t, {
    name: 'Other',
    creator: users.stranger,
    author: users.stranger,
    members: [
      [users.stranger, 'owner'],
      [users.owner, 'developer'],
      [users.teammate, 'viewer'],
    ],
    promoCodeId,
    redeemer: users.stranger,
    plan: { plan: 'team', interval: 'yearly' },
  });

  // Playxoft's single sign-on link, made in WorkOS Production: kept, and noted.
  await query(
    t,
    `update organizations set workos_org_id = $1, workos_client_id = 'client_01M36CECX3Z66Q2FYY2FN8WG73' where id = $2`,
    [`org_${hex()}`, playxoft.orgId],
  );

  // A grant the teammate signed for the owner, which nothing can verify once the teammate is gone.
  await query(
    t,
    `insert into env_key_grants (id, env_data_key_id, member_user_id, edk_sealed, ehk_sealed, signature, signed_by_user_id, recipient_public_key)
     values ($1, $2, $3, $4, $4, $5, $6, $7)`,
    [
      randomUUID(),
      playxoft.devEdk,
      users.owner,
      ascii('xk2.x25519.sealed'),
      ascii('xk2.ed25519.sig'),
      users.teammate,
      bytes(),
    ],
  );
  // A pending grant between two kept accounts, which stays.
  await query(
    t,
    `insert into pending_key_grants (id, environment_id, target_user_id, requested_by) values ($1, $2, $3, $4)`,
    [randomUUID(), playxoft.prodEnv, users.second, users.owner],
  );
  // Removals: one of a removed account (goes), one by a removed account (stays, remover cleared).
  await query(
    t,
    `insert into org_member_removals (org_id, user_id, removed_by) values ($1, $2, $3), ($4, $5, $3)`,
    [playxoft.orgId, users.stranger, users.teammate, personal.orgId, users.second],
  );

  // Retained vaults, both inside their seven-day window.
  await seedRetainedVault(t, users.owner, [
    { edk: playxoft.prodEdk, signer: users.owner },
    { edk: playxoft.devEdk, signer: users.teammate },
    { edk: other.prodEdk, signer: users.stranger },
  ]);
  await seedRetainedVault(t, users.teammate, [{ edk: playxoft.prodEdk, signer: users.teammate }]);

  // Admins and their history.
  await query(t, `insert into platform_admins (user_id, added_by) values ($1, $2), ($2, null)`, [
    users.owner,
    users.teammate,
  ]);
  await query(
    t,
    `insert into platform_admin_changes (action, user_id, email, by_user_id, by_label) values
       ('added', $1, $4, $3, null),
       ('added', $1, $4, $3, 'operator: ci'),
       ('added', $3, $5, null, 'operator: nitheesh'),
       ('removed', null, 'gone@example.com', $1, null),
       ('added', $2, $6, $1, null)`,
    [users.owner, users.second, users.teammate, emails.owner, emails.teammate, emails.second],
  );

  // Global rows with no organisation or account to belong to.
  await query(
    t,
    `insert into sign_in_failures (subject_hash, failed_attempts) values ($1, 3), ($2, 1)`,
    [bytes(), bytes()],
  );
  await query(
    t,
    `insert into billing_license_keys (license_key_id, product_id, dodo_customer_id) values ($1, 'pdt_selfhost', 'cus_x')`,
    [`lic_${hex()}`],
  );
  await query(
    t,
    `insert into billing_webhook_events (webhook_id, event_type) values ($1, 'payment.succeeded')`,
    [`wh_${hex()}`],
  );
  // An audit row of an organisation deleted long ago (audit rows have no foreign key).
  const ancientOrgId = randomUUID();
  await query(
    t,
    `insert into audit_logs (id, org_id, actor_type, action, outcome) values ($1, $2, 'system', 'org.deleted', 'success')`,
    [randomUUID(), ancientOrgId],
  );

  return { users, emails, playxoft, personal, other, promoCodeId, ancientOrgId };
}

function keepPlan(world: World): PruneOptions {
  return {
    keepOrgIds: [world.playxoft.orgId, world.personal.orgId],
    keepUserEmails: [world.emails.owner, world.emails.second],
    unlinkEmails: [world.emails.owner],
  };
}

describe('the dev-branch prune', () => {
  let t: TestDatabase;
  let world: World;
  let seeded: Record<KnownTable, number>;

  beforeAll(async () => {
    t = await createTestDatabase();
    world = await seedWorld(t);
    seeded = await tableCounts(t);
  }, TEST_DATABASE_TIMEOUT_MS);

  afterAll(async () => {
    await t.close();
  });

  it('knows exactly the tables the migrations create, and the seed fills every one', async () => {
    const result = await query(
      t,
      `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition order by 1`,
    );
    expect(result.rows.map((r) => r['name'])).toEqual([...KNOWN_TABLES]);
    expect(Object.keys(TABLE_PLAN).sort()).toEqual([...KNOWN_TABLES]);
    const empty = KNOWN_TABLES.filter((table) => seeded[table] === 0);
    expect(empty).toEqual([]);
  });

  it('a dry run does all the work, reports it, and leaves every row and trigger as it was', async () => {
    const triggers = await triggerStates(t);
    const { report, committed } = await runDevPrune(t.db, keepPlan(world), { dryRun: true });

    expect(committed).toBe(false);
    expect(report.before).toEqual(seeded);
    expect(report.after.organizations).toBe(2);
    expect(report.after.users).toBe(2);
    expect(report.after.sessions).toBe(0);
    expect(await tableCounts(t)).toEqual(seeded);
    expect(await triggerStates(t)).toEqual(triggers);
    // Temporary tables end with the transaction, rolled back or not.
    expect(
      await count(t, `select count(*)::int as n from pg_class where relname like 'prune\\_%'`),
    ).toBe(0);
  });

  it('commits a prune that keeps only what was asked for', async () => {
    const { report, committed } = await runDevPrune(t.db, keepPlan(world), { dryRun: false });
    expect(committed).toBe(true);
    expect(report.keptOrganizations.map((o) => o.name).sort()).toEqual(['Personal', 'Playxoft']);
    expect(report.keptUsers.map((u) => [u.email, u.unlink]).sort()).toEqual(
      [
        [world.emails.owner, true],
        [world.emails.second, false],
      ].sort(),
    );
    // Both removed accounts' retained vaults were inside their window.
    expect([...report.triggersDisabled].sort()).toEqual([
      'retained_vault_grants.retained_vault_grants_no_early_delete',
      'retained_vault_wraps.retained_vault_wraps_no_early_delete',
      'retained_vaults.retained_vaults_no_early_delete',
    ]);
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^Organisation "Playxoft" keeps its single sign-on link .*client_01M36CECX3Z66Q2FYY2FN8WG73/,
      ),
    ]);
    expect(report.detached.map((d) => d.orgId).sort()).toEqual(
      [world.playxoft.orgId, world.personal.orgId].sort(),
    );
    expect(await tableCounts(t)).toEqual(report.after);

    const orgs = await query(t, `select id from organizations order by id`);
    expect(orgs.rows.map((r) => r['id'])).toEqual(
      [world.playxoft.orgId, world.personal.orgId].sort(),
    );
    const users = await query(t, `select id from users order by id`);
    expect(users.rows.map((r) => r['id'])).toEqual([world.users.owner, world.users.second].sort());
  });

  it('leaves every session, token, webhook, invitation and provider record gone', async () => {
    for (const table of MUST_BE_EMPTY) {
      expect([table, await count(t, `select count(*)::int as n from "${table}"`)]).toEqual([
        table,
        0,
      ]);
    }
    const subscriptions = await query(
      t,
      `select org_id, plan, dodo_customer_id, dodo_subscription_id, dodo_product_id, dodo_mode, dodo_event_at,
              dodo_event_id, dodo_currency, dodo_billing_country, renewal_amount_minor, metered_from
         from org_subscriptions order by org_id`,
    );
    expect(subscriptions.rows).toHaveLength(2);
    for (const row of subscriptions.rows) {
      const { org_id: orgId, plan, ...provider } = row;
      expect(Object.values(provider).every((value) => value === null)).toBe(true);
      expect(plan).toBe(orgId === world.playxoft.orgId ? 'team' : 'free');
    }
    // What carries no provider id stays as data.
    expect(await count(t, `select count(*)::int as n from billing_reminders`)).toBe(2);
    expect(await count(t, `select count(*)::int as n from org_usage_counters`)).toBe(2);
  });

  it('unlinks the owner and keeps their vault, keys and memberships intact', async () => {
    const owner = await query(t, `select workos_user_id, firebase_uid from users where id = $1`, [
      world.users.owner,
    ]);
    expect(owner.rows[0]?.['workos_user_id']).toBeNull();
    expect(owner.rows[0]?.['firebase_uid']).not.toBeNull();
    const second = await query(t, `select workos_user_id from users where id = $1`, [
      world.users.second,
    ]);
    expect(second.rows[0]?.['workos_user_id']).toMatch(/^user_/);

    for (const userId of [world.users.owner, world.users.second]) {
      expect(
        await count(t, `select count(*)::int as n from user_keys where user_id = $1`, [userId]),
      ).toBe(1);
      expect(
        await count(t, `select count(*)::int as n from user_key_wraps where user_id = $1`, [
          userId,
        ]),
      ).toBe(3);
      expect(
        await count(t, `select count(*)::int as n from user_passkeys where user_id = $1`, [userId]),
      ).toBe(1);
      expect(
        await count(t, `select count(*)::int as n from vault_pin_peppers where user_id = $1`, [
          userId,
        ]),
      ).toBe(1);
      expect(
        await count(t, `select count(*)::int as n from sign_in_confirmations where user_id = $1`, [
          userId,
        ]),
      ).toBe(1);
    }
    const memberships = await query(
      t,
      `select o.name, m.role, m.invited_by from org_members m join organizations o on o.id = m.org_id
        where m.user_id = $1 order by o.name`,
      [world.users.owner],
    );
    expect(memberships.rows.map((r) => [r['name'], r['role']])).toEqual([
      ['Personal', 'admin'],
      ['Playxoft', 'owner'],
    ]);
    // The owner's own grant on Playxoft survives; the one the teammate signed does not.
    expect(
      await count(t, `select count(*)::int as n from env_key_grants where member_user_id = $1`, [
        world.users.owner,
      ]),
    ).toBe(2);
    expect(
      await count(t, `select count(*)::int as n from env_key_grants where env_data_key_id = $1`, [
        world.playxoft.devEdk,
      ]),
    ).toBe(0);
    // Their retained vault stays, with only the grant they signed for a kept environment.
    const retained = await query(
      t,
      `select g.env_data_key_id from retained_vaults v join retained_vault_grants g on g.retained_vault_id = v.id
        where v.user_id = $1`,
      [world.users.owner],
    );
    expect(retained.rows.map((r) => r['env_data_key_id'])).toEqual([world.playxoft.prodEdk]);
    expect(await count(t, `select count(*)::int as n from retained_vault_wraps`)).toBe(1);
  });

  it('reattributes what a removed account or a service token wrote, and clears what may be null', async () => {
    const creator = world.users.owner;
    const projects = await query(t, `select created_by from projects where id = $1`, [
      world.playxoft.projectId,
    ]);
    expect(projects.rows[0]?.['created_by']).toBe(creator);
    expect(
      await count(
        t,
        `select count(*)::int as n from env_data_keys where created_by <> $1 and environment_id in ($2, $3)`,
        [creator, world.playxoft.prodEnv, world.playxoft.devEnv],
      ),
    ).toBe(0);
    const secrets = await query(
      t,
      `select id, created_by, created_by_service_token_id from secrets where environment_id = $1 order by name`,
      [world.playxoft.prodEnv],
    );
    expect(secrets.rows.map((r) => [r['created_by'], r['created_by_service_token_id']])).toEqual([
      [creator, null],
      [creator, null],
    ]);
    expect(
      await count(
        t,
        `select count(*)::int as n from secret_versions where created_by_service_token_id is not null`,
      ),
    ).toBe(0);
    expect(await count(t, `select count(*)::int as n from secret_versions`)).toBe(6);
    const access = await query(t, `select granted_by from access_grants`);
    expect(access.rows.map((r) => r['granted_by']).sort()).toEqual(
      [creator, world.users.second].sort(),
    );

    expect(
      await count(t, `select count(*)::int as n from custom_roles where created_by is not null`),
    ).toBe(1);
    expect(
      await count(t, `select count(*)::int as n from org_members where invited_by is not null`),
    ).toBe(1);
    const policies = await query(t, `select org_id, updated_by from org_policies order by org_id`);
    expect(
      policies.rows.find((r) => r['org_id'] === world.playxoft.orgId)?.['updated_by'],
    ).toBeNull();
    const removals = await query(t, `select org_id, user_id, removed_by from org_member_removals`);
    expect(removals.rows).toEqual([
      { org_id: world.personal.orgId, user_id: world.users.second, removed_by: null },
    ]);
    const promo = await query(t, `select created_by, revoked_by from promo_codes`);
    expect(promo.rows).toEqual([{ created_by: null, revoked_by: null }]);
    const redemptions = await query(
      t,
      `select org_id, user_id from promo_code_redemptions order by org_id`,
    );
    expect(redemptions.rows).toHaveLength(2);
    expect(
      redemptions.rows.find((r) => r['org_id'] === world.playxoft.orgId)?.['user_id'],
    ).toBeNull();

    const admins = await query(t, `select user_id, added_by from platform_admins`);
    expect(admins.rows).toEqual([{ user_id: world.users.owner, added_by: null }]);
    const changes = await query(
      t,
      `select user_id, by_user_id, by_label from platform_admin_changes order by by_label nulls first`,
    );
    expect(changes.rows).toEqual([
      { user_id: world.users.second, by_user_id: world.users.owner, by_label: null },
      { user_id: world.users.owner, by_user_id: null, by_label: 'operator: ci' },
    ]);
  });

  it('leaves no orphans, no stranger and no token principal behind', async () => {
    expect(
      await count(
        t,
        `select count(*)::int as n from org_members where user_id not in (select id from users)`,
      ),
    ).toBe(0);
    expect(
      await count(
        t,
        `select count(*)::int as n from env_key_grants g
          where not exists (select 1 from env_data_keys k join environments e on e.id = k.environment_id
                             where k.id = g.env_data_key_id)`,
      ),
    ).toBe(0);
    expect(
      await count(
        t,
        `select count(*)::int as n from access_grants where environment_id not in (select id from environments)`,
      ),
    ).toBe(0);
    expect(
      await count(
        t,
        `select count(*)::int as n from projects where org_id not in (select id from organizations)`,
      ),
    ).toBe(0);
    expect(
      await count(
        t,
        `select count(*)::int as n from audit_logs where org_id not in (select id from organizations)`,
      ),
    ).toBe(0);
    expect(await count(t, `select count(*)::int as n from audit_logs`)).toBe(2);
    const sightings = await query(
      t,
      `select principal_kind, principal_id from environment_read_sightings`,
    );
    expect(sightings.rows.every((r) => r['principal_kind'] === 'user')).toBe(true);
    expect(sightings.rows.map((r) => r['principal_id']).sort()).toEqual(
      [world.users.owner, world.users.second, world.users.second, world.users.owner].sort(),
    );
    expect(await count(t, `select count(*)::int as n from personal_overrides`)).toBe(4);
    expect(await count(t, `select count(*)::int as n from pending_key_grants`)).toBe(2);
    expect(await count(t, `select count(*)::int as n from workos_home`)).toBe(1);
  });

  it('re-enables every trigger it disabled', async () => {
    const states = await triggerStates(t);
    // Seven from 0020's retained vaults, and 0039's three deletion-queue triggers.
    expect(Object.keys(states)).toHaveLength(10);
    expect(Object.values(states).every((state) => state === 'O')).toBe(true);
    // And they still bite: a kept retained vault inside its window cannot be deleted.
    await expect(t.pg.query(`delete from retained_vaults`)).rejects.toThrow(/seven-day window/);
  });

  it('runs again as a no-op, disabling nothing', async () => {
    const before = await tableCounts(t);
    const { report } = await runDevPrune(t.db, keepPlan(world), { dryRun: false });
    expect(report.triggersDisabled).toEqual([]);
    expect(report.warnings).toContain(`${world.emails.owner} is already unlinked.`);
    expect(report.steps.filter((s) => s.action !== 'detach').every((s) => s.rows === 0)).toBe(true);
    expect(await tableCounts(t)).toEqual(before);
  });
});

describe('the dev-branch prune refuses, and changes nothing', () => {
  let t: TestDatabase;
  let world: World;

  beforeAll(async () => {
    t = await createTestDatabase();
    world = await seedWorld(t);
  }, TEST_DATABASE_TIMEOUT_MS);

  afterAll(async () => {
    await t.close();
  });

  async function refuses(options: PruneOptions, message: RegExp): Promise<void> {
    const before = await tableCounts(t);
    const triggers = await triggerStates(t);
    await expect(runDevPrune(t.db, options, { dryRun: false })).rejects.toThrow(message);
    expect(await tableCounts(t)).toEqual(before);
    expect(await triggerStates(t)).toEqual(triggers);
  }

  it('an organisation id that does not exist', async () => {
    await refuses(
      { ...keepPlan(world), keepOrgIds: [world.playxoft.orgId, randomUUID()] },
      /No organisation has the id/,
    );
  });

  it('an address no account uses', async () => {
    await refuses(
      { ...keepPlan(world), keepUserEmails: [world.emails.owner, 'nobody@example.com'] },
      /No account uses nobody@example.com/,
    );
  });

  it('a kept organisation whose creator is not kept', async () => {
    await refuses(
      { ...keepPlan(world), keepOrgIds: [world.playxoft.orgId, world.other.orgId] },
      /was created by/,
    );
  });

  it('a kept organisation left with no owner', async () => {
    const orgId = randomUUID();
    await query(
      t,
      `insert into organizations (id, name, slug, created_by) values ($1, 'Orphan', $2, $3)`,
      [orgId, `orphan-${hex()}`, world.users.owner],
    );
    await query(
      t,
      `insert into org_members (id, org_id, user_id, role) values ($1, $2, $3, 'owner')`,
      [randomUUID(), orgId, world.users.stranger],
    );
    await refuses(
      { ...keepPlan(world), keepOrgIds: [orgId] },
      /No kept account is an active owner of "Orphan"/,
    );
  });

  it('an unlink that would leave an account with no identity', async () => {
    await refuses(
      { ...keepPlan(world), unlinkEmails: [world.emails.second] },
      /users_identity_present_check/,
    );
  });

  it('an unlink of an account that is not kept', async () => {
    await refuses(
      { ...keepPlan(world), unlinkEmails: [world.emails.teammate] },
      /Only a kept account can be unlinked/,
    );
  });

  it('a schema with a table it was not written for', async () => {
    await t.pg.query(
      `create table zz_new_tokens (id uuid primary key, user_id uuid references users (id))`,
    );
    try {
      await refuses(keepPlan(world), /Tables it does not know: zz_new_tokens/);
    } finally {
      await t.pg.query(`drop table zz_new_tokens`);
    }
  });

  it('is a PruneRefusal, so the script can print it without a stack', async () => {
    await expect(
      runDevPrune(t.db, { ...keepPlan(world), keepOrgIds: [randomUUID()] }, { dryRun: true }),
    ).rejects.toBeInstanceOf(PruneRefusal);
  });

  it('rolls back everything, the disabled triggers included, when a write fails halfway', async () => {
    // A trigger this file knows nothing about, refusing the last delete.
    await t.pg.exec(`
      create function zz_refuse() returns trigger language plpgsql as $$
      begin raise exception 'refused by zz_refuse'; end $$;
      create trigger zz_refuse before delete on users for each row execute function zz_refuse();
    `);
    try {
      const before = await tableCounts(t);
      const failure = await runDevPrune(t.db, keepPlan(world), { dryRun: false }).then(
        () => null,
        (error: unknown) => error as Error & { cause?: unknown },
      );
      // Drizzle names the statement and carries the database's refusal as the cause.
      expect(failure?.message).toMatch(/delete from users/);
      expect(String(failure?.cause)).toMatch(/refused by zz_refuse/);
      expect(await tableCounts(t)).toEqual(before);
      const states = await triggerStates(t);
      expect(Object.entries(states).filter(([, state]) => state !== 'O')).toEqual([]);
    } finally {
      await t.pg.exec(`drop trigger zz_refuse on users; drop function zz_refuse();`);
    }
  });
});
