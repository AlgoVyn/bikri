import { newId } from '@bikri/core';
import type { OutboxEntry } from '@bikri/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfflineError } from '../sync/client.ts';
import { FakeServer } from '../sync/fakeServer.ts';
import { pullAll } from '../sync/pull.ts';
import { pushAll, retryFailed, toWire } from '../sync/push.ts';
import { setKv } from './kv.ts';
import { completeSale } from './sale.ts';
import {
  recoverSales,
  recoveryGroups,
  retryReplacementSale,
} from './saleRecovery.ts';
import { dropTestDbs } from './testDb.ts';
import { NOW, readyDb, sale, shopWithStock, t2Cart } from './testShop.ts';

afterEach(async () => {
  vi.unstubAllGlobals();
  await dropTestDbs();
});

async function rejectedSale() {
  const { db, phone, buds, ctx } = await shopWithStock();
  await setKv(db, 'device_token', 'tok');
  const cart = t2Cart(phone, buds);
  await db.carts.put(cart);
  await completeSale(
    db,
    sale(cart, [{ method: 'cash', amount: 5000000 }]),
    ctx,
    NOW,
  );
  const server = new FakeServer();
  vi.stubGlobal('fetch', server.fetch);
  server.results = () => ({
    result: 'rejected',
    error_code: 'CONSTRAINT_FAILED',
  });
  await pushAll(db);
  const failed = await db.outbox.toArray();
  const review = recoveryGroups(failed, ctx.device_id);
  expect(review).toHaveLength(1);
  return { db, server, ctx, phone, review, failed };
}

