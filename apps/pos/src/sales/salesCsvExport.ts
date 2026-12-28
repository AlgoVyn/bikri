import type { BikriDb } from '@bikri/db';
import { getDb } from '../data/db.ts';
import {
  loadSaleLineDiscounts,
  salesCsv,
  salesHistory,
} from '../data/salesHistory.ts';
import type {
  SalesExportProgress,
  SalesWorkerCancelRequest,
  SalesWorkerRequest,
  SalesWorkerResponse,
} from './salesWorker.ts';

export type SalesCsvRequest = Omit<
  SalesWorkerRequest,
  'kind' | 'page' | 'pageSize' | 'csv'
>;

export class SalesExportTimeoutError extends Error {
  constructor() {
    super('sales export timed out');
    this.name = 'SalesExportTimeoutError';
  }
}

export class SalesExportUnavailableError extends Error {
  constructor() {
    super('sales export worker unavailable');
    this.name = 'SalesExportUnavailableError';
  }
}

export type SalesCsvExportOptions = {
  /** Inactivity timeout: reset by each progress message. Defaults to 60 seconds. */
  timeoutMs?: number;
  onProgress?: (progress: SalesExportProgress) => void;
  /** Test seams; production uses the shared DB worker and the main-thread fallback. */
  createWorker?: () => Worker;
  /** Reuse the page's worker (kept alive; the CSV listener is detached on settle). */
  worker?: Worker;
  runFallback?: (
    request: SalesCsvRequest,
    db: BikriDb,
    onProgress: (progress: SalesExportProgress) => void,
    signal: AbortSignal,
  ) => Promise<string>;
  db?: BikriDb;
};

export type SalesCsvExportHandle = {
  promise: Promise<string>;
  cancel: () => void;
};

function defaultWorker(): Worker {
  if (typeof Worker === 'undefined') throw new SalesExportUnavailableError();
  try {
    return new Worker(new URL('../dbWorker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    // A browser without module workers falls back to the main thread below.
    throw new SalesExportUnavailableError();
  }
}

function abortError(): DOMException {
  return new DOMException('sales export cancelled', 'AbortError');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

async function fallbackExport(
  request: SalesCsvRequest,
  db: BikriDb,
  onProgress: (progress: SalesExportProgress) => void,
  signal: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  onProgress({ done: 0, total: 0 });
  const history = await salesHistory(db, request.filter, { signal });
  throwIfAborted(signal);
  const total = history.rows.length;
  onProgress({ done: 0, total });
  const bundleTable = (
    db as unknown as { bundle_items?: { count?: () => Promise<number> } }
  ).bundle_items;
  const hasBundles =
    bundleTable === undefined || typeof bundleTable.count !== 'function'
      ? true
      : (await bundleTable.count()) > 0;
  const discounts = hasBundles
    ? await loadSaleLineDiscounts(
        db,
        history.rows.map((row) => row.sale.id),
        undefined,
        {
          range: request.range,
          dense: total >= 2000,
          signal,
          onProgress: (done, count) => onProgress({ done, total: count }),
        },
      )
    : undefined;
  throwIfAborted(signal);
  return salesCsv(history.rows, request.timeZone ?? 'Asia/Karachi', discounts);
}

/**
 * Exports the filtered sales CSV in a dedicated module worker with progress and
 * cancellation. Only a browser without worker support falls back to the main thread:
 * a timeout or worker failure stops the worker and rejects instead of running the
 * entire export a second time on the UI thread.
 */
export function exportSalesCsv(
  request: SalesCsvRequest,
  options: SalesCsvExportOptions = {},
): SalesCsvExportHandle {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const onProgress = (progress: SalesExportProgress) =>
    options.onProgress?.(progress);
  const abort = new AbortController();
  let cancel = () => undefined;
  const promise = new Promise<string>((resolve, reject) => {
    let settled = false;
    let worker: Worker | null = null;
    let ownsWorker = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (worker !== null) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        if (ownsWorker) worker.terminate();
        worker = null;
      }
    };
    const rejectWith = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const resolveWith = (csv: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(csv);
    };
    cancel = () => {
      if (settled) return;
      abort.abort();
      if (worker !== null && !ownsWorker) {
        worker.postMessage({
          kind: 'sales-cancel',
          ids: [request.id],
        } satisfies SalesWorkerCancelRequest);
      }
      rejectWith(abortError());
    };
    const armTimeout = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(
        () => rejectWith(new SalesExportTimeoutError()),
        timeoutMs,
      );
    };
    const startFallback = () => {
      const db = options.db ?? getDb();
      const run = options.runFallback ?? fallbackExport;
      void run(
        request,
        db,
        (progress) => {
          if (!settled) onProgress(progress);
        },
        abort.signal,
      ).then(resolveWith, rejectWith);
    };
    let created: Worker;
    try {
      if (options.worker !== undefined) {
        created = options.worker;
        ownsWorker = false;
      } else {
        created = (options.createWorker ?? defaultWorker)();
        ownsWorker = true;
      }
    } catch (error) {
      if (error instanceof SalesExportUnavailableError) {
        startFallback();
        return;
      }
      rejectWith(error);
      return;
    }
    worker = created;
    armTimeout();
    worker.onmessage = (event: MessageEvent<SalesWorkerResponse>) => {
      const message = event.data;
      if (!message || message.id !== request.id) return;
      if (message.progress !== undefined) {
        armTimeout();
        onProgress(message.progress);
        return;
      }
      if (message.error !== undefined) {
        rejectWith(new Error(message.error));
        return;
      }
      if (message.csvBuffer !== undefined) {
        resolveWith(new TextDecoder().decode(message.csvBuffer));
        return;
      }
      if (message.csv !== undefined) {
        resolveWith(message.csv);
        return;
      }
      rejectWith(new Error('empty sales export'));
    };
    worker.onerror = (event) =>
      rejectWith(new Error(event.message || 'sales export worker failed'));
    worker.onmessageerror = () =>
      rejectWith(new Error('sales export worker message failed'));
    worker.postMessage({
      ...request,
      kind: 'sales',
      page: 0,
      pageSize: 1,
      csv: true,
    } satisfies SalesWorkerRequest);
  });
  return { promise, cancel };
}
