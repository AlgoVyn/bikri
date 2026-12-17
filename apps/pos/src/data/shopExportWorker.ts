/**
 * Owner backup encoding in a dedicated worker: reading Dexie pages, JSON/CSV formatting
 * and ZIP construction must not hold the counter's main thread.
 */
import { openTenantDb } from '@bikri/db';
import { buildShopExport, type ShopExportProgress } from './shopExport.ts';

export type ShopExportWorkerRequest = {
  id: number;
  tenantId: string;
  now?: number;
};

export type ShopExportWorkerResponse =
  | { id: number; kind: 'progress'; progress: ShopExportProgress }
  | {
      id: number;
      kind: 'done';
      filename: string;
      blob: Blob;
      manifest: Awaited<ReturnType<typeof buildShopExport>>['manifest'];
    }
  | { id: number; kind: 'error'; error: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ShopExportWorkerRequest>) => void) | null;
  postMessage: (message: ShopExportWorkerResponse) => void;
};

scope.onmessage = (event: MessageEvent<ShopExportWorkerRequest>) => {
  const { id, tenantId, now } = event.data;
  void (async () => {
    let db: ReturnType<typeof openTenantDb> | null = null;
    try {
      db = openTenantDb(tenantId);
      const result = await buildShopExport(db, {
        now,
        onProgress: (progress) =>
          scope.postMessage({ id, kind: 'progress', progress }),
      });
      scope.postMessage({
        id,
        kind: 'done',
        filename: result.filename,
        blob: result.blob,
        manifest: result.manifest,
      });
    } catch (error) {
      scope.postMessage({
        id,
        kind: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      try {
        db?.close();
      } catch {
        // Already closed.
      }
    }
  })();
};
