import { addDays, businessDate } from '@bikri/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { warmInWorker } from './reportWarm.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';

afterEach(() => {
  dropTestDbs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

describe('report cache worker warm', () => {
  it('posts a 90-day summary request to the db worker and terminates on its response', async () => {
    FakeWorker.last = null;
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const db = await readyDb('warm-worker');
    await addShop(db, { timezone: 'Asia/Karachi' });
    vi.stubGlobal('Worker', FakeWorker);
    const promise = warmInWorker(db);
    await vi.waitFor(() => expect(FakeWorker.last).not.toBeNull());
    const worker = FakeWorker.last as unknown as FakeWorker;
    const request = worker.posted[0] as {
      kind: string;
      id: number;
      tenantId: string;
      range: { from: string; to: string };
      options: { today: string; summaryOnly: boolean; timeZone: string };
    };
    const today = businessDate(NOW, 'Asia/Karachi');
    expect(request).toMatchObject({
      kind: 'report',
      backgroundWarm: true,
      tenantId: db.tenantId,
      options: {
        summaryOnly: true,
        timeZone: 'Asia/Karachi',
      },
    });
    expect(request.range.to).toBe(request.options.today);
    expect(request.options.today).toBe(today);
    expect(new Date(`${request.range.from}T00:00:00Z`).getTime()).toBe(
      new Date(`${today}T00:00:00Z`).getTime() - 89 * 86_400_000,
    );
    worker.emit({ id: request.id + 1, kind: 'progress' });
    expect(worker.terminated).toBe(false);
    worker.emit({ id: request.id, kind: 'done' });
    await promise;
    expect(worker.terminated).toBe(true);
  });

  it('falls back to the default timezone and fails open without Worker support', async () => {
    FakeWorker.last = null;
    const db = await readyDb('warm-fallback');
    await addShop(db, { timezone: 'Not/AZone' });
    vi.stubGlobal('Worker', undefined);
    await expect(warmInWorker(db)).resolves.toBeUndefined();

    vi.stubGlobal('Worker', FakeWorker);
    const promise = warmInWorker(db);
    await vi.waitFor(() => expect(FakeWorker.last).not.toBeNull());
    const worker = FakeWorker.last as unknown as FakeWorker;
    expect(
      (worker.posted[0] as { options: { timeZone: string } }).options.timeZone,
    ).toBe('Asia/Karachi');
    worker.onerror?.({ message: 'boom' } as ErrorEvent);
    await promise;
    expect(worker.terminated).toBe(true);
    expect(addDays('2026-10-27', -89)).toBe('2026-07-30');
  });
});
