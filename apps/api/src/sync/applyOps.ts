/**
 * Push algorithm (03 §4.1). Every statement is tenant-scoped through `tenantDb`. Ops are grouped
 * by `tx_id` (one user action); a group is applied or rejected as a whole (D-104).
 * Write-rule checks live in `applyOpsCheck.ts`/`checks/`; server-authored stock and
 * money rows live in `applyOpsServerRows.ts`; shared types/helpers in `applyOpsShared.ts`.
 */
import {
  isLedgerTable,
  isMasterTable,
  movementChangesAvgCost,
  newId,
  type Role,
} from '@bikri/core';
import type { D1Table } from '@bikri/db/tables';
import { checkOp } from './applyOpsCheck.ts';
import {
  applyCloseChanges,
  applyLookupChanges,
  loadLookups,
} from './applyOpsLookups.ts';
import {
  moneyAuditStatements,
  sideEffects,
  stockRepairStatements,
} from './applyOpsServerRows.ts';
import type { QuoteInfo, QuoteLineInfo } from './applyOpsShared.ts';
import {
  type ApplyContext,
  type ApplyOutcome,
  appliedTx,
  type CostMap,
  type CostState,
  changedField,
  changedValue,
  changeLog,
  errorCodeOf,
  type Group,
  guardAssert,
  isD1ConstraintError,
  isGuardAssertion,
  key,
  type Lookups,
  linkedInGroup,
  mergedRow,
  notAppliedSql,
  opRowKey,
  ownersAddedInGroup,
  type Planned,
  Reject,
  removesOwner,
  type ShopRules,
  type StaffRow,
  StopExecution,
  sqlValue,
  writableColumns,
  writesField,
  writtenValue,
} from './applyOpsShared.ts';
import { auditStatements } from './audit.ts';
import { effectiveBundleItem } from './checks/bundles.ts';
import { restockExcess } from './checks/stock.ts';
import type { OpResult, PushOp } from './opSchema.ts';
import {
  approvedSaleRecovery,
  type RejectedResult,
  type SaleRecovery,
  saleHash,
} from './saleRecovery.ts';
import { applyRank } from './tables.ts';

export type { ApplyContext, ApplyOutcome } from './applyOpsShared.ts';
export {
  CallBudget,
  errorCodeOf,
  MAX_D1_CALLS,
  MAX_ROW_OP_SKEW_MS,
  writableColumns,
} from './applyOpsShared.ts';

/**
 * Assigns monotonic conflict-free transaction waves in push order. When a group
 * shares a product with the current wave, a new wave starts; every later group
 * joins that wave or a still-later one. Empty-touch groups therefore never move
 * ahead of an earlier transaction that may write rows they reference or depend on.
 */
export function conflictWaveOrder(
  touchesList: readonly ReadonlySet<string>[],
): number[] {
  const order: number[] = [];
  let wave = 0;
  let current = new Set<string>();
  for (const touches of touchesList) {
    let conflicts = false;
    for (const id of touches) {
      if (current.has(id)) {
        conflicts = true;
        break;
      }
    }
    if (conflicts) {
      wave += 1;
      current = new Set();
    }
    for (const id of touches) current.add(id);
    order.push(wave);
  }
  return order;
}

/**
 * Copy-on-write view of the running avg-cost state for one transaction group. Planning
 * reads and mutates product state in place; cloning the whole map per group made a push
 * O(groups × products). Only states the group actually touches are copied, so a rejected
 * group rolls back by dropping its overlay and a commit is O(touched).
 */
class CostOverlay implements CostMap {
  private readonly base: Map<string, CostState>;
  private readonly touched = new Map<string, CostState>();
  constructor(base: Map<string, CostState>) {
    this.base = base;
  }
  get(id: string): CostState | undefined {
    const current = this.touched.get(id);
    if (current !== undefined) return current;
    const stored = this.base.get(id);
    if (stored === undefined) return undefined;
    const copy = { ...stored };
    this.touched.set(id, copy);
    return copy;
  }
  set(id: string, value: CostState): void {
    this.touched.set(id, value);
  }
  has(id: string): boolean {
    return this.touched.has(id) || this.base.has(id);
  }
  commit(): void {
    for (const [id, value] of this.touched) this.base.set(id, value);
  }
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_SHAPE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

function ulidTime(id: string): number | null {
  if (!ULID_SHAPE.test(id)) return null;
  let time = 0;
  for (const char of id.slice(0, 10)) {
    const value = CROCKFORD.indexOf(char);
    if (value < 0) return null;
    time = time * 32 + value;
  }
  return time;
}

function encodeUlidTime(time: number): string {
  let value = time;
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    out = CROCKFORD.charAt(value % 32) + out;
    value = Math.floor(value / 32);
  }
  return out;
}

/**
 * A server-authored correction sorts before its refund movement (`ORDER BY id` backup
 * streams restore it first, so the cap trigger sees the net), while keeping the fresh
 * 80-bit suffix from `newId(now)` for uniqueness.
 */
function correctionIdBefore(
  rowId: string,
  createdAt: number,
  now: number,
): string {
  const base = ulidTime(rowId) ?? createdAt;
  const timestamp = Math.max(1, base - 1);
  return `${encodeUlidTime(timestamp)}${newId(now).slice(10)}`;
}

