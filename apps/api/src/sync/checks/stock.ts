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
 * Excess restock quantity for client-sent `refund_return` movements that would push the
 * cumulative restock of a sale/product above the quantity sold (over-refund race). The
 * server accepts the real money event and offsets the excess with an append-only
 * adjustment movement instead of rejecting the whole refund transaction (API-H3).
 */
const refundRestockExcessByRow = new WeakMap<object, number>();

export function refundRestockExcess(row: object): number {
  return refundRestockExcessByRow.get(row) ?? 0;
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
  if (!Number.isInteger(qty) || qty === 0)
    throw new Reject('CONSTRAINT_FAILED');
  if (
    (POSITIVE_STOCK_REASONS.has(reason) && qty < 0) ||
    (NEGATIVE_STOCK_REASONS.has(reason) && qty > 0)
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
      let sold = 0;
      const seenLines = new Set<string>();
      for (const line of linkedInGroup(
        group,
        'sale_lines',
        'sale_id',
        saleId,
      )) {
        if (line.product_id !== productId) continue;
        const id = String(line.id ?? '');
        if (id !== '') seenLines.add(id);
        sold += Number(line.qty_milli ?? 0);
      }
      for (const line of look.saleLinesBySale.get(saleId) ?? []) {
        if (line.product_id !== productId) continue;
        if (seenLines.has(String(line.id))) continue;
        sold += Number(line.qty_milli ?? 0);
      }
      if (!(sold > 0)) throw new Reject('CONSTRAINT_FAILED');
      const alreadyRestocked =
        look.refundRestocked.get(saleId)?.get(productId) ?? 0;
      const allowedTotal = Math.max(0, sold - alreadyRestocked);
      // Allocate the remaining capacity across same-push movements in push order so
      // multiple lines of one product never each claim the full remaining quantity.
      const index = group.findIndex(
        (candidate) =>
          candidate.tbl === 'stock_movements' &&
          candidate.kind === 'insert' &&
          candidate.row === row,
      );
      let priorRequested = 0;
      for (const candidate of index > 0 ? group.slice(0, index) : []) {
        if (
          candidate.tbl !== 'stock_movements' ||
          candidate.kind !== 'insert' ||
          !candidate.row ||
          candidate.row.product_id !== productId ||
          candidate.row.reason_code !== 'refund_return'
        )
          continue;
        const priorQty = Number(candidate.row.qty_delta_milli ?? 0);
        if (!Number.isSafeInteger(priorQty) || priorQty <= 0) continue;
        const priorRefund = rowInGroup(
          group,
          'refunds',
          String(candidate.row.ref_id ?? ''),
        );
        if (priorRefund?.sale_id !== saleId) continue;
        priorRequested += priorQty;
      }
      const allowedBefore = Math.min(priorRequested, allowedTotal);
      const allowedHere = Math.max(
        0,
        Math.min(qty, allowedTotal - allowedBefore),
      );
      const excess = qty - allowedHere;
      if (excess > 0) refundRestockExcessByRow.set(row, excess);
    }
  }
  if (reason === 'void_return' && typeof row.ref_id === 'string') {
    const ref = row.ref_id;
    const productId = String(row.product_id);
    const voidRow = rowInGroup(group, 'sale_voids', ref);
    const saleId = typeof voidRow?.sale_id === 'string' ? voidRow.sale_id : '';
    const soldLines = look.saleLinesBySale.get(saleId) ?? [];
    const groupSaleLines = linkedInGroup(
      group,
      'sale_lines',
      'sale_id',
      saleId,
    );
    let sold = 0;
    const seenLineIds = new Set<string>();
    for (const line of groupSaleLines) {
      const id = String(line.id ?? '');
      if (id !== '') seenLineIds.add(id);
      if (line.product_id === productId) sold += Number(line.qty_milli ?? 0);
    }
    for (const line of soldLines) {
      const id = String(line.id ?? '');
      if (id !== '' && seenLineIds.has(id)) continue;
      if (line.product_id === productId) sold += Number(line.qty_milli ?? 0);
    }
    const moved = movementsFor(ref, productId).reduce(
      (sum, movement) => sum + Number(movement.qty_delta_milli ?? 0),
      0,
    );
    assertWithinSource(sold, moved, 'in');
  }
}
