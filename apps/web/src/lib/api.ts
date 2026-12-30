/**
 * The browser's client for the xecret HTTP API.
 *
 * Contract: `docs/architecture/api.md`. Three properties matter more than
 * ergonomics here, and each is enforced in one place so no call site can opt
 * out of it by accident:
 *
 *  1. **Cookie credentials, plus the CSRF double-submit on every mutation.**
 *     §2 of the contract rejects a mutation that presents the session cookie
 *     without the matching `X-Xecret-Csrf` header. Attaching that header here,
 *     rather than at each call site, is what makes "we always send it" true.
 *  2. **Response bodies are never logged.** A single `GET …/secrets/{name}`
 *     response *is* a plaintext credential. There is no log level at which
 *     printing it is acceptable, so this module never passes a body to
 *     `console`, never embeds one in an `Error` message, and never re-throws
 *     an exception whose message was built from one.
 *  3. **A 401 ends the session, visibly.** Leaving a signed-out user staring
 *     at a dashboard of stale data invites them to retry an action that has
 *     already failed silently. A 403 `session_locked` is the same lesson one
 *     step short of it: the session survives, and the dashboard is told so it
 *     can show the lock screen (`lib/session-locked.ts`).
 */

import { releaseVaultKeys } from '@/components/vault/key-store';
import { beginSignInRedirect, isLeavingPage } from './page-exit';
import { CSRF_COOKIE_NAME, POST_SIGN_IN_PATH, readCookie, SIGN_IN_PATH } from './session-hint';
import { announceSessionLocked } from './session-locked';

// Re-exported rather than declared, so the callers that have always imported
// them from here keep working. They live in `lib/session-hint.ts` because the
// prerendered public chrome needs the same two paths and must not import this
// module to get them; the note at the top of that file has the reasoning.
export { CSRF_COOKIE_NAME, POST_SIGN_IN_PATH, SIGN_IN_PATH };

export const CSRF_HEADER_NAME = 'X-Xecret-Csrf';

const API_BASE = '/api';

/**
 * The server's vocabulary from §3 of the contract, plus one code the server
 * can never send: `network_error`, for a request that never got a response.
 * Callers that switch on `code` need a case for "the API was unreachable", and
 * inventing a fake `internal_error` for it would misattribute the fault.
 */
export type ApiErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'payload_too_large'
  | 'rate_limited'
  | 'csrf_failed'
  /** The session is authenticated but its vault is locked. The dashboard shows the lock screen. */
  | 'session_locked'
  /**
   * The organisation's plan does not allow it. Carries `ApiError.plan`.
   *
   * Distinct from `forbidden` even though both answer 403, and the distinction
   * is the whole reason the code exists: `forbidden` means the *actor* may not,
   * and the only remedy is somebody granting them more. This means the
   * *organisation* has not paid for it, and the remedy is a button. A client
   * that cannot tell them apart shows "you do not have permission" to an owner,
   * who plainly does.
   */
  | 'plan_limit'
  /**
   * The organisation requires its single sign-on, and this session did not
   * come through it. Remedied by signing in through the organisation's
   * identity provider — never by asking an admin for access.
   */
  | 'sso_required'
  /** The action needs this session to sign in again first (a step-up). */
  | 'reauth_required'
  | 'internal_error'
  /** An upstream provider answered and refused: a configuration problem, not an outage. */
  | 'upstream_refused'
  | 'unavailable'
  | 'network_error';

export interface FieldProblem {
  field: string;
  message: string;
}

/**
 * The detail on a `plan_limit` refusal. Mirrors `PlanProblem` in
 * `server/errors.ts`; §3 of the contract is what keeps the two agreeing.
 *
 * Never a price. Amounts vary by currency and interval and belong on the pricing
 * page, and one quoted in an error body is one that will eventually be wrong.
 */
