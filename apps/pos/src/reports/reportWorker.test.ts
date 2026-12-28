import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportBundle } from '../data/reportBundle.ts';
import {
  enqueueReport,
  type ReportWorkerRequest,
  type ReportWorkerResponse,
} from './reportWorker.ts';

const { reportBundle, slowMoversReport } = vi.hoisted(() => ({
  reportBundle: vi.fn(),
  slowMoversReport: vi.fn(),
}));

vi.mock('../workerDb.ts', () => ({
  dbFor: () => ({}),
  dropDb: vi.fn(),
}));

vi.mock('../data/reportBundle.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../data/reportBundle.ts')>();
  return { ...actual, reportBundle, slowMoversReport };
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

const bundle = (marker: string): ReportBundle =>
  ({ marker }) as unknown as ReportBundle;

function versions(value = 1): ReportWorkerRequest['versions'] {
  return {
    sales: value,
    stock: value,
    udhaar: value,
    dayClose: value,
    expense: value,
    meta: value,
  };
}

function request(
  id: number,
  options: Record<string, unknown> = {},
): ReportWorkerRequest {
  return {
    kind: 'report',
    id,
    tenantId: `t-${id}`,
    range: { from: '2026-11-01', to: '2026-11-30' },
    options: {
      now: Date.now(),
      today: '2026-11-30',
      timeZone: 'Asia/Karachi',
      ...options,
    },
    versions: versions(),
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

describe('reportWorker queue', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    slowMoversReport.mockResolvedValue([]);
  });

  it('keeps bundle and slow-mover requests in separate slots', async () => {
    const first = deferred<ReportBundle>();
    reportBundle.mockReturnValueOnce(first.promise);
    const post = vi.fn<(response: ReportWorkerResponse) => void>();

    enqueueReport(request(1), post);
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(1));
    enqueueReport(request(2, { slowMoversOnly: true }), post);
    await flush();
    expect(slowMoversReport).not.toHaveBeenCalled();

    first.resolve(bundle('one'));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls.map(([response]) => response)).toEqual([
      expect.objectContaining({ id: 1, bundle: bundle('one') }),
      expect.objectContaining({ id: 2, slowMovers: [] }),
    ]);
  });

  it('keeps the error on a superseded slow-mover response', async () => {
    const first = deferred<[]>();
    slowMoversReport
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('slow report failed'));
    const post = vi.fn<(response: ReportWorkerResponse) => void>();

    enqueueReport(request(20, { slowMoversOnly: true }), post);
    await vi.waitFor(() => expect(slowMoversReport).toHaveBeenCalledTimes(1));
    enqueueReport(request(21, { slowMoversOnly: true }), post);
    enqueueReport(request(22, { slowMoversOnly: true }), post);
    first.resolve([]);
    await vi.waitFor(() =>
      expect(post.mock.calls.map(([response]) => response.id)).toEqual(
        expect.arrayContaining([20, 21, 22]),
      ),
    );
    const responses = post.mock.calls.map(([response]) => response);
    expect(responses.find((response) => response.id === 21)).toEqual({
      id: 21,
      superseded: true,
    });
    expect(responses.find((response) => response.id === 22)).toMatchObject({
      error: 'slow report failed',
    });
  });

  it('reuses the summary derived from a full bundle when switching back', async () => {
    const summaryBundle = {
      marker: 'summary',
      range: { from: '2026-11-01', to: '2026-11-30' },
      summary: { bills: 1 },
      taxEnabled: false,
    } as unknown as ReportBundle;
    const fullBundle = {
      marker: 'full',
      range: { from: '2026-11-01', to: '2026-11-30' },
      summary: { bills: 1 },
      products: { rows: [], slowMovers: [] },
      taxEnabled: false,
    } as unknown as ReportBundle;
    reportBundle
      .mockImplementationOnce(async () => summaryBundle)
      .mockImplementationOnce(async () => fullBundle);
    const post = vi.fn<(response: ReportWorkerResponse) => void>();
    const base = {
      ...request(30, { summaryOnly: true }),
      tenantId: 't-cache-full-summary',
    };
    enqueueReport(base, post);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(reportBundle).toHaveBeenCalledWith(
      expect.anything(),
      base.range,
      expect.objectContaining({ summaryOnly: true }),
    );

    enqueueReport(
      {
        ...base,
        id: 31,
        options: { ...base.options, summaryOnly: false },
      },
      post,
    );
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1]?.[0].bundle).toEqual(fullBundle);
    expect(reportBundle).toHaveBeenCalledWith(
      expect.anything(),
      base.range,
      expect.objectContaining({ summaryOnly: false }),
    );

    enqueueReport({ ...base, id: 32 }, post);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(reportBundle).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[2]?.[0].bundle).toMatchObject({
      marker: 'summary',
      summary: { bills: 1 },
    });
  });

  it('computes detail per tab and reuses summary and previously loaded tabs', async () => {
    reportBundle.mockImplementation(async (_db, range, options) => ({
      marker: options.detail?.join(',') ?? 'summary',
      range,
      summary: { bills: 2 },
      taxEnabled: false,
      products: { rows: [], slowMovers: [] },
    }));
    const post = vi.fn<(response: ReportWorkerResponse) => void>();
    const base = {
      ...request(40, { detail: ['staff'] as const }),
      tenantId: 't-sections',
    };
    enqueueReport(base, post);
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(1));
    expect(reportBundle).toHaveBeenCalledWith(
      expect.anything(),
      base.range,
      expect.objectContaining({ detail: ['staff'], summaryOnly: false }),
    );

    enqueueReport(
      {
        ...base,
        id: 41,
        options: { ...base.options, detail: ['expenses'] },
      },
      post,
    );
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(2));
    expect(reportBundle).toHaveBeenLastCalledWith(
      expect.anything(),
      base.range,
      expect.objectContaining({ detail: ['expenses'] }),
    );

    enqueueReport({ ...base, id: 42 }, post);
    await vi.waitFor(() =>
      expect(post.mock.calls.map(([response]) => response.id)).toContain(42),
    );
    enqueueReport(
      { ...base, id: 43, options: { ...base.options, summaryOnly: true } },
      post,
    );
    await vi.waitFor(() =>
      expect(post.mock.calls.map(([response]) => response.id)).toContain(43),
    );
    expect(reportBundle).toHaveBeenCalledTimes(2);
    const responses = post.mock.calls.map(([response]) => response);
    expect(
      responses.find((response) => response.id === 42)?.bundle,
    ).toMatchObject({ marker: 'staff' });
    expect(
      responses.find((response) => response.id === 43)?.bundle,
    ).toMatchObject({ summary: { bills: 2 } });
  });

  it('shares the sale aggregate cache between Products and Staff tab requests', async () => {
    const caches: unknown[] = [];
    reportBundle.mockImplementation(async (_db, range, options) => {
      caches.push(options.saleAggregateCache);
      if (
        options.detail?.includes('products') ||
        options.detail?.includes('staff')
      )
        options.saleAggregateCache.value ??= { marker: 'aggregates' };
      return {
        marker: options.detail?.join(',') ?? 'summary',
        range,
        summary: { bills: 2 },
        taxEnabled: false,
        products: { rows: [], slowMovers: [] },
        staff: [],
      };
    });
    const post = vi.fn<(response: ReportWorkerResponse) => void>();
    const base = {
      ...request(45, { detail: ['products'] as const }),
      tenantId: 't-aggregate-cache',
    };
    enqueueReport(base, post);
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(1));
    enqueueReport(
      {
        ...base,
        id: 46,
        options: { ...base.options, detail: ['staff'] },
      },
      post,
    );
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(2));
    expect(caches).toHaveLength(2);
    expect(caches[0]).toBe(caches[1]);
    expect(caches[1]).toEqual({ value: { marker: 'aggregates' } });
  });

  it('settles a superseded bundle with the next bundle, never a slow response', async () => {
    const first = deferred<ReportBundle>();
    const third = deferred<ReportBundle>();
    reportBundle
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(third.promise);
    const post = vi.fn<(response: ReportWorkerResponse) => void>();

    enqueueReport(request(10), post);
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(1));
    enqueueReport(request(11), post);
    enqueueReport(request(12), post);
    enqueueReport(request(13, { slowMoversOnly: true }), post);

    first.resolve(bundle('one'));
    await vi.waitFor(() => expect(reportBundle).toHaveBeenCalledTimes(2));
    third.resolve(bundle('three'));
    await vi.waitFor(() =>
      expect(post.mock.calls.map(([response]) => response.id)).toEqual(
        expect.arrayContaining([10, 11, 12, 13]),
      ),
    );
    const responses = post.mock.calls.map(([response]) => response);
    expect(responses.find((response) => response.id === 11)).toEqual({
      id: 11,
      superseded: true,
    });
    expect(responses.find((response) => response.id === 12)?.bundle).toEqual(
      bundle('three'),
    );
    expect(
      responses.find((response) => response.id === 13)?.slowMovers,
    ).toEqual([]);
  });
});
