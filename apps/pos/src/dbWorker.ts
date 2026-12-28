/**
 * One IndexedDB worker for report bundles, sales history and shop export (M1). The
 * handlers used to open separate tenant databases and each bundle Dexie/`@bikri/db`/
 * `@bikri/core`; multiplexing them here keeps one copy of the shared code in the
 * precache. A dedicated worker per export still isolates long-running export work.
 */
import {
  handleShopExport,
  type ShopExportWorkerRequest,
  type ShopExportWorkerResponse,
} from './data/shopExportWorker.ts';
import {
  enqueueReport,
  type ReportWorkerRequest,
  type ReportWorkerResponse,
} from './reports/reportWorker.ts';
import {
  cancelSales,
  enqueueSales,
  type SalesWorkerCancelRequest,
  type SalesWorkerRequest,
  type SalesWorkerResponse,
} from './sales/salesWorker.ts';

type WorkerRequest =
  | ReportWorkerRequest
  | (SalesWorkerRequest & { kind: 'sales' })
  | SalesWorkerCancelRequest
  | ShopExportWorkerRequest;
type WorkerResponse =
  | ReportWorkerResponse
  | SalesWorkerResponse
  | ShopExportWorkerResponse;

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse, transfer?: Transferable[]) => void;
};

const post = (message: WorkerResponse, transfer?: Transferable[]): void => {
  if (transfer !== undefined && transfer.length > 0)
    scope.postMessage(message, transfer);
  else scope.postMessage(message);
};

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.kind === 'sales') enqueueSales(request, post);
  else if (request.kind === 'sales-cancel') cancelSales(request.ids);
  else if (request.kind === 'shop-export')
    handleShopExport(request, (message) => post(message));
  else enqueueReport(request, post);
};
