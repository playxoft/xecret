import {
  foldWholeIpv4Sightings,
  forgetNoteObjectDeletions,
  pruneReadSightings,
  pruneWebhookDeliveries,
  purgeNotesData,
  takeNoteObjectDeletions,
} from '@xecret/db/repositories';
import type { NotePurgeReport } from '@xecret/db/repositories';
import { json } from '@/server/http';
import { describeError } from '@/server/logging';
import { deleteNoteObjects } from '@/server/notes-service';
import { publicRoute } from '@/server/route';
import { isScheduledRequest } from '@/server/scheduled';

/**
 * The scheduled pruning, reachable only from the Worker's own Cron Trigger
 * (`worker.ts`, `server/scheduled.ts`), after the vault purge:
 *
 *  - **Webhook deliveries** finished — succeeded or abandoned — more than
 *    {@link DELIVERY_RETENTION_DAYS} days ago. The delivery log is a log, not an
 *    archive; one still owed a retry is never pruned, however old.
 *  - **Read sightings** not seen for {@link SIGHTING_RETENTION_DAYS} days. An
 *    address pruned this way is "new" again the next time it reads, which is
 *    the right answer for one nobody has seen in six months.
 *  - **Read sightings still holding a whole IPv4 address**, folded into the
 *    /24 every sighting is recorded as from this build on: every row the
 *    builds before it wrote. Migration 0038 leaves them whole, because the
 *    build before it, live while it is applied, matches by exact address; this
 *    folds them once that build is gone, and is one cheap look once there are
 *    none (`foldWholeIpv4Sightings`).
 *
 *  - **Secret Notes**: pages thirty days in the Trash, uploads no page has named
 *    for a day, expired one-time links' payloads, and a deleted account's
 *    notebook — then the R2 objects all of that left behind, which the
 *    deletion triggers queued (`note_object_deletions`), in batches.
 *
 * Anything else — every request from the internet — gets a bare 404 with no
 * body, decided before anything is built. Each pruning is independent: one
 * that fails is logged and answered as `null`, and the others still run.
 */

/** How long a finished delivery stays in the log. Not exported: a route file exports its handlers. */
const DELIVERY_RETENTION_DAYS = 30;
/** How long an address may go unseen before it is forgotten. */
const SIGHTING_RETENTION_DAYS = 180;
const DAY_MS = 86_400_000;
/** At most this many thousand Secret Notes objects are deleted per run. */
const NOTE_OBJECT_BATCHES = 10;

const prune = publicRoute(async ({ services }) => {
  const log = services.log.at('scheduled');

  let webhookDeliveries: number | null;
  try {
    webhookDeliveries = await pruneWebhookDeliveries(
      services.db,
      new Date(Date.now() - DELIVERY_RETENTION_DAYS * DAY_MS),
    );
  } catch (cause) {
    log.error('Could not prune old webhook deliveries; they wait for the next run', {
      error: describeError(cause),
    });
    webhookDeliveries = null;
  }

  let readSightings: number | null;
  try {
    readSightings = await pruneReadSightings(
      services.db,
      new Date(Date.now() - SIGHTING_RETENTION_DAYS * DAY_MS),
    );
  } catch (cause) {
    log.error('Could not prune stale read sightings; they wait for the next run', {
      error: describeError(cause),
    });
    readSightings = null;
  }

  let foldedSightings: number | null;
  try {
    foldedSightings = await foldWholeIpv4Sightings(services.db);
  } catch (cause) {
    log.error(
      'Could not fold whole IPv4 read sightings into their /24; they wait for the next run',
      {
        error: describeError(cause),
      },
    );
    foldedSightings = null;
  }

  let notes: (NotePurgeReport & { objectsDeleted: number }) | null;
  try {
    const report = await purgeNotesData(services.db, new Date());
    let objectsDeleted = 0;
    // Bounded per run: the queue is drained a thousand keys at a time, and a
    // backlog larger than this waits for the next run rather than holding the
    // invocation open.
    for (let batch = 0; batch < NOTE_OBJECT_BATCHES; batch += 1) {
      const keys = await takeNoteObjectDeletions(services.db, 1000);
      if (keys.length === 0) break;
      if (services.env.NOTES_BUCKET === undefined) {
        log.warn('Secret Notes objects are queued for deletion but NOTES_BUCKET is not bound');
        break;
      }
      await deleteNoteObjects(services, keys);
      await forgetNoteObjectDeletions(services.db, keys);
      objectsDeleted += keys.length;
    }
    notes = { ...report, objectsDeleted };
  } catch (cause) {
    log.error('Could not purge Secret Notes data; it waits for the next run', {
      error: describeError(cause),
    });
    notes = null;
  }

  return json({
    notes,
    webhookDeliveriesPruned: webhookDeliveries,
    readSightingsPruned: readSightings,
    readSightingsFolded: foldedSightings,
  });
});

export async function POST(request: Request): Promise<Response> {
  if (!isScheduledRequest(request)) return new Response(null, { status: 404 });
  return prune(request);
}
