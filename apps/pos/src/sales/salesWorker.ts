/**
 * Sales history worker (24 Nov review H1/L1). The full date range is read and filtered
 * off the main thread; the page receives only one page of rows plus the summary. The
 * worker keeps the last range in memory so a tab/filter/page change does not re-read
 * IndexedDB. A `version` from the page invalidates it after a write or pull.
 */
import {
  filterSalesHistory,
  loadSaleLineDiscounts,
  loadSalesHistory,
  loadSalesLineText,
  pageOf,
  type SalesDay,
  type SalesFilter,
  type SalesHistoryData,
  type SalesSummary,
  salesCsv,
} from '../data/salesHistory.ts';
import { dbFor, dropDb } from '../workerDb.ts';

export type SalesWorkerRequest = {
  kind: 'sales';
  id: number;
  tenantId: string;
  range: { from: string; to: string };
  filter: SalesFilter;
  page: number;
  pageSize: number;
  version: number;
  /** Build the full filtered CSV instead of one page of rows. */
  csv?: boolean;
  timeZone?: string;
};

export type SalesWorkerResponse = {
  id: number;
  summary?: SalesSummary;
  days?: SalesDay[];
  pageCount?: number;
  rowCount?: number;
  csv?: string;
  error?: string;
};

type Cache = {
  tenantId: string;
  key: string;
  version: number;
  data: SalesHistoryData;
  lineText?: Map<string, string>;
  /** Last non-empty search that used the line-text index; empty queries keep it. */
  lineTextAt?: number;
};

const IDLE_CACHE_MS = 60_000;
/** Keep a repeat search fast, but cap the retained line-text index by size and idle time. */
const LINE_TEXT_IDLE_MS = 60_000;
const LINE_TEXT_MAX_ENTRIES = 25_000;
const LINE_TEXT_MAX_CHARS = 4_000_000;
let cache: Cache | null = null;
let cacheExpiry: ReturnType<typeof setTimeout> | null = null;
let lineTextExpiry: ReturnType<typeof setTimeout> | null = null;

function lineTextWithinBounds(text: ReadonlyMap<string, string>): boolean {
  if (text.size > LINE_TEXT_MAX_ENTRIES) return false;
  let chars = 0;
  for (const value of text.values()) {
    chars += value.length;
    if (chars > LINE_TEXT_MAX_CHARS) return false;
  }
  return true;
}

function clearLineTextExpiry(): void {
  if (lineTextExpiry !== null) clearTimeout(lineTextExpiry);
  lineTextExpiry = null;
}

function scheduleLineTextExpiry(): void {
  clearLineTextExpiry();
  lineTextExpiry = setTimeout(() => {
    if (cache !== null) {
      cache.lineText = undefined;
      cache.lineTextAt = undefined;
    }
    lineTextExpiry = null;
  }, LINE_TEXT_IDLE_MS);
}

function refreshIdleExpiry(): void {
  if (cacheExpiry !== null) clearTimeout(cacheExpiry);
  cacheExpiry = setTimeout(() => {
    cache = null;
    cacheExpiry = null;
    clearLineTextExpiry();
  }, IDLE_CACHE_MS);
}

