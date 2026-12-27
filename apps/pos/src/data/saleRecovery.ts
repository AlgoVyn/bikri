import { businessDate, newId, opRow } from '@bikri/core';
import type { BikriDb, OutboxEntry, SyncedRow } from '@bikri/db';
import type { DeviceInfo } from './localTenant.ts';
import { shopTimeZoneValue } from './shopTimeZone.ts';
import { writeAction, writeScope } from './write.ts';

const saleTables = new Set([
  'sales',
  'sale_lines',
  'stock_movements',
  'payments',
  'ledger_entries',
  'sale_voids',
  'audit_log',
]);

export type RecoveryGroup = { header: OutboxEntry; entries: OutboxEntry[] };

/** Preview only complete sale documents and their subsequent till closes. */
export function recoveryGroups(
  failed: OutboxEntry[],
  deviceId: string,
): RecoveryGroup[] {
  const groups = new Map<string, OutboxEntry[]>();
  for (const entry of [...failed].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    const entries = groups.get(entry.tx_id) ?? [];
    entries.push(entry);
    groups.set(entry.tx_id, entries);
  }
  const result: RecoveryGroup[] = [];
  const cashTimes: number[] = [];
  const closeEnds = new Set<number>();
  for (const entries of groups.values()) {
    if (
      entries.some(
        (e) =>
          e.status !== 'failed' ||
          e.kind !== 'insert' ||
          !e.row ||
          e.seq === undefined ||
          e.recovery ||
          (e.last_error !== 'CONSTRAINT_FAILED' &&
            e.last_error !== 'FORBIDDEN'),
      )
    )
      continue;
    const headers = entries.filter(
      (e) => e.tbl === 'sales' || e.tbl === 'day_closes',
    );
    const header = headers[0];
    if (headers.length !== 1 || !header || header.row?.device_id !== deviceId)
      continue;
    if (header.tbl === 'sales') {
      if (
        !entries.some((e) => e.tbl === 'sale_lines') ||
        entries.some(
          (e) => !saleTables.has(e.tbl) || e.row?.action === 'sale_backdated',
        )
      )
        continue;
      for (const entry of entries) {
        if (
          entry.tbl === 'payments' &&
          entry.row?.method === 'cash' &&
          entry.row.device_id === deviceId &&
          typeof entry.row.created_at === 'number'
        )
          cashTimes.push(entry.row.created_at);
      }
    } else {
      // Include only a drawer missing these cash rows, then any continuation
      // of that drawer. Leave unrelated failed closes for individual review.
      const { period_start: start, period_end: end } = header.row;
      if (
        typeof start !== 'number' ||
        typeof end !== 'number' ||
        (!closeEnds.has(start) &&
          !cashTimes.some((at) => at > start && at <= end)) ||
        header.last_error !== 'CONSTRAINT_FAILED' ||
        entries.some(
          (e) =>
            e !== header &&
            (e.tbl !== 'audit_log' ||
              e.row?.action !== 'day_close_difference' ||
              e.row.entity_id !== header.row_id),
        )
      )
        continue;
      closeEnds.add(end);
    }
    result.push({ header, entries });
  }
  return result;
}

/** Change transport ids only. The original sequence keeps sales before voids
 * and payments before closes, even if sync splits the queue across pushes. */
export async function recoverSales(
  db: BikriDb,
  ownerId: string,
  reviewed: RecoveryGroup[],
) {
  await writeAction(
    db,
    async (w) => {
      const owner = await w.table('staff').get(ownerId);
      const deviceKv = await w
        .table<{ key: string; value?: DeviceInfo }, string>('kv')
        .get('device');
      const device = deviceKv?.value?.id ? deviceKv.value : null;
      if (
        !device ||
        !owner ||
        owner.role !== 'owner' ||
        owner.active !== 1 ||
        owner.deleted_at ||
        !reviewed.length
      )
        throw new Error('FORBIDDEN');
      const outbox = w.table<OutboxEntry, number>('outbox');
      const current = await outbox
        .where('tx_id')
        .anyOf(reviewed.map((g) => g.header.tx_id))
        .toArray();
      const groups = recoveryGroups(current, device.id);
      const ids = reviewed.flatMap((g) => g.entries.map((e) => e.op_id));
      if (
        current.length !== ids.length ||
        groups.length !== reviewed.length ||
        groups.flatMap((g) => g.entries).some((e, i) => e.op_id !== ids[i])
      )
        throw new Error('OUTBOX_CHANGED');
      await outbox.bulkPut(
        groups.flatMap(({ entries }) =>
          entries.map((entry) => ({
            ...entry,
            op_id: newId(),
            attempts: 0,
            last_error: undefined,
            sending_at: undefined,
            claim_token: undefined,
            status: 'pending' as const,
            sale_recovery:
              entry.tbl === 'sales'
                ? {
                    approved_by: ownerId,
                    rejected_op_ids: entries.map((e) => e.op_id),
                  }
                : undefined,
          })),
        ),
      );
      w.markMutated();
    },
    { actor: ownerId, tables: writeScope('staff') },
  );
}

const DEFAULT_REPLACEMENT_REASON =
  'Replacement sale confirmed after void conflict';

/** The winning void is already on the server. An owner may submit the
 * replacement as a regular sale, with normal pricing and permission checks. */
