import type { TFunction } from 'i18next';
import { downloadBlob } from '../print/receiptImage.ts';
import type { StatementFileMeta } from '../udhaar/statementFile.ts';
import { downloadText } from './download.ts';

type Toast = {
  push: (message: string, tone?: 'info' | 'error') => void;
};

/**
 * CSV/PDF export shared by the customer and supplier statements. The PDF renderer
 * is imported lazily so the canvas code stays out of the statement screen's chunk.
 */
export function createStatementExports<
  Raw extends { rows: readonly unknown[]; openingBalance: number },
  Row,
>({
  t,
  toast,
  loadFull,
  mapRows,
  csv,
  buildMeta,
  filePrefix,
  name,
}: {
  t: TFunction;
  toast: Toast;
  loadFull: () => Promise<Raw>;
  mapRows: (statement: Raw) => Row[];
  csv: (rows: Row[]) => string;
  buildMeta: (rows: Row[], openingBalance: number) => StatementFileMeta;
  filePrefix: string;
  name: string;
}) {
  const fileBase = `${filePrefix}-${name.replace(/\s+/gu, '-')}`;

  const exportCsv = async () => {
    try {
      const full = await loadFull();
      downloadText(`${fileBase}.csv`, csv(mapRows(full)));
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };

  const exportPdf = async () => {
    try {
      const full = await loadFull();
      const { statementPdf } = await import('../udhaar/statementFile.ts');
      downloadBlob(
        await statementPdf(buildMeta(mapRows(full), full.openingBalance)),
        `${fileBase}.pdf`,
      );
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };

  return { exportCsv, exportPdf };
}
