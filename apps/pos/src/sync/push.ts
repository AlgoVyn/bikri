/** Outbox push (03 §3, §4.1): seq order, ≤ 200 ops and ≤ 512 KB per batch, cut between transactions. */
import {
  APP_VERSION,
  CLIENT_SCHEMA_VERSION,
  isLedgerTable,
  newId,
} from '@bikri/core';
import type {
  BikriDb,
  DexieTableName,
  OutboxEntry,
  SyncedRow,
} from '@bikri/db';
import type { Table, Transaction } from 'dexie';
import { rebuildCaches } from '../data/caches.ts';
import { setRuntimeKv } from '../data/kv.ts';
import { deviceInfo } from '../data/localTenant.ts';
import { clearSearchCache } from '../data/search.ts';
import { clearSoldCache, invalidateWarmCatalogue } from '../state/catalogue.ts';
import { jsonBytes, MAX_BATCH_OPS, nextTxBatch } from './chunk.ts';
import { tillRequest } from './client.ts';
import { withSyncLock } from './lock.ts';
import { readOutboxCounts } from './outbox.ts';
import { applyStatus, type StatusPayload } from './status.ts';

export { MAX_BATCH_BYTES, MAX_BATCH_OPS } from './chunk.ts';

export type WireOp = {
  op_id: string;
  tx_id: string;
  tbl: string;
  kind: 'insert' | 'upsert' | 'delete';
  row?: Record<string, unknown>;
  row_id?: string;
  base_rev?: number;
  changed_fields?: string[];
  updated_by?: string | null;
  created_at?: number;
};

export function toWire(e: OutboxEntry): WireOp {
  if (e.kind === 'delete') {
    return {
      op_id: e.op_id,
      tx_id: e.tx_id,
      tbl: e.tbl,
      kind: 'delete',
      row_id: e.row_id,
      base_rev: e.base_rev ?? 0,
      updated_by: e.updated_by ?? null,
      created_at: e.created_at,
    };
  }
  if (e.kind === 'upsert') {
    return {
      op_id: e.op_id,
      tx_id: e.tx_id,
      tbl: e.tbl,
      kind: 'upsert',
      row: e.row ?? {},
      base_rev: e.base_rev ?? 0,
      changed_fields: e.changed_fields ?? [],
      created_at: e.created_at,
    };
  }
  return {
    op_id: e.op_id,
    tx_id: e.tx_id,
    tbl: e.tbl,
    kind: 'insert',
    row: e.row ?? {},
    created_at: e.created_at,
  };
}

/** The next batch: whole transactions only (a single oversized transaction is still sent alone). */
export function nextBatch(pending: OutboxEntry[]): OutboxEntry[] {
  return nextTxBatch(pending, (entry) => jsonBytes(toWire(entry)));
}

type PushResponse = {
  results: {
    op_id: string;
    result: 'applied' | 'conflict_merged' | 'rejected';
    error_code?: string;
    server_rev?: number;
  }[];
  server_time: number;
  latest_seq: number;
} & StatusPayload;

type PushResult = PushResponse['results'][number];

export type PushOutcome = {
  sent: number;
  applied: number;
  rejected: number;
  serverTime: number | null;
};

/** A claim older than this was left by a crashed/closed tab, not a live request. */
const CLAIM_STALE_MS = 2 * 60_000;

/**
 * Returns only our own claim to `pending`. A row claimed by another tab (a reclaimer
 * after `CLAIM_STALE_MS`) keeps that tab's claim: undoing it would reopen an op the
 * other tab is already sending, and a late second response could resurrect it.
 */
async function releaseClaims(
  db: BikriDb,
  seqs: readonly number[],
  claimToken: string,
): Promise<void> {
  if (seqs.length === 0) return;
  await db.outbox
    .where('seq')
    .anyOf([...seqs])
    .modify((entry) => {
      if (entry.status !== 'sending' || entry.claim_token !== claimToken)
        return;
      entry.status = 'pending';
      entry.sending_at = undefined;
      entry.claim_token = undefined;
    });
}

/**
 * Pushes every pending op. Throws SyncHttpError / OfflineError for the engine to handle.
 * A cross-tab lock stops two tills from claiming and sending dependent transactions
 * out of order; it is the same lock a pull/snapshot/restore takes (POS-M1), so a
 * restore clear cannot run while this push has `sending` ops in flight. The server is
 * still idempotent when a lock is unavailable.
 */
