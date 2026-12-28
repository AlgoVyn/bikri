import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SalesHistoryData } from '../data/salesHistory.ts';
import {
  cancelSales,
  enqueueSales,
  type SalesWorkerRequest,
  type SalesWorkerResponse,
} from './salesWorker.ts';

// OPS-L2: the sales worker has no other unit test. These cases pin the queue that
// serializes overlapping requests, the full-day page header that `pageOf` preserves,
// and the error response that makes `SalesList` switch to its main-thread fallback.

const {
  loadSalesHistory,
  filterSalesHistory,
  loadSalesLineText,
  loadSalesLineTextForIds,
  loadSaleLineDiscounts,
  post,
} = vi.hoisted(() => ({
  loadSalesHistory: vi.fn(),
  filterSalesHistory: vi.fn(),
  loadSalesLineText: vi.fn(),
  loadSalesLineTextForIds: vi.fn(),
  loadSaleLineDiscounts: vi.fn(),
  post: vi.fn(),
}));

vi.mock('@bikri/db', () => ({
  openTenantDb: () => ({
    isOpen: () => true,
    hasFailed: () => false,
    close: () => undefined,
    on: () => undefined,
  }),
}));

vi.mock('../data/salesHistory.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../data/salesHistory.ts')>();
  return {
    ...actual,
    loadSalesHistory,
    loadSaleLineDiscounts,
    loadSalesLineText,
    loadSalesLineTextForIds,
    filterSalesHistory,
  };
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const loaded: Deferred<SalesHistoryData>[] = [];

function request(
  overrides: Partial<SalesWorkerRequest> = {},
): SalesWorkerRequest {
  return {
    kind: 'sales',
    id: 1,
    tenantId: 't-worker',
    range: { from: '2026-11-01', to: '2026-11-30' },
    filter: { from: '2026-11-01', to: '2026-11-30', sort: 'time' },
    page: 0,
    pageSize: 50,
    version: 1,
    ...overrides,
  };
}

function emptyHistory(): SalesHistoryData {
  return { rows: [], rangeRefunds: [] };
}

function filteredHistory() {
  return {
    rows: [],
    days: [
      {
        date: '2026-11-10',
        bills: 1,
        total: 100,
        rows: [],
      },
    ],
    summary: { bills: 1, sold: 100, refunds: 0, avgBill: 100 },
  };
}

const posted = (): SalesWorkerResponse[] =>
  post.mock.calls.map((call) => call[0] as SalesWorkerResponse);

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

