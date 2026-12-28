/**
 * Sales history worker (24 Nov review H1/L1, 24 Dec performance review). The full date
 * range is read and filtered off the main thread; the page receives only one page of rows
 * plus the summary. The worker keeps the last range in memory so a tab/filter/page change
 * does not re-read IndexedDB. A `version` from the page invalidates it after a write or pull.
 *
 * Searches retain the line-text index while it fits a bounded budget. Above that budget
 * the last non-empty query result and candidate ids stay cached so repeated and refined
 * searches avoid another full line scan; clearing/retyping within the idle window stays fast.
 */
import {
  defaultSaleSortDirection,
  filterSalesHistory,
  loadSaleLineDiscounts,
  loadSalesHistory,
  loadSalesLineText,
  loadSalesLineTextForIds,
  pageOf,
  type SalesDay,
  type SalesFilter,
  type SalesHistory,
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

export type SalesExportProgress = { done: number; total: number };

/** Cooperative cancellation for a CSV export sharing the page's worker. */
export type SalesWorkerCancelRequest = {
  kind: 'sales-cancel';
  ids: readonly number[];
};

export type SalesWorkerResponse = {
  id: number;
  summary?: SalesSummary;
  days?: SalesDay[];
  pageCount?: number;
  rowCount?: number;
  csv?: string;
  /** Worker transfers the encoded CSV buffer to avoid structured-cloning a large string. */
  csvBuffer?: ArrayBuffer;
  progress?: SalesExportProgress;
  /** The export was cancelled at a chunk boundary. */
  cancelled?: boolean;
  error?: string;
};

type Cache = {
  tenantId: string;
  key: string;
  version: number;
  data: SalesHistoryData;
  lineText?: Map<string, string>;
  /** Present when `lineText` only covers these ids (over the full-index budget). */
  lineTextCandidates?: Set<string>;
  /** Last non-empty search activity; expiry is idle time across all search caches. */
  lineTextAt?: number;
  lastQuery?: string;
  lastBaseKey?: string;
  /** Bills matching `lastQuery` under `lastBaseKey`; a prefix refinement is a subset. */
  candidateIds?: Set<string>;
  /** Exact filtered result for clearing and retyping / re-rendering the same search. */
  lastResult?: { key: string; history: SalesHistory };
};

const IDLE_CACHE_MS = 60_000;
const LINE_TEXT_IDLE_MS = 60_000;
const LINE_TEXT_MAX_ENTRIES = 100_000;
const LINE_TEXT_MAX_CHARS = 4_000_000;
let cache: Cache | null = null;
let cacheExpiry: ReturnType<typeof setTimeout> | null = null;
let lineTextExpiry: ReturnType<typeof setTimeout> | null = null;

function lineTextWithinBounds(text: ReadonlyMap<string, string>): boolean {
  if (text.size > LINE_TEXT_MAX_ENTRIES) return false;
  // Interned line strings are shared across bills; count each unique string once.
  const seen = new Set<string>();
  let chars = 0;
  for (const value of text.values()) {
    if (seen.has(value)) continue;
    seen.add(value);
    chars += value.length;
    if (chars > LINE_TEXT_MAX_CHARS) return false;
  }
  return true;
}

function clearSearchCache(target: Cache): void {
  target.lineText = undefined;
  target.lineTextCandidates = undefined;
  target.lineTextAt = undefined;
  target.lastQuery = undefined;
  target.lastBaseKey = undefined;
  target.candidateIds = undefined;
  target.lastResult = undefined;
}

function clearLineTextExpiry(): void {
  if (lineTextExpiry !== null) clearTimeout(lineTextExpiry);
  lineTextExpiry = null;
}

function touchSearchCache(target: Cache): void {
  target.lineTextAt = Date.now();
  clearLineTextExpiry();
  lineTextExpiry = setTimeout(() => {
    if (cache !== null) {
      clearSearchCache(cache);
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

function normalizedQuery(filter: SalesFilter): string {
  return (filter.query ?? '').trim().toLowerCase();
}

function queryDigits(query: string): string {
  return query.replace(/\D/gu, '').replace(/^0+/u, '');
}

/**
 * True when `next` can only match bills that matched `previous` (plus the same
 * non-query filters). The digit clause matters: phone digit matching switches on at
 * three digits, so a refinement that newly enters digit matching is not a subset.
 */
function isRefinement(previous: string, next: string): boolean {
  if (previous === '' || !next.startsWith(previous)) return false;
  const nextDigits = queryDigits(next);
  if (nextDigits.length < 3) return true;
  const previousDigits = queryDigits(previous);
  return previousDigits.length >= 3 && nextDigits.startsWith(previousDigits);
}

function baseFilterKey(filter: SalesFilter): string {
  return JSON.stringify({
    method: filter.method ?? null,
    status: filter.status ?? null,
    staffId: filter.staffId ?? null,
    deviceId: filter.deviceId ?? null,
    branchId: filter.branchId ?? null,
  });
}

function filterKey(
  filter: SalesFilter,
  query: string,
  baseKey: string,
): string {
  const sort = filter.sort ?? 'time';
  return JSON.stringify({
    base: baseKey,
    query,
    sort,
    direction: filter.direction ?? defaultSaleSortDirection(sort),
  });
}

function subsetText(
  source: ReadonlyMap<string, string>,
  ids: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const text = source.get(id);
    if (text !== undefined) out.set(id, text);
  }
  return out;
}

function abortError(): DOMException {
  return new DOMException('sales export cancelled', 'AbortError');
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

async function compute(
  request: SalesWorkerRequest,
  yieldTo?: () => Promise<void>,
  onProgress?: (progress: SalesExportProgress) => void,
  signal?: AbortSignal,
): Promise<SalesWorkerResponse> {
  const { id, tenantId, range, filter, page, pageSize, version } = request;
  let db: ReturnType<typeof dbFor> | null = null;
  const reportProgress = onProgress
    ? (done: number, total: number) => onProgress({ done, total })
    : undefined;
  try {
    throwIfCancelled(signal);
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
        data: await loadSalesHistory(db, range, {
          signal,
          onProgress: reportProgress,
        }),
      };
    }
    throwIfCancelled(signal);
    const query = normalizedQuery(filter);
    if (
      query !== '' &&
      cache.lineTextAt !== undefined &&
      Date.now() - cache.lineTextAt > LINE_TEXT_IDLE_MS
    ) {
      clearSearchCache(cache);
    }
    const baseKey = baseFilterKey(filter);
    const requestKey = filterKey(filter, query, baseKey);
    let history: SalesHistory;
    if (query === '') {
      refreshIdleExpiry();
      history = filterSalesHistory(cache.data, filter);
    } else if (cache.lastResult?.key === requestKey) {
      history = cache.lastResult.history;
      touchSearchCache(cache);
      refreshIdleExpiry();
    } else {
      const hadFullText =
        cache.lineText !== undefined && cache.lineTextCandidates === undefined;
      const refinement =
        cache.lastBaseKey === baseKey &&
        cache.lastQuery !== undefined &&
        cache.candidateIds !== undefined &&
        isRefinement(cache.lastQuery, query);
      let lineText: Map<string, string> | undefined;
      let onlyIds: ReadonlySet<string> | undefined;
      let loadedText: Map<string, string> | undefined;
      let loadedCandidatesOnly = false;
      if (refinement) {
        const candidateIds = cache.candidateIds as Set<string>;
        onlyIds = candidateIds;
        if (cache.lineText !== undefined) {
          lineText = cache.lineText;
        } else if (
          candidateIds.size > 0 &&
          candidateIds.size * 2 <= cache.data.rows.length
        ) {
          loadedText = await loadSalesLineTextForIds(db, [...candidateIds]);
          loadedCandidatesOnly = true;
          lineText = loadedText;
        } else if (candidateIds.size > 0) {
          loadedText = await loadSalesLineText(db, range, {
            signal,
            onProgress: reportProgress,
          });
          lineText = loadedText;
        }
        history = filterSalesHistory(cache.data, filter, lineText, onlyIds);
      } else {
        if (hadFullText) {
          lineText = cache.lineText;
        } else {
          loadedText = await loadSalesLineText(db, range, {
            signal,
            onProgress: reportProgress,
          });
          lineText = loadedText;
        }
        history = filterSalesHistory(cache.data, filter, lineText);
      }
      throwIfCancelled(signal);
      const matchedIds = new Set(
        history.rows.map((row) => String(row.sale.id)),
      );
      cache.lastQuery = query;
      cache.lastBaseKey = baseKey;
      cache.candidateIds = matchedIds;
      cache.lastResult = { key: requestKey, history };
      if (loadedText !== undefined) {
        if (loadedCandidatesOnly) {
          const text = subsetText(loadedText, matchedIds);
          if (lineTextWithinBounds(text)) {
            cache.lineText = text;
            cache.lineTextCandidates = new Set(matchedIds);
          } else {
            cache.lineText = undefined;
            cache.lineTextCandidates = undefined;
          }
        } else if (lineTextWithinBounds(loadedText)) {
          cache.lineText = loadedText;
          cache.lineTextCandidates = undefined;
        } else {
          const text = subsetText(loadedText, matchedIds);
          if (lineTextWithinBounds(text)) {
            cache.lineText = text;
            cache.lineTextCandidates = new Set(matchedIds);
          } else {
            cache.lineText = undefined;
            cache.lineTextCandidates = undefined;
          }
        }
      } else if (cache.lineTextCandidates !== undefined) {
        // Used the retained candidate-only map; the new match set is a subset.
        const text = subsetText(cache.lineText ?? new Map(), matchedIds);
        cache.lineText = text;
        cache.lineTextCandidates = new Set(matchedIds);
      }
      touchSearchCache(cache);
      refreshIdleExpiry();
    }
    if (request.csv === true) {
      const total = history.rows.length;
      onProgress?.({ done: 0, total });
      const dense = total >= 2000 && total * 2 >= cache.data.rows.length;
      const bundleTable = (
        db as unknown as { bundle_items?: { count?: () => Promise<number> } }
      ).bundle_items;
      const hasBundles =
        bundleTable === undefined || typeof bundleTable.count !== 'function'
          ? true
          : (await bundleTable.count()) > 0;
      const lineDiscounts = hasBundles
        ? await loadSaleLineDiscounts(
            db,
            history.rows.map((row) => row.sale.id),
            yieldTo,
            {
              range,
              dense,
              signal,
              onProgress: (done, count) => onProgress?.({ done, total: count }),
            },
          )
        : undefined;
      throwIfCancelled(signal);
      if (!hasBundles) onProgress?.({ done: total, total });
      await yieldTo?.();
      throwIfCancelled(signal);
      const csv = salesCsv(
        history.rows,
        request.timeZone ?? 'Asia/Karachi',
        lineDiscounts,
      );
      throwIfCancelled(signal);
      const encoded = new TextEncoder().encode(csv);
      const csvBuffer =
        encoded.byteOffset === 0 &&
        encoded.byteLength === encoded.buffer.byteLength
          ? (encoded.buffer as ArrayBuffer)
          : (encoded.buffer.slice(
              encoded.byteOffset,
              encoded.byteOffset + encoded.byteLength,
            ) as ArrayBuffer);
      return { id, csvBuffer };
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
    if (signal?.aborted) return { id, cancelled: true };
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
let postResponse:
  | ((response: SalesWorkerResponse, transfer?: Transferable[]) => void)
  | null = null;
/**
 * A CSV is never superseded: it has no cheaper "latest result" to fall back to, and
 * replacing it made the page fall back to a main-thread full-history read. Keep every
 * requested export queued so its listener settles.
 */
const pendingCsv: SalesWorkerRequest[] = [];
/** Page requests replaced before they ran; they receive the next page result. */
const superseded = new Set<number>();
let runningCsv: { id: number; controller: AbortController } | null = null;

/** Aborts an active shared-worker CSV and drops queued exports of the same ids. */
export function cancelSales(ids: readonly number[]): void {
  const set = new Set(ids);
  if (runningCsv !== null && set.has(runningCsv.id))
    runningCsv.controller.abort();
  for (let at = pendingCsv.length - 1; at >= 0; at -= 1) {
    const queued = pendingCsv[at];
    if (queued !== undefined && set.has(queued.id)) pendingCsv.splice(at, 1);
  }
}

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
      const controller = isCsv ? new AbortController() : null;
      if (isCsv && controller !== null) {
        runningCsv = { id: request.id, controller };
        postResponse?.({ id: request.id, progress: { done: 0, total: 0 } });
      }
      let response: SalesWorkerResponse;
      try {
        response = await compute(
          request,
          isCsv ? settlePendingPage : undefined,
          isCsv
            ? (progress) => postResponse?.({ id: request.id, progress })
            : undefined,
          controller?.signal,
        );
      } finally {
        if (isCsv && runningCsv?.controller === controller) runningCsv = null;
      }
      postResponse?.(
        response,
        response.csvBuffer === undefined ? undefined : [response.csvBuffer],
      );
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
  post: (response: SalesWorkerResponse, transfer?: Transferable[]) => void,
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
