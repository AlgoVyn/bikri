import { newId } from '@bikri/core';
import type { BikriDb, PrintJob } from '@bikri/db';

/** Queue one document for the print agent; returns the new job id. */
export async function queuePrintJob(
  db: BikriDb,
  input: Pick<
    PrintJob,
    | 'kind'
    | 'sale_id'
    | 'refund_id'
    | 'quotation_id'
    | 'day_close_id'
    | 'supplier_return_id'
  > & { reprint?: boolean },
  now = Date.now(),
): Promise<string> {
  const id = newId(now);
  await db.print_jobs.put({
    id,
    ...input,
    status: 'queued',
    created_at: now,
    ...(input.reprint === undefined ? {} : { reprint: input.reprint }),
  });
  return id;
}

/** Queues a print job for a sale; `reprint` prints "REPRINT" under the title (screens/07 AC 3). */
export async function queueSalePrint(
  db: BikriDb,
  saleId: string,
  options: { reprint?: boolean; now?: number } = {},
): Promise<string> {
  const now = options.now ?? Date.now();
  const id = newId(now);
  await db.print_jobs.put({
    id,
    sale_id: saleId,
    kind: 'sale',
    status: 'queued',
    reprint: options.reprint ?? (await salePrintState(db, saleId)).printed,
    suppress_drawer: true,
    created_at: now,
  });
  return id;
}

/** A browser dialog (or legacy unknown completion) does not establish a printed receipt. */
export async function salePrintState(db: BikriDb, saleId: string) {
  const jobs = await db.print_jobs
    .where('sale_id')
    .equals(saleId)
    .filter((job) => job.kind === 'sale')
    .toArray();
  jobs.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
  return {
    job: jobs[0],
    printed: jobs.some(
      (job) => job.status === 'done' && job.completed_via === 'printer',
    ),
  };
}

/** Latest print job of a sale, for the status line. */
export async function latestSaleJob(
  db: BikriDb,
  saleId: string,
): Promise<PrintJob | undefined> {
  return (await salePrintState(db, saleId)).job;
}

/** Puts a failed job back in the queue (T-020); kept separate from the receipt code. */
export async function retryPrintJob(
  db: BikriDb,
  id: string,
  options?: { reprint: boolean },
): Promise<void> {
  await db.transaction('rw', db.print_jobs, async () => {
    const job = await db.print_jobs.get(id);
    if (job?.status !== 'failed') return;
    await db.print_jobs.update(id, {
      status: 'queued',
      error: undefined,
      ...(options
        ? {
            reprint: options.reprint,
            // Older manually queued jobs used REPRINT to suppress the kick.
            suppress_drawer: job.suppress_drawer ?? job.reprint === true,
          }
        : {}),
    });
  });
}

/** Drops one waiting or failed job; reports whether it was still cancellable. */
export async function cancelPrintJob(
  db: BikriDb,
  id: string,
): Promise<boolean> {
  return db.transaction('rw', db.print_jobs, async () => {
    const job = await db.print_jobs.get(id);
    if (job?.status !== 'queued' && job?.status !== 'failed') return false;
    await db.print_jobs.delete(id);
    return true;
  });
}

/** Drops every waiting job; returns how many were removed. */
export async function cancelQueuedPrintJobs(db: BikriDb): Promise<number> {
  return db.transaction('rw', db.print_jobs, async () => {
    const ids = (await db.print_jobs
      .where('[status+created_at]')
      .between(['queued', 0], ['queued', Number.MAX_SAFE_INTEGER])
      .primaryKeys()) as string[];
    if (ids.length === 0) return 0;
    await db.print_jobs.bulkDelete(ids);
    return ids.length;
  });
}

/** Moves jobs left in 'printing' by a closed/crashed tab to failed so they can be retried. */
export async function recoverInterruptedPrintJobs(
  db: BikriDb,
  now = Date.now(),
  staleMs = 2 * 60_000,
): Promise<number> {
  return db.transaction('rw', db.print_jobs, async () => {
    const jobs = await db.print_jobs
      .where('status')
      .equals('printing')
      .toArray();
    const stale = jobs.filter(
      (job) => now - (job.started_at ?? job.created_at) > staleMs,
    );
    await Promise.all(
      stale.map((job) =>
        db.print_jobs.update(job.id, {
          status: 'failed',
          error: 'INTERRUPTED',
        }),
      ),
    );
    return stale.length;
  });
}

