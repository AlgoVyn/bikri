import { addDays, businessDate, isTimeZone } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import { shopTimeZoneValue } from './shopTimeZone.ts';

const EMPTY_REPORT_VERSIONS = {
  sales: 0,
  stock: 0,
  udhaar: 0,
  dayClose: 0,
  expense: 0,
  meta: 0,
} as const;

const WARM_DAYS = 90;
const WARM_TIMEOUT_MS = 60_000;
const WARM_REQUEST_ID = 1;

/**
 * Warms the trailing 90 days of report cache inside the existing db worker so the
 * aggregation loops never run on the counter's main thread.
 */
let reportViewerActive = false;
let cancelActiveWarm: (() => void) | null = null;

/** Opening Reports cancels an in-flight idle warm and pauses scheduled warm-ups. */
export function setReportViewerActive(active: boolean): void {
  reportViewerActive = active;
  if (active) {
    cancelActiveWarm?.();
    cancelActiveWarm = null;
  }
}

export async function warmInWorker(db: BikriDb): Promise<void> {
  if (typeof Worker === 'undefined' || reportViewerActive) return;
  const shop = await db.shop.get('shop');
  // A viewer may have opened while the shop row was being read.
  if (reportViewerActive) return;
  const raw = shopTimeZoneValue(shop);
  const timeZone = isTimeZone(raw) ? raw : 'Asia/Karachi';
  const now = Date.now();
  const today = businessDate(now, timeZone);
  const worker = new Worker(new URL('../dbWorker.ts', import.meta.url), {
    type: 'module',
  });
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (cancelActiveWarm === finish) cancelActiveWarm = null;
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      resolve();
    };
    cancelActiveWarm = finish;
    worker.onmessage = (event: MessageEvent) => {
      const payload = event.data as { id?: unknown } | null;
      if (payload?.id === WARM_REQUEST_ID) finish();
    };
    worker.onerror = finish;
    worker.onmessageerror = finish;
    timer = setTimeout(finish, WARM_TIMEOUT_MS);
    worker.postMessage({
      kind: 'report',
      backgroundWarm: true,
      id: WARM_REQUEST_ID,
      tenantId: db.tenantId,
      range: { from: addDays(today, -(WARM_DAYS - 1)), to: today },
      options: {
        now,
        today,
        timeZone,
        slowMovers: false,
        summaryOnly: true,
      },
      versions: EMPTY_REPORT_VERSIONS,
    });
  });
}

const warmScheduled = new WeakSet<BikriDb>();

/* v8 ignore start -- browser idle scheduler; tests run with MODE=test and Playwright covers the warm path. */
/** Schedules the worker warm during idle time after app start, snapshot or restore. */
export function scheduleReportCacheWarm(db: BikriDb): void {
  if (typeof window === 'undefined' || import.meta.env.MODE === 'test') return;
  if (typeof Worker === 'undefined') return;
  if (warmScheduled.has(db)) return;
  warmScheduled.add(db);
  const run = () => {
    warmScheduled.delete(db);
    if (reportViewerActive) return;
    void warmInWorker(db).catch(() => undefined);
  };
  if (typeof window.requestIdleCallback === 'function')
    window.requestIdleCallback(run, { timeout: 3_000 });
  else window.setTimeout(run, 500);
}
/* v8 ignore stop */