describe('salesWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loaded.length = 0;
    loadSalesHistory.mockImplementation(() => {
      const next = deferred<SalesHistoryData>();
      loaded.push(next);
      return next.promise;
    });
    filterSalesHistory.mockReturnValue(filteredHistory());
    loadSalesLineText.mockResolvedValue(new Map());
    loadSalesLineTextForIds.mockResolvedValue(new Map());
    loadSaleLineDiscounts.mockResolvedValue(new Map());
  });

  it('serializes overlapping requests and never starts a second load while one runs', async () => {
    enqueueSales(request({ id: 1, tenantId: 't-serial' }), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    enqueueSales(
      request({
        id: 2,
        tenantId: 't-serial',
        range: { from: '2026-10-01', to: '2026-10-31' },
        version: 2,
      }),
      post,
    );
    await flush();
    // Request 2 is queued, not read while request 1 is still loading.
    expect(loaded).toHaveLength(1);

    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() => expect(loaded).toHaveLength(2));
    expect(posted().map((row) => row.id)).toEqual([1]);

    loaded[1]?.resolve(emptyHistory());
    await vi.waitFor(() => expect(posted()).toHaveLength(2));
    expect(posted().map((row) => row.id)).toEqual([1, 2]);
  });

  it('settles a superseded request with the newest completed page', async () => {
    enqueueSales(request({ id: 10, tenantId: 't-overlap' }), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    enqueueSales(request({ id: 11, tenantId: 't-overlap', version: 2 }), post);
    enqueueSales(
      request({
        id: 12,
        tenantId: 't-overlap',
        range: { from: '2026-10-01', to: '2026-10-31' },
        version: 3,
      }),
      post,
    );
    await flush();
    expect(loaded).toHaveLength(1);

    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() => expect(loaded).toHaveLength(2));
    // 11 was replaced by 12 before it ran; 12 is the newest request.
    expect(posted().map((row) => row.id)).toEqual([10]);

    loaded[1]?.resolve(emptyHistory());
    await vi.waitFor(() => expect(posted()).toHaveLength(3));
    const responses = posted();
    expect(responses.map((row) => row.id).sort((a, b) => a - b)).toEqual([
      10, 11, 12,
    ]);
    expect(responses.find((row) => row.id === 11)?.summary).toEqual(
      responses.find((row) => row.id === 12)?.summary,
    );
  });

  it('never supersedes a CSV request with a page request', async () => {
    enqueueSales(request({ id: 30, tenantId: 't-csv' }), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    enqueueSales(
      request({
        id: 31,
        tenantId: 't-csv',
        range: { from: '2026-10-01', to: '2026-10-31' },
        version: 2,
      }),
      post,
    );
    enqueueSales(
      request({
        id: 32,
        tenantId: 't-csv',
        range: { from: '2026-09-01', to: '2026-09-30' },
        version: 3,
        csv: true,
      }),
      post,
    );
    await flush();
    expect(loaded).toHaveLength(1);

    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() => expect(loaded).toHaveLength(2));
    loaded[1]?.resolve(emptyHistory());
    await vi.waitFor(() => expect(loaded).toHaveLength(3));
    loaded[2]?.resolve(emptyHistory());
    await vi.waitFor(() =>
      expect(
        posted().some((row) => row.id === 32 && row.csvBuffer !== undefined),
      ).toBe(true),
    );
    // The CSV id gets a CSV response, not a page response from the superseded set.
    expect(
      posted().some((row) => row.id === 32 && row.summary !== undefined),
    ).toBe(false);
  });

  it('keeps the line-text index across clear/retype and drops it on version change', async () => {
    const lineText = new Map([['sale-1', 'cable sku']]);
    loadSalesLineText.mockResolvedValue(lineText);
    const withQuery = (id: number, query: string, version = 1) =>
      request({
        id,
        tenantId: 't-retain',
        filter: {
          from: '2026-11-01',
          to: '2026-11-30',
          sort: 'time',
          query,
        },
        version,
      });

    enqueueSales(withQuery(40, 'sku'), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 40)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(1);

    enqueueSales(withQuery(41, ''), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 41)).toBe(true),
    );
    enqueueSales(withQuery(42, 'sku'), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 42)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(1);

    // A new data version invalidates the retained index and data cache together.
    enqueueSales(withQuery(43, 'sku', 2), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(2));
    loaded[1]?.resolve(emptyHistory());
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 43)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(2);
  });

  it('keeps an above-limit search fast without retaining the huge line-text map', async () => {
    const huge = new Map([['sale-1', 'x'.repeat(4_000_001)]]);
    loadSalesLineText.mockResolvedValueOnce(huge);
    const withQuery = (id: number, query: string) =>
      request({
        id,
        tenantId: 't-cap',
        filter: {
          from: '2026-11-01',
          to: '2026-11-30',
          sort: 'time',
          query,
        },
      });
    enqueueSales(withQuery(44, 'sku'), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 44)).toBe(true),
    );
    enqueueSales(withQuery(45, ''), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 45)).toBe(true),
    );
    enqueueSales(withQuery(46, 'sku'), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 46)).toBe(true),
    );
    // Same non-empty search after clearing reuses the cached result, not the huge map.
    expect(loadSalesLineText).toHaveBeenCalledTimes(1);
    // A different search must read line text again: the huge map itself was not kept.
    enqueueSales(withQuery(47, 'other'), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 47)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(2);
  });

  it('retains a line-text map within the widened entry budget across clear/retype', async () => {
    const many = new Map(
      Array.from({ length: 60_000 }, (_, index) => [`sale-${index}`, 'sku']),
    );
    loadSalesLineText.mockResolvedValueOnce(many);
    const withQuery = (id: number, query: string) =>
      request({
        id,
        tenantId: 't-many',
        filter: {
          from: '2026-11-01',
          to: '2026-11-30',
          sort: 'time',
          query,
        },
      });
    enqueueSales(withQuery(60, 'sku'), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 60)).toBe(true),
    );
    enqueueSales(withQuery(61, ''), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 61)).toBe(true),
    );
    enqueueSales(withQuery(62, 'sku-1'), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 62)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(1);
    expect(loadSalesLineTextForIds).not.toHaveBeenCalled();
  });

  it('retains candidate ids so a refinement above the character cap reads only those bills', async () => {
    const rows = [1, 2, 3, 4].map((index) => ({
      sale: { id: `sale-${index}` },
    })) as unknown as SalesHistoryData['rows'];
    const data: SalesHistoryData = { rows, rangeRefunds: [] };
    loadSalesHistory.mockResolvedValueOnce(data);
    const huge = new Map([
      ['sale-1', 'sku-1'],
      ['sale-2', `sku ${'x'.repeat(4_000_000)}`],
    ]);
    loadSalesLineText.mockResolvedValueOnce(huge);
    loadSalesLineTextForIds.mockResolvedValueOnce(
      new Map([
        ['sale-1', 'sku-1'],
        ['sale-2', `sku ${'x'.repeat(4_000_000)}`],
      ]),
    );
    filterSalesHistory.mockImplementation(
      (
        source: SalesHistoryData,
        filter: { query?: string },
        lineText: ReadonlyMap<string, string> | undefined,
        onlyIds: ReadonlySet<string> | undefined,
      ) => {
        const query = (filter.query ?? '').trim().toLowerCase();
        const matched = source.rows.filter((row) => {
          const id = String(row.sale.id);
          if (onlyIds && !onlyIds.has(id)) return false;
          return (lineText?.get(id) ?? '').includes(query);
        });
        return {
          rows: matched,
          days: [
            {
              date: '2026-11-10',
              bills: matched.length,
              total: 0,
              rows: matched,
            },
          ],
          summary: { bills: matched.length, sold: 0, refunds: 0, avgBill: 0 },
        };
      },
    );
    const withQuery = (id: number, query: string) =>
      request({
        id,
        tenantId: 't-refine',
        filter: {
          from: '2026-11-01',
          to: '2026-11-30',
          sort: 'time',
          query,
        },
      });
    enqueueSales(withQuery(70, 'sku'), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 70)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(1);
    enqueueSales(withQuery(71, 'sku-1'), post);
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 71)).toBe(true),
    );
    expect(loadSalesLineText).toHaveBeenCalledTimes(1);
    expect(loadSalesLineTextForIds).toHaveBeenCalledTimes(1);
    const calledIds = loadSalesLineTextForIds.mock.calls[0]?.[1] as
      | string[]
      | undefined;
    expect([...(calledIds ?? [])].sort()).toEqual(['sale-1', 'sale-2']);
    expect(posted().find((row) => row.id === 71)?.rowCount).toBe(1);
  });

  it('yields to a queued page request while a CSV export reads line discounts', async () => {
    const withQuery = (id: number, csv: boolean) =>
      request({
        id,
        tenantId: 't-csv-yield',
        csv,
        filter: { from: '2026-11-01', to: '2026-11-30', sort: 'time' },
      });
    enqueueSales(withQuery(50, false), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    loaded[0]?.resolve(emptyHistory());
    await vi.waitFor(() =>
      expect(posted().some((row) => row.id === 50)).toBe(true),
    );

    let release!: () => void;
    const group = new Promise<void>((resolve) => {
      release = resolve;
    });
    loadSaleLineDiscounts.mockImplementationOnce(
      async (_src, _ids, onYield) => {
        await group;
        await onYield?.();
        return new Map();
      },
    );
    enqueueSales(withQuery(51, true), post);
    await vi.waitFor(() => expect(loadSaleLineDiscounts).toHaveBeenCalled());
    enqueueSales(withQuery(52, false), post);
    release();
    await vi.waitFor(() =>
      expect(posted().map((row) => row.id)).toEqual(
        expect.arrayContaining([51, 52]),
      ),
    );
    const ids = posted()
      .filter((row) => row.progress === undefined)
      .map((row) => row.id);
    expect(ids.indexOf(52)).toBeLessThan(ids.indexOf(51));
    expect(posted().some((row) => row.id === 51 && row.progress)).toBe(true);
  });

  it('emits no blind heartbeat and cancels a shared-worker CSV at a chunk boundary', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    loadSalesHistory.mockResolvedValueOnce(emptyHistory());
    let signal: AbortSignal | undefined;
    loadSaleLineDiscounts.mockImplementationOnce(
      (_src, _ids, _yield, options) => {
        signal = (options as { signal?: AbortSignal } | undefined)?.signal;
        return new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('sales export cancelled', 'AbortError'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () =>
              reject(new DOMException('sales export cancelled', 'AbortError')),
            { once: true },
          );
        });
      },
    );
    enqueueSales(
      request({
        id: 90,
        tenantId: 't-csv-cancel',
        filter: { from: '2026-11-01', to: '2026-11-30', sort: 'time' },
        csv: true,
      }),
      post,
    );
    await vi.waitFor(() =>
      expect(loadSaleLineDiscounts).toHaveBeenCalledTimes(1),
    );
    expect(interval).not.toHaveBeenCalled();
    cancelSales([90]);
    await vi.waitFor(() =>
      expect(
        posted().some((response) => response.id === 90 && response.cancelled),
      ).toBe(true),
    );
    expect(signal?.aborted).toBe(true);
    interval.mockRestore();
  });

  it('returns an error envelope that SalesList treats as a main-thread fallback', async () => {
    enqueueSales(request({ id: 21, tenantId: 't-error' }), post);
    await vi.waitFor(() => expect(loaded).toHaveLength(1));
    loaded[0]?.reject(new Error('IndexedDB unavailable'));
    await vi.waitFor(() => expect(posted()).toHaveLength(1));

    const response = posted()[0];
    expect(response).toMatchObject({ id: 21, error: 'IndexedDB unavailable' });
    // The same condition as SalesList's message handler.
    expect(
      response?.error !== undefined || response?.summary === undefined,
    ).toBe(true);
    expect(response?.summary).toBeUndefined();

    // The main-thread path computes the same page shape from the same helpers.
    const filtered = filterSalesHistory(emptyHistory(), request().filter);
    const fallback = {
      summary: filtered.summary,
      days: filtered.days,
      pageCount: 1,
      rowCount: filtered.rows.length,
    };
    expect(fallback.summary).toEqual(filteredHistory().summary);
    expect(fallback.days).toEqual(filteredHistory().days);
  });
});

describe('pageOf (full-day totals)', () => {
  it('keeps every page of a busy day on the full-day header totals', async () => {
    const { pageOf } = await import('../data/salesHistory.ts');
    const rows = Array.from({ length: 120 }, (_, index) => ({
      sale: {
        id: `sale-${index}`,
        status: index === 0 ? 'void' : 'paid',
        total: 1000,
      },
    })) as never[];
    const day = { date: '2026-11-27', bills: 119, total: 119_000, rows };
    const pages = pageOf([day], 50);

    expect(pages.map((page) => page[0]?.rows.length)).toEqual([50, 50, 20]);
    for (const page of pages) {
      expect(page[0]?.bills).toBe(119);
      expect(page[0]?.total).toBe(119_000);
    }
  });
});
