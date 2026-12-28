import type { BikriDb } from '@bikri/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportSalesCsv,
  type SalesCsvRequest,
  SalesExportTimeoutError,
  SalesExportUnavailableError,
} from './salesCsvExport.ts';

const historyMocks = vi.hoisted(() => ({
  salesHistory: vi.fn(),
  loadSaleLineDiscounts: vi.fn(),
  salesCsv: vi.fn(),
}));

vi.mock('../data/salesHistory.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../data/salesHistory.ts')>();
  return { ...actual, ...historyMocks };
});

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  emit(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
  fail(message: string) {
    this.onerror?.({ message } as ErrorEvent);
  }
}

const request: SalesCsvRequest = {
  id: 7,
  tenantId: 't1',
  range: { from: '2026-11-01', to: '2026-11-30' },
  filter: { from: '2026-11-01', to: '2026-11-30', sort: 'time' },
  version: 1,
  timeZone: 'Asia/Karachi',
};

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('sales CSV export worker client', () => {
  it('streams progress, resolves the CSV and terminates its dedicated worker', async () => {
    const worker = new FakeWorker();
    const onProgress = vi.fn();
    const fallback = vi.fn(async () => 'fallback');
    const handle = exportSalesCsv(request, {
      onProgress,
      createWorker: () => worker as unknown as Worker,
      runFallback: fallback,
    });
    expect(worker.posted[0]).toMatchObject({
      kind: 'sales',
      id: 7,
      csv: true,
      tenantId: 't1',
    });

    worker.emit({ id: 7, progress: { done: 100, total: 200 } });
    expect(onProgress).toHaveBeenCalledWith({ done: 100, total: 200 });
    worker.emit({ id: 7, csv: 'invoice_no,total' });
    await expect(handle.promise).resolves.toBe('invoice_no,total');
    expect(worker.terminated).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('times out a stalled worker without launching the main-thread export', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const fallback = vi.fn(async () => 'main-thread');
    const handle = exportSalesCsv(request, {
      timeoutMs: 1_000,
      createWorker: () => worker as unknown as Worker,
      runFallback: fallback,
    });
    const rejected = expect(handle.promise).rejects.toBeInstanceOf(
      SalesExportTimeoutError,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    expect(worker.terminated).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('resets the inactivity timeout on progress', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const handle = exportSalesCsv(request, {
      timeoutMs: 100,
      createWorker: () => worker as unknown as Worker,
    });
    await vi.advanceTimersByTimeAsync(80);
    worker.emit({ id: 7, progress: { done: 10, total: 20 } });
    await vi.advanceTimersByTimeAsync(80);
    worker.emit({ id: 7, csv: 'done' });
    await expect(handle.promise).resolves.toBe('done');
    expect(worker.terminated).toBe(true);
  });

  it('cancels by terminating the dedicated worker and rejecting with AbortError', async () => {
    const worker = new FakeWorker();
    const handle = exportSalesCsv(request, {
      createWorker: () => worker as unknown as Worker,
    });
    const rejected = expect(handle.promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    handle.cancel();
    await rejected;
    expect(worker.terminated).toBe(true);
  });

  it('falls back to the main thread only when workers are unavailable', async () => {
    const fallback = vi.fn(async () => 'fallback-csv');
    const handle = exportSalesCsv(request, {
      createWorker: () => {
        throw new SalesExportUnavailableError();
      },
      runFallback: fallback,
    });
    await expect(handle.promise).resolves.toBe('fallback-csv');
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('rejects worker errors instead of rerunning the export on the UI thread', async () => {
    const worker = new FakeWorker();
    const fallback = vi.fn(async () => 'fallback-csv');
    const handle = exportSalesCsv(request, {
      createWorker: () => worker as unknown as Worker,
      runFallback: fallback,
    });
    const rejected = expect(handle.promise).rejects.toThrow('boom');
    worker.fail('boom');
    await rejected;
    expect(worker.terminated).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('aborts the fallback during history load and lets an immediate retry finish', async () => {
    const db = {} as BikriDb;
    let resolveFirst!: (value: { rows: { sale: { id: string } }[] }) => void;
    const firstHistory = new Promise<{ rows: { sale: { id: string } }[] }>(
      (resolve) => {
        resolveFirst = resolve;
      },
    );
    historyMocks.salesHistory.mockReturnValueOnce(firstHistory as never);
    const onProgress = vi.fn();
    const first = exportSalesCsv(request, {
      createWorker: () => {
        throw new SalesExportUnavailableError();
      },
      db,
      onProgress,
    });
    await vi.waitFor(() =>
      expect(historyMocks.salesHistory).toHaveBeenCalledTimes(1),
    );
    const rejected = expect(first.promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    first.cancel();
    await rejected;

    historyMocks.salesHistory.mockResolvedValueOnce({
      rows: [{ sale: { id: 'sale-retry' } }],
    } as never);
    historyMocks.loadSaleLineDiscounts.mockResolvedValueOnce(
      new Map([['sale-retry', 0]]) as never,
    );
    historyMocks.salesCsv.mockReturnValueOnce('retry-csv');
    const second = exportSalesCsv(request, {
      createWorker: () => {
        throw new SalesExportUnavailableError();
      },
      db,
    });
    await expect(second.promise).resolves.toBe('retry-csv');

    resolveFirst({ rows: [{ sale: { id: 'sale-old' } }] });
    await Promise.resolve();
    await Promise.resolve();
    expect(historyMocks.salesHistory).toHaveBeenCalledTimes(2);
    expect(historyMocks.loadSaleLineDiscounts).toHaveBeenCalledTimes(1);
    expect(historyMocks.loadSaleLineDiscounts.mock.calls[0]?.[1]).toEqual([
      'sale-retry',
    ]);
    expect(historyMocks.salesCsv).toHaveBeenCalledTimes(1);
    // The cancelled request may have emitted its initial 0/0 heartbeat before abort.
    expect(onProgress.mock.calls.every(([p]) => p.done === 0)).toBe(true);
  });

  it('stops the fallback after discounts are cancelled instead of formatting', async () => {
    const db = {} as BikriDb;
    let resolveDiscounts!: (value: Map<string, number>) => void;
    const discounts = new Promise<Map<string, number>>((resolve) => {
      resolveDiscounts = resolve;
    });
    historyMocks.salesHistory.mockResolvedValueOnce({
      rows: [{ sale: { id: 'sale-cancel' } }],
    } as never);
    historyMocks.loadSaleLineDiscounts.mockReturnValueOnce(discounts as never);
    const handle = exportSalesCsv(request, {
      createWorker: () => {
        throw new SalesExportUnavailableError();
      },
      db,
    });
    await vi.waitFor(() =>
      expect(historyMocks.loadSaleLineDiscounts).toHaveBeenCalledTimes(1),
    );
    const options = historyMocks.loadSaleLineDiscounts.mock.calls[0]?.[3] as {
      signal: AbortSignal;
    };
    expect(options.signal.aborted).toBe(false);
    const rejected = expect(handle.promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    handle.cancel();
    await rejected;
    expect(options.signal.aborted).toBe(true);
    resolveDiscounts(new Map([['sale-cancel', 0]]));
    await Promise.resolve();
    await Promise.resolve();
    expect(historyMocks.salesCsv).not.toHaveBeenCalled();
  });
});
