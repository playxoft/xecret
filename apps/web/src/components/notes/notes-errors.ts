import { errorMessage, isApiError } from '@/lib/api';

/**
 * A Secret Notes failure, in words a person can act on.
 *
 * The server prefixes some refusals with a machine-readable reason —
 * `rekey_due:`, `vault_changed:`, `not_recoverable:` — so the client can tell
 * them apart; a person should never see one. Errors thrown in this browser
 * (a page that cannot be decrypted, a picture too large) carry their own
 * sentence, written for people, and are shown as they are.
 */
export function notesError(cause: unknown): string {
  if (isApiError(cause)) return cause.message.replace(/^[a-z_]+: /, '');
  if (cause instanceof Error && cause.message !== '') return cause.message;
  return errorMessage(cause);
}

/** The machine-readable reason a server refusal starts with, when it has one. */
export function refusalReason(cause: unknown): string | null {
  if (!isApiError(cause)) return null;
  return /^([a-z_]+): /.exec(cause.message)?.[1] ?? null;
}
