import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportShopInWorker } from './shopExportClient.ts';

const { openTenantDb, buildShopExport } = vi.hoisted(() => ({
  openTenantDb: vi.fn(),
  buildShopExport: vi.fn(),
}));

vi.mock('@bikri/db', () => ({ openTenantDb }));
vi.mock('./shopExport.ts', () => ({ buildShopExport }));

const manifest = {
  format: 'bikri-export' as const,
  version: 2 as const,
  exported_at: 0,
  app_version: 'test',
  tenant: { id: 't1', display_name: 'Shop' },
  tables: {},
};

class FakeWorker {
  static last: FakeWorker | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  constructor() {
    FakeWorker.last = this;
  }
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  emit(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  FakeWorker.last = null;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shop export worker client', () => {
  it('streams progress and resolves the finished blob', async () => {
    const onProgress = vi.fn();
    const handle = exportShopInWorker('t1', { now: 123, onProgress });
    const worker = FakeWorker.last as FakeWorker;
    const request = worker.posted[0] as { id: number; tenantId: string };
    expect(request).toMatchObject({ tenantId: 't1', now: 123 });

    worker.emit({
      id: request.id,
      kind: 'progress',
      progress: { table: 'sales', index: 0, total: 1, rows: 2 },
    });
    expect(onProgress).toHaveBeenCalledWith({
      table: 'sales',
      index: 0,
      total: 1,
      rows: 2,
    });
    const blob = new Blob(['zip']);
    worker.emit({
      id: request.id,
      kind: 'done',
      filename: 'export.zip',
      blob,
      manifest,
    });
    const result = await handle.promise;
    expect(result.filename).toBe('export.zip');
    expect(result.blob).toBe(blob);
    expect(worker.terminated).toBe(true);
  });

  it('rejects on worker errors and cancels by terminating', async () => {
    const failed = exportShopInWorker('t1');
    const worker = FakeWorker.last as FakeWorker;
    worker.onerror?.({ message: 'boom' } as ErrorEvent);
    await expect(failed.promise).rejects.toThrow('boom');
    expect(worker.terminated).toBe(true);

    const cancelled = exportShopInWorker('t1');
    const cancelWorker = FakeWorker.last as FakeWorker;
    const rejected = expect(cancelled.promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    cancelled.cancel();
    await rejected;
    expect(cancelWorker.terminated).toBe(true);
  });

  it('reports an error response from the worker', async () => {
    const handle = exportShopInWorker('t1');
    const worker = FakeWorker.last as FakeWorker;
    const request = worker.posted[0] as { id: number };
    worker.emit({ id: request.id, kind: 'error', error: 'disk full' });
    await expect(handle.promise).rejects.toThrow('disk full');
  });
});

const workerScope = {
  onmessage: null as
    | ((event: MessageEvent<{ id: number; tenantId: string }>) => void)
    | null,
  postMessage: vi.fn(),
};

describe('shop export worker handler', () => {
  it('builds an export and closes the tenant database', async () => {
    const close = vi.fn();
    openTenantDb.mockReturnValue({ close });
    buildShopExport.mockImplementationOnce(
      async (_db, options: { onProgress?: (p: unknown) => void }) => {
        options.onProgress?.({
          table: 'sales',
          index: 0,
          total: 1,
          rows: 1,
        });
        return { filename: 'export.zip', blob: new Blob(['zip']), manifest };
      },
    );
    workerScope.postMessage.mockClear();
    vi.stubGlobal('self', workerScope);
    await import('./shopExportWorker.ts');
    workerScope.onmessage?.({
      data: { id: 9, tenantId: 't1' },
    } as MessageEvent);
    await vi.waitFor(() =>
      expect(workerScope.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 9,
          kind: 'done',
          filename: 'export.zip',
        }),
      ),
    );
    expect(workerScope.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 9, kind: 'progress' }),
    );
    expect(openTenantDb).toHaveBeenCalledWith('t1');
    expect(close).toHaveBeenCalled();
  });

  it('reports an error when the tenant database cannot be opened', async () => {
    openTenantDb.mockImplementationOnce(() => {
      throw new Error('invalid tenant');
    });
    workerScope.postMessage.mockClear();
    vi.stubGlobal('self', workerScope);
    await import('./shopExportWorker.ts');
    workerScope.onmessage?.({
      data: { id: 11, tenantId: 'bad tenant' },
    } as MessageEvent);
    await vi.waitFor(() =>
      expect(workerScope.postMessage).toHaveBeenCalledWith({
        id: 11,
        kind: 'error',
        error: 'invalid tenant',
      }),
    );
    expect(buildShopExport).not.toHaveBeenCalled();
  });

  it('reports a failed export without throwing out of the handler', async () => {
    const close = vi.fn();
    openTenantDb.mockReturnValue({ close });
    buildShopExport.mockRejectedValueOnce(new Error('quota'));
    workerScope.postMessage.mockClear();
    vi.stubGlobal('self', workerScope);
    await import('./shopExportWorker.ts');
    workerScope.onmessage?.({
      data: { id: 10, tenantId: 't1' },
    } as MessageEvent);
    await vi.waitFor(() =>
      expect(workerScope.postMessage).toHaveBeenCalledWith({
        id: 10,
        kind: 'error',
        error: 'quota',
      }),
    );
    expect(close).toHaveBeenCalled();
  });
});
