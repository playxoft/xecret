/**
 * Which server-encrypted environments this tab has already been told about.
 *
 * A value saved into an environment on server-side encryption reaches the
 * server as the plaintext it is, and the server can read it there. The
 * view of several environments says so before the first such save into each
 * environment, and asks for a confirmation; once confirmed, later saves into
 * the same environment in the same tab go straight through, as they do on the
 * environment's own page under its server-side encryption banner.
 *
 * In memory only, for the life of the page: a disclosure about what the server
 * can read is not a preference to persist, and a reload asks again.
 */

const acknowledged = new Set<string>();

/** Whether a save into this environment still has to say the server can read it. */
export function needsServerDisclosure(serverReadable: boolean, key: string): boolean {
  return serverReadable && !acknowledged.has(key);
}

/** Records that the person confirmed it for this environment, for the rest of the page. */
export function acknowledgeServerWrite(key: string): void {
  acknowledged.add(key);
}

/** Forgets every confirmation. For tests. */
export function forgetServerWriteAcknowledgements(): void {
  acknowledged.clear();
}
