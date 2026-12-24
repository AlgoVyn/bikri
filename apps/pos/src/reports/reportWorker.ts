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
  type ReportSaleAggregateCache,
  reportBundle,
  reportDetailSections,
  type SlowMover,
  slowMoversReport,
  summaryOnlyBundle,
} from '../data/reportBundle.ts';
import type { ReportRange } from '../data/reports.ts';
import { dbFor, dropDb } from '../workerDb.ts';

export type ReportWorkerRequest = {
  kind: 'report';
  /** The one-shot cache warmer exits without serving detail tabs. */
  backgroundWarm?: boolean;
  id: number;
  tenantId: string;
  range: ReportRange;
  options: ReportOptions;
  version: number;
};

export type ReportWorkerResponse = {
  id: number;
  bundle?: ReportBundle;
  slowMovers?: SlowMover[];
  error?: string;
};

type ReportCache = {
  key: string;
  summary?: ReportBundle;
  /** One bundle per requested detail section list for the same range/version. */
  details: Map<string, ReportBundle>;
  /** Shared sale aggregates for Products and Staff within this range/version. */
  saleAggregates: ReportSaleAggregateCache;
};
let reportCache: ReportCache | null = null;
/**
 * The Products tab asks for a single list. Keep a separate cache keyed only by the shop,
 * data version and business day so fetching slow movers never recomputes the bundle.
 */
let slowCache: { key: string; items: SlowMover[] } | null = null;

const slowKeyFor = (request: ReportWorkerRequest, today: string): string =>
  JSON.stringify({
    tenantId: request.tenantId,
    version: request.version,
    today,
    timeZone: request.options.timeZone,
  });

async function compute(
  request: ReportWorkerRequest,
): Promise<ReportWorkerResponse> {
  const { id, tenantId, range, options, version } = request;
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
      version,
      timeZone: options.timeZone,
      today,
    });
    let cached =
      reportCache !== null && reportCache.key === key ? reportCache : null;
    if (cached === null) {
      cached = { key, details: new Map(), saleAggregates: {} };
      reportCache = cached;
    }
    let bundle: ReportBundle;
    if (options.summaryOnly === true) {
      if (cached.summary === undefined) {
        const detail = cached.details.values().next().value as
          | ReportBundle
          | undefined;
        cached.summary =
          detail !== undefined
            ? summaryOnlyBundle(detail)
            : await reportBundle(db, range, {
                ...options,
                slowMovers: false,
                summaryOnly: true,
                saleAggregateCache: request.backgroundWarm
                  ? undefined
                  : cached.saleAggregates,
              });
      }
      bundle = cached.summary;
    } else {
      const detailSections = reportDetailSections(options.detail);
      const detailKey = detailSections.join(',');
      const existing = cached.details.get(detailKey);
      if (existing !== undefined) {
        bundle = existing;
      } else {
        bundle = await reportBundle(db, range, {
          ...options,
          slowMovers: false,
          summaryOnly: false,
          detail: detailSections,
          saleAggregateCache: cached.saleAggregates,
        });
        cached.details.set(detailKey, bundle);
        cached.summary ??= summaryOnlyBundle(bundle);
      }
    }
    if (options.slowMovers === true) {
      let slow: SlowMover[] | undefined;
      if (slowCache?.key === slowKeyFor(request, today)) slow = slowCache.items;
      slow ??= await slowMoversReport(db, today);
      slowCache = { key: slowKeyFor(request, today), items: slow };
      return {
        id,
        bundle: {
          ...bundle,
          products: { ...bundle.products, slowMovers: slow },
        },
      };
    }
    return { id, bundle };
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
