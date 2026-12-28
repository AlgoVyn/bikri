import type { LocaleCode } from '@bikri/i18n';
import { router } from '../app.tsx';
import { getDb } from '../data/db.ts';
import { setKv } from '../data/kv.ts';
import type { ReportBundle, ReportOptions } from '../data/reportBundle.ts';
import type { ReportRange } from '../data/reports.ts';

const EMPTY_REPORT_VERSIONS = {
  sales: 0,
  stock: 0,
  udhaar: 0,
  dayClose: 0,
  expense: 0,
  meta: 0,
} as const;

import { beepCount } from '../lib/beep.ts';
import {
  finishSetupHere,
  resetDevDb,
  seedCustomer,
  seedDemoShop,
  seedManyProducts,
  seedProducts,
  seedReadyShop,
  seedSupplier,
  seedTodaySales,
  unlockAs,
} from './seed.ts';

declare global {
  interface Window {
    __bikriTest?: {
      seedReadyShop: () => Promise<void>;
      setLanguage: (locale: LocaleCode) => Promise<void>;
      finishSetupHere: () => Promise<void>;
      /** Push + pull now (T-030 engine). */
      syncNow: () => Promise<void>;
      reset: () => Promise<void>;
      /** Reset the local dev shop and seed a demo catalogue, parties and a sample day. */
      seedDemo: () => Promise<void>;
      unlockAs: typeof unlockAs;
      seedTodaySales: () => Promise<void>;
      setKv: (key: string, value: unknown) => Promise<void>;
      /** Client-side navigation (keeps the in-memory session, unlike page.goto). */
      navigate: (to: string) => Promise<void>;
      /** One direct report-worker request for benchmarks; terminates its worker. */
      requestReport: (
        range: ReportRange,
        options: ReportOptions,
      ) => Promise<ReportBundle>;
      seedProducts: typeof seedProducts;
      seedManyProducts: typeof seedManyProducts;
      beeps: () => number;
      seedCustomer: typeof seedCustomer;
      seedSupplier: typeof seedSupplier;
      /** Text the print service would print for a print job (null when it has no sale). */
      printJobText: (id: string) => Promise<string | null>;
      /** Exercise the real system-print path and return the iframe text it would print. */
      printHtml: (
        html: string,
        widthMm: 58 | 80,
      ) => Promise<{ ok: boolean; code?: string; text: string }>;
    };
  }
}

/** E2E-only hooks (dev and `--mode e2e` builds; never in production, D-088). */
async function requestReport(
  range: ReportRange,
  options: ReportOptions,
): Promise<ReportBundle> {
  const worker = new Worker(new URL('../dbWorker.ts', import.meta.url), {
    type: 'module',
  });
  try {
    return await new Promise<ReportBundle>((resolve, reject) => {
      const id = 1;
      const timer = setTimeout(
        () => reject(new Error('report request timed out')),
        60_000,
      );
      const settle = () => {
        clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
      };
      worker.onmessage = (event: MessageEvent) => {
        const payload = event.data as {
          id?: number;
          bundle?: ReportBundle;
          error?: string;
        };
        if (payload.id !== id) return;
        settle();
        if (payload.error !== undefined) reject(new Error(payload.error));
        else if (payload.bundle !== undefined) resolve(payload.bundle);
        else reject(new Error('empty report'));
      };
      worker.onerror = (event) => {
        settle();
        reject(new Error(event.message || 'report worker failed'));
      };
      worker.onmessageerror = () => {
        settle();
        reject(new Error('report worker message failed'));
      };
      worker.postMessage({
        kind: 'report',
        id,
        tenantId: getDb().tenantId,
        range,
        options,
        versions: EMPTY_REPORT_VERSIONS,
      });
    });
  } finally {
    worker.terminate();
  }
}

export function installTestHooks(): void {
  window.__bikriTest = {
    seedReadyShop,
    setLanguage: async (locale) => {
      const { setLanguage } = await import('../i18n/i18n.ts');
      await setLanguage(locale);
    },
    finishSetupHere: () => finishSetupHere(),
    syncNow: async () => (await import('../sync/engine.ts')).syncNow(),
    reset: resetDevDb,
    seedDemo: seedDemoShop,
    unlockAs,
    seedTodaySales,
    setKv: (key, value) => setKv(getDb(), key, value),
    navigate: (to) => router.navigate({ to }),
    requestReport,
    seedProducts,
    seedManyProducts,
    beeps: beepCount,
    seedCustomer,
    seedSupplier,
    printJobText: async (id) => {
      const job = await getDb().print_jobs.get(id);
      if (!job) return null;
      const [{ jobReceipt }, { renderReceiptText }] = await Promise.all([
        import('../print/receiptFiles.ts'),
        import('@bikri/printer'),
      ]);
      const r = await jobReceipt(getDb(), job);
      return r
        ? renderReceiptText(r.blocks, {
            charsPerLine: r.paper.charsPerLine,
            itemLayout: r.paper.itemLayout,
          })
        : null;
    },
    printHtml: async (html, widthMm) => {
      let text = '';
      const { printHtmlViaSystem } = await import('../print/systemPrint.ts');
      const result = await printHtmlViaSystem(
        html,
        widthMm,
        document,
        (win) => {
          text = win.document.body.textContent ?? '';
        },
      );
      return result.ok
        ? { ok: true, text }
        : { ok: false, code: result.code, text };
    },
  };
}