describe('recovery from Settings → Sync', () => {
  it('preserves complete bills, sends approval only on the sale and refreshes the average on reconnect', async () => {
    const { db, server, ctx, phone, failed } = await rejectedSale();
    const original = await db.sale_lines.toArray();
    const failedRow = (
      tbl: 'day_closes' | 'expenses',
      offset: number,
    ): OutboxEntry => ({
      op_id: newId(),
      tx_id: newId(),
      row_id: newId(),
      tbl,
      kind: 'insert',
      row: {
        device_id: ctx.device_id,
        period_start: offset === 1 ? NOW - 1 : NOW + offset - 1,
        period_end: NOW + offset,
      },
      created_at: NOW + offset,
      status: 'failed',
      attempts: 1,
      last_error: 'CONSTRAINT_FAILED',
    });
    await db.outbox.bulkAdd([
      failedRow('day_closes', 1),
      failedRow('day_closes', 2),
      failedRow('expenses', 3),
      failedRow('day_closes', 4),
    ]);
    const reviewed = recoveryGroups(
      (await db.outbox.toArray()).reverse(),
      ctx.device_id,
    );
    expect(reviewed.map((g) => g.header.tbl)).toEqual([
      'sales',
      'day_closes',
      'day_closes',
    ]);
    server.online = false;
    await recoverSales(db, ctx.staff_id, reviewed);
    const pending = await db.outbox.where('status').equals('pending').toArray();
    const identity = (e: OutboxEntry) => [
      e.seq,
      e.tx_id,
      e.row_id,
      e.row,
      e.created_at,
    ];
    expect(pending.map(identity)).toEqual(
      reviewed.flatMap((g) => g.entries.map(identity)),
    );
    const wire = pending.map(toWire);
    expect(wire.filter((o) => o.sale_recovery)).toHaveLength(1);
    expect(wire[0]?.sale_recovery).toEqual({
      approved_by: ctx.staff_id,
      rejected_op_ids: failed.map((e) => e.op_id),
    });
    expect(wire.some((o) => failed.some((e) => e.op_id === o.op_id))).toBe(
      false,
    );
    await expect(pushAll(db)).rejects.toThrow(OfflineError);
    expect(
      (await db.outbox.where('status').equals('pending').toArray()).map(toWire),
    ).toEqual(wire);
    server.online = true;
    server.results = () => ({ result: 'applied' });
    server.changes.push({
      seq: 1,
      tbl: 'products',
      op: 'upsert',
      row: { ...phone, avg_cost: 3500000 },
    });
    await pushAll(db);
    await pullAll(db);
    expect((await db.outbox.toArray()).map((e) => e.tbl)).toEqual([
      'expenses',
      'day_closes',
    ]);
    expect(await db.sale_lines.toArray()).toEqual(original);
    expect((await db.products.get(phone.id))?.avg_cost).toBe(3500000);
  });

  it('requires a current owner, writable till and unchanged review', async () => {
    const { db, ctx, review, failed } = await rejectedSale();
    await expect(recoverSales(db, 'other', review)).rejects.toThrow();
    await setKv(db, 'device_kind', 'support');
    await expect(recoverSales(db, ctx.staff_id, review)).rejects.toThrow();
    await setKv(db, 'device_kind', 'till');
    await setKv(db, 'tenant_status', { status: 'read_only' });
    await expect(recoverSales(db, ctx.staff_id, review)).rejects.toThrow();
    expect(await db.outbox.toArray()).toEqual(failed);
    await setKv(db, 'tenant_status', { status: 'active' });
    await db.outbox.update(failed[0]?.seq ?? 0, { op_id: newId() });
    await expect(recoverSales(db, ctx.staff_id, review)).rejects.toThrow(
      'OUTBOX_CHANGED',
    );
    expect(await db.outbox.where('status').equals('pending').count()).toBe(0);
    expect(recoveryGroups(failed, 'other-device')).toEqual([]);
    expect(
      recoveryGroups(
        failed.map((e) => ({ ...e, recovery: true })),
        ctx.device_id,
      ),
    ).toEqual([]);
    expect(
      recoveryGroups(
        failed.map((e) => ({ ...e, last_error: 'UNKNOWN_TABLE' })),
        ctx.device_id,
      ),
    ).toEqual([]);
  });

  it('drops the approval after a rejection and never attaches it to normal Retry', async () => {
    const { db, ctx, review, failed } = await rejectedSale();
    await recoverSales(db, ctx.staff_id, review);
    await pushAll(db);
    await retryFailed(db, [failed[0]?.seq ?? 0]);
    expect(
      (await db.outbox.toArray()).some((e) => toWire(e).sale_recovery),
    ).toBe(false);
  });

  it('retries a replacement without a business date without inventing a backdate', async () => {
    const db = await readyDb('replace');
    const txId = newId();
    await db.outbox.bulkAdd([
      {
        op_id: newId(),
        tx_id: txId,
        tbl: 'sales',
        kind: 'insert',
        row_id: 'sales',
        row: {
          id: 'sales',
          invoice_no: 'INV-A-128',
          replaces_sale_id: 'original',
        },
        created_at: 100,
        status: 'failed',
        attempts: 1,
        last_error: 'SALE_VOID_CONFLICT',
      },
      {
        op_id: newId(),
        tx_id: txId,
        tbl: 'sale_lines',
        kind: 'insert',
        row_id: 'line',
        row: { id: 'line', sale_id: 'sales' },
        created_at: 100,
        status: 'failed',
        attempts: 1,
        last_error: 'SALE_VOID_CONFLICT',
      },
    ]);
    const header = (await db.outbox.where('tx_id').equals(txId).toArray()).find(
      (entry) => entry.tbl === 'sales',
    );
    if (!header) throw new Error('missing sales header');
    await retryReplacementSale(db, 'st-1', header);
    const pending = await db.outbox.toArray();
    expect(pending.every((entry) => entry.status === 'pending')).toBe(true);
    expect(
      pending.find((entry) => entry.tbl === 'sales')?.row?.replaces_sale_id,
    ).toBeNull();
    expect(pending.some((entry) => entry.tbl === 'audit_log')).toBe(false);
  });
});
