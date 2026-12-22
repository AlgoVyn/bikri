import type { TFunction } from 'i18next';
import type { SupplierStatementEntry } from '../data/suppliers.ts';
import { shortDeliveryRef } from '../lib/deliveryFormat.ts';

export function supplierBalanceLabel(
  t: TFunction,
  balance: number,
  money: (paisa: number) => string,
): string {
  if (balance > 0)
    return t('office.suppliers.you_owe', { amount: money(balance) });
  if (balance < 0)
    return t('office.suppliers.advance', { amount: money(-balance) });
  return t('office.suppliers.settled');
}

export function supplierBalanceTone(balance: number): string {
  if (balance > 0) return 'text-text';
  if (balance < 0) return 'text-success-subtle-ink';
  return 'text-text-muted';
}

export function supplierEntryDescription(
  t: TFunction,
  row: SupplierStatementEntry,
): string {
  if (row.kind === 'purchase')
    return t('office.suppliers.entry_delivery', {
      invoice: row.invoiceNo || '—',
      count: row.lineCount,
    });
  if (row.kind === 'payment')
    return t('office.suppliers.entry_paid', {
      method: row.method ? t(`payment.${row.method}`) : '',
    });
  if (row.kind === 'return')
    return t('office.suppliers.entry_return', {
      count: row.lineCount,
      reason: row.reason ?? '',
    });
  if (row.kind === 'refund')
    return t('office.suppliers.entry_refund', {
      method: row.method ? t(`payment.${row.method}`) : '',
    });
  if (row.kind === 'opening') return t('office.suppliers.entry_opening');
  return row.note || t('office.suppliers.entry_adjustment');
}

export function supplierEntryDescriptionShort(
  t: TFunction,
  row: SupplierStatementEntry,
): string {
  if (row.kind === 'purchase') {
    const raw = (row.invoiceNo ?? '').trim();
    const compact = shortDeliveryRef(raw);
    // Generated/long references are compacted to fit narrow thermal rows; short
    // supplier-entered invoice numbers keep the useful Delivery label.
    if (raw && compact !== raw) return compact;
    return t('office.suppliers.entry_delivery_short', {
      invoice: raw || '—',
    });
  }
  if (row.kind === 'return')
    return t('office.suppliers.entry_return_short', { count: row.lineCount });
  return supplierEntryDescription(t, row);
}

export type SupplierStatementExportRow = {
  date: string;
  dateShort: string;
  description: string;
  descriptionShort: string;
  got: number;
  paid: number;
  balance: number;
  items?: SupplierStatementEntry['items'];
  reference: string;
};

/**
 * Statement/export rows for the A4 and thermal statement builders. Keep both the full
 * and compact fields: the A4 renderer reads `date`/`description`; the thermal slip
 * reads `dateShort`/`descriptionShort`.
 */
export function supplierStatementExportRows(
  rows: readonly SupplierStatementExportRow[],
) {
  return rows.map((row) => ({
    date: row.date,
    dateShort: row.dateShort,
    description: row.description,
    descriptionShort: row.descriptionShort,
    reference: row.reference,
    debit: row.got,
    credit: row.paid,
    balance: row.balance,
    items: row.items,
  }));
}

export { formatBusinessDate as dateText } from '../lib/date.ts';
export { shortDateText } from '../lib/udhaarFormat.ts';