async function compute(
  request: SalesWorkerRequest,
  yieldTo?: () => Promise<void>,
): Promise<SalesWorkerResponse> {
  const { id, tenantId, range, filter, page, pageSize, version } = request;
  let db: ReturnType<typeof dbFor> | null = null;
  try {
    db = dbFor(tenantId);
    const key = `${range.from}\u0000${range.to}`;
    if (
      cache?.tenantId !== tenantId ||
      cache.key !== key ||
      cache.version !== version
    ) {
      clearLineTextExpiry();
      cache = {
        tenantId,
        key,
        version,
        data: await loadSalesHistory(db, range),
      };
    }
    const query = (filter.query ?? '').trim();
    let lineText = query === '' ? undefined : cache.lineText;
    let retainLineText = true;
    if (query !== '') {
      const now = Date.now();
      if (
        lineText !== undefined &&
        cache.lineTextAt !== undefined &&
        now - cache.lineTextAt > LINE_TEXT_IDLE_MS
      ) {
        clearLineTextExpiry();
        cache.lineText = undefined;
        cache.lineTextAt = undefined;
        lineText = undefined;
      }
      if (lineText === undefined) {
        const loaded = await loadSalesLineText(db, range);
        lineText = loaded;
        retainLineText = lineTextWithinBounds(loaded);
        if (retainLineText) {
          cache.lineText = loaded;
          cache.lineTextAt = now;
          scheduleLineTextExpiry();
        }
      } else {
        // Extend the idle window only while searches use the index, not on page turns.
        cache.lineTextAt = Date.now();
        scheduleLineTextExpiry();
      }
    }
    refreshIdleExpiry();
    const history = filterSalesHistory(cache.data, filter, lineText);
    if (query !== '' && !retainLineText) cache.lineText = undefined;
    if (request.csv === true) {
      const lineDiscounts = await loadSaleLineDiscounts(
        db,
        history.rows.map((row) => row.sale.id),
        yieldTo,
      );
      await yieldTo?.();
      return {
        id,
        csv: salesCsv(
          history.rows,
          request.timeZone ?? 'Asia/Karachi',
          lineDiscounts,
        ),
      };
    }
    const pages = pageOf(history.days, pageSize);
    return {
      id,
      summary: history.summary,
      days: pages[page] ?? [],
      pageCount: Math.max(1, pages.length),
      rowCount: history.rows.length,
    };
  } catch (error) {
    // A failed read can leave the worker's connection/caches unusable; the next request
    // should open a fresh handle instead of reusing a poisoned one.
    if (db !== null) dropDb(db);
    cache = null;
    return {
      id,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

let running = false;
let pending: SalesWorkerRequest | null = null;
let postResponse: ((response: SalesWorkerResponse) => void) | null = null;
/**
 * A CSV is never superseded: it has no cheaper "latest result" to fall back to, and
 * replacing it made the page fall back to a main-thread full-history read. Keep every
 * requested export queued so its listener settles.
 */
const pendingCsv: SalesWorkerRequest[] = [];
/** Page requests replaced before they ran; they receive the next page result. */
const superseded = new Set<number>();

async function settlePendingPage(): Promise<void> {
  if (pending === null) return;
  const request = pending;
  pending = null;
  const response = await compute(request);
  postResponse?.(response);
  if (pending === null) {
    for (const id of superseded) postResponse?.({ ...response, id });
    superseded.clear();
  }
}

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (pending !== null || pendingCsv.length > 0) {
      // Keep the visible page responsive: the latest page request runs before an
      // export, but every export is kept.
      const request = pending ?? pendingCsv.shift() ?? null;
      if (request === null) break;
      if (request === pending) pending = null;
      const isCsv = request.csv === true;
      const response = await compute(
        request,
        isCsv ? settlePendingPage : undefined,
      );
      postResponse?.(response);
      // A page that posted while this request ran must settle even when its own
      // request was replaced. The next page result is the current one; never settle
      // those listeners with a CSV response (it has no summary/days).
      if (!isCsv && pending === null) {
        for (const id of superseded) postResponse?.({ ...response, id });
        superseded.clear();
      }
    }
  } finally {
    running = false;
  }
}

/** Adds one sales-history request to the serialized queue. */
export function enqueueSales(
  request: SalesWorkerRequest,
  post: (response: SalesWorkerResponse) => void,
): void {
  postResponse = post;
  // `compute` reads and writes the module-level cache across awaits. Serialize requests
  // so a slower range cannot overwrite a newer cache or attach its line text to it.
  if (request.csv === true) {
    pendingCsv.push(request);
    if (!running) void pump();
    return;
  }
  if (running) {
    if (pending !== null) superseded.add(pending.id);
    pending = request;
    return;
  }
  pending = request;
  void pump();
}
