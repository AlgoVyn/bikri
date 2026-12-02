/**
 * One IndexedDB worker for both report bundles and sales history (M1). The two handlers
 * used to open separate tenant databases and each bundle Dexie/`@bikri/db`/`@bikri/core`;
 * multiplexing them here keeps one connection and one copy of the shared code.
 */
import {
  enqueueReport,
  type ReportWorkerRequest,
  type ReportWorkerResponse,
} from './reports/reportWorker.ts';
import {
  enqueueSales,
  type SalesWorkerRequest,
  type SalesWorkerResponse,
} from './sales/salesWorker.ts';

type WorkerRequest =
  | ReportWorkerRequest
  | (SalesWorkerRequest & { kind: 'sales' });
type WorkerResponse = ReportWorkerResponse | SalesWorkerResponse;

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

const post = (message: WorkerResponse): void => scope.postMessage(message);

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.kind === 'sales') enqueueSales(request, post);
  else enqueueReport(request, post);
};