export async function pushAll(
  db: BikriDb,
  maxRounds = 20,
): Promise<PushOutcome> {
  return withSyncLock(db, (exclusive) =>
    pushAllUnlocked(db, maxRounds, exclusive),
  );
}

async function pushAllUnlocked(
  db: BikriDb,
  maxRounds = 20,
  exclusive = false,
): Promise<PushOutcome> {
  const device = await deviceInfo(db);
  const out: PushOutcome = {
    sent: 0,
    applied: 0,
    rejected: 0,
    serverTime: null,
  };
  if (!device) return out;
  // A reload, a closed tab or a stopped engine can leave rows in `sending` forever. That
  // is not just a delay: pending ops behind them would be sent without their
  // prerequisites (a product before its owner staff row is a real example), so the server
  // would reject them. A second push of the same op is safe: the server answers from
  // `applied_tx`, and this tab then settles the row itself.
  // Two indexed counts keep an idle poll out of a readwrite transaction: with nothing
  // pending or sending there is nothing to reclaim and nothing to send.
  const { pending: pendingCount, sending: sendingCount } =
    await readOutboxCounts(db);
  if (pendingCount === 0 && sendingCount === 0) return out;
  if (sendingCount > 0) {
    if (exclusive) {
      // The Web Lock proves no other tab is pushing, so every claim is orphaned (ours from
      // before a reload included); reclaim all of them, not just old ones.
      await db.outbox.where('status').equals('sending').modify({
        status: 'pending',
        sending_at: undefined,
        claim_token: undefined,
      });
    } else {
      // No cross-tab lock: only reclaim a claim older than a live request. If a fresh
      // `sending` row remains, stop instead of leapfrogging newer `pending` ops past their
      // unclaimed prerequisite.
      const staleBefore = Date.now() - CLAIM_STALE_MS;
      await db.outbox
        .where('status')
        .equals('sending')
        .filter((entry) => (entry.sending_at ?? 0) < staleBefore)
        .modify({
          status: 'pending',
          sending_at: undefined,
          claim_token: undefined,
        });
      if ((await db.outbox.where('status').equals('sending').count()) > 0)
        return out;
    }
  }
  for (let round = 0; round < maxRounds; round += 1) {
    let batch: OutboxEntry[] = [];
    let seqs: number[] = [];
    let claimToken = '';
    // Read, choose the batch and claim it in one transaction. A later edit must see
    // `sending` and create a fresh op instead of coalescing into the payload we send.
    await db.transaction('rw', db.outbox, async () => {
      // [status+seq] keeps this bounded: an offline backlog used to load and sort every
      // pending row (full payloads) on every round, even though one batch sends at most
      // 200 ops. The extra window covers transaction boundaries.
      const pending = await db.outbox
        .where('[status+seq]')
        .between(['pending', -Infinity], ['pending', Infinity])
        .limit(MAX_BATCH_OPS + 200)
        .toArray();
      if (pending.length === 0) return;
      batch = nextBatch(pending);
      seqs = batch
        .map((entry) => entry.seq)
        .filter((seq): seq is number => seq !== undefined);
      claimToken = newId();
      const now = Date.now();
      // The batch already holds the full rows; rewriting them avoids re-reading 200
      // outbox rows inside `modify` (M13).
      await db.outbox.bulkPut(
        batch.map((entry) => ({
          ...entry,
          status: 'sending',
          sending_at: now,
          sent_at: now,
          claim_token: claimToken,
        })),
      );
    });
    if (batch.length === 0) break;
    let res: PushResponse;
    try {
      res = await tillRequest<PushResponse>(db, '/sync/push', {
        method: 'POST',
        json: {
          device_id: device.id,
          schema_version: CLIENT_SCHEMA_VERSION,
          app_version: APP_VERSION,
          ops: batch.map(toWire),
        },
      });
    } catch (error) {
      // A transport error leaves the ops pending for the next tick; a mutation made while this
      // request was in flight must not coalesce into them. A tab that reclaimed this claim
      // while the request was in flight owns the row now: only undo our own claim.
      await releaseClaims(db, seqs, claimToken);
      throw error;
    }
    out.sent += batch.length;
    out.serverTime = res.server_time;
    const bySeq = new Map(batch.map((e) => [e.op_id, e]));
    // Every table in the batch, including ledger tables: the settle reads an applied
    // op's local row when a newer op is still pending. Dexie throws if a table is used
    // outside the transaction scope.
    // Ledger rows are only deleted from the outbox; they never use pull_shadow.
    const batchTables = [
      ...new Set(
        batch
          .filter((entry) => !isLedgerTable(entry.tbl))
          .map((entry) => db.table(entry.tbl)),
      ),
    ];
    await db.transaction(
      'rw',
      [db.outbox, db.pull_shadow, db.kv, db.kv_runtime, ...batchTables],
      async () => {
        const answered = new Set(res.results.map((r) => r.op_id));
        const settle = batch.filter((entry) => entry.seq !== undefined);
        const currentRows = (await db.outbox.bulkGet(
          settle.map((entry) => entry.seq as number),
        )) as (OutboxEntry | undefined)[];
        const currentBySeq = new Map<number, OutboxEntry>();
        settle.forEach((entry, index) => {
          const row = currentRows[index];
          if (row && entry.seq !== undefined) currentBySeq.set(entry.seq, row);
        });
        const appliedSeqs: number[] = [];
        const rejectedRows: OutboxEntry[] = [];
        const masterApplied: { entry: OutboxEntry; result: PushResult }[] = [];
        for (const r of res.results) {
          const entry = bySeq.get(r.op_id);
          if (entry?.seq === undefined) continue;
          const current = currentBySeq.get(entry.seq);
          // Another tab may have reclaimed this row (or it changed) while the request
          // was in flight; only the claim owner may settle it.
          if (
            current === undefined ||
            current.op_id !== r.op_id ||
            current.claim_token !== claimToken
          )
            continue;
          if (r.result === 'rejected') {
            out.rejected += 1;
            rejectedRows.push({
              ...current,
              status: 'failed',
              last_error: r.error_code ?? 'REJECTED',
              sending_at: undefined,
              claim_token: undefined,
              attempts: entry.attempts + 1,
            });
          } else {
            out.applied += 1;
            appliedSeqs.push(entry.seq);
            if (!isLedgerTable(entry.tbl))
              masterApplied.push({ entry, result: r });
          }
        }
        if (appliedSeqs.length > 0) await db.outbox.bulkDelete(appliedSeqs);
        // Settle master shadows before writing the rejected followers: a pending
        // follower must still count as "newer" or its pre-delete shadow is lost.
        // Preload the three lookups the loop needs; per-op gets made a 200-product
        // bulk edit ~600 sequential IDB calls.
        const masterKey = (tbl: string, id: string) => `${tbl}\u0000${id}`;
        const masterKeys = masterApplied.map(
          ({ entry }) => [entry.tbl, entry.row_id] as [string, string],
        );
        const liveByKey = new Map<string, Record<string, unknown>>();
        const idsByTable = new Map<string, string[]>();
        for (const { entry } of masterApplied) {
          const ids = idsByTable.get(entry.tbl) ?? [];
          if (!ids.includes(entry.row_id)) ids.push(entry.row_id);
          idsByTable.set(entry.tbl, ids);
        }
        for (const [tbl, ids] of idsByTable) {
          const rows = await db.table(tbl).bulkGet(ids);
          rows.forEach((row, index) => {
            if (row)
              liveByKey.set(
                masterKey(tbl, ids[index] as string),
                row as Record<string, unknown>,
              );
          });
        }
        const shadowRows = await db.pull_shadow.bulkGet(masterKeys);
        const shadowByKey = new Map<
          string,
          NonNullable<(typeof shadowRows)[number]>
        >();
        shadowRows.forEach((shadow, index) => {
          if (shadow !== undefined) {
            const [tbl, id] = masterKeys[index] as [string, string];
            shadowByKey.set(masterKey(tbl, id), shadow);
          }
        });
        const newerByKey = new Map<string, number>();
        if (masterKeys.length > 0) {
          const followers = await db.outbox
            .where('[tbl+row_id]')
            .anyOf(masterKeys)
            .toArray();
          for (const follower of followers) {
            if (follower.status !== 'pending' && follower.status !== 'sending')
              continue;
            const key = masterKey(follower.tbl, follower.row_id);
            newerByKey.set(key, (newerByKey.get(key) ?? 0) + 1);
          }
        }
        type ShadowRow = NonNullable<(typeof shadowRows)[number]>;
        // One flush per store at the end: a 200-product batch used to wait for ~600
        // sequential IDB requests (put/delete/update) inside the settle transaction.
        const shadowChanges = new Map<
          string,
          { put?: ShadowRow; delete?: [string, string] }
        >();
        const rowPuts = new Map<string, Map<string, Record<string, unknown>>>();
        const queueShadowPut = (row: ShadowRow): void => {
          shadowChanges.set(masterKey(row.tbl, row.id), { put: row });
        };
        const queueShadowDelete = (tbl: string, id: string): void => {
          shadowChanges.set(masterKey(tbl, id), { delete: [tbl, id] });
        };
        const queueRowPut = (
          tbl: string,
          id: string,
          row: Record<string, unknown>,
        ): void => {
          let rows = rowPuts.get(tbl);
          if (rows === undefined) {
            rows = new Map();
            rowPuts.set(tbl, rows);
          }
          rows.set(id, row);
        };
        for (const { entry, result: r } of masterApplied) {
          const key = masterKey(entry.tbl, entry.row_id);
          // A newer op for the same row may still be pending (for example one queued
          // while this request was in flight). Its restore point is the row the server
          // just accepted, not the older shadow; delete the shadow if we cannot replace it.
          const newer = newerByKey.get(key) ?? 0;
          if (newer > 0) {
            // Keep a restore point for the newer op. For an applied upsert, replace it
            // with the row the server now has; for a delete or a field merge, keep the
            // shadow the newer op recorded when it was queued.
            if (r.result === 'applied' && entry.row) {
              // Keep the server-managed columns (avg_cost, sales.status, …) and the
              // fields this op never carried from the pre-edit shadow. Reading them
              // from the live row would pick up a newer local transaction (for
              // example a delivery's avg_cost) that the server has not accepted yet
              // and make it the restore point (POS-H1).
              const local = liveByKey.get(key);
              const existing = shadowByKey.get(key);
              const settledRev = Number(r.server_rev ?? 0);
              if (
                !(
                  existing?.source === 'server' &&
                  Number(existing.row.rev ?? 0) > settledRev
                )
              ) {
                const next = {
                  tbl: entry.tbl,
                  id: entry.row_id,
                  source: 'local' as const,
                  row: {
                    ...(existing?.row ?? local ?? {}),
                    ...entry.row,
                    id: entry.row_id,
                    rev: r.server_rev ?? existing?.row.rev ?? local?.rev ?? 0,
                  } as Record<string, unknown>,
                };
                queueShadowPut(next);
                shadowByKey.set(key, next);
              }
            }
          } else {
            const shadow = shadowByKey.get(key);
            if (shadow?.source === 'server') {
              // A pull parked a newer server row while this local op was pending.
              // The cursor is already past that change, so apply it now; deleting the
              // shadow would strand the till on stale fields/rev until another edit.
              const local = liveByKey.get(key);
              const localRev = Number(local?.rev ?? 0);
              const shadowRev = Number(shadow.row.rev ?? 0);
              // Only apply a shadow that is at least the revision this push
              // produced. An older pre-merge pull is stale; the follow-up pull
              // fetches the merged row.
              const serverRev =
                typeof r.server_rev === 'number' ? r.server_rev : shadowRev;
              if (local && shadowRev > localRev && shadowRev >= serverRev) {
                liveByKey.set(key, shadow.row as Record<string, unknown>);
                queueRowPut(entry.tbl, entry.row_id, shadow.row);
              }
            }
            queueShadowDelete(entry.tbl, entry.row_id);
            shadowByKey.delete(key);
          }
          // Keep the local optimistic revision current; otherwise the next edit of
          // this row would use a stale base_rev and be needlessly field-merged.
          // Only a plain applied result proves the local row equals the server row.
          // A field merge keeps fields from the other device; adopting its revision
          // here would let the next edit overwrite that device's field with our stale
          // copy. Keep the old base revision until the merged row is pulled. This is
          // deliberate: do not update `rev` on `conflict_merged` (POS-H1).
          if (
            r.result === 'applied' &&
            typeof r.server_rev === 'number' &&
            Number.isSafeInteger(r.server_rev)
          ) {
            // A newer server shadow applied above may already carry a higher revision
            // (another tab pulled `rev: 3` while this push produced `rev: 2`); never
            // downgrade, or the next edit triggers a spurious field merge.
            const current = liveByKey.get(key);
            if (
              current !== undefined &&
              r.server_rev > Number(current.rev ?? 0)
            ) {
              const merged = { ...current, rev: r.server_rev };
              liveByKey.set(key, merged);
              queueRowPut(entry.tbl, entry.row_id, merged);
            }
          }
        }
        for (const [tbl, rows] of rowPuts) {
          if (rows.size > 0) await db.table(tbl).bulkPut([...rows.values()]);
        }
        const shadowPuts: ShadowRow[] = [];
        const shadowDeletes: [string, string][] = [];
        for (const change of shadowChanges.values()) {
          if (change.put !== undefined) shadowPuts.push(change.put);
          else if (change.delete !== undefined)
            shadowDeletes.push(change.delete);
        }
        if (shadowPuts.length > 0) await db.pull_shadow.bulkPut(shadowPuts);
        if (shadowDeletes.length > 0)
          await db.pull_shadow.bulkDelete(shadowDeletes);
        if (rejectedRows.length > 0) await db.outbox.bulkPut(rejectedRows);
        const pendingRows: OutboxEntry[] = [];
        for (const entry of batch) {
          if (entry.seq === undefined || answered.has(entry.op_id)) continue;
          const current = currentBySeq.get(entry.seq);
          // Another tab may have reclaimed this row while the request was in flight;
          // it owns the claim now and the server never answered this attempt.
          if (
            current?.status !== 'sending' ||
            current.claim_token !== claimToken
          )
            continue;
          pendingRows.push({
            ...current,
            status: 'pending',
            sending_at: undefined,
            claim_token: undefined,
          });
        }
        if (pendingRows.length > 0) await db.outbox.bulkPut(pendingRows);
        await setRuntimeKv(db, 'last_push_at', Date.now());
      },
    );
    await applyStatus(db, res);
    // Nothing processed (call budget on the server): stop, retry on the next tick.
    if (res.results.length === 0) break;
  }
  return out;
}