export interface PlanProblem {
  /** The resource or capability refused, e.g. `projects`, `oidcSso`. */
  resource: string;
  /** The ceiling, or `null` where the refusal was about a capability rather than a count. */
  limit: number | null;
  current: number | null;
  /** The plan the organisation holds now. */
  plan: string;
  /** The cheapest plan that would allow it, or `null` when none would. */
  upgradeTo: string | null;
}

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  /** Correlates with the server log line. Surface it in error UI. */
  readonly requestId: string | null;
  readonly fields: readonly FieldProblem[];
  /**
   * Present only on `plan_limit`, and the reason that code is worth having.
   *
   * `upgradeTo` is what lets the dashboard render one button instead of the
   * whole pricing table, so dropping this block on the way in would leave the
   * entire `PlanProblem` shape — server-side type, wire field and all — with
   * nothing able to read it.
   */
  readonly plan: PlanProblem | null;

  constructor(init: {
    code: ApiErrorCode;
    message: string;
    status: number;
    requestId: string | null;
    fields?: readonly FieldProblem[];
    plan?: PlanProblem | null;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.code = init.code;
    this.status = init.status;
    this.requestId = init.requestId;
    this.fields = init.fields ?? [];
    this.plan = init.plan ?? null;
  }

  /** Field errors keyed by field name, for wiring into `<Field error>`. */
  fieldErrors(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const problem of this.fields) {
      if (!(problem.field in map)) map[problem.field] = problem.message;
    }
    return map;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface ApiRequestOptions {
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
  /**
   * Defaults to `true`. Set `false` for calls that legitimately run without a
   * session — signing out, or probing `/api/auth/me` on a public page — where
   * bouncing to the sign-in screen would be wrong or would loop.
   */
  redirectOnUnauthenticated?: boolean;
  /**
   * Sent as `Idempotency-Key`, for a request that must happen at most once
   * however often it is sent — a checkout, a plan change. Mint one per
   * deliberate action (`crypto.randomUUID()`), and send the same one again for
   * a retry of that action: the server answers the repeat with the first
   * answer.
   */
  idempotencyKey?: string;
  /**
   * Answer the body as bytes rather than parsing it as JSON — for the routes
   * that serve an encrypted object whole (Secret Notes' pictures, attachments
   * and one-time link payloads). An error is still read as the JSON envelope.
   */
  bytes?: boolean;
}

// Re-exported so the callers that have always imported it from here keep
// working. It lives in `lib/redirect-path.ts` because the server needs the
// identical check and must not import the browser's API client to get it.
export { safeRedirectPath } from './redirect-path';

function buildUrl(path: string, query: Record<string, QueryValue> | undefined): string {
  const url = path.startsWith('/api/')
    ? path
    : `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
  if (!query) return url;

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const serialised = params.toString();
  return serialised.length > 0 ? `${url}?${serialised}` : url;
}

function isFieldProblem(value: unknown): value is FieldProblem {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate['field'] === 'string' && typeof candidate['message'] === 'string';
}

/** A nullable count from the wire: a number, or `null`, and nothing else. */
function optionalCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Validates the `plan` block rather than casting it.
 *
 * `resource` and `plan` are required because the two things the dashboard does
 * with this — name what was refused, and offer the upgrade — are impossible
 * without them; a half-parsed block that renders "You have reached your
 * undefined limit" is worse than no block at all. `upgradeTo` is genuinely
 * nullable: some refusals have no plan that would allow them.
 */
function toPlanProblem(value: unknown): PlanProblem | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;

  if (typeof candidate['resource'] !== 'string' || typeof candidate['plan'] !== 'string') {
    return null;
  }

  return {
    resource: candidate['resource'],
    limit: optionalCount(candidate['limit']),
    current: optionalCount(candidate['current']),
    plan: candidate['plan'],
    upgradeTo: typeof candidate['upgradeTo'] === 'string' ? candidate['upgradeTo'] : null,
  };
}

const ERROR_CODES = new Set<string>([
  'bad_request',
  'validation_failed',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  'payload_too_large',
  'rate_limited',
  'csrf_failed',
  'session_locked',
  'plan_limit',
  'sso_required',
  'reauth_required',
  'internal_error',
  'upstream_refused',
  'unavailable',
]);

const FALLBACK_MESSAGE = 'Something went wrong. Please try again.';

const VAULT_LOCKED_MESSAGE = 'Your vault is locked. Unlock it to continue.';

const VAULT_KEYS_CHANGED_MESSAGE = 'Your vault keys changed. Try again.';

/**
 * Turns a non-2xx response into an `ApiError`.
 *
 * If the body is not the documented envelope it is discarded entirely rather
 * than surfaced — an unexpected body is exactly the case where it might be an
 * upstream proxy page, a stack trace, or a partially serialised secret.
 */
async function toApiError(response: Response): Promise<ApiError> {
  const headerRequestId = response.headers.get('x-xecret-request-id');

  let code: ApiErrorCode = 'internal_error';
  let message = FALLBACK_MESSAGE;
  let requestId = headerRequestId;
  let fields: FieldProblem[] = [];
  let plan: PlanProblem | null = null;

  try {
    const body: unknown = await response.json();
    const envelope =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)['error']
        : undefined;

    if (typeof envelope === 'object' && envelope !== null) {
      const error = envelope as Record<string, unknown>;
      if (typeof error['code'] === 'string' && ERROR_CODES.has(error['code'])) {
        code = error['code'] as ApiErrorCode;
      }
      if (typeof error['message'] === 'string' && error['message'].length > 0) {
        message = error['message'];
      }
      if (typeof error['requestId'] === 'string') {
        requestId = error['requestId'];
      }
      if (Array.isArray(error['fields'])) {
        fields = error['fields'].filter(isFieldProblem);
      }
      // Read whatever the envelope carries rather than gating on
      // `code === 'plan_limit'`: the code is validated against a set this client
      // holds its own copy of, and a server that grows a new plan-shaped code
      // before this file is redeployed should still hand the dashboard the block
      // it needs to render an upgrade button.
      if (error['plan'] !== undefined) {
        plan = toPlanProblem(error['plan']);
      }
    }
  } catch {
    // Body was absent or not JSON. Nothing about it is recorded: see the note
    // at the top of this file about response bodies.
  }

  return new ApiError({ code, message, status: response.status, requestId, fields, plan });
}

function redirectToSignIn(): void {
  if (typeof window === 'undefined') return;
  // Already on the way out: a sign-out heading through WorkOS's logout, whose
  // navigation a redirect here would replace before it is sent, or an earlier
  // 401's redirect — one is enough (`lib/page-exit.ts`).
  if (isLeavingPage()) return;
  const { pathname, search, hash } = window.location;
  // Already on an auth screen: a redirect here would loop and would discard
  // whatever the user had typed.
  if (pathname.startsWith(SIGN_IN_PATH) || pathname === '/sign-up') return;

  // Raised first, so that nothing the release below sets off — the shell
  // re-reading a session that is gone, which is one more 401 — starts a
  // navigation of its own.
  beginSignInRedirect();
  // The session these keys were unlocked under has ended — expired, revoked, or
  // signed out from another device — and no lock happened on the way. Without
  // this the tab arrived on the sign-in page still holding the User Key and
  // both private keys, in memory and in the `sessionStorage` mirror, for
  // whoever signs in next in it. The release clears the mirror unconditionally,
  // held keys or not. When this tab held keys, its broadcast also locks this
  // account's other tabs, whose session this was too; a tab holding none
  // broadcasts nothing, and the others release on their own 401s.
  releaseVaultKeys();

  const next = encodeURIComponent(`${pathname}${search}${hash}`);
  // A full document load rather than `router.push`, deliberately. The session
  // has just been rejected, so every RSC payload the router has cached for
  // this tab was rendered for a session that no longer exists; a soft
  // navigation would keep them. Throwing the document away is the only way to
  // guarantee no authenticated content survives the transition.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- see above
  window.location.assign(`${SIGN_IN_PATH}?next=${next}`);
}

async function request<T>(
  method: string,
  path: string,
  body: unknown,
  options: ApiRequestOptions = {},
): Promise<T> {
  const headers = new Headers({ accept: 'application/json' });

  let payload: string | Uint8Array<ArrayBuffer> | undefined;
  if (body instanceof Uint8Array) {
    // An encrypted object, sent as it is: never JSON, never base64.
    headers.set('content-type', 'application/octet-stream');
    payload = body as Uint8Array<ArrayBuffer>;
  } else if (body !== undefined) {
    headers.set('content-type', 'application/json');
    payload = JSON.stringify(body);
  }
  if (options.bytes === true) headers.set('accept', 'application/octet-stream');

  if (method !== 'GET' && method !== 'HEAD') {
    const csrf = readCookie(CSRF_COOKIE_NAME);
    // A missing cookie is not a client-side failure: the server decides, and
    // its 403 `csrf_failed` is the honest answer. Guessing here would only
    // produce a second, less accurate error message.
    if (csrf !== null) headers.set(CSRF_HEADER_NAME, csrf);
  }
  if (options.idempotencyKey !== undefined) headers.set('idempotency-key', options.idempotencyKey);

  const init: RequestInit = {
    method,
    headers,
    // The session lives in a `__Host-` cookie, so it only travels when the
    // request is explicitly credentialed.
    credentials: 'include',
    // Several of these responses carry decrypted values. Nothing about them
    // may end up in the HTTP cache, regardless of what an intermediary does.
    cache: 'no-store',
  };
  if (payload !== undefined) init.body = payload;
  if (options.signal) init.signal = options.signal;

  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.query), init);
  } catch (cause) {
    // Offline, DNS failure, or an aborted request. The thrown value is not
    // attached: fetch rejection reasons are opaque and this keeps the error
    // shape uniform for callers.
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiError({
      code: 'network_error',
      message: 'Could not reach xecret. Check your connection and try again.',
      status: 0,
      requestId: null,
    });
  }

  if (!response.ok) {
    const error = await toApiError(response);
    if (error.status === 401 && options.redirectOnUnauthenticated !== false) {
      redirectToSignIn();
    }
    // Announced and still thrown. The caller's own handling has to run — a
    // `finally` that releases keys, a spinner that has to stop — and the shell's
    // answer is a re-read of `/api/auth/me`, which is exempt from the lock gate
    // and so cannot raise this again.
    if (error.code === 'session_locked') announceSessionLocked();
    throw error;
  }

  if (options.bytes === true) {
    return new Uint8Array(await response.arrayBuffer()) as T;
  }

  if (response.status === 204 || response.headers.get('content-length') === '0') {
    return undefined as T;
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError({
      code: 'internal_error',
      message: FALLBACK_MESSAGE,
      status: response.status,
      requestId: response.headers.get('x-xecret-request-id'),
    });
  }
}

export const api = {
  get: <T>(path: string, options?: ApiRequestOptions): Promise<T> =>
    request<T>('GET', path, undefined, options),

  post: <T>(path: string, body?: unknown, options?: ApiRequestOptions): Promise<T> =>
    request<T>('POST', path, body, options),

  patch: <T>(path: string, body?: unknown, options?: ApiRequestOptions): Promise<T> =>
    request<T>('PATCH', path, body, options),

  put: <T>(path: string, body?: unknown, options?: ApiRequestOptions): Promise<T> =>
    request<T>('PUT', path, body, options),

  delete: <T>(path: string, body?: unknown, options?: ApiRequestOptions): Promise<T> =>
    request<T>('DELETE', path, body, options),
} as const;

/**
 * Ends the xecret session, and answers where the browser should go next.
 *
 * The server revokes *our* session, and — when the session recorded the
 * AuthKit session it came from — hands back WorkOS's logout URL for that one
 * (review round 2). Following it ends AuthKit's own session on its hosted
 * domain, so the next sign-in on this browser is asked for rather than reused
 * without a word; WorkOS then sends the browser on to `/sign-in`. Without one —
 * a session issued before it was recorded — the answer is the sign-in page
 * itself, as it always was.
 */
export async function endSession(): Promise<string> {
  const answer = await api.delete<{ logoutUrl?: unknown } | undefined>('/auth/session', undefined, {
    redirectOnUnauthenticated: false,
  });
  return signOutDestination(answer?.logoutUrl);
}

/**
 * Where to send the browser after signing out: WorkOS's logout URL when the
 * server answered one that is plainly a page on the web — `https:` and
 * nothing else, so a value that is not one is never navigated to — and the
 * sign-in page otherwise.
 */
export function signOutDestination(logoutUrl: unknown): string {
  if (typeof logoutUrl !== 'string' || !URL.canParse(logoutUrl)) return SIGN_IN_PATH;
  return new URL(logoutUrl).protocol === 'https:' ? logoutUrl : SIGN_IN_PATH;
}

/**
 * A human-readable message for any thrown value.
 *
 * Non-`ApiError` values are collapsed to a fixed string rather than having
 * their `message` read: an arbitrary exception's message may have been built
 * from the request payload, which in this product may be a secret value.
 *
 * ── Why a validation failure is spelled out here ──
 * `errors.validation` carries a deliberately contentless sentence — "The
 * request could not be processed." — because the detail belongs in `fields`,
 * where a form can attach each problem to the input that caused it. Screens
 * *without* a form for the offending field then showed that sentence alone,
 * which is a dead end: it says a request failed and nothing about which part or
 * what to do. The CLI consent screen sent an organisation slug the user picked
 * from a dropdown and could not have typed differently, and a rejection of it
 * read as a generic server fault.
 *
 * So when there are field problems, they *are* the message. Each is a fixed
 * string from a schema (`parseWith` discards zod's `input` precisely so no
 * rejected value is echoed), so nothing user-supplied can travel this way.
 *
 * ── Why the two key-store refusals are the non-`ApiError`s with a sentence ──
 * Every operation that needs key material throws `VaultLockedError` once the
 * vault has locked, and collapsing that to "Something went wrong" tells somebody
 * whose only remedy is to unlock that something is broken. `VaultKeysChangedError`
 * is the same refusal with the vault still open — the keys were swapped under
 * the operation — where the remedy is a retry, and "unlock" would be an
 * instruction nobody can follow. Neither error's own message is read; each
 * sentence is fixed here, like the fallback. Recognised by `name`, the way
 * `override-crypto.ts` recognises them.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'VaultLockedError') return VAULT_LOCKED_MESSAGE;
  if (error instanceof Error && error.name === 'VaultKeysChangedError') {
    return VAULT_KEYS_CHANGED_MESSAGE;
  }
  if (!isApiError(error)) return FALLBACK_MESSAGE;
  if (error.code !== 'validation_failed' || error.fields.length === 0) return error.message;

  // Deduplicated: one message repeated across several fields — a list where
  // every entry is invalid the same way — reads as noise, not as detail.
  return [...new Set(error.fields.map((problem) => problem.message))].join(' ');
}