/** Builds the statements of one op (03 §4.1 step 4). Throws Reject for checks it can do. */
function planOp(
  ctx: ApplyContext,
  look: Lookups,
  group: PushOp[],
  op: PushOp,
  avg: CostMap,
  recovery?: SaleRecovery,
  productRevBumps?: Map<string, number>,
): Planned {
  const { db, now } = ctx;
  const deviceId = ctx.device.id;
  checkOp(ctx, look, group, op, avg, recovery);
  const tbl = op.tbl as D1Table;

  if (op.kind === 'delete') {
    const id = op.row_id ?? '';
    // Defence in depth for the last-owner invariant (API-H1): even a planning bug must
    // not let a 0-row guard commit a shop with no active owner. Mirrors LAST_ADMIN_DEVICE.
    // A promotion written later in the same batch counts too, so an owner transfer is not
    // blocked by the promote statement's position.
    const addedOwners = removesOwner(look, op)
      ? ownersAddedInGroup(look, group, op)
      : 0;
    const ownerGuard =
      tbl === 'staff' && removesOwner(look, op)
        ? ` AND ((SELECT COUNT(*) FROM staff WHERE tenant_id = ?1 AND id <> ?4 AND role = 'owner' AND active = 1 AND deleted_at IS NULL) + ${addedOwners}) > 0`
        : '';
    const cur = look.current.get(key(tbl, id));
    if (!cur || cur.deleted_at !== null) {
      // A create and a delete can be queued before the same sync (for example a product
      // created and removed while offline). The create is applied earlier in this push,
      // so the delete must still soft-delete the new row instead of being a no-op.
      if (
        !cur &&
        (look.pushedCreates.has(key(tbl, id)) ||
          group.some(
            (candidate) =>
              candidate.tbl === tbl &&
              candidate.kind !== 'delete' &&
              candidate.row?.id === id,
          ))
      ) {
        return {
          op,
          stmts: [
            db.prepare(
              `UPDATE ${tbl} SET deleted_at = ?2, updated_at = ?2, updated_by = ?3, rev = rev + 1 WHERE tenant_id = ?1 AND id = ?4 AND deleted_at IS NULL AND ${notAppliedSql('?1', '?5')}`,
              now,
              op.updated_by ?? null,
              id,
              op.tx_id,
            ),
            // `changeLog`'s `onlyIfChanged` guard reads the UPDATE's `changes()`.
            changeLog(db, tbl, id, 'delete', deviceId, now, true),
          ],
          result: { op_id: op.op_id, result: 'applied' },
          guard: null,
        };
      }
      return {
        op,
        stmts: [],
        result: { op_id: op.op_id, result: 'applied' },
        guard: null,
      };
    }
    return {
      op,
      stmts: [
        db.prepare(
          `UPDATE ${tbl} SET deleted_at = ?2, updated_at = ?2, updated_by = ?3, rev = rev + 1 WHERE tenant_id = ?1 AND id = ?4 AND rev = ?5 AND deleted_at IS NULL AND ${notAppliedSql('?1', '?6')}${ownerGuard}`,
          now,
          op.updated_by ?? null,
          id,
          cur.rev,
          op.tx_id,
        ),
        guardAssert(db),
        changeLog(db, tbl, id, 'delete', deviceId, now, true),
      ],
      result: { op_id: op.op_id, result: 'applied', server_rev: cur.rev + 1 },
      guard: 0,
    };
  }

  const row = op.row ?? {};
  const id = String(row.id);
  // Older tills do not send the denormalised date; derive it from the parent sale so
  // their lines still join date-range reports after they update (D-228).
  if (
    tbl === 'sale_lines' &&
    op.kind === 'insert' &&
    (typeof row.business_date !== 'string' || row.business_date === '')
  ) {
    const saleId = typeof row.sale_id === 'string' ? row.sale_id : '';
    const parent =
      group.find(
        (candidate) =>
          candidate.tbl === 'sales' &&
          candidate.kind !== 'delete' &&
          candidate.row?.id === saleId,
      )?.row ??
      look.sales.get(saleId) ??
      look.pushedSales.get(saleId);
    if (parent && typeof parent.business_date === 'string')
      row.business_date = parent.business_date;
  }
  const cols = writableColumns(tbl, row).filter((c) => c !== 'id');

  if (op.kind === 'insert') {
    if (op.tbl === 'sale_voids' && typeof row.sale_id === 'string') {
      const saleId = row.sale_id;
      const duplicateInGroup = group.some(
        (candidate) =>
          candidate !== op &&
          candidate.tbl === 'sale_voids' &&
          candidate.kind === 'insert' &&
          candidate.row?.sale_id === saleId,
      );
      // A second void for the same sale must never be half-accepted: its payment,
      // ledger and stock rows would be applied even though the void header is unique.
      // `applied_tx` handles a replay of the same transaction; a fresh op id is allowed
      // only when it is the same stored void row (restore recovery / pruned receipts).
      const replay = look.existingLedger.has(key('sale_voids', id));
      if (!replay && (look.existingVoids.has(saleId) || duplicateInGroup))
        throw new Reject('CONSTRAINT_FAILED');
    }
    // A replay with a fresh op id (restore recovery or a pruned receipt) must
    // not re-run side effects such as the weighted-average update. If this transaction
    // also introduces new companion rows, the group-level check rejects it instead of
    // attaching them to the stored document.
    if (
      look.current.has(key(tbl, id)) ||
      look.existingLedger.has(key(tbl, id))
    ) {
      return {
        op,
        stmts: [],
        result: { op_id: op.op_id, result: 'applied' },
        guard: null,
        existingInsert: true,
      };
    }
    const insertCols = [...cols];
    const insertValues = cols.map((c) => sqlValue(row[c]));
    const correctionStmts: D1PreparedStatement[] = [];
    if (tbl === 'stock_movements') {
      const excess = restockExcess(row);
      if (excess > 0) {
        // Over-refund race: keep the real money refund and the client's movement, but
        // offset the part above the quantity sold with an append-only adjustment before
        // the positive row so the D1 cap trigger sees the net. The correction is logged
        // for pull so every till converges to the capped stock.
        const correctionId = correctionIdBefore(
          id,
          Number(row.created_at ?? now),
          now,
        );
        const correctionRefType =
          String(row.reason_code) === 'void_return' ? 'void' : 'refund';
        correctionStmts.push(
          db.insert('stock_movements', {
            id: correctionId,
            product_id: String(row.product_id),
            qty_delta_milli: -excess,
            reason_code: 'entry_fix',
            ref_type: correctionRefType,
            ref_id: String(row.ref_id ?? ''),
            unit_cost: null,
            note: '',
            branch_id: String(row.branch_id),
            device_id: String(row.device_id),
            staff_id: String(row.staff_id),
            business_date: String(row.business_date),
            created_at: now,
            corrects_id: id,
          }),
          changeLog(
            db,
            'stock_movements',
            correctionId,
            'upsert',
            deviceId,
            now,
            true,
          ),
        );
        const state = avg.get(String(row.product_id));
        if (state) state.on_hand -= excess;
      }
    }
    const stmts = [
      ...correctionStmts,
      db.prepare(
        `INSERT INTO ${tbl} (tenant_id, id${insertCols.map((c) => `, ${c}`).join('')}) VALUES (?1, ?2${insertCols.map((_, i) => `, ?${i + 3}`).join('')}) ON CONFLICT (tenant_id, id) DO NOTHING`,
        id,
        ...insertValues,
      ),
      // A concurrent request may have inserted this ledger row with a different op_id.
      // Without this guard the INSERT affects 0 rows but every side effect below still
      // runs (API-H4).
      guardAssert(db),
      changeLog(db, tbl, id, 'upsert', deviceId, now, true),
      ...sideEffects(ctx, tbl, row, avg, group, op.tx_id, productRevBumps),
    ];
    if (recovery) {
      stmts.push(
        ...auditStatements(db, {
          action: 'sale_recovered',
          entity: 'sales',
          entityId: id,
          deviceId,
          staffId: recovery.owner,
          now,
          after: {
            business_date: row.business_date,
            invoice_no: row.invoice_no,
            attributed_staff_id: row.staff_id,
            tx_id: op.tx_id,
            refreshed_products: recovery.refresh.size,
          },
        }),
      );
      // Publish the authoritative row even at the same rev. Never edit a sale
      // snapshot, copy its cost into the catalogue, or increment the product rev.
      for (const productId of recovery.refresh)
        stmts.push(changeLog(db, 'products', productId, 'upsert', null, now));
    }
    if (
      tbl === 'sales' ||
      tbl === 'purchases' ||
      tbl === 'supplier_returns' ||
      tbl === 'refunds' ||
      tbl === 'sale_voids'
    )
      stmts.push(
        ...stockRepairStatements(
          ctx,
          look,
          group,
          tbl,
          row,
          avg,
          op.tx_id,
          productRevBumps,
        ),
      );
    if (
      tbl === 'refunds' ||
      tbl === 'sale_voids' ||
      tbl === 'supplier_returns' ||
      tbl === 'day_closes'
    )
      stmts.push(...moneyAuditStatements(ctx, group, tbl, row, op.tx_id));
    return {
      op,
      stmts,
      result: { op_id: op.op_id, result: 'applied' },
      // `meta.changes` counts trigger writes too (a stock movement also updates products),
      // so the ledger insert cannot use the master-row `guard: 0` check. The
      // `guardAssert` statement above is the authoritative 0-row/rollback guard.
      guard: null,
    };
  }

  // upsert
  const cur = look.current.get(key(tbl, id));
  if (!cur) {
    const insertCols = [...cols];
    const insertValues = cols.map((c) => sqlValue(row[c]));
    if (tbl === 'products' && !insertCols.includes('avg_cost')) {
      insertCols.push('avg_cost');
      insertValues.push(sqlValue(Number(row.last_cost ?? 0)));
    }
    return {
      op,
      stmts: [
        db.prepare(
          `INSERT INTO ${tbl} (tenant_id, id${insertCols.map((c) => `, ${c}`).join('')}, rev) VALUES (?1, ?2${insertCols.map((_, i) => `, ?${i + 3}`).join('')}, 1) ON CONFLICT (tenant_id, id) DO NOTHING`,
          id,
          ...insertValues,
        ),
        guardAssert(db),
        changeLog(db, tbl, id, 'upsert', deviceId, now, true),
      ],
      result: { op_id: op.op_id, result: 'applied', server_rev: 1 },
      guard: 0,
    };
  }
  const merge = cur.rev !== (op.base_rev ?? 0);
  // The op's changed_fields is the authorisation and write list. The row payload is a
  // full local row, so writing every supplied column here would let a permitted
  // last_cost update smuggle in a price/track_stock change (see costSource).
  let set = cols.filter((c) => writesField(op, c));
  // A delete always wins over a concurrent edit (03 §5).
  if (cur.deleted_at !== null) set = set.filter((c) => c !== 'deleted_at');
  // Deterministic column order keeps the prepared statement identical for every op with
  // the same changed-field set, so it hits the tenant-scope cache instead of creating a
  // new variant per client object key order (M16).
  set = [...set].sort();
  // A same-millisecond `last_cost` edit does not move `updated_at`, so the 0048
  // trigger cannot fire; advance the freshness floor explicitly in the same write.
  const costChangedFloor =
    tbl === 'products' && set.includes('last_cost')
      ? (() => {
          const stamp = Number(row.updated_at ?? row.created_at ?? 0);
          return stamp > 0 ? stamp : ctx.now;
        })()
      : null;
  const assignments = [
    ...set.map((c, i) =>
      merge && c === 'updated_at'
        ? `updated_at = MAX(COALESCE(updated_at, 0), ?${i + 4})`
        : `${c} = ?${i + 4}`,
    ),
    ...(costChangedFloor === null
      ? []
      : [
          `cost_changed_at = MAX(cost_changed_at, ?${set.length + 4}, COALESCE(updated_at, 0))`,
        ]),
    'rev = rev + 1',
  ].join(', ');
  const guardParam = set.length + (costChangedFloor === null ? 4 : 5);
  const addedOwners = removesOwner(look, op)
    ? ownersAddedInGroup(look, group, op)
    : 0;
  const ownerGuard =
    tbl === 'staff' && removesOwner(look, op)
      ? ` AND ((SELECT COUNT(*) FROM staff WHERE tenant_id = ?1 AND id <> ?2 AND role = 'owner' AND active = 1 AND deleted_at IS NULL) + ${addedOwners}) > 0`
      : '';
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE ${tbl} SET ${assignments} WHERE tenant_id = ?1 AND id = ?2 AND rev = ?3 AND ${notAppliedSql('?1', `?${guardParam}`)}${ownerGuard}`,
      id,
      cur.rev,
      ...set.map((c) => sqlValue(row[c])),
      ...(costChangedFloor === null ? [] : [sqlValue(costChangedFloor)]),
      op.tx_id,
    ),
    guardAssert(db),
  ];
  if (merge) {
    const conflictId = newId(now);
    stmts.push(
      db.prepare(
        "INSERT INTO sync_conflicts (tenant_id, id, op_id, tbl, row_id, kind, base_rev, server_rev, fields_json, resolution, at) SELECT ?1, ?2, ?3, ?4, ?5, 'field_merge', ?6, ?7, ?8, 'merged', ?9 WHERE changes() = 1",
        conflictId,
        op.op_id,
        tbl,
        id,
        op.base_rev ?? 0,
        cur.rev,
        JSON.stringify(op.changed_fields ?? []),
        now,
      ),
      // Other conflict kinds log themselves; a field merge must reach existing tills too.
      changeLog(
        db,
        'sync_conflicts',
        conflictId,
        'upsert',
        deviceId,
        now,
        true,
      ),
    );
  }
  const hasCostedDeliveryMovement =
    tbl === 'products' &&
    linkedInGroup(group, 'stock_movements', 'product_id', id).some(
      (movement) =>
        typeof movement.id === 'string' &&
        !look.existingLedger.has(key('stock_movements', movement.id)) &&
        Number(movement.qty_delta_milli) > 0 &&
        movementChangesAvgCost(String(movement.reason_code)) &&
        Number.isSafeInteger(movement.unit_cost) &&
        Number(movement.unit_cost) >= 0,
    );
  if (!hasCostedDeliveryMovement)
    stmts.push(changeLog(db, tbl, id, 'upsert', deviceId, now, true));
  return {
    op,
    stmts,
    result: {
      op_id: op.op_id,
      result: merge ? 'conflict_merged' : 'applied',
      server_rev: cur.rev + 1,
    },
    guard: 0,
  };
}

/**
 * Answers ops already applied by a transaction receipt (`applied_tx`). Chunks keep D1
 * under 100 bound parameters.
 */
async function alreadyApplied(
  ctx: ApplyContext,
  ops: PushOp[],
): Promise<{
  seen: Map<string, OpResult>;
  rowsRead: number;
  prior: Map<string, RejectedResult[]>;
}> {
  const txIds = [...new Set(ops.map((o) => o.tx_id))];
  const ids = ops.map((o) => o.op_id);
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < txIds.length; i += 99) {
    const chunk = txIds.slice(i, i + 99);
    stmts.push(
      ctx.db.prepare(
        `SELECT tx_id, device_id, result, results_json FROM applied_tx WHERE tenant_id = ?1 AND tx_id IN (${chunk.map((_, j) => `?${j + 2}`).join(', ')})`,
        ...chunk,
      ),
    );
  }
  ctx.budget.take();
  const res = await ctx.db.batch(stmts);
  let rowsRead = res.reduce(
    (sum, result) => sum + (result.meta.rows_read ?? 0),
    0,
  );
  const wanted = new Set(ids);
  const txSeen = new Set<string>();
  const prior = new Map<string, RejectedResult[]>();
  const out = new Map<string, OpResult>();
  for (const r of res) {
    for (const row of (r.results ?? []) as Array<{
      tx_id: string;
      device_id: string;
      result: 'applied' | 'rejected';
      results_json: string;
    }>) {
      // A rejected receipt answers the ops it names (a lost response or a retry with
      // the same ids), but a new op id under the same tx is a Retry after a fix and
      // must be allowed to re-plan. Only an applied tx blocks new ids.
      if (row.result === 'applied') txSeen.add(row.tx_id);
      try {
        const results = JSON.parse(row.results_json) as RejectedResult[];
        for (const { sale_hash: _hash, ...result } of results) {
          if (wanted.has(result.op_id)) out.set(result.op_id, result);
        }
        if (row.result === 'rejected' && row.device_id === ctx.device.id)
          prior.set(row.tx_id, results);
      } catch {
        // A malformed receipt must not re-apply the transaction; the txSeen check
        // below answers its requested ops as rejected instead.
      }
    }
  }
  // A receipt exists for the transaction but this op is not in it (a malformed or
  // unexpectedly partial receipt). Reject rather than re-apply and duplicate its rows.
  for (const op of ops) {
    if (!out.has(op.op_id) && txSeen.has(op.tx_id))
      out.set(op.op_id, {
        op_id: op.op_id,
        result: 'rejected',
        error_code: 'CONSTRAINT_FAILED',
      });
  }
  // A replayed `applied` op is what a till gets after a lost response. It must still learn
  // the row's current revision: otherwise it keeps `base_rev = 0`, and a later rejected edit
  // discarded in Settings → Sync would delete a row the server already has (03 §3, §5).
  const byTable = new Map<string, Set<string>>();
  for (const op of ops) {
    const answer = out.get(op.op_id);
    if (!answer || answer.result === 'rejected' || !isMasterTable(op.tbl))
      continue;
    const id =
      op.kind === 'delete' ? op.row_id : (op.row?.id as string | undefined);
    if (typeof id !== 'string' || id.length === 0) continue;
    const set = byTable.get(op.tbl) ?? new Set<string>();
    set.add(id);
    byTable.set(op.tbl, set);
  }
  if (byTable.size > 0) {
    const revStatements: D1PreparedStatement[] = [];
    const plans: Array<{ tbl: string; chunk: string[] }> = [];
    for (const [tbl, set] of byTable) {
      const list = [...set];
      for (let i = 0; i < list.length; i += 90) {
        const chunk = list.slice(i, i + 90);
        revStatements.push(
          ctx.db.prepare(
            `SELECT id, rev FROM ${tbl} WHERE tenant_id = ?1 AND id IN (${chunk.map((_, j) => `?${j + 2}`).join(', ')})`,
            ...chunk,
          ),
        );
        plans.push({ tbl, chunk });
      }
    }
    ctx.budget.take();
    const revs = await ctx.db.batch(revStatements);
    rowsRead += revs.reduce(
      (sum, result) => sum + (result.meta.rows_read ?? 0),
      0,
    );
    const revOf = new Map<string, number>();
    revs.forEach((result, index) => {
      const plan = plans[index];
      if (!plan) return;
      for (const row of (result.results ?? []) as Array<{
        id: string;
        rev: number;
      }>)
        revOf.set(`${plan.tbl}:${row.id}`, Number(row.rev));
    });
    for (const op of ops) {
      const answer = out.get(op.op_id);
      if (!answer || answer.result === 'rejected' || !isMasterTable(op.tbl))
        continue;
      const id =
        op.kind === 'delete' ? op.row_id : (op.row?.id as string | undefined);
      if (typeof id !== 'string') continue;
      const rev = revOf.get(`${op.tbl}:${id}`);
      if (typeof rev === 'number' && Number.isSafeInteger(rev))
        out.set(op.op_id, { ...answer, server_rev: rev });
    }
  }
  return { seen: out, rowsRead, prior };
}

function groupByTx(ops: PushOp[]): PushOp[][] {
  const groups: PushOp[][] = [];
  const index = new Map<string, number>();
  for (const op of ops) {
    const at = index.get(op.tx_id);
    if (at === undefined) {
      index.set(op.tx_id, groups.length);
      groups.push([op]);
    } else groups[at]?.push(op);
  }
  return groups;
}

/**
 * What to do when D1 rolled a batch back with a guard assertion: bisect a multi-group
 * batch to find the lost group, but stop the round for a lost singleton so later groups
 * are re-planned from committed D1 state instead of the rolled-back in-memory lookups
 * they were validated against (API-H4).
 */
export function guardFailureAction(listLength: number): 'bisect' | 'stop' {
  return listLength > 1 ? 'bisect' : 'stop';
}

/** Apply the product rows of a successfully planned transaction to the next group in order. */
/** Apply the ledger rows of a successfully planned transaction to later balance checks. */
function applyLedgerChanges(look: Lookups, ops: PushOp[]): void {
  for (const op of ops) {
    if (op.tbl !== 'ledger_entries' || op.kind !== 'insert' || !op.row)
      continue;
    const type = op.row.party_type;
    if (type !== 'customer' && type !== 'supplier') continue;
    const id = String(op.row.party_id ?? '');
    const amount = Number(op.row.amount ?? 0);
    if (id === '' || !Number.isSafeInteger(amount)) continue;
    // A replay is already reflected in the stored tenant row loaded by loadLookups.
    if (look.existingLedger.has(key('ledger_entries', String(op.row.id ?? ''))))
      continue;
    const party = key(type, id);
    look.partyBalances.set(
      party,
      (look.partyBalances.get(party) ?? 0) + amount,
    );
  }
}

function hasCostedSource(
  look: Lookups,
  ops: PushOp[],
  productId: string,
  trackStock: number,
  costPushed: boolean,
): boolean {
  if (
    linkedInGroup(ops, 'stock_movements', 'product_id', productId).some(
      (row) =>
        typeof row.id === 'string' &&
        !look.existingLedger.has(key('stock_movements', row.id)) &&
        movementChangesAvgCost(String(row.reason_code)) &&
        Number.isSafeInteger(row.unit_cost) &&
        Number(row.unit_cost) >= 0,
    )
  )
    return true;
  // A tracked delivery may be repaired with a server-authored movement; only
  // treat the purchase line as authoritative when that repair actually moved the
  // running cost. An untracked purchase has no movement, so its companion
  // last_cost must still reach the cost state.
  return (
    trackStock === 1 &&
    costPushed &&
    linkedInGroup(ops, 'purchase_lines', 'product_id', productId).length > 0
  );
}

function applyProductChanges(
  look: Lookups,
  costs: CostMap,
  ops: PushOp[],
): void {
  for (const op of ops) {
    if (op.tbl !== 'products') continue;
    const id = op.kind === 'delete' ? op.row_id : op.row?.id;
    if (typeof id !== 'string') continue;
    const previous = look.products.get(id);
    if (op.kind === 'delete') {
      // planOp soft-deletes the row; the in-memory state must follow so a later
      // transaction of this push cannot use the product again (API-M2).
      if (!previous) continue;
      look.products.set(id, {
        ...previous,
        deleted_at: Number(op.created_at ?? previous.updated_at),
        pushed: true,
      });
      continue;
    }
    if (!op.row) continue;
    if (!previous) {
      const createdAt = Number(op.row.created_at ?? op.row.updated_at ?? 0);
      const updatedAt = Number(op.row.updated_at ?? op.row.created_at ?? 0);
      const kind = String(op.row.kind ?? 'simple');
      look.products.set(id, {
        price: Number(op.row.price ?? 0),
        avg_cost: Number(op.row.last_cost ?? 0),
        last_cost: Number(op.row.last_cost ?? 0),
        track_stock: Number(op.row.track_stock ?? 0),
        updated_at: updatedAt,
        kind,
        bundle_since: kind === 'bundle' ? updatedAt || createdAt : null,
        deleted_at:
          op.row.deleted_at === null || op.row.deleted_at === undefined
            ? null
            : Number(op.row.deleted_at),
        pushed: true,
      });
      continue;
    }
    // planOp writes only `changed_fields` (plus updated_at/updated_by) for an existing
    // row. The in-memory state used by later transactions must follow the same list;
    // otherwise a permitted `last_cost` upsert could smuggle `price: 0` into a sale
    // later in the same push. A soft-deleted row is never resurrected (API-M2).
    const pick = <K extends keyof typeof previous>(field: K) =>
      changedValue(op, field, previous[field]);
    const cost = costs.get(id);
    const costedSource = hasCostedSource(
      look,
      ops,
      id,
      previous.track_stock,
      cost?.pushed === true,
    );
    const updatedAt = Number(op.row.updated_at ?? previous.updated_at);
    const nextKind = String(pick('kind'));
    look.products.set(id, {
      price: Number(pick('price')),
      avg_cost: previous.avg_cost,
      // `sideEffects` already wrote the authoritative movement/repair cost to D1; the
      // companion products row must not roll it back in this push's overlay (API-M2).
      last_cost: costedSource
        ? Number(cost?.last_cost ?? pick('last_cost'))
        : Number(pick('last_cost')),
      track_stock: Number(pick('track_stock')),
      updated_at: updatedAt,
      kind: nextKind,
      bundle_since:
        nextKind === 'bundle'
          ? previous.kind === 'bundle'
            ? previous.bundle_since
            : updatedAt
          : null,
      deleted_at: previous.deleted_at ?? (pick('deleted_at') as number | null),
      pushed: true,
    });
    // A `last_cost`-only upsert (no stock movement) must reach the running cost state
    // later transactions of this push read for `cost_method = 'last'` sales (API-M5).
    // When a costed purchase/movement is in the group, `sideEffects` is authoritative.
    if (
      !costedSource &&
      changedField(op, 'last_cost') &&
      op.row.last_cost !== undefined
    ) {
      if (cost)
        costs.set(id, {
          ...cost,
          last_cost: Number(op.row.last_cost),
          cost_changed_at: Math.max(
            cost.cost_changed_at,
            Number(op.row.updated_at ?? op.row.created_at ?? 0),
          ),
          pushed: true,
        });
    }
  }
}

/**
 * Apply the recipe rows of a successfully planned transaction to the next group (API-M2):
 * a bundle created or edited earlier in the same push must be visible to a later sale,
 * and a deleted/soft-deleted row must disappear from the active recipe.
 */
function applyBundleChanges(look: Lookups, ops: PushOp[]): void {
  const ids = new Set<string>();
  for (const op of ops) {
    if (op.tbl !== 'bundle_items') continue;
    const id = op.kind === 'delete' ? op.row_id : op.row?.id;
    if (typeof id === 'string' && id !== '') ids.add(id);
  }
  for (const id of ids) {
    const previous = look.bundleItemRows.get(id);
    const state = effectiveBundleItem(look, ops, id);
    if (previous !== undefined) {
      const previousRecipe = look.bundleRecipes.get(previous.bundle_id) ?? [];
      look.bundleRecipes.set(
        previous.bundle_id,
        previousRecipe.filter((item) => item.id !== id),
      );
      if (previous.deleted_at === null) {
        look.bundleItemById.delete(id);
        const usedBy = (
          look.bundleOfComponent.get(previous.component_product_id) ?? []
        ).filter((bundle) => bundle !== previous.bundle_id);
        if (usedBy.length > 0)
          look.bundleOfComponent.set(previous.component_product_id, usedBy);
        else look.bundleOfComponent.delete(previous.component_product_id);
      }
    }
    if (state === undefined) {
      look.bundleItemRows.delete(id);
      continue;
    }
    look.bundleItemRows.set(id, state);
    if (state.deleted_at !== null) continue;
    const recipe = (look.bundleRecipes.get(state.bundle_id) ?? []).filter(
      (item) => item.id !== id,
    );
    recipe.push(state);
    look.bundleRecipes.set(state.bundle_id, recipe);
    look.bundleItemById.set(id, {
      bundle_id: state.bundle_id,
      component_product_id: state.component_product_id,
    });
    const usedBy = look.bundleOfComponent.get(state.component_product_id) ?? [];
    if (!usedBy.includes(state.bundle_id)) usedBy.push(state.bundle_id);
    look.bundleOfComponent.set(state.component_product_id, usedBy);
  }
}

/**
 * Apply a planned staff transaction to the in-memory state used by later transactions of
 * the same push. A new cashier created offline can ring a sale before reconnect; the sale
 * is a separate transaction, so the Worker must see the staff row that precedes it.
 * Soft-deleted rows are never resurrected (03 §5), matching planOp.
 */
function applyStaffChanges(look: Lookups, ops: PushOp[]): void {
  for (const op of ops) {
    if (op.tbl !== 'staff') continue;
    const id = op.kind === 'delete' ? op.row_id : op.row?.id;
    if (typeof id !== 'string') continue;
    const current = look.staff.get(id);
    if (op.kind === 'delete') {
      if (!current) continue;
      const at = Number(op.created_at ?? current.updated_at);
      look.staff.set(id, {
        ...current,
        active: 0,
        deleted_at: at,
        updated_at: at,
        rev: current.rev + 1,
      });
      continue;
    }
    if (!op.row) continue;
    if (!current) {
      look.staff.set(id, {
        id,
        role: String(op.row.role ?? 'cashier') as Role,
        permissions_json: String(op.row.permissions_json ?? '{}'),
        max_discount_bp: Number(op.row.max_discount_bp ?? 0),
        active: Number(op.row.active ?? 1),
        deleted_at:
          op.row.deleted_at === null || op.row.deleted_at === undefined
            ? null
            : Number(op.row.deleted_at),
        created_at: Number(op.row.created_at ?? 0),
        updated_at: Number(op.row.updated_at ?? 0),
        rev: 1,
      });
      continue;
    }
    if (current.deleted_at !== null) continue;
    // Match planOp: only the changed columns (plus its always-written updated_at)
    // reach D1. A field carried in the full client row but not in changed_fields
    // must not leak into later transactions of this push.
    const pick = (field: keyof StaffRow): unknown =>
      writtenValue(op, field, current[field]);
    const deleted = pick('deleted_at');
    look.staff.set(id, {
      ...current,
      role: String(pick('role') ?? current.role) as Role,
      permissions_json: String(pick('permissions_json') ?? '{}'),
      max_discount_bp: Number(pick('max_discount_bp') ?? 0),
      active: Number(pick('active') ?? 0),
      deleted_at:
        deleted === null || deleted === undefined ? null : Number(deleted),
      updated_at: Number(pick('updated_at') ?? current.updated_at),
      rev: current.rev + 1,
    });
  }
}

/** The shop settings a later transaction of the same push must see. */
function applyShopChanges(look: Lookups, ops: PushOp[]): void {
  for (const op of ops) {
    if (op.tbl !== 'shop' || op.kind !== 'upsert' || !op.row) continue;
    const current = look.shop;
    const pick = (field: keyof ShopRules): unknown =>
      current === null
        ? op.row?.[field]
        : writtenValue(op, field, current[field]);
    const taxMode = String(pick('tax_mode') ?? 'exclusive');
    const costMethod = String(pick('cost_method') ?? 'avg');
    const limit = pick('default_credit_limit');
    look.shop = {
      tax_rate_bp: Number(pick('tax_rate_bp') ?? 0),
      tax_mode: taxMode === 'inclusive' ? 'inclusive' : 'exclusive',
      cost_method: costMethod === 'last' ? 'last' : 'avg',
      round_total_to: Number(pick('round_total_to') ?? 1),
      default_credit_limit:
        limit === null || limit === undefined ? null : Number(limit),
      timezone: String(pick('timezone') ?? 'Asia/Karachi'),
      updated_at: Number(pick('updated_at') ?? 0),
    };
  }
}

/**
 * Advances the optimistic-revision overlay for the next transaction in the same push.
 * A master row edited twice in one push must plan the second write with `rev + 1`, or
 * both batches use the old rev and `guardAssert` rolls the whole batch back forever
 * (API-C1). Replays (`existingInsert`) are filtered by the caller.
 */
function applyCurrentChanges(look: Lookups, ops: PushOp[], now: number): void {
  for (const op of ops) {
    if (!isMasterTable(op.tbl)) continue;
    const id = op.kind === 'delete' ? op.row_id : op.row?.id;
    if (typeof id !== 'string' || id === '') continue;
    const at = key(op.tbl, id);
    const cur = look.current.get(at);
    if (op.kind === 'delete') {
      if (cur)
        look.current.set(at, { ...cur, rev: cur.rev + 1, deleted_at: now });
      continue;
    }
    const row = op.row ?? {};
    const pick = <T>(field: string, fallback: T): T =>
      changedValue(op, field, fallback);
    look.current.set(at, {
      id,
      rev: cur ? cur.rev + 1 : 1,
      // A soft-deleted row is never resurrected by a later edit of the same push,
      // even when the edit lists `deleted_at` (API-M2).
      deleted_at: cur
        ? (cur.deleted_at ?? pick('deleted_at', cur.deleted_at))
        : ((row.deleted_at as number | null | undefined) ?? null),
      setup_completed_at: cur
        ? pick('setup_completed_at', cur.setup_completed_at)
        : ((row.setup_completed_at as number | null | undefined) ?? null),
      hard_limit: cur
        ? pick('hard_limit', cur.hard_limit)
        : ((row.hard_limit as number | null | undefined) ?? null),
    });
  }
}

/** Keep quote lookups current for a quote created earlier in the same push. */
function applyQuoteChanges(look: Lookups, ops: PushOp[], now: number): void {
  for (const op of ops) {
    if (op.tbl === 'quotations') {
      const id = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof id !== 'string') continue;
      if (op.kind === 'delete') {
        look.quotes.delete(id);
        continue;
      }
      // Mirror planOp: an existing master row writes only changed_fields plus
      // updated_at/updated_by (API-H1).
      look.quotes.set(
        id,
        mergedRow<Record<string, unknown>>(
          look.quotes.get(id) as Record<string, unknown> | undefined,
          op,
        ) as unknown as QuoteInfo,
      );
      continue;
    }
    if (op.tbl !== 'quotation_lines') continue;
    if (op.kind === 'delete') {
      const id = op.row_id;
      if (!id) continue;
      const stored = look.quoteLineById.get(id);
      if (!stored) continue;
      // Keep the soft-deleted row visible to checkQuoteLine in later transactions of
      // this push. Removing it made a resurrection look like a fresh insert and
      // bypassed the re-parent guard (API-H1).
      look.quoteLineById.set(id, {
        ...stored,
        deleted_at: now,
        rev: stored.rev + 1,
      });
      const lines = look.quoteLinesByQuote.get(stored.quote_id);
      if (lines)
        look.quoteLinesByQuote.set(
          stored.quote_id,
          lines.filter((line) => line.id !== id),
        );
      continue;
    }
    const row = op.row ?? {};
    const id = String(row.id ?? '');
    if (!id) continue;
    const stored = look.quoteLineById.get(id);
    const quoteId = stored?.quote_id ?? String(row.quote_id ?? '');
    if (!quoteId) continue;
    const lines = look.quoteLinesByQuote.get(quoteId) ?? [];
    const index = lines.findIndex((line) => line.id === id);
    const current = stored ?? (index >= 0 ? lines[index] : undefined);
    const next = mergedRow<Record<string, unknown>>(
      current as Record<string, unknown> | undefined,
      op,
    );
    // Never clear a stored soft delete in memory when planOp will not clear it in D1.
    if (current?.deleted_at !== null && current?.deleted_at !== undefined)
      next.deleted_at = current.deleted_at;
    const updated = next as unknown as QuoteLineInfo;
    look.quoteLineById.set(id, updated);
    if (updated.deleted_at !== null && updated.deleted_at !== undefined) {
      look.quoteLinesByQuote.set(
        quoteId,
        lines.filter((line) => line.id !== id),
      );
      continue;
    }
    if (index >= 0) lines[index] = updated;
    else lines.push(updated);
    look.quoteLinesByQuote.set(quoteId, lines);
  }
}

/**
 * Applies a list of ops for one device (03 §4.1 steps 3–7). Returns results in op order for the
 * processed ops; ops not processed (call budget, lost guard twice) are omitted.
 */
export async function applyOps(
  ctx: ApplyContext,
  ops: PushOp[],
): Promise<ApplyOutcome> {
  const { db } = ctx;
  const final = new Map<string, OpResult>();
  /** Sale ops that wrote a fresh row, so only those may advance `last_invoice_seq`. */
  const freshSaleOps = new Set<string>();
  /** Quote inserts that wrote a fresh row on this device (API-M1). */
  const freshQuoteOps = new Set<string>();
  let rowsWritten = 0;
  let rowsRead = 0;

  const applied = await alreadyApplied(ctx, ops);
  let prior = applied.prior;
  for (const [id, r] of applied.seen) final.set(id, r);
  rowsRead += applied.rowsRead;
  const fresh = ops.filter((o) => !applied.seen.has(o.op_id));
  const rejected: Array<{ op: PushOp; code: string }> = [];
  // Two inserts for the same ledger row id must never be summed by the document checks
  // while only one row is stored (a payment, line or stock movement could then be
  // half-recorded). Master rows are different: the same row can be edited several times
  // offline, each edit its own transaction, and those must apply in order.
  const rowSeen = new Set<string>();
  const duplicateRows = new Set<string>();
  for (const op of fresh) {
    if (op.kind !== 'insert' || !isLedgerTable(op.tbl)) continue;
    const rowKey = opRowKey(op);
    if (rowKey === null) continue;
    if (rowSeen.has(rowKey)) duplicateRows.add(rowKey);
    else rowSeen.add(rowKey);
  }

  let pending = groupByTx(fresh);
  // Transactions are planned and applied in push order (the outbox's `seq`). The till
  // writes a parent before any child that references it, so this is already parents-first
  // for the cases that matter (setup, restore recovery, a cashier created before selling).
  // Reordering whole transactions by table rank would break chronological cost validation:
  // a delivery rung before a sale is a later `tx_id`, but `purchases` ranks after `sales`,
  // so the sale would be checked against the pre-delivery average cost and rejected.
  // Foreign-key safety inside one request is provided by the statement sort in `run()` below.
  // Three rounds: a stopped singleton may leave two groups of work for the retry
  // (the failing group is rejected, the rest re-plan from committed D1 state).
  for (let round = 0; round < 3 && pending.length > 0; round += 1) {
    if (ctx.budget.used >= ctx.budget.max - 2) break;
    if (round > 0) {
      // A previous round lost a guarded write. The most likely cause is a concurrent
      // retry of the same transaction: it may have committed between our first
      // `applied_tx` read and the batch. Re-read before planning again,
      // so a replay is answered from the receipt instead of being merged a second time.
      const again = await alreadyApplied(ctx, pending.flat());
      prior = again.prior;
      rowsRead += again.rowsRead;
      for (const [id, result] of again.seen) final.set(id, result);
      pending = pending
        .map((ops) => ops.filter((op) => !again.seen.has(op.op_id)))
        .filter((ops) => ops.length > 0);
      if (pending.length === 0) break;
    }
    const look = await loadLookups(ctx, pending.flat());
    rowsRead += look.rowsRead;
    const avg = new Map<string, CostState>();
    for (const [id, v] of look.onHand) avg.set(id, { ...v });

    // A product with no stock movement yet still has a catalogue cost snapshot.
    for (const [id, product] of look.products) {
      if (avg.has(id)) continue;
      avg.set(id, {
        on_hand: 0,
        avg_cost: product.avg_cost,
        last_cost: product.last_cost,
        cost_changed_at: 0,
        pushed: false,
      });
    }

    const groups: Group[] = [];
    for (const ops of pending) {
      const duplicate = ops.some((op) => {
        const rowKey = opRowKey(op);
        return rowKey !== null && duplicateRows.has(rowKey);
      });
      if (duplicate) {
        for (const op of ops) rejected.push({ op, code: 'CONSTRAINT_FAILED' });
        continue;
      }
      // Plan against an overlay so a rejected transaction cannot advance the running
      // weighted-average state used by later transactions.
      const groupAvg = new CostOverlay(avg);
      try {
        // Seed newly created products inside the group overlay so a rejected product
        // op cannot leak its `last_cost` into later transactions of the same push.
        for (const op of ops) {
          if (
            op.tbl !== 'products' ||
            op.kind === 'delete' ||
            typeof op.row?.id !== 'string' ||
            groupAvg.has(op.row.id)
          )
            continue;
          groupAvg.set(op.row.id, {
            on_hand: 0,
            avg_cost: Number(op.row.last_cost ?? 0),
            last_cost: Number(op.row.last_cost ?? 0),
            cost_changed_at: Number(
              op.row.updated_at ?? op.row.created_at ?? 0,
            ),
            pushed: true,
          });
        }
        const recovery = ops.some((o) => o.sale_recovery)
          ? await approvedSaleRecovery(
              ctx,
              look,
              ops,
              prior.get(ops[0]?.tx_id ?? ''),
            )
          : undefined;
        const productRevBumps = new Map<string, number>();
        const planned = ops.map((op) =>
          planOp(
            ctx,
            look,
            ops,
            op,
            groupAvg,
            recovery?.sale === op ? recovery : undefined,
            productRevBumps,
          ),
        );
        // A stored parent must not receive new children from a duplicate row. If every
        // `insert` in the transaction already exists this is a true replay (no side
        // effects); a partially existing insert set is a forged/invalid document and is
        // rejected as a whole. Master upserts are not inserts, so a legitimate replay
        // that mixes ledger inserts with master upserts is not rejected (API-H1).
        const insertCount = planned.filter(
          (p) => p.op.kind === 'insert',
        ).length;
        const existing = planned.filter((p) => p.existingInsert).length;
        if (existing > 0 && existing < insertCount)
          throw new Reject('CONSTRAINT_FAILED');
        groups.push({ txId: ops[0]?.tx_id ?? '', planned });
        // A replay (existingInsert) wrote no row; do not advance the lookup or revision
        // overlays for it. Everything else is visible to the next transaction, and a
        // replayed ledger row must not overwrite the stored values a later close or
        // document check reads (API-H1).
        const appliedOps = planned
          .filter((entry) => !entry.existingInsert)
          .map((entry) => entry.op);
        applyLookupChanges(look, appliedOps, ctx.now);
        applyCurrentChanges(look, appliedOps, ctx.now);
        // Standalone costed movements bump products.rev in D1 without a products op;
        // apply that revision to the planning overlay so a later transaction touching
        // the same product plans its guard and server_rev against the real rev.
        for (const [productId, bumps] of productRevBumps) {
          const at = key('products', productId);
          const cur = look.current.get(at);
          if (cur)
            look.current.set(at, {
              ...cur,
              rev: cur.rev + bumps,
            });
        }
        applyProductChanges(look, groupAvg, appliedOps);
        applyBundleChanges(look, appliedOps);
        applyStaffChanges(look, appliedOps);
        applyShopChanges(look, appliedOps);
        applyLedgerChanges(look, appliedOps);
        applyCloseChanges(look, appliedOps);
        applyQuoteChanges(look, appliedOps, ctx.now);
        groupAvg.commit();
      } catch (error) {
        if (error instanceof RangeError) {
          // Money helpers throw on malformed but safe-integer arithmetic. That is a
          // bad op, not an internal failure; reject the group instead of failing the
          // whole push and retrying it forever (API-L1).
          for (const op of ops)
            rejected.push({ op, code: 'CONSTRAINT_FAILED' });
          continue;
        }
        if (!(error instanceof Reject)) throw error;
        for (const op of ops) rejected.push({ op, code: error.code });
      }
    }

    const lost: PushOp[][] = [];
    const productTouches = (group: Group): Set<string> => {
      const touched = new Set<string>();
      for (const { op } of group.planned) {
        if (op.tbl === 'products') {
          const id = op.kind === 'delete' ? op.row_id : op.row?.id;
          if (typeof id === 'string' && id !== '') touched.add(id);
        } else if (
          op.tbl === 'purchase_lines' &&
          op.kind === 'insert' &&
          typeof op.row?.product_id === 'string' &&
          op.row.product_id !== ''
        )
          // A purchase transaction may omit its stock movement and receive a
          // server-generated costed one in stockRepairStatements.
          touched.add(op.row.product_id);
        else if (
          op.tbl === 'stock_movements' &&
          op.kind === 'insert' &&
          op.row &&
          Number(op.row.qty_delta_milli) > 0 &&
          movementChangesAvgCost(String(op.row.reason_code)) &&
          Number.isSafeInteger(op.row.unit_cost) &&
          Number(op.row.unit_cost) >= 0 &&
          typeof op.row.product_id === 'string'
        )
          touched.add(op.row.product_id);
      }
      return touched;
    };
    const sharesProduct = (list: Group[]): boolean => {
      const seen = new Set<string>();
      for (const group of list) {
        for (const id of productTouches(group)) {
          if (seen.has(id)) return true;
          seen.add(id);
        }
      }
      return false;
    };
    const run = async (list: Group[]): Promise<void> => {
      if (list.length === 0) return;
      if (ctx.budget.used >= ctx.budget.max - 1) return; // keep one call for the final batch
      if (list.length > 1 && sharesProduct(list)) {
        // A standalone costed movement / product edit updates products.rev/last_cost
        // while another transaction writes the same product. Partition into
        // monotonic sequential conflict-free waves: start a new wave whenever the
        // next group touches a product already in the current wave, preserving
        // full push order across waves (so dependent groups never jump ahead).
        const order = conflictWaveOrder(list.map(productTouches));
        const waves: Group[][] = Array.from(
          { length: Math.max(0, ...order) + 1 },
          () => [],
        );
        order.forEach((wave, index) => {
          waves[wave]?.push(list[index] as Group);
        });
        for (const wave of waves) {
          if (ctx.budget.used >= ctx.budget.max - 1) return;
          await run(wave);
        }
        return;
      }
      ctx.budget.take();
      try {
        // Parents first (stable), so references inside one push resolve without deferred FKs.
        const ordered = list
          .flatMap((g) => g.planned)
          .map((p, i) => ({ p, i }))
          .sort(
            (x, y) =>
              applyRank(x.p.op.tbl) - applyRank(y.p.op.tbl) || x.i - y.i,
          )
          .map((x) => x.p);
        // The receipt is appended after every business/side-effect statement of the
        // batch. It must never precede the guards: a receipt written first would make
        // the group skip itself in the request that is applying it.
        const receipts = list.map((g) =>
          appliedTx(
            db,
            g.txId,
            ctx.device.id,
            ctx.now,
            'applied',
            g.planned.map((p) => p.result),
          ),
        );
        const res = await db.batch([
          ...ordered.flatMap((p) => p.stmts),
          ...receipts,
        ]);
        const start = new Map<Planned, number>();
        let at = 0;
        for (const p of ordered) {
          start.set(p, at);
          at += p.stmts.length;
        }
        for (const g of list) {
          let lostGroup = false;
          for (const p of g.planned) {
            const s0 = start.get(p) ?? 0;
            if (p.guard !== null && (res[s0 + p.guard]?.meta.changes ?? 0) < 1)
              lostGroup = true;
          }
          for (const p of g.planned) {
            if (lostGroup && p.guard !== null) continue;
            final.set(p.op.op_id, p.result);
            if (
              !lostGroup &&
              p.op.tbl === 'sales' &&
              p.op.kind === 'insert' &&
              !p.existingInsert
            )
              freshSaleOps.add(p.op.op_id);
            if (
              !lostGroup &&
              p.op.tbl === 'quotations' &&
              p.op.kind === 'upsert' &&
              !p.existingInsert &&
              p.result.server_rev === 1 &&
              p.op.row?.device_id === ctx.device.id
            )
              freshQuoteOps.add(p.op.op_id);
          }
          // A lost guard rolls back the whole transaction (`guardAssert`): replay every
          // op of the group, not only the guarded ones, so companions reach round 2 with
          // the purchase movement / recipe still in the group (API-H1, D-104).
          if (lostGroup) lost.push(g.planned.map((p) => p.op));
        }
        for (const r of res) {
          rowsWritten += r.meta.rows_written ?? 0;
          rowsRead += r.meta.rows_read ?? 0;
        }
      } catch (error) {
        if (isGuardAssertion(error)) {
          // D1 rolled the whole batch back. A multi-group batch is bisected so only the
          // group that actually lost its guard is retried in round 2; a singleton is
          // retried intact. Replaying every group without bisecting was the permanent
          // sync livelock (API-C1).
          if (guardFailureAction(list.length) === 'bisect') {
            const mid = Math.ceil(list.length / 2);
            await run(list.slice(0, mid));
            await run(list.slice(mid));
            return;
          }
          for (const g of list) lost.push(g.planned.map((p) => p.op));
          // The lost singleton rolled back changes later groups were planned with.
          // Stop this round and re-plan the rest from committed D1 state (API-H4).
          throw new StopExecution();
        }
        if (!isD1ConstraintError(error)) throw error;
        if (list.length === 1) {
          const g = list[0];
          if (g)
            for (const p of g.planned)
              rejected.push({ op: p.op, code: errorCodeOf(error) });
          // Any rejected singleton can have changed the in-memory lookups later groups
          // were planned with (a day close, a party balance, a bundle recipe, ...).
          // Re-plan the rest from committed D1 state instead of committing a group
          // validated against a rolled-back mutation (API-H1).
          throw new StopExecution();
        }
        const mid = Math.ceil(list.length / 2);
        await run(list.slice(0, mid));
        await run(list.slice(mid));
      }
    };
    try {
      await run(groups);
    } catch (error) {
      if (!(error instanceof StopExecution)) throw error;
    }
    // Ops not applied, rejected or lost (budget, or groups after a D1 rejection) must be
    // planned again next round, in their original order. In particular, a group after a
    // rejected costed movement must not keep the phantom average it was planned with.
    const lostIds = new Set(lost.flat().map((op) => op.op_id));
    const handled = new Set<string>([
      ...final.keys(),
      ...rejected.map(({ op }) => op.op_id),
      ...lostIds,
    ]);
    const nextOps: PushOp[] = [];
    for (const group of groups) {
      for (const planned of group.planned) {
        const opId = planned.op.op_id;
        if (lostIds.has(opId) || !handled.has(opId)) nextOps.push(planned.op);
      }
    }
    pending = groupByTx(nextOps);
  }

  // Rejections are recorded so they are not retried (03 §4.1 step 5); usage ends the request.
  // A rejected transaction is all-or-nothing at planning time, so one receipt per tx.
  const rejectedByTx = new Map<string, { op: PushOp; code: string }[]>();
  for (const entry of rejected) {
    const list = rejectedByTx.get(entry.op.tx_id) ?? [];
    list.push(entry);
    rejectedByTx.set(entry.op.tx_id, list);
  }
  const tail: D1PreparedStatement[] = await Promise.all(
    [...rejectedByTx].map(async ([txId, entries]) => {
      const original = applied.prior.get(txId)?.[0]?.sale_hash;
      const hash =
        original === undefined
          ? ((await saleHash(entries.map((e) => e.op))) ?? null)
          : original;
      return appliedTx(
        db,
        txId,
        ctx.device.id,
        ctx.now,
        'rejected',
        entries.map(({ op, code }, index) => ({
          ...(index === 0 ? { sale_hash: hash } : {}),
          op_id: op.op_id,
          result: 'rejected' as const,
          error_code: code,
        })),
      );
    }),
  );
  for (const { op, code } of rejected) {
    final.set(op.op_id, {
      op_id: op.op_id,
      result: 'rejected',
      error_code: code,
    });
  }
  // API-H5: only a sale insert that actually applied may advance the device's
  // `last_invoice_seq`. Computing this during planning let a rejected, merged-away or
  // deferred sale (even with `Number.MAX_SAFE_INTEGER`) poison every later bill.
  let maxInvoiceSeq = 0;
  for (const op of ops) {
    if (op.tbl !== 'sales' || op.kind !== 'insert' || !op.row) continue;
    if (!freshSaleOps.has(op.op_id)) continue;
    if (final.get(op.op_id)?.result !== 'applied') continue;
    const seq = Number(op.row.invoice_seq);
    if (Number.isSafeInteger(seq) && seq > 0)
      maxInvoiceSeq = Math.max(maxInvoiceSeq, seq);
  }
  if (maxInvoiceSeq > 0)
    tail.push(
      db.prepare(
        'UPDATE devices SET last_invoice_seq = MAX(last_invoice_seq, ?2) WHERE tenant_id = ?1 AND id = ?3',
        maxInvoiceSeq,
        ctx.device.id,
      ),
    );
  let maxQuoteSeq = 0;
  for (const op of ops) {
    if (
      op.tbl !== 'quotations' ||
      op.kind !== 'upsert' ||
      !op.row ||
      !freshQuoteOps.has(op.op_id) ||
      final.get(op.op_id)?.result !== 'applied'
    )
      continue;
    const seq = Number(op.row.quote_seq);
    if (Number.isSafeInteger(seq) && seq > 0)
      maxQuoteSeq = Math.max(maxQuoteSeq, seq);
  }
  if (maxQuoteSeq > 0)
    tail.push(
      db.prepare(
        'UPDATE devices SET last_quote_seq = MAX(last_quote_seq, ?2) WHERE tenant_id = ?1 AND id = ?3',
        maxQuoteSeq,
        ctx.device.id,
      ),
    );
  return {
    results: ops.flatMap((o) => {
      const r = final.get(o.op_id);
      return r ? [r] : [];
    }),
    rowsWritten,
    rowsRead,
    tail,
  };
}
