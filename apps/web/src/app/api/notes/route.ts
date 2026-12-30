import { findNotebook, listNotePages, NOTE_LIST_PAGE_SIZE } from '@xecret/db/repositories';
import { json, parseQuery } from '@/server/http';
import {
  currentPublicKey,
  noteUsage,
  personalNoteLimits,
  personalNotes,
} from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { listQuerySchema, toNotebook, toPageSummary } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * The caller's own notebook: its key box, every page's encrypted title and key
 * (never a body), and how full it is against the plan it takes.
 *
 * `notebook: null` means the person has not chosen yet between recoverable and
 * private — the first-run screen. `?trash=1` lists the Trash instead, and
 * `?after=<id>` continues a listing past `NOTE_LIST_PAGE_SIZE` pages.
 */
export const GET = authenticatedRoute(async ({ request, principal, services }) => {
  const notes = personalNotes(principal);
  await enforceSecretRateLimit(services, principal, 'read');
  const query = parseQuery(request, listQuerySchema);

  const [notebook, publicKey, pages, limits] = await Promise.all([
    findNotebook(services.db, notes.userId),
    currentPublicKey(services.db, notes.userId),
    listNotePages(services.db, notes.space, { trash: query.trash === '1', after: query.after }),
    personalNoteLimits(services.db, notes.userId),
  ]);

  return json({
    notebook: toNotebook(notebook, publicKey),
    pages: pages.map(toPageSummary),
    nextAfter: pages.length === NOTE_LIST_PAGE_SIZE ? (pages.at(-1)?.id ?? null) : null,
    usage: await noteUsage(services.db, notes.space, limits),
  });
});