export async function retryReplacementSale(
  db: BikriDb,
  ownerId: string,
  reviewed: OutboxEntry,
  reason = DEFAULT_REPLACEMENT_REASON,
) {
  await writeAction(
    db,
    async (w) => {
      const owner = await w.table('staff').get(ownerId);
      if (
        owner?.role !== 'owner' ||
        owner.active !== 1 ||
        owner.deleted_at != null
      )
        throw new Error('FORBIDDEN');
      const outbox = w.table<OutboxEntry, number>('outbox');
      const entries = await outbox
        .where('tx_id')
        .equals(reviewed.tx_id)
        .toArray();
      const sale = entries.find((e) => e.tbl === 'sales');
      if (
        !sale ||
        sale.op_id !== reviewed.op_id ||
        !sale.row?.replaces_sale_id ||
        !entries.some(
          (e) => e.tbl === 'sale_lines' && e.row?.sale_id === sale.row_id,
        ) ||
        entries.some(
          (e) =>
            e.status !== 'failed' ||
            e.last_error !== 'SALE_VOID_CONFLICT' ||
            e.tbl === 'sale_voids',
        )
      )
        throw new Error('OUTBOX_CHANGED');
      if (entries.some((entry) => typeof entry.seq !== 'number'))
        throw new Error('OUTBOX_CHANGED');
      const ordered = [...entries].sort(
        (a, b) => (a.seq as number) - (b.seq as number),
      );
      const txId = newId();
      const updated: OutboxEntry[] = ordered.map((e) => ({
        ...e,
        op_id: newId(),
        tx_id: txId,
        row: e === sale ? { ...sale.row, replaces_sale_id: null } : e.row,
        sale_recovery: undefined,
        status: 'pending' as const,
        attempts: 0,
        last_error: undefined,
        sent_at: undefined,
      }));
      const saleRow = sale.row as SyncedRow;
      const hasBackdatedAudit = entries.some(
        (entry) =>
          entry.tbl === 'audit_log' &&
          entry.row?.action === 'sale_backdated' &&
          entry.row?.entity === 'sales' &&
          entry.row?.entity_id === sale.row_id,
      );
      const businessDateValue =
        typeof saleRow.business_date === 'string' ? saleRow.business_date : '';
      const shop = await w.table<SyncedRow, string>('shop').get('shop');
      const today = businessDate(w.now, shopTimeZoneValue(shop));
      // A partial legacy/test row may carry no business_date; only a dated
      // sale that differs from today needs the backdate audit.
      if (
        !hasBackdatedAudit &&
        businessDateValue !== '' &&
        businessDateValue !== today
      ) {
        // Keep the original business date. After a later-day pull the server's
        // backdate guard needs a sale_backdated audit in this same transaction.
        const attributedStaffId =
          typeof saleRow.staff_id === 'string' ? saleRow.staff_id : '';
        const deviceId =
          typeof saleRow.device_id === 'string' ? saleRow.device_id : '';
        const auditReason = reason.trim().slice(0, 120);
        if (attributedStaffId === '' || deviceId === '' || auditReason === '')
          throw new Error('OUTBOX_CHANGED');
        // The retained entries came from one contiguous outbox transaction and at
        // least one reversal entry was deleted, leaving a gap. Reuse a gap so the
        // new audit op stays contiguous with the retried transaction for batching.
        const minSeq = ordered[0]?.seq as number;
        const maxSeq = ordered.at(-1)?.seq as number;
        const occupiedEntries = await outbox
          .where(':id')
          .between(minSeq, maxSeq, true, true)
          .toArray();
        if (occupiedEntries.some((entry) => entry.tx_id !== reviewed.tx_id))
          throw new Error('OUTBOX_CHANGED');
        const occupied = new Set(
          occupiedEntries
            .map((entry) => entry.seq)
            .filter((seq): seq is number => typeof seq === 'number'),
        );
        let auditSeq: number | undefined;
        if ((await outbox.get(maxSeq + 1)) === undefined) auditSeq = maxSeq + 1;
        else {
          for (let seq = minSeq; seq < maxSeq; seq += 1) {
            if (!occupied.has(seq)) {
              auditSeq = seq;
              break;
            }
          }
          if (
            auditSeq === undefined &&
            minSeq > 1 &&
            (await outbox.get(minSeq - 1)) === undefined
          )
            auditSeq = minSeq - 1;
        }
        if (auditSeq === undefined) throw new Error('OUTBOX_CHANGED');
        const auditId = newId(w.now);
        const auditRow: SyncedRow = {
          id: auditId,
          action: 'sale_backdated',
          entity: 'sales',
          entity_id: sale.row_id,
          before_json: null,
          after_json: JSON.stringify({
            attributed_staff_id: attributedStaffId,
            business_date: businessDateValue,
            reason: auditReason,
            recorded_at: w.now,
          }),
          device_id: deviceId,
          staff_id: ownerId,
          created_at: w.now,
        };
        await w.table<SyncedRow, string>('audit_log').add(auditRow);
        updated.push({
          seq: auditSeq,
          op_id: newId(w.now),
          tx_id: txId,
          tbl: 'audit_log',
          kind: 'insert',
          row_id: auditId,
          row: opRow('audit_log', auditRow),
          created_at: w.now,
          status: 'pending',
          attempts: 0,
        });
      }
      const localSale = await w
        .table<SyncedRow, string>('sales')
        .get(sale.row_id);
      if (localSale)
        await w
          .table<SyncedRow, string>('sales')
          .update(sale.row_id, { replaces_sale_id: null });
      await outbox.bulkPut(updated);
      w.markMutated();
    },
    {
      actor: ownerId,
      tables: writeScope('staff', 'sales', 'audit_log', 'shop'),
    },
  );
}
