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
import {
  type ReportDomain,
  type ReportDomainVersions,
  reportBundleDomains,
  reportVersionsKey,
} from './reportDomains.ts';

export type ReportWorkerRequest = {
  kind: 'report';
  /** The one-shot cache warmer exits without serving detail tabs. */
  backgroundWarm?: boolean;
  id: number;
  tenantId: string;
  range: ReportRange;
  options: ReportOptions;
  versions: ReportDomainVersions;
};

export type ReportWorkerResponse = {
  id: number;
  bundle?: ReportBundle;
  slowMovers?: SlowMover[];
  error?: string;
  /** This superseded request was replaced before it ran; settle without cloning a bundle. */
  superseded?: boolean;
};

type CachedBundle = {
  versions: ReportDomainVersions;
  domains: readonly ReportDomain[];
  bundle: ReportBundle;
};

type ReportCache = {
  key: string;
  summary?: CachedBundle;
  /** One bundle per requested detail section list for the same range. */
  details: Map<string, CachedBundle>;
  /** Shared sale aggregates for Products and Staff within this range/sales version. */
  saleAggregates: ReportSaleAggregateCache;
  saleVersion?: number;
};
let reportCache: ReportCache | null = null;
/**
 * The Products tab asks for a single list. Keep a separate cache keyed only by the shop,
 * stock/sales domain versions and business day so fetching slow movers never recomputes
 * the bundle.
 */
let slowCache: { key: string; items: SlowMover[] } | null = null;

const SLOW_DOMAINS: readonly ReportDomain[] = ['sales', 'stock'];

const slowKeyFor = (request: ReportWorkerRequest, today: string): string =>
  JSON.stringify({
    tenantId: request.tenantId,
    versions: reportVersionsKey(request.versions, SLOW_DOMAINS),
    today,
    timeZone: request.options.timeZone,
  });

function versionsMatch(
  cached: ReportDomainVersions,
  current: ReportDomainVersions,
  domains: readonly ReportDomain[],
): boolean {
  for (const domain of domains) {
    if (cached[domain] !== current[domain]) return false;
  }
  return true;
}

async function compute(
  request: ReportWorkerRequest,
): Promise<ReportWorkerResponse> {
  const { id, tenantId, range, options, versions } = request;
  // dbFor/openTenantDb can throw (a blocked upgrade, a lost connection); keep it in
  // the try so the page always gets a response instead of waiting forever.
  let db: ReturnType<typeof openTenantDb> | null = null;
  try {
    db = dbFor(tenantId);
    const today = options.today ?? businessDate(Date.now(), options.timeZone);
    if (options.slowMoversOnly === true) {
      const slowKey = slowKeyFor(request, today);
      if (slowCache?.key !== slowKey) {
        slowCache = {
          key: slowKey,
          items: await slowMoversReport(db, today),
        };
      }
      return { id, slowMovers: slowCache.items };
    }
    // The cache survives tab switches; each entry records only the domains that
    // affect it, so a stock write keeps the Summary cache and an expense write
    // keeps the Udhaar/Day-close caches.
    const key = JSON.stringify({
      tenantId,
      range,
      timeZone: options.timeZone,
      today,
    });
    let cached =
      reportCache !== null && reportCache.key === key ? reportCache : null;
    if (cached === null) {
      cached = {
        key,
        details: new Map(),
        saleAggregates: {},
        ...(versions.sales === undefined
          ? {}
          : { saleVersion: versions.sales }),
      };
      reportCache = cached;
    } else if (cached.saleVersion !== versions.sales) {
      // Sale aggregates feed Products/Staff only; unrelated domain bumps keep them.
      cached.saleAggregates = {};
      cached.saleVersion = versions.sales;
    }
    let bundle: ReportBundle;
    if (options.summaryOnly === true) {
      const summaryDomains = reportBundleDomains(null);
      const cachedSummary = cached.summary;
      if (
        cachedSummary !== undefined &&
        versionsMatch(cachedSummary.versions, versions, summaryDomains)
      ) {
        bundle = cachedSummary.bundle;
      } else {
        const detail = [...cached.details.values()].find((entry) =>
          versionsMatch(entry.versions, versions, summaryDomains),
        );
        if (detail !== undefined) {
          bundle = summaryOnlyBundle(detail.bundle);
          cached.summary = {
            versions,
            domains: summaryDomains,
            bundle,
          };
        } else {
          bundle = await reportBundle(db, range, {
            ...options,
            slowMovers: false,
            summaryOnly: true,
            saleAggregateCache: request.backgroundWarm
              ? undefined
              : cached.saleAggregates,
          });
          cached.summary = { versions, domains: summaryDomains, bundle };
        }
      }
    } else {
      const detailSections = reportDetailSections(options.detail);
      const detailKey = detailSections.join(',');
      const detailDomains = reportBundleDomains(detailSections);
      const existing = cached.details.get(detailKey);
      if (
        existing !== undefined &&
        versionsMatch(existing.versions, versions, detailDomains)
      ) {
        bundle = existing.bundle;
      } else {
        bundle = await reportBundle(db, range, {
          ...options,
          slowMovers: false,
          summaryOnly: false,
          detail: detailSections,
          saleAggregateCache: cached.saleAggregates,
        });
        cached.details.set(detailKey, {
          versions,
          domains: detailDomains,
          bundle,
        });
        const summaryDomains = reportBundleDomains(null);
        if (
          cached.summary === undefined ||
          !versionsMatch(cached.summary.versions, versions, summaryDomains)
        ) {
          cached.summary = {
            versions,
            domains: summaryDomains,
            bundle: summaryOnlyBundle(bundle),
          };
        }
      }
    }
    if (options.slowMovers === true) {
      const slowKey = slowKeyFor(request, today);
      let slow: SlowMover[] | undefined;
      if (slowCache?.key === slowKey) slow = slowCache.items;
      slow ??= await slowMoversReport(db, today);
      slowCache = { key: slowKey, items: slow };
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
          for (const id of supersededSlow)
            postResponse?.({ id, superseded: true });
          supersededSlow.clear();
        }
      } else if (pendingBundle === null) {
        for (const id of supersededBundle)
          postResponse?.({ id, superseded: true });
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
