/**
 * Owner backup encoding in the shared DB worker: reading Dexie pages, JSON/CSV
 * formatting and ZIP construction must not hold the counter's main thread. The task
 * shares `dbWorker.ts` with reports and sales so the precache keeps one copy of
 * Dexie/@bikri/core instead of a second 40 KB gz worker bundle (M1).
 */
import { openTenantDb } from '@bikri/db';
import { buildShopExport, type ShopExportProgress } from './shopExport.ts';

export type ShopExportWorkerRequest = {
  kind: 'shop-export';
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

/** Runs one export task and posts progress/done/error responses through `post`. */
export function handleShopExport(
  request: ShopExportWorkerRequest,
  post: (message: ShopExportWorkerResponse) => void,
): void {
  const { id, tenantId, now } = request;
  void (async () => {
    let db: ReturnType<typeof openTenantDb> | null = null;
    try {
      db = openTenantDb(tenantId);
      const result = await buildShopExport(db, {
        now,
        onProgress: (progress) => post({ id, kind: 'progress', progress }),
      });
      post({
        id,
        kind: 'done',
        filename: result.filename,
        blob: result.blob,
        manifest: result.manifest,
      });
    } catch (error) {
      post({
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
}