/** Failed ops: Retry re-queues the whole failed action with fresh op ids; Discard (owner) drops it. */
export async function retryFailed(db: BikriDb, seqs: number[]): Promise<void> {
  await db.transaction('rw', db.outbox, async () => {
    const picked = await db.outbox.where('seq').anyOf(seqs).toArray();
    const txIds = new Set(
      picked
        .filter((entry) => entry.status === 'failed')
        .map((entry) => entry.tx_id),
    );
    if (txIds.size === 0) return;
    // `tx_id` (Dexie V14) reads one rejected transaction instead of the whole queue.
    const entries = (
      await db.outbox
        .where('tx_id')
        .anyOf([...txIds])
        .toArray()
    ).filter((entry) => entry.status === 'failed' && entry.seq !== undefined);
    if (entries.length === 0) return;
    await db.outbox.bulkPut(
      entries.map((entry) => ({
        ...entry,
        // The server caches rejected transaction results in applied_tx; a new id makes Retry meaningful.
        op_id: newId(),
        status: 'pending' as const,
        attempts: 0,
        last_error: undefined,
      })),
    );
  });
}

/**
 * Recomputes the `sales.status` cache for documents whose refund/void rows were
 * discarded. The status is normally changed in the same transaction as the refund or
 * void (03 §6); discarding one reverses that change but leaves the cache behind.
 */
