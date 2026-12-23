import { assertSafeInteger, mulDivRound, sumSafe } from './money.ts';

const COSTED_REASONS: ReadonlySet<string> = new Set([
  'opening',
  'purchase',
  'received_godown',
  'received_local',
  'received_other',
]);

/** On hand is the sum of movement deltas (07 §5, §7). */
export function onHandMilli(deltas: readonly number[]): number {
  return sumSafe(deltas);
}

export interface StockValueInput {
  on_hand_milli: number;
  avg_cost: number;
  track_stock: 0 | 1 | boolean;
}

/** Stock value of tracked products, ignoring negative on-hand (07 §9). */
export function stockValuePaisa(products: readonly StockValueInput[]): number {
  let total = 0;
  for (const product of products) {
    assertSafeInteger(product.on_hand_milli, 'on_hand_milli');
    assertSafeInteger(product.avg_cost, 'avg_cost');
    if (product.avg_cost < 0) {
      throw new RangeError('avg_cost must be non-negative');
    }
    const tracked = product.track_stock === true || product.track_stock === 1;
    if (!tracked) {
      continue;
    }
    const held = Math.max(product.on_hand_milli, 0);
    total += mulDivRound(held, product.avg_cost, 1000);
    if (!Number.isSafeInteger(total))
      throw new RangeError('stock value exceeds safe integer range');
  }
  return total;
}

/** True for receipt reasons that carry a unit cost and move the average (07 §7). */
export function movementChangesAvgCost(reasonCode: string): boolean {
  return COSTED_REASONS.has(reasonCode);
}

/**
 * True for a server-authored negative adjustment that offsets an over-restock refund or
 * void movement (its `ref_type` is `refund`/`void` and `ref_id` names that document).
 * Manual stock fixes use `ref_type='adjustment'` with a null reference and are kept.
 */
export function isServerRestockCorrection(row: {
  reason_code?: unknown;
  qty_delta_milli?: unknown;
  ref_type?: unknown;
  ref_id?: unknown;
}): boolean {
  if (String(row.reason_code ?? '') !== 'entry_fix') return false;
  const qty = Number(row.qty_delta_milli ?? 0);
  if (!Number.isFinite(qty) || qty >= 0) return false;
  const refType = String(row.ref_type ?? '');
  const refId = row.ref_id;
  return (
    (refType === 'refund' || refType === 'void') &&
    typeof refId === 'string' &&
    refId !== ''
  );
}
