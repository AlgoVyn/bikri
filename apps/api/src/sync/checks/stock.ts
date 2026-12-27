/**
 * Stock-movement checks (07 §7): reasons, permissions, source documents and cost
 * repair. Split from applyOpsCheck; the stock/permission tests cover the paths.
 */
import type { Permission } from '@bikri/core';
import {
  type Lookups,
  linkedInGroup,
  overrideFor,
  Reject,
  rowInGroup,
} from '../applyOpsShared.ts';
import type { PushOp } from '../opSchema.ts';

const ADJUST_REASONS = new Set([
  'count',
  'entry_fix',
  'damaged',
  'expired',
  'lost',
  'spoiled',
  'customer_return',
  'wrong_item',
  'received_godown',
  'received_local',
  'received_other',
  'transfer_in',
  'transfer_out',
]);

/** Source reasons whose quantity is an inflow; the rest of the ledger signs are outflows. */
const POSITIVE_STOCK_REASONS = new Set([
  'opening',
  'purchase',
  'received_godown',
  'received_local',
  'received_other',
  'customer_return',
  'refund_return',
  'void_return',
  'transfer_in',
]);
const NEGATIVE_STOCK_REASONS = new Set([
  'sale',
  'supplier_return',
  'damaged',
  'expired',
  'lost',
  'spoiled',
  'wrong_item',
  'transfer_out',
]);
const COSTED_STOCK_REASONS = new Set([
  'opening',
  'purchase',
  'received_godown',
  'received_local',
  'received_other',
]);

const SOURCE_TABLES: Record<string, string> = {
  sale: 'sales',
  refund_return: 'refunds',
  void_return: 'sale_voids',
  purchase: 'purchases',
  supplier_return: 'supplier_returns',
};

/**
 * Excess restock quantity for client-sent `refund_return`/`void_return` movements that
 * would push the shared restock of a sale/product above the quantity sold. The server
 * accepts the real money event and offsets the excess with an append-only adjustment
 * movement before the positive row, so D1, the triggers and every till converge.
 */
const restockExcessByRow = new WeakMap<object, number>();

export function restockExcess(row: object): number {
  return restockExcessByRow.get(row) ?? 0;
}

/** Actual tracked quantity removed by the sale movements of one sale/product. */
export function saleSoldQty(
  look: Lookups,
  group: PushOp[],
  saleId: string,
  productId: string,
): number {
  let sold = look.saleMoved.get(saleId)?.get(productId) ?? 0;
  for (const op of group) {
    if (
      op.tbl !== 'stock_movements' ||
      op.kind !== 'insert' ||
      !op.row ||
      op.row.product_id !== productId ||
      op.row.reason_code !== 'sale' ||
      op.row.ref_id !== saleId
    )
      continue;
    const qty = Number(op.row.qty_delta_milli ?? 0);
    if (Number.isSafeInteger(qty) && qty < 0) sold += -qty;
  }
  return sold;
}

function restockSaleId(
  group: PushOp[],
  row: Record<string, unknown>,
): string | null {
  const reason = String(row.reason_code ?? '');
  const refType = String(row.ref_type ?? '');
  const refId = String(row.ref_id ?? '');
  if (
    reason === 'refund_return' ||
    (reason === 'entry_fix' && refType === 'refund')
  ) {
    const refund = rowInGroup(group, 'refunds', refId);
    return typeof refund?.sale_id === 'string' ? refund.sale_id : null;
  }
  if (
    reason === 'void_return' ||
    (reason === 'entry_fix' && refType === 'void')
  ) {
    const voidRow = rowInGroup(group, 'sale_voids', refId);
    return typeof voidRow?.sale_id === 'string' ? voidRow.sale_id : null;
  }
  return null;
}

/** Signed restock qty from movements in this transaction group for one sale/product. */
export function groupRestockUsed(
  group: PushOp[],
  saleId: string,
  productId: string,
  options: {
    /** Only count movement ops before this row in push order. */
    beforeRow?: Record<string, unknown>;
    /** Ignore movements belonging to this document (already counted separately). */
    exclude?: { refType: string; refId: string };
  } = {},
): number {
  let total = 0;
  for (const op of group) {
    if (op.row === options.beforeRow) break;
    if (
      op.tbl !== 'stock_movements' ||
      op.kind !== 'insert' ||
      !op.row ||
      op.row.product_id !== productId
    )
      continue;
    const reason = String(op.row.reason_code ?? '');
    if (
      reason !== 'refund_return' &&
      reason !== 'void_return' &&
      reason !== 'entry_fix'
    )
      continue;
    const qty = Number(op.row.qty_delta_milli ?? 0);
    if (!Number.isSafeInteger(qty) || qty === 0) continue;
    if (reason === 'entry_fix' && qty > 0) continue;
    const refType = String(op.row.ref_type ?? '');
    const refId = String(op.row.ref_id ?? '');
    if (
      options.exclude &&
      refType === options.exclude.refType &&
      refId === options.exclude.refId
    )
      continue;
    if (restockSaleId(group, op.row) !== saleId) continue;
    total += qty;
  }
  return total;
}