async function recomputeDiscardedStatuses(
  tx: Transaction,
  saleIds: ReadonlySet<string>,
): Promise<void> {
  for (const saleId of saleIds) {
    const sales = tx.table('sales') as Table<SyncedRow, string>;
    const sale = await sales.get(saleId);
    if (!sale) continue;
    const voided = await tx
      .table('sale_voids')
      .where('sale_id')
      .equals(saleId)
      .count();
    if (voided > 0) {
      if (sale.status !== 'void')
        await sales.update(saleId, { status: 'void' });
      continue;
    }
    const refunds = (await tx
      .table('refunds')
      .where('sale_id')
      .equals(saleId)
      .toArray()) as SyncedRow[];
    const saleLines = (await tx
      .table('sale_lines')
      .where('sale_id')
      .equals(saleId)
      .toArray()) as SyncedRow[];
    const refundIds = refunds.map((refund) => String(refund.id));
    const refundedByLine = new Map<string, number>();
    if (refundIds.length > 0) {
      const lines = (await tx
        .table('refund_lines')
        .where('refund_id')
        .anyOf(refundIds)
        .toArray()) as SyncedRow[];
      for (const line of lines) {
        const key = String(line.sale_line_id);
        refundedByLine.set(
          key,
          (refundedByLine.get(key) ?? 0) + Number(line.qty_milli ?? 0),
        );
      }
    }
    // A sale cannot hold a void and a refund at once, so a discarded void leaves no
    // rows here and the bill returns to paid (or to its remaining refunds). `refunded`
    // means every line's refunded quantity equals its sold quantity (02 §4).
    const fullyRefunded =
      saleLines.length > 0 &&
      saleLines.every(
        (line) =>
          (refundedByLine.get(String(line.id)) ?? 0) >=
          Number(line.qty_milli ?? 0),
      );
    const status = fullyRefunded
      ? 'refunded'
      : refunds.length > 0
        ? 'part_refunded'
        : 'paid';
    if (sale.status !== status) await sales.update(saleId, { status });
  }
}

