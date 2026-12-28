import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  enqueueReport,
  enqueueSales,
  cancelSales,
  handleShopExport,
  postMessage,
} = vi.hoisted(() => ({
  enqueueReport: vi.fn(),
  enqueueSales: vi.fn(),
  cancelSales: vi.fn(),
  handleShopExport: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock('./reports/reportWorker.ts', () => ({ enqueueReport }));
vi.mock('./sales/salesWorker.ts', () => ({ enqueueSales, cancelSales }));
vi.mock('./data/shopExportWorker.ts', () => ({ handleShopExport }));

import './dbWorker.ts';

type Handler = (event: MessageEvent<unknown>) => void;

function onmessage(): Handler {
  const handler = (self as unknown as { onmessage: Handler | null }).onmessage;
  if (handler === null) throw new Error('dbWorker did not install onmessage');
  return handler;
}

function responsePoster(
  mock: ReturnType<typeof vi.fn>,
): (reply: unknown) => void {
  const post = mock.mock.calls[0]?.[1] as
    | ((reply: unknown) => void)
    | undefined;
  if (post === undefined)
    throw new Error('queue did not receive a post callback');
  return post;
}

describe('dbWorker multiplexer (M1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('postMessage', postMessage);
  });

  it('routes report requests to the report queue and posts its response', () => {
    const request = { kind: 'report', id: 1 };
    onmessage()({ data: request } as MessageEvent);
    expect(enqueueReport).toHaveBeenCalledWith(request, expect.any(Function));
    expect(enqueueSales).not.toHaveBeenCalled();

    const reply = { id: 1, bundle: { marker: true } };
    responsePoster(enqueueReport)(reply);
    expect(postMessage).toHaveBeenCalledWith(reply);
  });

  it('routes sales requests to the sales queue and posts its response', () => {
    const request = { kind: 'sales', id: 2 };
    onmessage()({ data: request } as MessageEvent);
    expect(enqueueSales).toHaveBeenCalledWith(request, expect.any(Function));
    expect(enqueueReport).not.toHaveBeenCalled();

    const reply = { id: 2, summary: { bills: 0 } };
    responsePoster(enqueueSales)(reply);
    expect(postMessage).toHaveBeenCalledWith(reply);
  });

  it('routes sales-cancel messages to cancelSales', () => {
    const request = { kind: 'sales-cancel', ids: [2, 3] };
    onmessage()({ data: request } as MessageEvent);
    expect(cancelSales).toHaveBeenCalledWith([2, 3]);
    expect(enqueueSales).not.toHaveBeenCalled();
  });

  it('routes shop export requests to the export handler and posts its response', () => {
    const request = { kind: 'shop-export', id: 3, tenantId: 't1' };
    onmessage()({ data: request } as MessageEvent);
    expect(handleShopExport).toHaveBeenCalledWith(
      request,
      expect.any(Function),
    );
    expect(enqueueReport).not.toHaveBeenCalled();
    expect(enqueueSales).not.toHaveBeenCalled();

    const post = handleShopExport.mock.calls[0]?.[1] as
      | ((reply: unknown) => void)
      | undefined;
    const reply = { id: 3, kind: 'done', filename: 'x.zip' };
    post?.(reply);
    expect(postMessage).toHaveBeenCalledWith(reply);
  });
});
