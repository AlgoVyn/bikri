import { deleteTenantDb } from '@bikri/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../data/db.ts';
import { printA4Preview } from './A4PrintDialog.tsx';
import {
  type AgentClient,
  type AgentHealth,
  type AgentJob,
  type AgentPrintRequest,
  AgentRequestError,
} from './agent.ts';
import { printHtmlViaSystem } from './systemPrint.ts';

vi.mock('./systemPrint.ts', () => ({
  printHtmlViaSystem: vi.fn(async () => ({ ok: true })),
}));

const health: AgentHealth = {
  app: 'bikri-print-agent',
  version: '0.1.12',
  protocol: 1,
  platform: 'linux/amd64',
  paired: true,
  printers: 1,
  papers: [58, 80, 210],
};

const done: AgentJob = {
  jobId: 'job',
  status: 'done',
  createdAt: 0,
  updatedAt: 0,
};

function fakeAgent(overrides: Partial<AgentClient> = {}): AgentClient {
  return {
    health: async () => health,
    pair: async () => ({ token: 't', agentId: 'a' }),
    printers: async () => [{ name: 'Office', isDefault: true }],
    print: async (_url: string, _token: string, _request: AgentPrintRequest) =>
      done,
    job: async () => done,
    cancel: async () => done,
    unpair: async () => undefined,
    diagnostics: async () => ({}),
    ...overrides,
  };
}

async function a4Agent() {
  await getDb().kv.put({
    key: 'printer',
    value: {
      kind: 'a4',
      transport: 'agent',
      agent: {
        url: 'http://127.0.0.1:17890',
        token: 'token',
        agentId: 'agent-1',
        printerName: 'Office',
        mode: 'driver',
      },
    },
  });
}

const page = () => new Blob([new Uint8Array([1])], { type: 'image/png' });

beforeEach(async () => {
  closeDb();
  await deleteTenantDb('dev');
});

afterEach(async () => {
  closeDb();
  await deleteTenantDb('dev');
  vi.mocked(printHtmlViaSystem).mockClear();
});

describe('A4 print fallback', () => {
  it('uses dedicated print URLs and revokes them after the print dialog', async () => {
    await getDb().kv.put({
      key: 'printer',
      value: { kind: 'a4', transport: 'system' },
    });
    const create = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:print-page');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    let cleanup: (() => void) | undefined;
    vi.mocked(printHtmlViaSystem).mockImplementationOnce(
      async (_html, _width, _doc, _printWindow, onCleanup) => {
        cleanup = onCleanup;
        return { ok: true };
      },
    );
    await printA4Preview([page()], ['blob:preview']);
    expect(create).toHaveBeenCalled();
    expect(printHtmlViaSystem).toHaveBeenCalledWith(
      expect.stringContaining('blob:print-page'),
      210,
      undefined,
      undefined,
      expect.any(Function),
    );
    cleanup?.();
    expect(revoke).toHaveBeenCalledWith('blob:print-page');
    create.mockRestore();
    revoke.mockRestore();
  });

  it('passes the verified multi-page capability to the sender (one health call)', async () => {
    await a4Agent();
    let healthCalls = 0;
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({
      health: async () => {
        healthCalls += 1;
        return { ...health, version: '0.1.14', multiPage: true };
      },
      print: async (_url, _token, request) => {
        requests.push(request);
        return done;
      },
    });
    await printA4Preview([page(), page(), page()], ['blob:1', 'blob:2'], {
      jobId: 'one-probe',
      deps: { usb: null, serial: null, agent },
    });
    expect(healthCalls).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.pages).toHaveLength(3);
  });

  it('keeps per-page output when an older agent does not advertise multiPage', async () => {
    await a4Agent();
    let healthCalls = 0;
    const requests: AgentPrintRequest[] = [];
    const agent = fakeAgent({
      health: async () => {
        healthCalls += 1;
        return { ...health, version: '0.1.14' };
      },
      print: async (_url, _token, request) => {
        requests.push(request);
        return done;
      },
    });
    await printA4Preview([page(), page()], ['blob:1', 'blob:2'], {
      jobId: 'older-agent',
      deps: { usb: null, serial: null, agent },
    });
    expect(healthCalls).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.data !== undefined)).toBe(true);
  });

  it('propagates an agent page failure instead of reprinting the first page', async () => {
    await a4Agent();
    let calls = 0;
    const agent = fakeAgent({
      print: async () => {
        calls += 1;
        if (calls === 2) throw new AgentRequestError('PAPER_OUT', 'paper out');
        return done;
      },
    });
    await expect(
      printA4Preview([page(), page()], ['blob:1', 'blob:2'], {
        deps: { usb: null, serial: null, agent },
      }),
    ).rejects.toMatchObject({ code: 'PAPER_OUT' });
    expect(calls).toBe(2);
    expect(printHtmlViaSystem).not.toHaveBeenCalled();
  });

  it('falls back to the system dialog when the agent is stopped before page one', async () => {
    await a4Agent();
    const agent = fakeAgent({
      health: async () => {
        throw new AgentRequestError('UNAVAILABLE', 'down', 503);
      },
    });
    await printA4Preview([page()], ['blob:1'], {
      deps: { usb: null, serial: null, agent },
    });
    expect(printHtmlViaSystem).toHaveBeenCalledTimes(1);
  });

  it('does not switch printers when the agent disappears after a printed page', async () => {
    await a4Agent();
    const agent = fakeAgent({
      health: async () => {
        throw new AgentRequestError('UNAVAILABLE', 'down', 503);
      },
    });
    await expect(
      printA4Preview([page(), page()], ['blob:1', 'blob:2'], {
        startPage: 1,
        deps: { usb: null, serial: null, agent },
      }),
    ).rejects.toMatchObject({ code: 'DISCONNECTED' });
    expect(printHtmlViaSystem).not.toHaveBeenCalled();
  });

  it('reports abort, not DISCONNECTED, when a retry is cancelled during health', async () => {
    await a4Agent();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const agent = fakeAgent({
      health: (_url?: string, signal?: AbortSignal) => {
        entered();
        return new Promise<AgentHealth>((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      },
    });
    const controller = new AbortController();
    const pending = printA4Preview([page(), page()], ['blob:1', 'blob:2'], {
      startPage: 1,
      signal: controller.signal,
      deps: { usb: null, serial: null, agent },
    });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
