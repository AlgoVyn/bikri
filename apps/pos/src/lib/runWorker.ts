/**
 * Runs a module worker for one request and settles with its matching reply.
 * A worker that cannot start, errors, or times out is terminated and rejected.
 */
export function runWorker<
  Request extends { id: number },
  Response extends { id: number },
>({
  createWorker,
  request,
  timeoutMs,
  timeoutMessage,
  failureMessage,
}: {
  createWorker: () => Worker;
  request: Request;
  timeoutMs: number;
  timeoutMessage: string;
  failureMessage: string;
}): Promise<Response> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = createWorker();
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    worker.onmessage = (event: MessageEvent<Response>) => {
      if (event.data.id !== request.id) return;
      finish();
      resolve(event.data);
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || failureMessage));
    };
    worker.onmessageerror = () => {
      finish();
      reject(new Error(failureMessage));
    };
    worker.postMessage(request);
  });
}