export async function discardFailed(
  db: BikriDb,
  seqs: number[],
): Promise<void> {
  let ledgerChanged = false;
  const failed = (await db.outbox.where('seq').anyOf(seqs).toArray()).filter(
    (entry) => entry.status === 'failed',
  );
  if (failed.length === 0) return;
  // A rejected document is one transaction. Remove every still-queued row of that transaction
  // (queued child lines included), not just the row the UI happened to show.
  const txIds = new Set(failed.map((e) => e.tx_id));
  const entries = await db.outbox
    .where('tx_id')
    .anyOf([...txIds])
    .toArray();
  const scope = new Set<DexieTableName>([
    'outbox',
    'pull_shadow',
    'sales',
    'sale_voids',
    'refunds',
    'sale_lines',
    'refund_lines',
  ]);
  for (const entry of entries) scope.add(entry.tbl);
  await db.transaction('rw', [...scope], async (tx) => {
    const saleIds = new Set<string>();
    const deleteSeqs: number[] = [];
    const ledgerDeletes = new Map<string, string[]>();
    // A newer action may still be waiting for the same row. Restoring an older shadow
    // would then overwrite that newer local edit, so leave the row for its own op.
    const otherCache = new Map<string, boolean>();
    const hasOther = async (tbl: string, rowId: string): Promise<boolean> => {
      const key = `${tbl}:${rowId}`;
      const cached = otherCache.get(key);
      if (cached !== undefined) return cached;
      const found = await db.outbox
        .where('[tbl+row_id]')
        .equals([tbl, rowId])
        .filter((entry) => !txIds.has(entry.tx_id))
        .count();
      const value = found > 0;
      otherCache.set(key, value);
      return value;
    };
    for (const e of entries) {
      if (e.seq === undefined) continue;
      deleteSeqs.push(e.seq);
      if (isLedgerTable(e.tbl)) {
        if (e.tbl === 'refunds' || e.tbl === 'sale_voids') {
          const row = await db.table(e.tbl).get(e.row_id);
          if (row && typeof row.sale_id === 'string') saleIds.add(row.sale_id);
        }
        if (!(await hasOther(e.tbl, e.row_id))) {
          const list = ledgerDeletes.get(e.tbl) ?? [];
          list.push(e.row_id);
          ledgerDeletes.set(e.tbl, list);
          ledgerChanged = true;
        }
      } else if (!(await hasOther(e.tbl, e.row_id))) {
        const shadow = await db.pull_shadow.get([e.tbl, e.row_id]);
        if (shadow) {
          const current = await db.table(e.tbl).get(e.row_id);
          const shadowRev = Number(shadow.row.rev ?? 0);
          const currentRev = Number(current?.rev ?? 0);
          if (shadow.source === 'local' && shadowRev === 0) {
            // The restore point is this till's own never-synced create (trace B): the
            // row has no server copy to restore. Discard it instead of putting the
            // phantom row back with no outbox op. A create that may exist on the
            // server (a lost response) still has its op in the outbox, and then
            // `hasOther` above keeps this branch from running.
            await db.table(e.tbl).delete(e.row_id);
          } else if (shadow.source === 'server' || shadowRev >= currentRev) {
            await db.table(e.tbl).put(shadow.row);
          }
          // A shadow older than the live server row is a stale restore point; keep
          // the pulled row instead of rolling it back (POS-H4).
          await db.pull_shadow.delete([e.tbl, e.row_id]);
        } else if (e.kind === 'upsert' && (e.base_rev ?? 0) === 0) {
          // A rejected local create has no server copy to restore.
          await db.table(e.tbl).delete(e.row_id);
        }
      }
    }
    for (const [tbl, ids] of ledgerDeletes) await db.table(tbl).bulkDelete(ids);
    if (deleteSeqs.length > 0) await db.outbox.bulkDelete(deleteSeqs);
    await recomputeDiscardedStatuses(tx, saleIds);
  });
  if (ledgerChanged) await rebuildCaches(db);
  // Search and the catalogue's sold snapshot still contain the discarded rows.
  clearSearchCache();
  invalidateWarmCatalogue();
  if (ledgerChanged) clearSoldCache();
}
