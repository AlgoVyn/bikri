import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import type { SupplierStatementEntry } from '../data/suppliers.ts';
import {
  supplierEntryDescription,
  supplierEntryDescriptionShort,
  supplierStatementExportRows,
} from './format.ts';

const t = ((key: string, values?: Record<string, unknown>) => {
  if (key === 'office.suppliers.entry_delivery')
    return `Delivery #${String(values?.invoice)}, ${String(values?.count)} items`;
  if (key === 'office.suppliers.entry_delivery_short')
    return `Delivery ${String(values?.invoice)}`;
  return key;
}) as unknown as TFunction;

const purchaseRow = (invoiceNo: string | null): SupplierStatementEntry =>
  ({
    entry: {} as SupplierStatementEntry['entry'],
    kind: 'purchase',
    invoiceNo,
    lineCount: 2,
    method: null,
    reason: null,
    note: '',
    paymentPurpose: null,
    reference: '',
    paymentNote: '',
    got: 240000,
    paid: 0,
    balance: 240000,
  }) as SupplierStatementEntry;

describe('supplier entry descriptions', () => {
  it('keeps the full delivery reference on screen and in A4 exports', () => {
    expect(
      supplierEntryDescription(t, purchaseRow('BKR-20261221-K7M2Q9')),
    ).toBe('Delivery #BKR-20261221-K7M2Q9, 2 items');
  });

  it('shows a concise delivery reference in the thermal statement', () => {
    expect(
      supplierEntryDescriptionShort(t, purchaseRow('BKR-20261221-K7M2Q9')),
    ).toBe('Delivery #K7M2Q9');
    expect(supplierEntryDescriptionShort(t, purchaseRow('SUP-552'))).toBe(
      'Delivery SUP-552',
    );
    expect(supplierEntryDescriptionShort(t, purchaseRow(''))).toBe(
      'Delivery —',
    );
  });

  it('passes compact thermal fields through to statement meta rows', () => {
    const mapped = supplierStatementExportRows([
      {
        date: '21 Dec 2026',
        dateShort: '21/12/26',
        description: 'Delivery #BKR-20261221-K7M2Q9, 2 items',
        descriptionShort: 'Delivery #K7M2Q9',
        got: 240000,
        paid: 0,
        balance: 240000,
        reference: '',
      },
    ]);
    expect(mapped).toEqual([
      {
        date: '21 Dec 2026',
        dateShort: '21/12/26',
        description: 'Delivery #BKR-20261221-K7M2Q9, 2 items',
        descriptionShort: 'Delivery #K7M2Q9',
        reference: '',
        debit: 240000,
        credit: 0,
        balance: 240000,
        items: undefined,
      },
    ]);
  });
});
