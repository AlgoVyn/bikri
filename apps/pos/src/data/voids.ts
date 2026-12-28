import { businessDate, type Role } from '@bikri/core';
import type { BikriDb, DexieTableName, MasterRow, SyncedRow } from '@bikri/db';
import type { Table } from 'dexie';
import { recordVoidSold } from '../state/catalogue.ts';
import type { LedgerContext } from './products.ts';
import { shopTimeZoneValue } from './shopTimeZone.ts';
import {
  computeVoid,
  VoidNotAllowedError,
  writeVoidRows,
} from './voidWrite.ts';
import { writeAction } from './write.ts';

export {
  computeVoid,
  VoidNotAllowedError,
  type VoidPlan,
  writeVoidRows,
} from './voidWrite.ts';

/** Stores a void may touch; narrower than `db.tables`. */
const VOID_WRITE_TABLES = [
  'outbox',
  'pull_shadow',
  'kv',
  'sales',
  'sale_lines',
  'sale_voids',
  'refunds',
  'payments',
  'ledger_entries',
  'stock_movements',
  'stock_levels',
  'party_balances',
  'audit_log',
  'products',
  'staff',
  'shop',
] as const satisfies readonly DexieTableName[];

export type VoidBlocker =
  | 'refunded'
  | 'voided'
  | 'same_day'
  | 'forbidden'
  | null;

/** Whether this staff may void this bill, mirroring the server rules (04 §5, 05 §5). */
export function voidBlocker(
  detail: { sale: SyncedRow; refunds: readonly unknown[] },
  role: Role,
  today: string,
  allowed: boolean,
  override = false,
): VoidBlocker {
  if (detail.sale.status === 'void') return 'voided';
  if (detail.refunds.length > 0) return 'refunded';
  // An earlier-day void is an owner's action. Check it before the permission gate:
  // a cashier without `sale.void` must be offered an owner approval, not a flat
  // "forbidden" (POS-H3).
  if (
    role !== 'owner' &&
    !override &&
    String(detail.sale.business_date) !== today
  )
    return 'same_day';
  if (!allowed && !override) return 'forbidden';
  return null;
}

export type VoidInput = {
  voidId: string;
  saleId: string;
  reason: string;
  override?: { approved_by: string } | null;
};

/** Void recipe (02 §5): one Dexie transaction with the reversing rows and their outbox ops. */
export async function voidSale(
  db: BikriDb,
  input: VoidInput,
  ctx: LedgerContext,
  now = Date.now(),
): Promise<{ voidRow: SyncedRow; created: boolean }> {
  const existing = await db.sale_voids
    .where('sale_id')
    .equals(input.saleId)
    .first();
  if (existing) return { voidRow: existing, created: false };
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 120)
    throw new VoidNotAllowedError('reason');
  let voidedToday = '';
  const voidedRows: { sale: SyncedRow; lines: SyncedRow[] }[] = [];
  const voidRow = await writeAction(
    db,
    async (w) => {
      const plan = await computeVoid(w, input.saleId, {
        staffId: ctx.staff_id,
        approvedBy: input.override?.approved_by ?? null,
        now,
      });
      const shop = await (w.table('shop') as Table<MasterRow>).get('shop');
      const timeZone = shopTimeZoneValue(shop);
      voidedToday = businessDate(now, timeZone);
      voidedRows.push({ sale: plan.sale, lines: plan.lines });
      return writeVoidRows(w, plan, ctx, {
        voidId: input.voidId,
        reason,
        timeZone,
        override: input.override,
      });
    },
    { now, actor: ctx.staff_id, tables: VOID_WRITE_TABLES },
  );
  for (const voided of voidedRows)
    recordVoidSold(voided.sale, voided.lines, voidedToday, now);
  return { voidRow, created: true };
}
