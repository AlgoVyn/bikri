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
 */
import { businessDate } from '@bikri/core';
import { openTenantDb } from '@bikri/db';
import {
  type ReportBundle,
  type ReportOptions,
  reportBundle,
  type SlowMover,
  slowMoversReport,
} from '../data/reportBundle.ts';
import type { ReportRange } from '../data/reports.ts';

type Request = {
  id: number;
  tenantId: string;
  range: ReportRange;
  previousRange?: ReportRange;
  options: ReportOptions;
  version: number;
};

type Response = {
  id: number;
  bundle?: ReportBundle;
  previous?: ReportBundle['summary'];
  slowMovers?: SlowMover[];
  error?: string;
};

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage: (message: Response) => void;
};

/* One Dexie connection per tenant in the worker. A report screen sends several
   requests while a pull changes rows; opening/closing the database each time paid
   the schema/connection cost repeatedly. */
let openDb: {
  tenantId: string;
  db: ReturnType<typeof openTenantDb>;
} | null = null;

function dbFor(tenantId: string): ReturnType<typeof openTenantDb> {
  if (openDb?.tenantId === tenantId) {
    // A Dexie handle closed by a versionchange (another tab upgraded the DB) or a
    // failed request must be reopened, not reused for every later report.
    if (openDb.db.isOpen()) return openDb.db;
    openDb = null;
  }
  openDb?.db.close();
  openDb = { tenantId, db: openTenantDb(tenantId) };
  return openDb.db;
}

function dropDb(db: ReturnType<typeof openTenantDb>): void {
  if (openDb?.db !== db) return;
  openDb = null;
  try {
    db.close();
  } catch {
    // Already closed; the next request opens a fresh handle.
  }
}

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

async function compute(request: Request): Promise<Response> {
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
let pending: Request | null = null;
/** Requests replaced before they ran; they receive the next completed bundle. */
const superseded = new Set<number>();

function post(response: Response): void {
  scope.postMessage(response);
}

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (pending !== null) {
      const request = pending;
      pending = null;
      const response = await compute(request);
      post(response);
      // A page that sent a request while this one was running must settle even when its
      // own request was replaced; the next completed bundle is the current one. Wait
      // until no real request is queued, so a superseded id never receives the stale
      // bundle that was already replaced by the one about to run.
      if (pending === null) {
        for (const id of superseded) post({ ...response, id });
        superseded.clear();
      }
    }
  } finally {
    running = false;
  }
}

scope.onmessage = (event: MessageEvent<Request>) => {
  const request = event.data;
  if (running) {
    if (pending !== null) superseded.add(pending.id);
    pending = request;
    return;
  }
  pending = request;
  void pump();
};
