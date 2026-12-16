import { newId } from '@bikri/core';
import type { BikriDb, OutboxEntry } from '@bikri/db';
import { deviceInfo } from './localTenant.ts';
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
      const device = await deviceInfo(db);
      if (
        !device ||
        !owner ||
        owner.role !== 'owner' ||
        owner.active !== 1 ||
        owner.deleted_at !== null ||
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
    },
    { actor: ownerId, tables: writeScope('staff') },
  );
}
