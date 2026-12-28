import type { PrintJob } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { hasConfiguredPrinter, type PrinterKv } from '../data/printerConfig.ts';
import {
  recoverInterruptedPrintJobs,
  retryPrintJob,
} from '../data/printJobs.ts';
import { safeDbQuery } from '../data/safeDb.ts';

/**
 * Runs the print queue while the till is open (06 §9). A failed job raises a toast with
 * Retry and Print later; the sale screens stay usable.
 */
export function usePrintService(): void {
  const { t } = useTranslation();
  const toast = useToast();
  const ref = useRef({ t, toast });
  ref.current = { t, toast };
  useEffect(() => {
    const db = getDb();
    void recoverInterruptedPrintJobs(db).catch(() => undefined);
    // A job left `printing` by a tab that closed just before startup becomes stale
    // after two minutes; keep checking instead of only doing this once.
    const id = setInterval(
      () => void recoverInterruptedPrintJobs(db).catch(() => undefined),
      60_000,
    );
    return () => clearInterval(id);
  }, []);
  const trigger = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const db = getDb();
        const queued = await db.print_jobs
          .where('status')
          .equals('queued')
          .count();
        const printer = (await db.kv.get('printer'))?.value as
          | PrinterKv
          | null
          | undefined;
        return queued > 0 && hasConfiguredPrinter(printer)
          ? `${queued}:${JSON.stringify(printer)}`
          : null;
      }, null),
    [],
  );
  useEffect(() => {
    if (!trigger) return;
    const db = getDb();
    const onResult = (job: PrintJob) => {
      if (job.status !== 'failed') return;
      const { t: tr, toast: tt } = ref.current;
      tt.push(
        tr('print.failed_toast', {
          reason: tr(`print.err_${job.error ?? 'FAILED'}`),
        }),
        'error',
        [
          {
            label: tr('done.retry'),
            onClick: () => void retryPrintJob(db, job.id),
          },
          { label: tr('print.later'), onClick: () => undefined },
        ],
      );
    };
    // A job queued just as a run was finishing joins that run's promise; check again after it.
    const kick = async (left: number) => {
      // Loaded on the first job so the encoder stays out of the initial bundle.
      const [{ processQueue }, { browserPrintDeps }] = await Promise.all([
        import('./printService.ts'),
        import('./printDeps.ts'),
      ]);
      await processQueue(db, browserPrintDeps(), onResult);
      const more = await db.print_jobs.where('status').equals('queued').count();
      if (more > 0 && left > 0) await kick(left - 1);
    };
    void kick(3);
  }, [trigger]);
}
