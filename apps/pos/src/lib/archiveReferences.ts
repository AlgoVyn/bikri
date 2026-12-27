import { isServerRestockCorrection } from '@bikri/core';

/** Composite foreign keys checked against the candidate rows before returning a backup. */
export const ARCHIVE_REFERENCES: Readonly<
  Record<string, readonly (readonly [string, string])[]>
> = {
  products: [['category_id', 'categories']],
  bundle_items: [
    ['bundle_id', 'products'],
    ['component_product_id', 'products'],
  ],
  product_barcodes: [['product_id', 'products']],
  promises: [['customer_id', 'customers']],
  sales: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
    ['customer_id', 'customers'],
    ['replaces_sale_id', 'sales'],
  ],
  quotations: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
    ['customer_id', 'customers'],
    ['converted_sale_id', 'sales'],
  ],
  quotation_lines: [
    ['quote_id', 'quotations'],
    ['product_id', 'products'],
  ],
  sale_lines: [
    ['bundle_id', 'products'],
    ['sale_id', 'sales'],
    ['product_id', 'products'],
  ],
  refunds: [
    ['sale_id', 'sales'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  refund_lines: [
    ['refund_id', 'refunds'],
    ['sale_line_id', 'sale_lines'],
  ],
  sale_voids: [
    ['sale_id', 'sales'],
    ['replacement_sale_id', 'sales'],
    ['staff_id', 'staff'],
  ],
  purchases: [
    ['supplier_id', 'suppliers'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  purchase_lines: [
    ['purchase_id', 'purchases'],
    ['product_id', 'products'],
  ],
  supplier_returns: [
    ['purchase_id', 'purchases'],
    ['supplier_id', 'suppliers'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  supplier_return_lines: [
    ['return_id', 'supplier_returns'],
    ['product_id', 'products'],
    ['purchase_line_id', 'purchase_lines'],
  ],
  payments: [
    ['sale_id', 'sales'],
    ['refund_id', 'refunds'],
    ['purchase_id', 'purchases'],
    ['supplier_return_id', 'supplier_returns'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  ledger_entries: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  stock_movements: [
    ['product_id', 'products'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  expenses: [
    ['category_id', 'expense_categories'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
    ['reverses_id', 'expenses'],
  ],
  cash_moves: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  day_closes: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
};

/** Additional row constraints imposed by migration 0056 before D1 can import. */
export function validArchiveRow(
  table: string,
  row: Record<string, unknown>,
): boolean {
  if (table === 'sale_lines' && row.bundle_id != null)
    return (
      typeof row.product_id === 'string' &&
      row.product_id !== '' &&
      typeof row.bundle_id === 'string' &&
      row.bundle_id !== ''
    );
  if (table === 'refunds' || table === 'sale_voids')
    return typeof row.sale_id === 'string' && row.sale_id !== '';
  if (table !== 'stock_movements') return true;
  if (
    row.corrects_id != null &&
    (typeof row.corrects_id !== 'string' ||
      row.corrects_id.length < 1 ||
      row.corrects_id.length > 64 ||
      !isServerRestockCorrection(row))
  )
    return false;
  if (!restockParent(row)) return true;
  return (
    typeof row.product_id === 'string' &&
    row.product_id !== '' &&
    typeof row.ref_id === 'string' &&
    row.ref_id !== '' &&
    typeof row.qty_delta_milli === 'number' &&
    Number.isSafeInteger(row.qty_delta_milli) &&
    (row.reason_code === 'entry_fix' || row.qty_delta_milli > 0)
  );
}

/** Returns and their server corrections refer to one of two document tables. */
export function restockParent(
  row: Record<string, unknown>,
): 'refunds' | 'sale_voids' | null {
  if (row.reason_code === 'refund_return') return 'refunds';
  if (row.reason_code === 'void_return') return 'sale_voids';
  if (isServerRestockCorrection(row))
    return row.ref_type === 'refund' ? 'refunds' : 'sale_voids';
  return null;
}
