/**
 * Reports run in a worker (08 §7): a year of sales, payments and stock movements must not
 * block the counter's main thread. The worker opens the same tenant Dexie database and
 * returns a structured-cloneable bundle.
 *
 * Requests are latest-wins: a live-query change (for example a sync page) can send several
 * while one bundle is running. Running them concurrently multiplied CPU and IndexedDB
 * connections; running every one in a FIFO queue made a 200-page pull queue 200 bundles.
 * The worker keeps at most one running and one pending request. A superseded pending
 * request is answered with the next completed bundle so its page promise still settles.
 *
 * `dbWorker.ts` is the actual worker entry; it multiplexes this queue with sales history
 * over one Dexie connection (M1).
 */
import { businessDate } from '@bikri/core';
import type { openTenantDb } from '@bikri/db';
import {
  type ReportBundle,
  type ReportOptions,
  reportBundle,
  type SlowMover,
  slowMoversReport,
} from '../data/reportBundle.ts';
import type { ReportRange } from '../data/reports.ts';
import { dbFor, dropDb } from '../workerDb.ts';

export type ReportWorkerRequest = {
  kind: 'report';
  id: number;
  tenantId: string;
  range: ReportRange;
  previousRange?: ReportRange;
  options: ReportOptions;
  version: number;
};

export type ReportWorkerResponse = {
  id: number;
  bundle?: ReportBundle;
  previous?: ReportBundle['summary'];
  slowMovers?: SlowMover[];
  error?: string;
};

type ReportCache = {
  key: string;
  base: ReportBundle;
  previous?: ReportBundle['summary'];
  slow?: SlowMover[];
};
let reportCache: ReportCache | null = null;
/**
 * The Products tab asks for a single list. It used to share the report cache key, which
 * made a request without `previousRange` recompute the whole bundle (C2). Keep a separate
 * cache keyed only by the shop, data version and business day.
 */
let slowCache: { key: string; items: SlowMover[] } | null = null;

async function compute(
  request: ReportWorkerRequest,
): Promise<ReportWorkerResponse> {
  const { id, tenantId, range, previousRange, options, version } = request;
  // dbFor/openTenantDb can throw (a blocked upgrade, a lost connection); keep it in
  // the try so the page always gets a response instead of waiting forever.
  let db: ReturnType<typeof openTenantDb> | null = null;
  try {
    db = dbFor(tenantId);
    const today = options.today ?? businessDate(Date.now(), options.timeZone);
    if (options.slowMoversOnly === true) {
      const slowKey = JSON.stringify({
        tenantId,
        version,
        today,
        timeZone: options.timeZone,
      });
      if (slowCache?.key !== slowKey) {
        slowCache = {
          key: slowKey,
          items: await slowMoversReport(db, today),
        };
      }
      return { id, slowMovers: slowCache.items };
    }
    const key = JSON.stringify({
      tenantId,
      range,
      previousRange,
      version,
      timeZone: options.timeZone,
      today,
      summaryOnly: Boolean(options.summaryOnly),
    });
    let cached =
      reportCache !== null && reportCache.key === key ? reportCache : null;
    if (cached === null) {
      const baseOptions: ReportOptions = { ...options, slowMovers: false };
      const base = await reportBundle(db, range, baseOptions);
      const previous =
        previousRange === undefined
          ? undefined
          : (
              await reportBundle(db, previousRange, {
                ...baseOptions,
                summaryOnly: true,
              })
            ).summary;
      cached = { key, base, previous, slow: undefined };
      reportCache = cached;
    }
    let slow = cached.slow;
    if (options.slowMovers === true) {
      slow ??= await slowMoversReport(db, today);
      cached.slow = slow;
      return {
        id,
        bundle: {
          ...cached.base,
          products: { ...cached.base.products, slowMovers: slow },
        },
        previous: cached.previous,
      };
    }
    return { id, bundle: cached.base, previous: cached.previous };
  } catch (error) {
    if (db !== null) dropDb(db);
    return {
      id,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

let running = false;
let lastWasBundle = false;
/** Bundle and slow-mover requests have different response shapes; keep separate slots. */
let pendingBundle: ReportWorkerRequest | null = null;
let pendingSlow: ReportWorkerRequest | null = null;
let postResponse: ((response: ReportWorkerResponse) => void) | null = null;
/** Replaced same-kind requests receive the next completed response of that kind. */
const supersededBundle = new Set<number>();
const supersededSlow = new Set<number>();

const isSlow = (request: ReportWorkerRequest): boolean =>
  request.options.slowMoversOnly === true;

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (pendingBundle !== null || pendingSlow !== null) {
      // Alternate if a slow-mover request waits behind rapid bundle updates so slow movers
      // never starve (`H8`).
      const request =
        lastWasBundle && pendingSlow !== null
          ? pendingSlow
          : (pendingBundle ?? pendingSlow);
      if (request === null) break;
      const slow = isSlow(request);
      lastWasBundle = !slow;
      if (slow) pendingSlow = null;
      else pendingBundle = null;
      const response = await compute(request);
      postResponse?.(response);
      // A page that sent a request while this one was running must settle even when its
      // own request was replaced; the next completed response of the same kind is the
      // current one. Never settle a slow-mover listener with a bundle (or vice versa).
      if (slow) {
        if (pendingSlow === null) {
          for (const id of supersededSlow) postResponse?.({ ...response, id });
          supersededSlow.clear();
        }
      } else if (pendingBundle === null) {
        for (const id of supersededBundle) postResponse?.({ ...response, id });
        supersededBundle.clear();
      }
    }
  } finally {
    running = false;
  }
}

/** Adds one report request to the latest-wins queue. */
export function enqueueReport(
  request: ReportWorkerRequest,
  post: (response: ReportWorkerResponse) => void,
): void {
  postResponse = post;
  if (isSlow(request)) {
    if (running) {
      if (pendingSlow !== null) supersededSlow.add(pendingSlow.id);
      pendingSlow = request;
      return;
    }
    pendingSlow = request;
    void pump();
    return;
  }
  if (running) {
    if (pendingBundle !== null) supersededBundle.add(pendingBundle.id);
    pendingBundle = request;
    return;
  }
  pendingBundle = request;
  void pump();
}