const documentKey = (job: {
  sale_id?: string;
  refund_id?: string;
  quotation_id?: string;
  day_close_id?: string;
  supplier_return_id?: string;
}): string | null =>
  job.sale_id
    ? `sale:${job.sale_id}`
    : job.refund_id
      ? `refund:${job.refund_id}`
      : job.quotation_id
        ? `quote:${job.quotation_id}`
        : job.day_close_id
          ? `day:${job.day_close_id}`
          : job.supplier_return_id
            ? `return:${job.supplier_return_id}`
            : null;

function unresolvedFailed(jobs: readonly PrintJob[]): PrintJob[] {
  const lastDone = new Map<string, number>();
  for (const job of jobs) {
    const key = documentKey(job);
    if (job.status !== 'done' || key === null) continue;
    lastDone.set(key, Math.max(lastDone.get(key) ?? 0, Number(job.created_at)));
  }
  return jobs.filter((job) => {
    if (job.status !== 'failed') return false;
    const key = documentKey(job);
    return key === null || Number(job.created_at) > (lastDone.get(key) ?? 0);
  });
}

/** The newest failed job whose document has not since printed successfully. */
export function latestUnresolvedFailed(
  jobs: readonly PrintJob[],
): PrintJob | undefined {
  return unresolvedFailed(jobs).sort(
    (a, b) => Number(b.created_at) - Number(a.created_at),
  )[0];
}

function documentIndex(job: PrintJob): { index: string; id: string } | null {
  if (job.sale_id) return { index: 'sale_id', id: job.sale_id };
  if (job.refund_id) return { index: 'refund_id', id: job.refund_id };
  if (job.quotation_id) return { index: 'quotation_id', id: job.quotation_id };
  if (job.day_close_id) return { index: 'day_close_id', id: job.day_close_id };
  if (job.supplier_return_id)
    return { index: 'supplier_return_id', id: job.supplier_return_id };
  return null;
}

/** Failed jobs that a later successful job for the same document has not superseded. */
export async function unresolvedFailedCount(db: BikriDb): Promise<number> {
  // Read only the failed jobs (usually zero), then probe the document's index for
  // a later `done`. Reading every `done` job in the 90-day table made every print
  // and every Home refresh scan thousands of rows (D-231).
  const failed = await db.print_jobs
    .where('[status+created_at]')
    .between(['failed', 0], ['failed', Number.MAX_SAFE_INTEGER])
    .toArray();
  // A broken printer can leave thousands of failed jobs (retention trims only
  // `done`). One index lookup per failed job would then be an N+1 on every Home
  // refresh; fall back to the single done scan for a backlog.
  if (failed.length > 50) {
    const done = await db.print_jobs
      .where('[status+created_at]')
      .between(['done', 0], ['done', Number.MAX_SAFE_INTEGER])
      .toArray();
    return unresolvedFailed([...failed, ...done]).length;
  }
  let count = 0;
  for (const job of failed) {
    const ref = documentIndex(job);
    if (ref === null) {
      count += 1;
      continue;
    }
    const later = await db.print_jobs
      .where(ref.index)
      .equals(ref.id)
      .filter(
        (candidate) =>
          candidate.status === 'done' &&
          Number(candidate.created_at) > Number(job.created_at),
      )
      .first();
    if (!later) count += 1;
  }
  return count;
}

/** Queues the refund receipt printed after a refund (screens/11). */
export async function queueRefundPrint(
  db: BikriDb,
  refundId: string,
  options: { now?: number; reprint?: boolean } = {},
): Promise<string> {
  return queuePrintJob(
    db,
    {
      refund_id: refundId,
      kind: 'refund',
      reprint: options.reprint === true,
    },
    options.now,
  );
}

export async function queueSupplierReturnPrint(
  db: BikriDb,
  returnId: string,
  now = Date.now(),
): Promise<string> {
  // A reprint is a new print job. The agent deduplicates by jobId for 24 h, so a
  // deterministic id would silently skip every reprint of the same return.
  return queuePrintJob(
    db,
    { supplier_return_id: returnId, kind: 'supplier' },
    now,
  );
}
