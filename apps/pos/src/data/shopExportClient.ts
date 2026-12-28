import type { ShopExport, ShopExportProgress } from './shopExport.ts';
import type {
  ShopExportWorkerRequest,
  ShopExportWorkerResponse,
} from './shopExportWorker.ts';

let nextId = 1;

export type ShopExportHandle = {
  promise: Promise<ShopExport>;
  /** Terminates the worker and rejects the promise with an AbortError. */
  cancel: () => void;
};

export type ShopExportWorkerOptions = {
  now?: number;
  onProgress?: (progress: ShopExportProgress) => void;
};

/**
 * Runs the owner backup in a dedicated module worker with progress and cancellation.
 * The main thread only receives progress messages and the finished Blob.
 */
export function exportShopInWorker(
  tenantId: string,
  options: ShopExportWorkerOptions = {},
): ShopExportHandle {
  if (typeof Worker === 'undefined') {
    throw new Error(
      'This browser cannot build exports. Update it and try again.',
    );
  }
  const id = nextId;
  nextId += 1;
  const worker = new Worker(new URL('../dbWorker.ts', import.meta.url), {
    type: 'module',
  });
  let settled = false;
  let rejectPromise!: (reason: unknown) => void;
  const cleanup = () => {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectPromise(error);
  };
  const promise = new Promise<ShopExport>((resolve, reject) => {
    rejectPromise = reject;
    worker.onmessage = (event: MessageEvent<ShopExportWorkerResponse>) => {
      const message = event.data;
      if (message.id !== id) return;
      if (message.kind === 'progress') {
        options.onProgress?.(message.progress);
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      if (message.kind === 'error') reject(new Error(message.error));
      else
        resolve({
          filename: message.filename,
          blob: message.blob,
          manifest: message.manifest,
        });
    };
    worker.onerror = (event) =>
      fail(new Error(event.message || 'export worker failed'));
    worker.onmessageerror = () =>
      fail(new Error('export worker message failed'));
    const request: ShopExportWorkerRequest = {
      kind: 'shop-export',
      id,
      tenantId,
      ...(options.now === undefined ? {} : { now: options.now }),
    };
    worker.postMessage(request);
  });
  return {
    promise,
    cancel: () => {
      fail(new DOMException('export cancelled', 'AbortError'));
    },
  };
}