/** Stored + earlier-group restock capacity already consumed for one sale/product. */
export function restockUsedBefore(
  look: Lookups,
  group: PushOp[],
  saleId: string,
  productId: string,
  options: {
    beforeRow?: Record<string, unknown>;
    exclude?: { refType: string; refId: string };
  } = {},
): number {
  return (
    (look.restockUsed.get(saleId)?.get(productId) ?? 0) +
    groupRestockUsed(group, saleId, productId, options)
  );
}

/** Stock adjustments/counts need stock.adjust; source movements need their document. */
export function checkStockMovement(
  group: PushOp[],
  row: Record<string, unknown>,
  allowed: (permission: Permission) => boolean,
  look: Lookups,
): void {
  const reason = String(row.reason_code);
  const qty = Number(row.qty_delta_milli);
  // A retry round re-plans the same op/row object; never keep a previous round's
  // excess (it would prepend a bogus negative entry_fix to a now-valid restock).
  restockExcessByRow.delete(row);
  if (!Number.isInteger(qty) || qty === 0)
    throw new Reject('CONSTRAINT_FAILED');
  if (
    (POSITIVE_STOCK_REASONS.has(reason) && qty < 0) ||
    (NEGATIVE_STOCK_REASONS.has(reason) && qty > 0)
  )
    throw new Reject('CONSTRAINT_FAILED');
  // Restock movements and lookups join on ref_type; reject a source movement whose
  // reference kind does not match its reason instead of storing a row the cap
  // lookups and compensating corrections cannot associate with its document.
  if (
    (reason === 'refund_return' && row.ref_type !== 'refund') ||
    (reason === 'void_return' && row.ref_type !== 'void')
  )
    throw new Reject('CONSTRAINT_FAILED');
  if (
    COSTED_STOCK_REASONS.has(reason) &&
    (!Number.isSafeInteger(row.unit_cost) || Number(row.unit_cost) < 0)
  )
    throw new Reject('CONSTRAINT_FAILED');
  if (ADJUST_REASONS.has(reason) && !allowed('stock.adjust'))
    throw new Reject('FORBIDDEN');
  if (reason === 'opening' && !allowed('catalog.edit'))
    throw new Reject('FORBIDDEN');
  if (
    (reason === 'purchase' || reason === 'supplier_return') &&
    !allowed('purchase.create')
  )
    throw new Reject('FORBIDDEN');
  if (reason === 'sale' && !allowed('sale.create'))
    throw new Reject('FORBIDDEN');
  if (
    reason === 'refund_return' &&
    !allowed('refund.create') &&
    !overrideFor(
      group,
      'refunds',
      typeof row.ref_id === 'string' ? row.ref_id : '',
      'refund.create',
      look.staff,
    )
  )
    throw new Reject('FORBIDDEN');
  if (
    reason === 'void_return' &&
    !allowed('sale.void') &&
    !overrideFor(
      group,
      'sale_voids',
      typeof row.ref_id === 'string' ? row.ref_id : '',
      'sale.void',
      look.staff,
    )
  )
    throw new Reject('FORBIDDEN');
  const table = SOURCE_TABLES[reason];
  if (
    table !== undefined &&
    (typeof row.ref_id !== 'string' || !rowInGroup(group, table, row.ref_id))
  )
    throw new Reject('CONSTRAINT_FAILED');
  // A source movement must move the document's own goods, not an arbitrary product.
  // Index the group once per transaction via `linkedInGroup` (H15).
  const movementsFor = (refId: string, productId: string) =>
    linkedInGroup(group, 'stock_movements', 'product_id', productId).filter(
      (movement) =>
        movement.ref_id === refId && movement.reason_code === reason,
    );
  const assertWithinSource = (
    sourceQty: number,
    moved: number,
    direction: 'in' | 'out',
  ): void => {
    const wrongSign = direction === 'in' ? qty <= 0 : qty >= 0;
    if (wrongSign || sourceQty <= 0 || moved > sourceQty)
      throw new Reject('CONSTRAINT_FAILED');
  };
  if (reason === 'sale' && typeof row.ref_id === 'string') {
    const ref = row.ref_id;
    const productId = String(row.product_id);
    const sold = linkedInGroup(group, 'sale_lines', 'sale_id', ref)
      .filter((line) => line.product_id === productId)
      .reduce((sum, line) => sum + Number(line.qty_milli ?? 0), 0);
    const moved = movementsFor(ref, productId).reduce(
      (sum, movement) => sum - Number(movement.qty_delta_milli ?? 0),
      0,
    );
    assertWithinSource(sold, moved, 'out');
  }
  if (reason === 'purchase' && typeof row.ref_id === 'string') {
    const ref = row.ref_id;
    const productId = String(row.product_id);
    const purchaseLines = linkedInGroup(
      group,
      'purchase_lines',
      'purchase_id',
      ref,
    ).filter((line) => line.product_id === productId);
    const received = purchaseLines.reduce(
      (sum, line) => sum + Number(line.qty_milli ?? 0),
      0,
    );
    const moved = movementsFor(ref, productId).reduce(
      (sum, movement) => sum + Number(movement.qty_delta_milli ?? 0),
      0,
    );
    // The server recomputes avg cost from this unit_cost; it must be one of the
    // delivery line landed costs, not an arbitrary cheaper number.
    const landedCosts = new Set(
      purchaseLines.map((line) => Number(line.landed_unit_cost)),
    );
    if (!landedCosts.has(Number(row.unit_cost)))
      throw new Reject('CONSTRAINT_FAILED');
    assertWithinSource(received, moved, 'in');
  }
  if (reason === 'supplier_return' && typeof row.ref_id === 'string') {
    const ref = row.ref_id;
    const productId = String(row.product_id);
    const returned = linkedInGroup(
      group,
      'supplier_return_lines',
      'return_id',
      ref,
    )
      .filter((line) => line.product_id === productId)
      .reduce((sum, line) => sum + Number(line.qty_milli ?? 0), 0);
    const moved = movementsFor(ref, productId).reduce(
      (sum, movement) => sum - Number(movement.qty_delta_milli ?? 0),
      0,
    );
    assertWithinSource(returned, moved, 'out');
  }
  if (reason === 'refund_return' && typeof row.ref_id === 'string') {
    const ref = row.ref_id;
    const productId = String(row.product_id);
    const refundLines = linkedInGroup(group, 'refund_lines', 'refund_id', ref);
    let restocked = 0;
    for (const line of refundLines) {
      if (Number(line.restock ?? 1) !== 1) continue;
      const saleLineId = String(line.sale_line_id ?? '');
      const pushed = rowInGroup(group, 'sale_lines', saleLineId);
      const stored = look.saleLineById.get(saleLineId);
      if ((pushed?.product_id ?? stored?.product_id) !== productId) continue;
      restocked += Number(line.qty_milli ?? 0);
    }
    const moved = movementsFor(ref, productId).reduce(
      (sum, movement) => sum + Number(movement.qty_delta_milli ?? 0),
      0,
    );
    assertWithinSource(restocked, moved, 'in');
    const refund = rowInGroup(group, 'refunds', ref);
    const saleId = typeof refund?.sale_id === 'string' ? refund.sale_id : '';
    if (saleId !== '') {
      const sold = saleSoldQty(look, group, saleId, productId);
      if (!(sold > 0)) throw new Reject('CONSTRAINT_FAILED');
      // One shared restock limit across refund_return and void_return movements.
      const usedBefore = restockUsedBefore(look, group, saleId, productId, {
        beforeRow: row,
      });
      const allowedHere = Math.max(0, Math.min(qty, sold - usedBefore));
      const excess = qty - allowedHere;
      if (excess > 0) restockExcessByRow.set(row, excess);
    }
  }
  if (reason === 'void_return' && typeof row.ref_id === 'string') {
    const ref = row.ref_id;
    const productId = String(row.product_id);
    const voidRow = rowInGroup(group, 'sale_voids', ref);
    const saleId = typeof voidRow?.sale_id === 'string' ? voidRow.sale_id : '';
    const sold = saleSoldQty(look, group, saleId, productId);
    const moved = movementsFor(ref, productId).reduce(
      (sum, movement) => sum + Number(movement.qty_delta_milli ?? 0),
      0,
    );
    assertWithinSource(sold, moved, 'in');
    if (saleId !== '') {
      const usedBefore = restockUsedBefore(look, group, saleId, productId, {
        beforeRow: row,
      });
      const allowedHere = Math.max(0, Math.min(qty, sold - usedBefore));
      const excess = qty - allowedHere;
      if (excess > 0) restockExcessByRow.set(row, excess);
    }
  }
}
