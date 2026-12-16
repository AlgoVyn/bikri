import { businessDate } from '@bikri/core';
import { sha256Hex } from '../auth/crypto.ts';
import { type ApplyContext, type Lookups, Reject } from './applyOpsShared.ts';
import type { OpResult, PushOp } from './opSchema.ts';

// Only the first result carries this marker. Missing means a pre-1.2.40
// receipt, null means a transaction ineligible for sale recovery.
export type RejectedResult = OpResult & { sale_hash?: string | null };

const saleTables = new Set([
  'sales',
  'sale_lines',
  'stock_movements',
  'payments',
  'ledger_entries',
  'sale_voids',
  'audit_log',
]);

/** Reissuing op ids must not change the sale. Hash only the immutable document,
 * including its original timestamps, never the retry metadata or the new ids. */
export async function saleHash(ops: PushOp[]): Promise<string | undefined> {
  if (!ops.some((o) => o.tbl === 'sales' && o.kind === 'insert')) return;
  const rows = [];
  for (const op of ops) {
    if (op.kind !== 'insert' || !op.row || !saleTables.has(op.tbl)) return;
    const fields = Object.keys(op.row)
      .sort()
      .map((k) => [k, op.row?.[k]]);
    if (fields.some(([, v]) => v !== null && typeof v === 'object')) return;
    rows.push([op.tbl, op.created_at, fields]);
  }
  return sha256Hex(JSON.stringify(rows));
}

/** Only constructed after the same-device rejection and the owner have been checked. */
export type SaleRecovery = {
  owner: string;
  sale: PushOp;
  refresh: Set<string>;
};

export async function approvedSaleRecovery(
  ctx: ApplyContext,
  look: Lookups,
  ops: PushOp[],
  previous: RejectedResult[] | undefined,
): Promise<SaleRecovery | undefined> {
  const sale = ops.find((o) => o.sale_recovery);
  const approval = sale?.sale_recovery;
  if (!sale || !approval) return;
  const owner = look.staff.get(approval.approved_by);
  const ids = new Set(approval.rejected_op_ids);
  if (
    ctx.tenant.status !== 'active' ||
    ctx.device.kind !== 'till' ||
    ctx.device.revoked_at !== null ||
    !owner ||
    owner.role !== 'owner' ||
    owner.active !== 1 ||
    owner.deleted_at !== null ||
    sale.tbl !== 'sales' ||
    !sale.row ||
    sale.row.device_id !== ctx.device.id ||
    ops.some(
      (o) =>
        o !== sale &&
        (o.sale_recovery ||
          o.tbl === 'sales' ||
          (o.tbl === 'audit_log' && o.row?.action === 'sale_backdated')),
    ) ||
    !previous ||
    previous.length !== ops.length ||
    ids.size !== ops.length ||
    approval.rejected_op_ids.length !== ids.size ||
    new Set(previous.map((r) => r.op_id)).size !== ids.size ||
    ops.some((o) => ids.has(o.op_id)) ||
    previous.some(
      (r) =>
        r.result !== 'rejected' ||
        !ids.has(r.op_id) ||
        (r.error_code !== 'CONSTRAINT_FAILED' && r.error_code !== 'FORBIDDEN'),
    )
  )
    throw new Reject('FORBIDDEN');
  // Legacy receipts only carry op ids, so require approval by the selling owner.
  // A true backdate still needs the ordinary sale_backdated audit.
  const at = sale.created_at;
  if (
    at === undefined ||
    at < 0 ||
    at > ctx.now ||
    at !== sale.row.created_at ||
    (previous[0]?.sale_hash === undefined && sale.row.staff_id !== owner.id) ||
    sale.row.business_date !==
      businessDate(at, look.shop?.timezone || 'Asia/Karachi')
  )
    throw new Reject('FORBIDDEN');
  const hash = await saleHash(ops);
  if (
    !hash ||
    (previous[0]?.sale_hash !== undefined && previous[0].sale_hash !== hash)
  )
    throw new Reject('FORBIDDEN');
  return { owner: owner.id, sale, refresh: new Set() };
}
