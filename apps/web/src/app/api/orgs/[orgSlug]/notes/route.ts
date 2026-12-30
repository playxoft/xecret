import { listNotePages, NOTE_LIST_PAGE_SIZE } from '@xecret/db/repositories';
import { json, parseQuery } from '@/server/http';
import { noteUsage, orgNotes } from '@/server/notes-service';
import { authenticatedRoute } from '@/server/route';
import { listQuerySchema, toPageSummary } from '@/server/schemas/notes';
import { enforceSecretRateLimit } from '@/server/secrets-service';

/**
 * An organisation's shared notebook, as the caller can see it: its settings,
 * every page shared with them (each with the page key sealed to them), and how
 * full the notebook is against the organisation's plan.
 *
 * `settings: null` means nobody has set the notebook up yet: an owner or admin
 * chooses between recoverable and private first.
 */
export const GET = authenticatedRoute<{ orgSlug: string }>(
  async ({ request, params, principal, services }) => {
    const notes = await orgNotes(services, principal, params.orgSlug);
    await enforceSecretRateLimit(services, principal, 'read');
    const query = parseQuery(request, listQuerySchema);
    const pages = await listNotePages(services.db, notes.space, {
      trash: query.trash === '1',
      after: query.after,
    });

    return json({
      settings: notes.settings
        ? {
            recoveryMode: notes.settings.recoveryMode,
            allowShareLinks: notes.settings.allowShareLinks,
          }
        : null,
      canManageSettings: notes.canManageSettings,
      pages: pages.map(toPageSummary),
      nextAfter: pages.length === NOTE_LIST_PAGE_SIZE ? (pages.at(-1)?.id ?? null) : null,
      usage: await noteUsage(services.db, notes.space, notes.limits),
    });
  },
);
