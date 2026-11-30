import type { BikriDb, OutboxEntry } from '@bikri/db';

export type OutboxCounts = { pending: number; sending: number };

/** Two native status counts; `anyOf` would become one cursor request per row (D-228). */
export function readOutboxCounts(db: BikriDb): Promise<OutboxCounts> {
  return Promise.all([
    db.outbox.where('status').equals('pending').count(),
    db.outbox.where('status').equals('sending').count(),
  ]).then(([pending, sending]) => ({ pending, sending }));
}

/** Counts plus the oldest pending/sending rows, used by the request header. */
export async function readOutboxSummary(
  db: BikriDb,
): Promise<OutboxCounts & { first: OutboxEntry | undefined }> {
  const [pending, sending, firstPending, firstSending] = await Promise.all([
    db.outbox.where('status').equals('pending').count(),
    db.outbox.where('status').equals('sending').count(),
    db.outbox.where('status').equals('pending').first(),
    db.outbox.where('status').equals('sending').first(),
  ]);
  const first = [firstPending, firstSending]
    .filter((entry): entry is OutboxEntry => entry !== undefined)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))[0];
  return { pending, sending, first };
}
