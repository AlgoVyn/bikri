import { APP_VERSION, CLIENT_SCHEMA_VERSION, newId } from '@bikri/core';
import type { OutboxEntry } from '@bikri/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finishInitialSync } from '../data/enrol.ts';
import { getKv, getRuntimeKv, setKv } from '../data/kv.ts';
import { retryReplacementSale } from '../data/saleRecovery.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, readyDb } from '../data/testShop.ts';
import { writeAction } from '../data/write.ts';
import {
  OfflineError,
  pendingHeader,
  request,
  SyncHttpError,
  tillRequest,
} from './client.ts';
import {
  backoffDelay,
  IDLE_POLL_MAX_MS,
  mergeRun,
  nextPollDelay,
  notifyLocalWrite,
  retryJitterDelay,
  SyncEngine,
  syncNow,
} from './engine.ts';
import { FakeServer } from './fakeServer.ts';
import { uploadQueued } from './files.ts';
import { refreshMe } from './me.ts';
import {
  expandPullTables,
  fixInvoiceSeq,
  pullAll,
  reconcileRecoveredMasterFields,
  replayOutboxLocally,
  restoreRecovery,
  runSnapshot,
} from './pull.ts';
import { onPullTables } from './pullEvents.ts';
import {
  discardFailed,
  MAX_BATCH_OPS,
  nextBatch,
  pushAll,
  retryFailed,
  toWire,
} from './push.ts';
import { noteShareOpened, SHARE_SYNC_DEFER_MS } from './shareGrace.ts';
import { useSyncState } from './state.ts';
import { applyStatus, isReadOnly } from './status.ts';

let server: FakeServer;

async function enrolled(prefix: string) {
  const db = await readyDb(prefix);
  await setKv(db, 'device_token', 'tok');
  return db;
}

const product = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name_en: `P ${id}`,
  price: 100,
  rev: 1,
  created_at: 1,
  updated_at: 1,
  deleted_at: null,
  ...extra,
});

beforeEach(() => {
  server = new FakeServer();
  vi.stubGlobal('fetch', server.fetch);
  useSyncState
    .getState()
    .set({ phase: 'idle', error: null, progress: null, quotaUntil: null });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  // Clear the module-level Share window left by the hidden-tab tests.
  noteShareOpened(Date.now() - SHARE_SYNC_DEFER_MS);
  await dropTestDbs();
});

describe('client', () => {
  it('sends the bearer token and X-Bikri-Pending; maps errors', async () => {
    const db = await enrolled('cl');
    await writeAction(db, (w) => w.create('categories', { name_en: 'X' }), {
      now: 42,
    });
    expect(await pendingHeader(db)).toBe('1;42');
    await tillRequest(db, '/me');
    const req = server.log.at(-1);
    expect(req?.headers.get('authorization')).toBe('Bearer tok');
    expect(req?.headers.get('x-bikri-app')).toBe(APP_VERSION);
    expect(req?.headers.get('x-bikri-schema')).toBe(
      String(CLIENT_SCHEMA_VERSION),
    );
    expect(req?.headers.get('x-bikri-pending')).toBe('1;42');
    server.override = () => ({
      status: 503,
      json: { error: { code: 'TENANT_QUOTA', message: 'q' } },
      headers: { 'retry-after': '120' },
    });
    const err = await tillRequest(db, '/me').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncHttpError);
    expect((err as SyncHttpError).retryAfter).toBe(120);
    server.override = () => ({ status: 500, json: null });
    expect(
      ((await tillRequest(db, '/me').catch((e: unknown) => e)) as SyncHttpError)
        .code,
    ).toBe('INTERNAL');
    server.online = false;
    expect(
      await tillRequest(db, '/me').catch((e: unknown) => e),
    ).toBeInstanceOf(OfflineError);
    await setKv(db, 'device_token', null);
    expect(
      ((await tillRequest(db, '/me').catch((e: unknown) => e)) as SyncHttpError)
        .code,
    ).toBe('UNAUTHENTICATED');
  });

  it('counts sending ops in the pending report', async () => {
    const db = await enrolled('cl-sending');
    await writeAction(db, (w) => w.create('categories', { name_en: 'Y' }), {
      now: 100,
    });
    await writeAction(db, (w) => w.create('categories', { name_en: 'Z' }), {
      now: 200,
    });
    const entries = await db.outbox.toArray();
    expect(entries).toHaveLength(2);
    await db.outbox.update(entries[0]?.seq as number, {
      status: 'sending',
      sending_at: Date.now(),
      sent_at: Date.now(),
    });
    // Both `pending` and `sending` count; the oldest entry is the pending one.
    expect(await pendingHeader(db)).toBe('2;100');
  });

  it('reports a 5k backlog with native counts, not an anyOf cursor', {
    timeout: 30_000,
  }, async () => {
    const db = await enrolled('cl-many');
    await db.outbox.bulkAdd(
      Array.from({ length: 5_000 }, (_, i) => ({
        op_id: `op-${i}`,
        tx_id: `tx-${i}`,
        tbl: 'categories',
        kind: 'insert',
        row_id: `row-${i}`,
        row: {},
        created_at: i,
        status: 'pending',
        attempts: 0,
      })) as never,
    );
    const started = performance.now();
    expect(await pendingHeader(db)).toBe('5000;0');
    // anyOf('pending','sending').count() took ~7.7 s here in fake-indexeddb.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('file upload queue (SYNC-M2)', () => {
  const queued = (db: Awaited<ReturnType<typeof readyDb>>) =>
    db.file_queue.add({
      kind: 'product_image',
      target_id: 'p1',
      blob: new Blob(['photo']),
      sha256: 'a'.repeat(64),
      staff_id: 'st-1',
      status: 'pending',
      created_at: 1,
    } as never);

  it('keeps auth/schema failures pending for the engine, with Retry-After', async () => {
    const db = await enrolled('files-auth');
    await queued(db);
    server.override = ({ method, path }) =>
      method === 'PUT' && path.startsWith('/files/')
        ? {
            status: 403,
            json: { error: { code: 'DEVICE_REVOKED', message: 'gone' } },
            headers: { 'retry-after': '30' },
          }
        : undefined;
    await expect(uploadQueued(db)).rejects.toMatchObject({
      code: 'DEVICE_REVOKED',
      retryAfter: 30,
    });
    expect(await db.file_queue.where('status').equals('pending').count()).toBe(
      1,
    );
  });

  it('uses one cross-tab lock for file uploads', async () => {
    const db = await enrolled('files-lock');
    await queued(db);
    server.override = ({ method, path }) =>
      method === 'PUT' && path.startsWith('/files/')
        ? { status: 200, json: { key: 'x', size: 5 } }
        : undefined;
    const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
    let acquired = false;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: (lock: unknown) => Promise<number>,
        ) => {
          acquired = true;
          return fn({});
        },
      },
    });
    try {
      expect(await uploadQueued(db)).toBe(1);
      expect(acquired).toBe(true);
    } finally {
      if (original) Object.defineProperty(navigator, 'locks', original);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('does nothing when another tab holds the file lock', async () => {
    const db = await enrolled('files-lock-busy');
    await queued(db);
    const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (
          _name: string,
          _opts: unknown,
          fn: (lock: unknown) => Promise<number>,
        ) => fn(null),
      },
    });
    try {
      expect(await uploadQueued(db)).toBe(0);
      expect(
        await db.file_queue.where('status').equals('pending').count(),
      ).toBe(1);
    } finally {
      if (original) Object.defineProperty(navigator, 'locks', original);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('marks a real client error failed instead of retrying it forever', async () => {
    const db = await enrolled('files-bad');
    await queued(db);
    server.override = ({ method, path }) =>
      method === 'PUT' && path.startsWith('/files/')
        ? {
            status: 400,
            json: { error: { code: 'PAYLOAD_INVALID', message: 'bad' } },
          }
        : undefined;
    await uploadQueued(db);
    expect(await db.file_queue.where('status').equals('failed').count()).toBe(
      1,
    );
  });

  it('yields between 3-file waves when a new write needs to sync', async () => {
    const db = await enrolled('files-yield');
    for (let i = 0; i < 5; i += 1) {
      await db.file_queue.add({
        kind: 'product_image',
        target_id: `p${i}`,
        blob: new Blob([`photo-${i}`]),
        sha256: String(i).repeat(64),
        staff_id: 'st-1',
        status: 'pending',
        created_at: i + 1,
      } as never);
    }
    server.override = ({ method, path }) =>
      method === 'PUT' && path.startsWith('/files/')
        ? { status: 200, json: { key: 'x', size: 7 } }
        : undefined;
    let queuedWork = false;
    const uploaded = await uploadQueued(db, 30, () => queuedWork);
    expect(uploaded).toBe(5);

    for (let i = 5; i < 10; i += 1) {
      await db.file_queue.add({
        kind: 'product_image',
        target_id: `p${i}`,
        blob: new Blob([`photo-${i}`]),
        sha256: String(i).repeat(64),
        staff_id: 'st-1',
        status: 'pending',
        created_at: i + 1,
      } as never);
    }
    queuedWork = true;
    const partial = await uploadQueued(db, 30, () => queuedWork);
    expect(partial).toBe(3);
    expect(await db.file_queue.where('status').equals('pending').count()).toBe(
      2,
    );
  });
});

describe('push (03 §3, §4.1)', () => {
  const entry = (
    seq: number,
    tx: string,
    extra: Partial<OutboxEntry> = {},
  ): OutboxEntry => ({
    seq,
    op_id: `op${seq}`,
    tx_id: tx,
    tbl: 'products',
    kind: 'upsert',
    row_id: `r${seq}`,
    row: { id: `r${seq}` },
    created_at: 1,
    status: 'pending',
    attempts: 0,
    ...extra,
  });

  it('cuts batches only between transactions, ≤ 200 ops and ≤ 512 KB', () => {
    const many = Array.from({ length: 150 }, (_, i) => entry(i, 'a')).concat(
      Array.from({ length: 100 }, (_, i) => entry(200 + i, 'b')),
    );
    expect(nextBatch(many)).toHaveLength(150);
    const big = 'x'.repeat(300 * 1024);
    const heavy = [
      entry(1, 'a', { row: { id: 'r1', note: big } }),
      entry(2, 'b', { row: { id: 'r2', note: big } }),
    ];
    expect(nextBatch(heavy)).toHaveLength(1);
    const full = Array.from({ length: 250 }, (_, i) => entry(i, `t${i}`));
    expect(nextBatch(full)).toHaveLength(MAX_BATCH_OPS);
    expect(
      toWire(entry(1, 'a', { kind: 'delete', updated_by: 'st-1' })),
    ).toEqual({
      op_id: 'op1',
      tx_id: 'a',
      tbl: 'products',
      kind: 'delete',
      row_id: 'r1',
      base_rev: 0,
      updated_by: 'st-1',
      created_at: 1,
    });
    expect(toWire(entry(1, 'a', { kind: 'insert', tbl: 'sales' })).kind).toBe(
      'insert',
    );
  });

  it('applied ops leave the outbox; rejected ones stay failed; retry and discard', async () => {
    const db = await enrolled('push');
    await writeAction(db, async (w) => {
      await w.create('categories', { id: 'c-ok', name_en: 'Ok' });
      await w.create('categories', { id: 'c-bad', name_en: 'Bad' });
    });
    await db.pull_shadow.put({
      tbl: 'categories',
      id: 'c-ok',
      row: { id: 'c-ok' },
    });
    server.results = (op) =>
      op.row?.id === 'c-bad'
        ? { result: 'rejected', error_code: 'UNIQUE_VIOLATION' }
        : { result: 'applied' };
    const out = await pushAll(db);
    expect(out).toMatchObject({ sent: 2, applied: 1, rejected: 1 });
    const left = await db.outbox.toArray();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({
      status: 'failed',
      last_error: 'UNIQUE_VIOLATION',
    });
    expect(await db.pull_shadow.count()).toBe(0);
    const body = server.log.find((l) => l.path === '/sync/push')?.body as {
      device_id: string;
      schema_version: number;
    };
    expect(body).toMatchObject({
      device_id: 'dev-1',
      schema_version: CLIENT_SCHEMA_VERSION,
    });
    // A failed op is not pushed again until Retry.
    server.log = [];
    await pushAll(db);
    expect(server.log).toHaveLength(0);
    const oldOpId = left[0]?.op_id;
    await retryFailed(db, [left[0]?.seq ?? 0]);
    const retried = await db.outbox.where('status').equals('pending').first();
    expect(retried?.op_id).not.toBe(oldOpId);
    expect(await db.outbox.where('status').equals('pending').count()).toBe(1);
    await db.outbox
      .where('status')
      .equals('pending')
      .modify({ status: 'failed' });
    await db.pull_shadow.put({
      tbl: 'categories',
      id: 'c-bad',
      row: { id: 'c-bad', name_en: 'Server', rev: 1 },
    });
    await discardFailed(db, [left[0]?.seq ?? 0]);
    expect(await db.outbox.count()).toBe(0);
    expect((await db.categories.get('c-bad'))?.name_en).toBe('Server');
  });

  it('ignores unknown ids and leaves a pending edit for its own transaction', async () => {
    const db = await enrolled('discard-pending');
    const category = await writeAction(
      db,
      (w) => w.create('categories', { name_en: 'First' }),
      { now: NOW },
    );
    await writeAction(
      db,
      (w) => w.update('categories', category.id, { name_en: 'Second' }),
      { now: NOW + 1 },
    );
    const [first] = await db.outbox.orderBy('seq').toArray();
    if (first?.seq === undefined) throw new Error('no op');
    await db.outbox.update(first.seq, { status: 'failed' });
    await db.pull_shadow.put({
      tbl: 'categories',
      id: category.id,
      row: { id: category.id, name_en: 'Server', rev: 1 },
    });
    await discardFailed(db, [9999]);
    expect(await db.outbox.count()).toBe(2);
    await discardFailed(db, [first.seq]);
    expect(await db.outbox.count()).toBe(1);
    expect((await db.categories.get(category.id))?.name_en).toBe('Second');
  });

  it('keeps the applied row as the shadow for a newer pending edit', async () => {
    const db = await enrolled('shadow-newer');
    const category = await writeAction(
      db,
      (w) => w.create('categories', { name_en: 'First' }),
      { now: NOW },
    );
    const first = await db.outbox.orderBy('seq').first();
    if (!first?.seq) throw new Error('no op');
    // Simulate an edit queued while the first request is in flight.
    await db.outbox.update(first.seq, { status: 'sending' });
    await writeAction(
      db,
      (w) => w.update('categories', category.id, { name_en: 'Second' }),
      { now: NOW + 1 },
    );
    await db.outbox.update(first.seq, { status: 'pending' });
    expect(await db.outbox.count()).toBe(2);
    await pushAll(db);
    expect(await db.outbox.count()).toBe(0);
    expect(await db.pull_shadow.count()).toBe(0);
  });

  it('keeps the newer restore point when a delete is applied and its follower is rejected', async () => {
    const db = await enrolled('shadow-delete');
    const category = await writeAction(
      db,
      (w) => w.create('categories', { name_en: 'First' }),
      { now: NOW },
    );
    server.results = () => ({ result: 'applied', server_rev: 1 });
    await pushAll(db);
    const stored = await db.categories.get(category.id);
    expect(stored?.rev).toBe(1);

    await writeAction(db, (w) => w.remove('categories', category.id), {
      now: NOW + 1,
    });
    const remove = await db.outbox.orderBy('seq').last();
    if (!remove?.seq) throw new Error('no op');
    await db.outbox.update(remove.seq, { status: 'sending' });
    await writeAction(
      db,
      (w) => w.update('categories', category.id, { name_en: 'Second' }),
      { now: NOW + 2 },
    );
    expect(await db.pull_shadow.count()).toBe(1);
    // The delete is applied; the follow-up edit is rejected. Its pre-delete restore
    // point must survive so discarding the failed edit does not keep the optimistic row.
    server.results = (op) =>
      op.op_id === remove.op_id
        ? { result: 'applied' }
        : { result: 'rejected', error_code: 'UNIQUE_VIOLATION' };
    await pushAll(db);
    expect(await db.outbox.count()).toBe(1);
    expect(await db.pull_shadow.count()).toBe(1);
    expect(
      (await db.pull_shadow.get(['categories', category.id]))?.row,
    ).toMatchObject({
      id: category.id,
      deleted_at: null,
    });
  });

  it('recomputes a part-refunded status after a rejected refund is discarded', async () => {
    const db = await enrolled('discard-refund');
    await db.sales.add({
      id: 's-ref',
      total: 1000,
      status: 'refunded',
      created_at: 1,
    } as never);
    await db.refunds.bulkAdd([
      { id: 'r-keep', sale_id: 's-ref', exact_amount: 600, created_at: 1 },
      { id: 'r-bad', sale_id: 's-ref', exact_amount: 400, created_at: 1 },
    ] as never);
    await db.outbox.add({
      op_id: 'op-refund',
      tx_id: 'tx-refund',
      tbl: 'refunds',
      kind: 'insert',
      row_id: 'r-bad',
      row: { id: 'r-bad', sale_id: 's-ref' },
      created_at: 1,
      status: 'failed',
      attempts: 1,
    });
    const failed = await db.outbox.orderBy('seq').last();
    await discardFailed(db, [failed?.seq ?? 0]);
    expect((await db.sales.get('s-ref'))?.status).toBe('part_refunded');
  });

  it('adopts the server revision after an applied master write', async () => {
    const db = await enrolled('rev');
    await writeAction(db, (w) => w.create('categories', { name_en: 'New' }), {
      now: 42,
    });
    const created = (await db.categories.toArray())[0];
    if (!created) throw new Error('no category');
    expect(created.rev).toBe(0);
    await pushAll(db);
    expect((await db.categories.get(created.id))?.rev).toBe(1);

    await db.products.put(product('p1', { rev: 4, price: 100 }));
    server.results = (op) =>
      op.row?.id === 'p1'
        ? { result: 'applied', server_rev: 5 }
        : { result: 'applied', server_rev: 1 };
    await writeAction(db, (w) => w.update('products', 'p1', { price: 200 }), {
      now: 43,
    });
    await pushAll(db);
    expect(await db.products.get('p1')).toMatchObject({ price: 200, rev: 5 });
    expect(await db.outbox.count()).toBe(0);
  });

  it('settles a normal applied edit with the server row and no shadow', async () => {
    const db = await enrolled('shadow-applied');
    await db.products.put(
      product('p-ok', { rev: 1, avg_cost: 500, on_hand_milli: 1000 }),
    );
    await writeAction(
      db,
      (w) => w.update('products', 'p-ok', { name_en: 'Renamed' }),
      { now: NOW },
    );
    server.results = () => ({ result: 'applied', server_rev: 2 });
    await pushAll(db);
    expect(await db.pull_shadow.count()).toBe(0);
    // The server-managed cost is the local (still unconfirmed) value; a plain applied
    // edit proves the row is the server row, so it is kept as-is.
    expect(await db.products.get('p-ok')).toMatchObject({
      name_en: 'Renamed',
      avg_cost: 500,
      rev: 2,
    });
  });

  it('keeps the pre-edit cost in the restore point when a newer op is rejected (POS-H1)', async () => {
    const db = await enrolled('shadow-cost');
    await db.products.put(
      product('p1', { rev: 1, avg_cost: 500, last_cost: 500 }),
    );
    await writeAction(
      db,
      (w) => w.update('products', 'p1', { name_en: 'Renamed' }),
      { now: NOW },
    );
    // A costed delivery in a second transaction changes the server-managed cost while
    // the first edit is still in the outbox (its op payload omits avg_cost).
    await writeAction(
      db,
      (w) => w.update('products', 'p1', { avg_cost: 700, last_cost: 900 }),
      { now: NOW + 1 },
    );
    const [first, second] = await db.outbox.orderBy('seq').toArray();
    server.results = (op) =>
      op.op_id === first?.op_id
        ? { result: 'applied', server_rev: 2 }
        : { result: 'rejected', error_code: 'CONSTRAINT_FAILED' };
    await pushAll(db);
    // The restore point is the pre-edit row plus the accepted op, not the live row
    // with the unaccepted delivery cost.
    expect(await db.pull_shadow.get(['products', 'p1'])).toMatchObject({
      source: 'local',
      row: { name_en: 'Renamed', avg_cost: 500, last_cost: 500, rev: 2 },
    });
    await discardFailed(db, [second?.seq ?? 0]);
    expect(await db.products.get('p1')).toMatchObject({
      name_en: 'Renamed',
      avg_cost: 500,
      last_cost: 500,
    });
  });

  it('deletes a never-synced row when its create and edit are both discarded (POS-H1)', async () => {
    const db = await enrolled('discard-create-edit');
    await writeAction(
      db,
      (w) => w.create('categories', { id: 'c-phantom', name_en: 'First' }),
      { now: NOW },
    );
    await writeAction(
      db,
      (w) => w.update('categories', 'c-phantom', { name_en: 'Second' }),
      { now: NOW + 1 },
    );
    // The edit's shadow is the never-synced `rev: 0` create.
    expect(await db.pull_shadow.get(['categories', 'c-phantom'])).toMatchObject(
      {
        source: 'local',
        row: { rev: 0 },
      },
    );
    await db.outbox.toCollection().modify({ status: 'failed' });
    const seqs = (await db.outbox.toArray()).map(
      (entry) => entry.seq as number,
    );
    await discardFailed(db, seqs);
    expect(await db.categories.get('c-phantom')).toBeUndefined();
    expect(await db.pull_shadow.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
  });

  it('keeps a rev-0 row while its create op still exists (POS-H1)', async () => {
    const db = await enrolled('discard-create-kept');
    await writeAction(
      db,
      (w) => w.create('categories', { id: 'c-pending', name_en: 'First' }),
      { now: NOW },
    );
    await writeAction(
      db,
      (w) => w.update('categories', 'c-pending', { name_en: 'Second' }),
      { now: NOW + 1 },
    );
    const edit = await db.outbox.orderBy('seq').last();
    await db.outbox.update(edit?.seq as number, { status: 'failed' });
    // Only the edit is discarded; the create op remains, so the row may still exist
    // on the server and must not be deleted.
    await discardFailed(db, [edit?.seq as number]);
    expect(await db.categories.get('c-pending')).toBeDefined();
    expect(await db.outbox.count()).toBe(1);
  });

  it('does not downgrade a newer revision applied from a pull shadow (SYNC-M1)', async () => {
    const db = await enrolled('rev-guard');
    await db.categories.add({
      id: 'c1',
      name_en: 'Local',
      rev: 4,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    } as never);
    await writeAction(
      db,
      (w) => w.update('categories', 'c1', { name_en: 'Mine' }),
      {
        now: 2,
      },
    );
    // A pull parked a newer server row while this edit was pending; the applied push
    // reports an older server revision and must not lower it back.
    await db.pull_shadow.put({
      tbl: 'categories',
      id: 'c1',
      source: 'server',
      row: {
        id: 'c1',
        name_en: 'Server',
        rev: 6,
        created_at: 1,
        updated_at: 3,
        deleted_at: null,
      },
    });
    server.results = () => ({ result: 'applied', server_rev: 5 });
    await pushAll(db);
    expect(await db.categories.get('c1')).toMatchObject({
      name_en: 'Server',
      rev: 6,
    });
    expect(await db.outbox.count()).toBe(0);
  });

  it('does not release a claim another tab took over on a transport error (SYNC-M3)', async () => {
    const db = await enrolled('claim-race');
    await writeAction(db, (w) => w.create('categories', { name_en: 'Race' }), {
      now: 42,
    });
    const original = server.fetch;
    let raced = false;
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!raced && String(input).includes('/sync/push')) {
          raced = true;
          await db.outbox.toCollection().modify({
            status: 'sending',
            claim_token: 'other-tab',
            sending_at: Date.now(),
          });
        }
        return original(input, init);
      },
    );
    server.override = ({ path }) =>
      path === '/sync/push'
        ? { status: 500, json: { error: { code: 'INTERNAL', message: 'x' } } }
        : undefined;
    await expect(pushAll(db)).rejects.toBeInstanceOf(SyncHttpError);
    const row = (await db.outbox.toArray())[0];
    expect(row?.status).toBe('sending');
    expect(row?.claim_token).toBe('other-tab');
  });

  it('does not reset an unanswered op claimed by another tab (SYNC-M3)', async () => {
    const db = await enrolled('claim-race-answer');
    await writeAction(db, (w) => w.create('categories', { name_en: 'Race' }), {
      now: 42,
    });
    const original = server.fetch;
    let raced = false;
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!raced && String(input).includes('/sync/push')) {
          raced = true;
          await db.outbox.toCollection().modify({
            status: 'sending',
            claim_token: 'other-tab',
            sending_at: Date.now(),
          });
        }
        return original(input, init);
      },
    );
    server.override = ({ path }) =>
      path === '/sync/push'
        ? { json: { results: [], server_time: 1, latest_seq: 0 } }
        : undefined;
    await pushAll(db);
    const row = (await db.outbox.toArray())[0];
    expect(row?.status).toBe('sending');
    expect(row?.claim_token).toBe('other-tab');
  });

  it('flushes a visible till with a full cycle only when the outbox has work', async () => {
    const db = await enrolled('visible-full');
    const engine = new SyncEngine(db);
    const kinds: string[] = [];
    (
      engine as unknown as {
        cycle: (kind: string) => Promise<void>;
        flushOnVisible: () => Promise<void>;
      }
    ).cycle = async (kind: string) => {
      kinds.push(kind);
    };
    await (
      engine as unknown as { flushOnVisible: () => Promise<void> }
    ).flushOnVisible();
    expect(kinds).toEqual(['pull']);
    await db.outbox.add({
      op_id: newId(),
      tx_id: newId(),
      tbl: 'categories',
      kind: 'insert',
      row_id: 'c-visible',
      row: { id: 'c-visible', name_en: 'Visible' },
      created_at: 1,
      status: 'pending',
      attempts: 0,
    });
    await (
      engine as unknown as { flushOnVisible: () => Promise<void> }
    ).flushOnVisible();
    expect(kinds).toEqual(['pull', 'full']);
    engine.stop();
  });

  it('serialises a pull through the shared per-tenant sync lock', async () => {
    const db = await enrolled('pull-lock');
    const names: string[] = [];
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      locks: {
        request: async (
          name: string,
          fn: () => Promise<unknown>,
        ): Promise<unknown> => {
          names.push(name);
          return fn();
        },
      },
    });
    await pullAll(db);
    expect(new Set(names)).toEqual(new Set([`bikri-sync-${db.tenantId}`]));
  });

  it('does not stamp last_pull_at when a pull hits the 200-page cap', async () => {
    const db = await enrolled('pull-cap');
    let seq = 0;
    server.override = ({ path }) => {
      if (path !== '/sync/pull') return undefined;
      seq += 1;
      return {
        json: {
          changes: [
            {
              seq,
              tbl: 'products',
              op: 'upsert',
              row: product(`p-${seq}`),
            },
          ],
          next_since: seq,
          has_more: true,
          server_time: Date.now(),
          restore_epoch: '1',
          restore_point_at: 0,
          tenant_status: { status: 'active', since: null },
          support: null,
          poll_after_ms: 60_000,
        },
      };
    };
    const notified: Array<ReadonlySet<string> | null> = [];
    const stop = onPullTables((tables) => notified.push(tables));
    try {
      await pullAll(db);
    } finally {
      stop();
    }
    expect(await getRuntimeKv(db, 'last_pull_at', null)).toBeNull();
    expect(notified).toHaveLength(1);
    expect(notified[0]?.has('products')).toBe(true);
  });

  it('maps pulled tables to derived stores, conflicts and completion refresh', () => {
    expect(
      [
        ...expandPullTables(
          new Set(['stock_movements', 'ledger_entries', 'products']),
          true,
        ),
      ].sort(),
    ).toEqual([
      'kv',
      'ledger_entries',
      'party_balances',
      'products',
      'stock_levels',
      'stock_movements',
      'sync_conflicts',
    ]);
  });

  it('serialises a push through navigator.locks when the browser provides it', async () => {
    const db = await enrolled('push-lock');
    const names: string[] = [];
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      locks: {
        request: async (
          name: string,
          fn: () => Promise<unknown>,
        ): Promise<unknown> => {
          names.push(name);
          return fn();
        },
      },
    });
    await writeAction(
      db,
      (w) => w.create('categories', { name_en: 'Locked' }),
      { now: 44 },
    );
    await pushAll(db);
    expect(names).toContain(`bikri-sync-${db.tenantId}`);
    expect(await db.outbox.count()).toBe(0);
  });

  it('cannot overlap a push with a pull across tabs (POS-M1)', async () => {
    const db = await enrolled('sync-lock');
    await writeAction(
      db,
      (w) => w.create('categories', { name_en: 'Locked' }),
      { now: 45 },
    );
    // A real per-name queue: two calls with the same name never run together.
    const queues = new Map<string, Promise<unknown>>();
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      locks: {
        request: (
          name: string,
          fn: () => Promise<unknown>,
        ): Promise<unknown> => {
          const previous = queues.get(name) ?? Promise.resolve();
          const next = previous.then(fn, fn);
          queues.set(
            name,
            next.then(
              () => undefined,
              () => undefined,
            ),
          );
          return next;
        },
      },
    });
    const events: string[] = [];
    let releasePush: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    const originalFetch = server.fetch;
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/sync/push')) {
          events.push('push');
          await gate;
        } else if (url.includes('/sync/pull')) {
          events.push('pull');
        }
        return originalFetch(input, init);
      },
    );
    const pushing = pushAll(db);
    await vi.waitFor(() => expect(events).toEqual(['push']));
    const pulling = pullAll(db);
    // Give the pull every chance to start while the push is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual(['push']);
    releasePush();
    await Promise.all([pushing, pulling]);
    expect(events).toEqual(['push', 'pull']);
  });

  it('queues a push requested while a pull is already running', async () => {
    const db = await enrolled('engine-queue');
    const engine = new SyncEngine(db);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    (
      engine as unknown as {
        cycle: (kind: string) => Promise<void>;
      }
    ).cycle = async (kind: string) => {
      calls.push(kind);
      if (kind === 'pull') await gate;
    };
    const pull = engine.run('pull');
    const push = engine.run('push');
    expect(calls).toEqual(['pull']);
    release();
    await Promise.all([pull, push]);
    expect(calls).toEqual(['pull', 'push']);
    engine.stop();
  });

  it('reclaims an unfinished sending claim and sends it before later ops', async () => {
    const db = await enrolled('claim');
    await writeAction(
      db,
      (w) => w.create('categories', { id: 'c-claim', name_en: 'Claim' }),
      { now: 42 },
    );
    // A reload or a stopped engine can leave a claim with no response. The next push
    // must resend it, in order, instead of skipping it and sending newer ops first.
    await db.outbox
      .toCollection()
      .modify({ status: 'sending', sending_at: Date.now() - 10 * 60_000 });
    await writeAction(
      db,
      (w) =>
        w.create('products', {
          name_en: 'Product',
          sku: 'SKU-CLAIM',
          price: 100,
        }),
      { now: 43 },
    );
    server.log = [];
    await pushAll(db);
    const pushes = server.log.filter((l) => l.path === '/sync/push');
    expect(pushes).toHaveLength(1);
    const body = pushes[0]?.body as { ops: { tbl: string }[] };
    expect(body.ops.map((op) => op.tbl)).toEqual(['categories', 'products']);
    expect(await db.outbox.count()).toBe(0);
  });

  it('reclaims a fresh sending claim immediately under the cross-tab lock', async () => {
    const db = await enrolled('claim-lock');
    await writeAction(
      db,
      (w) => w.create('categories', { id: 'c-lock', name_en: 'Lock' }),
      { now: 42 },
    );
    await db.outbox
      .toCollection()
      .modify({ status: 'sending', sending_at: Date.now() });
    await writeAction(
      db,
      (w) =>
        w.create('products', {
          name_en: 'After',
          sku: 'SKU-LOCK',
          price: 100,
        }),
      { now: 43 },
    );
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      locks: {
        request: async (
          _name: string,
          fn: () => Promise<unknown>,
        ): Promise<unknown> => fn(),
      },
    });
    server.log = [];
    await pushAll(db);
    const pushes = server.log.filter((l) => l.path === '/sync/push');
    expect(pushes).toHaveLength(1);
    const body = pushes[0]?.body as { ops: { tbl: string }[] };
    expect(body.ops.map((op) => op.tbl)).toEqual(['categories', 'products']);
    expect(await db.outbox.count()).toBe(0);
  });

  it('does not leapfrog a fresh sending claim without a lock', async () => {
    const db = await enrolled('claim-no-lock');
    await writeAction(
      db,
      (w) => w.create('categories', { id: 'c-no-lock', name_en: 'Wait' }),
      { now: 42 },
    );
    await db.outbox
      .toCollection()
      .modify({ status: 'sending', sending_at: Date.now() });
    await writeAction(
      db,
      (w) =>
        w.create('products', {
          name_en: 'After',
          sku: 'SKU-NOLOCK',
          price: 100,
        }),
      { now: 43 },
    );
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: undefined });
    server.log = [];
    await pushAll(db);
    expect(server.log.filter((l) => l.path === '/sync/push')).toHaveLength(0);
    expect(await db.outbox.where('status').equals('sending').count()).toBe(1);
    expect(await db.outbox.where('status').equals('pending').count()).toBe(1);
  });

  it('keeps the authoritative average parked at the same revision without rolling back product edits', async () => {
    const db = await enrolled('shadow-cost');
    await db.products.add(product('p1', { avg_cost: 6000, rev: 3 }));
    await writeAction(db, (w) =>
      w.update('products', 'p1', { name_en: 'Edited' }),
    );
    await db.pull_shadow.put({
      tbl: 'products',
      id: 'p1',
      source: 'server',
      row: product('p1', { avg_cost: 5000, rev: 3 }),
    });
    server.results = () => ({ result: 'applied', server_rev: 3 });
    await pushAll(db);
    expect(await db.products.get('p1')).toMatchObject({
      name_en: 'Edited',
      avg_cost: 5000,
      rev: 3,
    });
    expect(await db.pull_shadow.count()).toBe(0);
  });

  it('applies a pulled server shadow when a conflict_merged push settles', async () => {
    const db = await enrolled('shadow-merged');
    const category = await writeAction(
      db,
      (w) => w.create('categories', { name_en: 'Local' }),
      { now: NOW },
    );
    await db.pull_shadow.put({
      tbl: 'categories',
      id: category.id,
      source: 'server',
      row: { ...category, name_en: 'Server merged', rev: 2 },
    });
    server.results = () => ({ result: 'conflict_merged', server_rev: 2 });
    await pushAll(db);
    expect((await db.categories.get(category.id))?.name_en).toBe(
      'Server merged',
    );
    expect(await db.pull_shadow.count()).toBe(0);
  });

  it('discards an empty set and a local create without a server shadow', async () => {
    const db = await enrolled('discard-edge');
    await expect(discardFailed(db, [999])).resolves.toEqual([]);
    await writeAction(
      db,
      (w) => w.create('categories', { id: 'c-new', name_en: 'New' }),
      { now: 42 },
    );
    const entry = (await db.outbox.toArray())[0];
    await db.outbox
      .where('seq')
      .equals(entry?.seq ?? 0)
      .modify({ status: 'failed' });
    await discardFailed(db, [entry?.seq ?? 0]);
    expect(await db.categories.get('c-new')).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
  });

  it('leaves an unanswered op pending instead of dropping or sending it twice', async () => {
    const db = await enrolled('unanswered');
    const first = {
      op_id: newId(),
      tx_id: newId(),
      tbl: 'products' as const,
      kind: 'upsert' as const,
      row_id: 'p-one',
      row: product('p-one'),
      base_rev: 0,
      changed_fields: [],
      created_at: Date.now(),
      status: 'pending' as const,
      attempts: 0,
    };
    const second = {
      ...first,
      op_id: newId(),
      tx_id: newId(),
      row_id: 'p-two',
      row: product('p-two'),
    };
    await db.outbox.bulkAdd([first, second]);
    let calls = 0;
    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            json: {
              results:
                calls++ === 0
                  ? [{ op_id: first.op_id, result: 'applied' }]
                  : [],
              server_time: 1,
              latest_seq: 0,
            },
          }
        : undefined;
    await pushAll(db);
    expect((await db.outbox.toArray()).map((e) => e.row_id)).toEqual(['p-two']);
    expect((await db.outbox.toArray())[0]?.status).toBe('pending');
  });

  it('returns an in-flight batch to pending when the transport fails', async () => {
    const db = await enrolled('sending');
    await db.outbox.add({
      op_id: newId(),
      tx_id: newId(),
      tbl: 'products',
      kind: 'upsert',
      row_id: 'p-send',
      row: product('p-send'),
      base_rev: 0,
      changed_fields: [],
      created_at: Date.now(),
      status: 'pending',
      attempts: 0,
    });
    server.override = ({ path }) =>
      path === '/sync/push'
        ? { status: 500, json: { error: { code: 'INTERNAL', message: 'x' } } }
        : undefined;
    await expect(pushAll(db)).rejects.toBeInstanceOf(SyncHttpError);
    expect((await db.outbox.toArray())[0]?.status).toBe('pending');
  });

  it('pushes in several batches and stops when the server processed nothing', async () => {
    const db = await enrolled('push2');
    for (let i = 0; i < 3; i += 1) {
      await writeAction(db, async (w) => {
        for (let j = 0; j < 80; j += 1)
          await w.create('categories', { name_en: `C${i}-${j}` });
      });
    }
    const out = await pushAll(db);
    expect(out.sent).toBe(240);
    expect(server.log.filter((l) => l.path === '/sync/push')).toHaveLength(2);
    await writeAction(db, (w) => w.create('categories', { name_en: 'Z' }));
    server.override = ({ path }) =>
      path === '/sync/push'
        ? { json: { results: [], server_time: 1, latest_seq: 0 } }
        : undefined;
    const none = await pushAll(db);
    expect(none.applied).toBe(0);
    expect(await db.outbox.count()).toBe(1);
  });

  it('delete ops carry updated_by (D-104)', async () => {
    const db = await enrolled('del');
    await writeAction(db, (w) =>
      w.create('categories', { id: 'c-1', name_en: 'X' }),
    );
    await db.outbox.clear();
    await writeAction(db, (w) => w.remove('categories', 'c-1'), {
      actor: 'st-1',
    });
    await pushAll(db);
    const last = server.log.at(-1)?.body as { ops: unknown[] } | undefined;
    const op = last?.ops[0];
    expect(op).toMatchObject({
      kind: 'delete',
      row_id: 'c-1',
      updated_by: 'st-1',
    });
  });
});

describe('pull (03 §4.2)', () => {
  it('applies pages, keeps pending local edits (pull_shadow), updates caches for new ledger rows', async () => {
    const db = await enrolled('pull');
    await writeAction(db, (w) =>
      w.create('categories', { id: 'c-local', name_en: 'Mine' }),
    );
    server.changes = [
      { seq: 1, tbl: 'products', op: 'upsert', row: product('p1') },
      {
        seq: 2,
        tbl: 'categories',
        op: 'upsert',
        row: { id: 'c-local', name_en: 'Server', rev: 2 },
      },
      {
        seq: 3,
        tbl: 'stock_movements',
        op: 'upsert',
        row: {
          id: 'sm1',
          product_id: 'p1',
          qty_delta_milli: 5000,
          created_at: 1,
          device_id: 'dev-2',
        },
      },
      { seq: 4, tbl: 'nonsense', op: 'upsert', row: { id: 'x' } },
    ];
    for (let i = 5; i < 1105; i += 1)
      server.changes.push({
        seq: i,
        tbl: 'products',
        op: 'upsert',
        row: product(`q${i}`),
      });
    await pullAll(db);
    expect(await getKv(db, 'pull_cursor', 0)).toBe(1104);
    expect((await db.categories.get('c-local'))?.name_en).toBe('Mine');
    expect(
      (await db.pull_shadow.get(['categories', 'c-local']))?.row.name_en,
    ).toBe('Server');
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(5000);
    expect(await db.products.count()).toBe(1101);
    expect(server.log.filter((l) => l.path === '/sync/pull')).toHaveLength(3);
    // The same ledger row again does not double-count.
    server.changes.push({
      seq: 2000,
      tbl: 'stock_movements',
      op: 'upsert',
      row: {
        id: 'sm1',
        product_id: 'p1',
        qty_delta_milli: 5000,
        created_at: 1,
      },
    });
    await pullAll(db);
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(5000);
    expect(await getKv(db, 'restore_epoch', null)).toBe('1');
  });

  it('keeps the local refund status when a pulled sale row is older', async () => {
    const db = await enrolled('pull-status');
    const sale = {
      id: 's-status',
      total: 100,
      status: 'part_refunded',
      business_date: '2026-10-27',
      created_at: 1,
    };
    await db.sales.put(sale);
    server.changes = [
      {
        seq: 1,
        tbl: 'sales',
        op: 'upsert',
        row: { ...sale, status: 'paid' },
      },
    ];
    await pullAll(db);
    expect((await db.sales.get('s-status'))?.status).toBe('part_refunded');
    server.changes = [
      { seq: 2, tbl: 'sales', op: 'upsert', row: { ...sale, status: 'void' } },
    ];
    await pullAll(db);
    expect((await db.sales.get('s-status'))?.status).toBe('void');
    // A new sale row keeps the server status.
    server.changes = [
      {
        seq: 3,
        tbl: 'sales',
        op: 'upsert',
        row: { ...sale, id: 's-new', status: 'refunded' },
      },
    ];
    await pullAll(db);
    expect((await db.sales.get('s-new'))?.status).toBe('refunded');
  });

  it('leaves unrelated legacy outbox rows intact after a void collision', async () => {
    const db = await enrolled('legacy-void');
    const local = { id: 'local', sale_id: 'original', created_at: 1 };
    const other = { id: 'other', device_id: 'dev-1', created_at: 2 };
    await db.sale_voids.add(local);
    await db.sales.add(other);
    for (const [tbl, row] of [
      ['sales', other],
      ['sale_voids', local],
    ] as const) {
      await db.table<Omit<OutboxEntry, 'tx_id'>, number>('outbox').add({
        tbl,
        row,
        op_id: newId(),
        kind: 'insert',
        row_id: row.id,
        status: 'pending',
        attempts: 0,
        created_at: row.created_at,
      });
    }
    server.changes = [
      {
        tbl: 'sale_voids',
        seq: 1,
        op: 'upsert',
        row: { ...local, id: 'winner' },
      },
    ];
    await pullAll(db);
    expect(await db.outbox.toArray()).toMatchObject([
      { row_id: 'other', status: 'pending' },
    ]);
    expect(await db.sale_voids.toArray()).toMatchObject([{ id: 'winner' }]);
    expect(await db.sales.get('other')).toBeDefined();
  });

  it('drops the losing local void transaction when the server has a winning void (SYNC-H1)', async () => {
    const db = await enrolled('pull-void-race');
    const sale = {
      id: 's1',
      total: 1000,
      paid_total: 1000,
      status: 'paid',
      business_date: '2026-10-27',
      created_at: 1,
    };
    await db.sales.add(sale as never);
    const txId = 'tx-local-void';
    await db.sale_voids.add({
      id: 'local-void',
      sale_id: 's1',
      reason: 'local',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: 2,
    } as never);
    await db.payments.add({
      id: 'local-reversal',
      direction: 'out',
      method: 'cash',
      purpose: 'void',
      amount: 1000,
      sale_id: 's1',
      created_at: 2,
    } as never);
    await db.ledger_entries.add({
      id: 'local-ledger',
      party_type: 'customer',
      party_id: 'c1',
      amount: -500,
      source_type: 'void',
      source_id: 'local-void',
      created_at: 2,
    } as never);
    await db.stock_movements.add({
      id: 'local-movement',
      product_id: 'p1',
      qty_delta_milli: 1000,
      reason_code: 'void_return',
      ref_id: 'local-void',
      created_at: 2,
    } as never);
    await db.audit_log.add({
      id: 'local-audit',
      action: 'void',
      entity: 'sale_voids',
      entity_id: 'local-void',
      created_at: 2,
    } as never);
    for (const [tbl, id] of [
      ['sale_voids', 'local-void'],
      ['payments', 'local-reversal'],
      ['ledger_entries', 'local-ledger'],
      ['stock_movements', 'local-movement'],
      ['audit_log', 'local-audit'],
    ] as const) {
      await db.outbox.add({
        op_id: newId(),
        tx_id: txId,
        tbl,
        kind: 'insert',
        row_id: id,
        row: { id },
        created_at: 2,
        status: 'pending',
        attempts: 0,
      });
    }
    server.changes = [
      {
        seq: 1,
        tbl: 'sale_voids',
        op: 'upsert',
        row: {
          id: 'server-void',
          sale_id: 's1',
          reason: 'server',
          replacement_sale_id: null,
          device_id: 'dev-2',
          staff_id: 'st-1',
          business_date: '2026-10-27',
          created_at: 3,
        },
      },
    ];
    await pullAll(db);
    expect(await getKv(db, 'pull_cursor', 0)).toBe(1);
    expect(await getKv(db, 'pull_errors', [])).toEqual([]);
    expect(await db.sale_voids.get('server-void')).toMatchObject({
      reason: 'server',
    });
    expect(await db.sale_voids.get('local-void')).toBeUndefined();
    for (const [tbl, id] of [
      ['payments', 'local-reversal'],
      ['ledger_entries', 'local-ledger'],
      ['stock_movements', 'local-movement'],
      ['audit_log', 'local-audit'],
    ] as const)
      expect(await db.table(tbl).get(id)).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
    // Caches are rebuilt without the discarded void: no double restock/credit.
    expect(await db.stock_levels.get('p1')).toBeUndefined();
    expect(await db.party_balances.get(['customer', 'c1'])).toBeUndefined();
  });

  it('keeps a queued replacement sale when the server void wins (POS-C1)', async () => {
    const db = await enrolled('pull-void-reissue-race');
    const base = {
      device_id: 'dev-1',
      branch_id: 'br-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: 2,
    };
    await db.sales.bulkAdd([
      {
        ...base,
        id: 'orig',
        status: 'paid',
        total: 1000,
        paid_total: 1000,
        udhaar_amount: 0,
        created_at: 1,
      },
      {
        ...base,
        id: 'repl',
        status: 'paid',
        total: 1000,
        paid_total: 1000,
        udhaar_amount: 0,
        replaces_sale_id: 'orig',
      },
    ] as never);
    await db.sale_lines.add({
      id: 'repl-line',
      sale_id: 'repl',
      qty_milli: 1000,
      created_at: 2,
    } as never);
    await db.payments.add({
      id: 'repl-pay',
      sale_id: 'repl',
      direction: 'in',
      method: 'cash',
      purpose: 'sale',
      amount: 1000,
      ...base,
    } as never);
    await db.stock_movements.add({
      id: 'repl-move',
      product_id: 'p1',
      qty_delta_milli: -1000,
      reason_code: 'sale',
      ref_id: 'repl',
      ref_type: 'sale',
      ...base,
    } as never);
    const payment = {
      ...base,
      id: 'local-payout',
      sale_id: 'orig',
      purpose: 'void',
      direction: 'out',
      method: 'cash',
      amount: 500,
    };
    const ledger = {
      ...base,
      id: 'local-credit',
      party_type: 'customer',
      party_id: 'c1',
      amount: -500,
      source_type: 'void',
      source_id: 'local-void',
    };
    const restock = {
      ...base,
      id: 'local-return',
      product_id: 'p1',
      reason_code: 'void_return',
      ref_type: 'void',
      ref_id: 'local-void',
      qty_delta_milli: 1000,
    };
    const audit = {
      ...base,
      id: 'local-audit',
      entity: 'sale_voids',
      entity_id: 'local-void',
      action: 'reissue',
    };
    await db.payments.add(payment);
    await db.ledger_entries.add(ledger);
    await db.stock_movements.add(restock);
    await db.audit_log.add(audit);
    const txId = 'tx-local-reissue';
    await db.sale_voids.add({
      ...base,
      id: 'local-void',
      sale_id: 'orig',
      reason: 'local',
      replacement_sale_id: 'repl',
    } as never);
    for (const [tbl, id] of [
      ['sale_voids', 'local-void'],
      ['payments', payment.id],
      ['ledger_entries', ledger.id],
      ['stock_movements', restock.id],
      ['audit_log', audit.id],
      ['sales', 'repl'],
      ['sale_lines', 'repl-line'],
      ['payments', 'repl-pay'],
      ['stock_movements', 'repl-move'],
    ] as const)
      await db.outbox.add({
        op_id: newId(),
        tx_id: txId,
        tbl,
        kind: 'insert',
        row_id: id,
        row: await db.table(tbl).get(id),
        created_at: 2,
        status: 'pending',
        attempts: 0,
      });
    server.changes = [
      {
        seq: 1,
        tbl: 'sale_voids',
        op: 'upsert',
        row: {
          id: 'server-void',
          sale_id: 'orig',
          reason: 'server',
          replacement_sale_id: null,
          device_id: 'dev-2',
          staff_id: 'st-1',
          business_date: '2026-10-27',
          created_at: 3,
        },
      },
      {
        seq: 2,
        tbl: 'payments',
        op: 'upsert',
        row: { ...payment, id: 'server-payout', device_id: 'dev-2' },
      },
      {
        seq: 3,
        tbl: 'ledger_entries',
        op: 'upsert',
        row: {
          ...ledger,
          id: 'server-credit',
          device_id: 'dev-2',
          source_id: 'server-void',
        },
      },
      {
        seq: 4,
        tbl: 'stock_movements',
        op: 'upsert',
        row: {
          ...restock,
          id: 'server-return',
          device_id: 'dev-2',
          ref_id: 'server-void',
        },
      },
    ];
    await pullAll(db);
    expect(await db.payments.get(payment.id)).toBeUndefined();
    expect(await db.payments.get('server-payout')).toBeDefined();
    expect(await db.ledger_entries.get(ledger.id)).toBeUndefined();
    expect(await db.stock_movements.get(restock.id)).toBeUndefined();
    expect(await db.audit_log.get(audit.id)).toBeUndefined();
    expect((await db.party_balances.get(['customer', 'c1']))?.balance).toBe(
      -500,
    );
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(0);
    expect(await db.sale_voids.get('server-void')).toMatchObject({
      reason: 'server',
    });
    expect(await db.sale_voids.get('local-void')).toBeUndefined();
    // The replacement bill and its children stay visible and queued for review.
    expect(await db.sales.get('repl')).toBeDefined();
    expect(await db.sale_lines.get('repl-line')).toBeDefined();
    expect(await db.payments.get('repl-pay')).toBeDefined();
    expect(await db.stock_movements.get('repl-move')).toBeDefined();
    const kept = await db.outbox.orderBy('seq').toArray();
    expect(kept).toHaveLength(4);
    expect(
      kept.every(
        (entry) =>
          entry.status === 'failed' &&
          entry.last_error === 'SALE_VOID_CONFLICT',
      ),
    ).toBe(true);
    const header = kept.find((e) => e.tbl === 'sales');
    if (!header?.seq) throw new Error('missing replacement');
    await expect(retryFailed(db, [header.seq])).rejects.toThrow(
      'SALE_VOID_CONFLICT',
    );
    await expect(retryReplacementSale(db, 'unknown', header)).rejects.toThrow(
      'FORBIDDEN',
    );
    await retryReplacementSale(
      db,
      'st-1',
      header,
      'Owner confirmed the replacement',
    );
    await expect(retryReplacementSale(db, 'st-1', header)).rejects.toThrow(
      'OUTBOX_CHANGED',
    );
    const pending = await db.outbox.toArray();
    expect(
      pending.find((e) => e.tbl === 'sales')?.row?.replaces_sale_id,
    ).toBeNull();
    expect((await db.sales.get('repl'))?.replaces_sale_id).toBeNull();
    expect(
      pending.every((e) => e.status === 'pending' && e.tx_id !== txId),
    ).toBe(true);
    expect(new Set(pending.map((e) => e.tx_id)).size).toBe(1);
    const auditEntry = pending.find(
      (e) => e.tbl === 'audit_log' && e.row?.action === 'sale_backdated',
    );
    expect(auditEntry?.row).toMatchObject({
      action: 'sale_backdated',
      entity: 'sales',
      entity_id: 'repl',
      device_id: 'dev-1',
      staff_id: 'st-1',
    });
    expect(JSON.parse(String(auditEntry?.row?.after_json))).toMatchObject({
      attributed_staff_id: 'st-1',
      business_date: '2026-10-27',
      reason: 'Owner confirmed the replacement',
    });
    expect(pending.map((e) => e.row_id)).toEqual([
      'repl',
      'repl-line',
      'repl-pay',
      'repl-move',
      String(auditEntry?.row_id),
    ]);
    const seqs = pending
      .map((e) => e.seq)
      .filter((seq): seq is number => typeof seq === 'number')
      .sort((a, b) => a - b);
    expect(seqs).toEqual(
      Array.from({ length: seqs.length }, (_, i) => (seqs[0] ?? 0) + i),
    );
    await pushAll(db);
    expect(await db.outbox.count()).toBe(0);
  });

  it('quarantines a malformed row and a unique collision without wedging the cursor', async () => {
    const db = await enrolled('pull-bad');
    server.changes = [
      {
        seq: 1,
        tbl: 'products',
        op: 'upsert',
        row: { ...product('p1'), price: { bad: true } } as never,
      },
      {
        seq: 10,
        tbl: 'products',
        op: 'upsert',
        row: { ...product('p-missing'), id: '' } as never,
      },
      {
        seq: 11,
        tbl: 'products',
        op: 'upsert',
        row: { ...product('p-long'), notes: 'x'.repeat(4_001) } as never,
      },
      {
        seq: 12,
        tbl: 'products',
        op: 'upsert',
        row: { ...product('p-float'), price: 1.5 } as never,
      },
      { seq: 2, tbl: 'products', op: 'upsert', row: product('p2') },
      {
        seq: 3,
        tbl: 'sale_voids',
        op: 'upsert',
        row: {
          id: 'void-1',
          sale_id: 'sale-1',
          reason: 'x',
          created_at: 1,
        },
      },
      {
        seq: 4,
        tbl: 'sale_voids',
        op: 'upsert',
        row: {
          id: 'void-2',
          sale_id: 'sale-1',
          reason: 'y',
          created_at: 1,
        },
      },
    ];
    await pullAll(db);
    expect(await db.products.get('p2')).toBeDefined();
    expect(await getKv(db, 'pull_cursor', 0)).toBe(4);
    const errors = await getKv<unknown[]>(db, 'pull_errors', []);
    expect(errors).toHaveLength(5);
  });

  it('410 SNAPSHOT_REQUIRED runs a resumable snapshot, then continues from snapshot_seq', async () => {
    const db = await enrolled('snap');
    server.floor = 50;
    server.tables = {
      products: Array.from({ length: 1200 }, (_, i) =>
        product(`p${String(i).padStart(4, '0')}`),
      ),
      stock_movements: [
        {
          id: 'sm1',
          product_id: 'p0001',
          qty_delta_milli: 3000,
          created_at: 1,
        },
      ],
    };
    server.snapshotSeq = 55;
    server.changes = [
      {
        seq: 60,
        tbl: 'products',
        op: 'upsert',
        row: product('p0001', { name_en: 'Latest' }),
      },
    ];
    const seen: number[] = [];
    // Fail after the second snapshot page to prove resume.
    let pages = 0;
    server.override = ({ path, query }) => {
      if (path === '/sync/snapshot' && query.get('tbl')) {
        pages += 1;
        if (pages === 2)
          return {
            status: 503,
            json: { error: { code: 'INTERNAL', message: 'x' } },
          };
      }
      return undefined;
    };
    await expect(pullAll(db, (d) => seen.push(d))).rejects.toBeInstanceOf(
      SyncHttpError,
    );
    expect(await getRuntimeKv(db, 'snapshot_state', null)).toMatchObject({
      index: 0,
      after: 'p0499',
    });
    server.override = null;
    await pullAll(db, (d) => seen.push(d));
    expect(await db.products.count()).toBe(1200);
    expect((await db.products.get('p0001'))?.name_en).toBe('Latest');
    expect((await db.stock_levels.get('p0001'))?.on_hand_milli).toBe(3000);
    expect(await getRuntimeKv(db, 'snapshot_state', null)).toBeNull();
    expect(await getKv(db, 'pull_cursor', 0)).toBe(60);
    expect(seen.at(-1)).toBe(1201);
  });

  it('quarantines a snapshot row and lets the server void win a sale_id collision', async () => {
    const db = await enrolled('snap-void');
    const local = {
      id: 'local-void',
      sale_id: 'sale-1',
      reason: 'local',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: NOW,
    };
    const txId = 'tx-losing-void';
    await db.sale_voids.add(local);
    await db.outbox.add({
      op_id: newId(),
      tx_id: txId,
      tbl: 'sale_voids',
      kind: 'insert',
      row_id: 'local-void',
      row: local,
      status: 'pending',
      attempts: 0,
      created_at: NOW,
    });
    // A void transaction also carries its reversal rows; all of them must go.
    await db.payments.add({
      id: 'local-reversal',
      direction: 'out',
      method: 'cash',
      purpose: 'void',
      amount: 500,
      sale_id: 'sale-1',
      created_at: NOW,
    } as never);
    await db.outbox.add({
      op_id: newId(),
      tx_id: txId,
      tbl: 'payments',
      kind: 'insert',
      row_id: 'local-reversal',
      row: { id: 'local-reversal' },
      status: 'pending',
      attempts: 0,
      created_at: NOW,
    });
    server.tables = {
      sale_voids: [
        {
          id: 'server-void',
          sale_id: 'sale-1',
          reason: 'server',
          replacement_sale_id: null,
          device_id: 'dev-1',
          staff_id: 'st-1',
          business_date: '2026-10-27',
          created_at: NOW + 1,
        },
      ],
    };
    server.snapshotSeq = 70;
    await runSnapshot(db);
    expect(await db.sale_voids.get('server-void')).toMatchObject({
      reason: 'server',
    });
    expect(await db.sale_voids.get('local-void')).toBeUndefined();
    expect(await db.payments.get('local-reversal')).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
    expect(await getRuntimeKv(db, 'snapshot_state', null)).toBeNull();
    expect(await getKv(db, 'pull_cursor', 0)).toBe(70);
  });

  it('recovers a synced sale recorded after a backup containing a faster till’s sale', async () => {
    const db = await enrolled('restore-skew');
    await addShop(db);
    await setKv(db, 'restore_epoch', '1');
    const fast = { id: 'fast', device_id: 'dev-2', created_at: NOW + 3600000 };
    const line = {
      id: 'fast-line',
      sale_id: 'fast',
      created_at: fast.created_at,
    };
    await db.sales.add(fast);
    await db.sale_lines.add(line);
    const { buildShopExport } = await import('../data/shopExport.ts');
    const { parseExportFile } = await import('../admin/restore.ts');
    const backup = await parseExportFile(
      (await buildShopExport(db, { now: NOW + 1 })).blob,
    );
    await db.sales.add({
      id: 'later',
      device_id: 'dev-1',
      created_at: NOW + 600000,
    });
    await db.sale_lines.add({
      id: 'later-line',
      sale_id: 'later',
      created_at: NOW + 600000,
    });
    server.restoreEpoch = '2';
    server.restorePointAt = backup.exported_at;
    server.tables = { sales: [fast], sale_lines: [line] };
    await pullAll(db);
    expect((await db.outbox.toArray()).map((op) => op.row_id)).toEqual([
      'later',
      'later-line',
    ]);
    expect(await db.sales.count()).toBe(2);
  });

  it('restore recovery re-sends own ledger rows since the restore point and re-downloads', async () => {
    const db = await enrolled('restore');
    await setKv(db, 'restore_epoch', '1');
    await setKv(db, 'invoice_seq', 3);
    await db.sales.bulkAdd([
      {
        id: 's-old',
        device_id: 'dev-1',
        invoice_seq: 1,
        invoice_no: 'A-A-1',
        created_at: NOW - 1000,
      },
      {
        id: 's-new',
        device_id: 'dev-1',
        invoice_seq: 7,
        invoice_no: 'A-A-7',
        created_at: NOW + 1000,
      },
      {
        id: 's-other',
        device_id: 'dev-2',
        invoice_seq: 1,
        invoice_no: 'A-B-1',
        created_at: NOW + 1000,
      },
    ]);
    await db.sale_lines.bulkAdd([
      { id: 'l-old', sale_id: 's-old', created_at: NOW - 1000 },
      { id: 'l-new', sale_id: 's-new', created_at: NOW + 1000 },
    ]);
    await db.audit_log.add({
      id: 'server-approval',
      action: 'sale_recovered',
      entity: 'sales',
      entity_id: 's-new',
      device_id: 'dev-1',
      staff_id: 'st-1',
      created_at: NOW + 2000,
    });
    server.restoreEpoch = '99';
    server.restorePointAt = NOW + 1;
    server.tables = {
      sales: [
        {
          id: 's-old',
          device_id: 'dev-1',
          invoice_seq: 1,
          invoice_no: 'A-A-1',
          created_at: 100,
        },
      ],
    };
    await pullAll(db);
    const resent = await db.outbox.toArray();
    expect(resent.map((e) => e.row_id)).toEqual(['s-new', 'l-new']);
    expect(resent[0]?.kind).toBe('insert');
    // The restored snapshot has s-old; the recovered s-new is replayed locally at once.
    expect(await db.sales.count()).toBe(2);
    expect((await db.sales.get('s-old'))?.invoice_no).toBe('A-A-1');
    expect((await db.sales.get('s-new'))?.invoice_no).toBe('A-A-7');
    expect(await getKv(db, 'restore_epoch', null)).toBe('99');
    expect(await getKv(db, 'invoice_seq', 0)).toBe(7);
    await db.sales.put({
      id: 's-9',
      device_id: 'dev-1',
      invoice_seq: 9,
      invoice_no: 'A-A-9',
      created_at: 1,
    });
    await fixInvoiceSeq(db);
    expect(await getKv(db, 'invoice_seq', 0)).toBe(9);
    await restoreRecovery(db, 0, '99');
    expect(
      (await db.outbox.toArray()).filter((e) => e.row_id === 's-9'),
    ).toHaveLength(1);
  });

  it('does not re-queue a ledger row that is already pending in the outbox', async () => {
    const db = await enrolled('restore-queued');
    await setKv(db, 'restore_epoch', '1');
    const row = {
      id: 's-pending',
      device_id: 'dev-1',
      invoice_seq: 5,
      invoice_no: 'A-A-5',
      created_at: NOW + 1000,
    };
    await db.sales.add(row);
    await db.outbox.add({
      op_id: newId(),
      tx_id: newId(),
      tbl: 'sales',
      kind: 'insert',
      row_id: 's-pending',
      row,
      status: 'pending',
      attempts: 0,
      created_at: NOW + 1000,
    });
    server.restoreEpoch = '99';
    server.restorePointAt = NOW + 1;
    server.tables = { sales: [] };
    await pullAll(db);
    const queued = (await db.outbox.toArray()).filter(
      (entry) => entry.row_id === 's-pending',
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]?.recovery).not.toBe(true);
  });

  it('keeps a failed transaction locally and does not re-queue it during restore recovery', async () => {
    const db = await enrolled('restore-failed');
    await setKv(db, 'restore_epoch', '1');
    const row = {
      id: 's-failed',
      device_id: 'dev-1',
      invoice_seq: 4,
      invoice_no: 'A-A-4',
      created_at: NOW + 1000,
    };
    await db.sales.add(row);
    await db.outbox.add({
      op_id: newId(),
      tx_id: newId(),
      tbl: 'sales',
      kind: 'insert',
      row_id: 's-failed',
      row,
      status: 'failed',
      last_error: 'CONSTRAINT_FAILED',
      attempts: 1,
      created_at: NOW + 1000,
    });
    server.restoreEpoch = '99';
    server.restorePointAt = NOW + 1;
    server.tables = { sales: [] };
    await pullAll(db);
    // The rejected sale is still visible (and discardable) after the restore.
    expect(await db.sales.get('s-failed')).toMatchObject(row);
    const failed = (await db.outbox.toArray()).filter(
      (entry) => entry.row_id === 's-failed',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.status).toBe('failed');
    expect(failed[0]?.recovery).not.toBe(true);
  });

  it('keeps pending siblings of a partially failed transaction during restore recovery', async () => {
    const db = await enrolled('restore-failed-sibling');
    await setKv(db, 'restore_epoch', '1');
    const txId = newId();
    const sale = {
      id: 's-failed-parent',
      device_id: 'dev-1',
      invoice_seq: 5,
      invoice_no: 'A-A-5',
      created_at: NOW + 1000,
    };
    const line = {
      id: 'l-failed-sibling',
      sale_id: 's-failed-parent',
      created_at: NOW + 1000,
    };
    await db.sales.add(sale);
    await db.sale_lines.add(line);
    await db.outbox.bulkAdd([
      {
        op_id: newId(),
        tx_id: txId,
        tbl: 'sales',
        kind: 'insert',
        row_id: sale.id,
        row: sale,
        status: 'failed',
        last_error: 'CONSTRAINT_FAILED',
        attempts: 1,
        created_at: NOW + 1000,
      },
      {
        op_id: newId(),
        tx_id: txId,
        tbl: 'sale_lines',
        kind: 'insert',
        row_id: line.id,
        row: line,
        status: 'pending',
        attempts: 0,
        created_at: NOW + 1000,
      },
    ]);
    server.restoreEpoch = '99';
    server.restorePointAt = NOW + 1;
    server.tables = { sales: [] };
    await pullAll(db);
    expect(await db.sale_lines.get(line.id)).toMatchObject(line);
    const queued = (await db.outbox.toArray()).filter(
      (entry) => entry.row_id === line.id,
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]?.recovery).not.toBe(true);
  });

  it('groups restore recovery by document and keeps the snapshot state', async () => {
    const db = await enrolled('restore-groups');
    const base = {
      device_id: 'dev-1',
      branch_id: 'br-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: 1000,
    };
    const saleId = 's1';
    const refundId = 'r1';
    const voidId = 'v1';
    const purchaseId = 'p1';
    const returnId = 'sr1';
    await db.sales.add({
      ...base,
      id: saleId,
      invoice_no: 'A-A-1',
      invoice_seq: 1,
    });
    await db.sale_lines.add({
      id: 'sl1',
      sale_id: saleId,
      product_id: 'prod-1',
      created_at: 1000,
    });
    await db.payments.bulkAdd([
      { id: 'pay-sale', sale_id: saleId, purpose: 'sale', created_at: 1000 },
      {
        id: 'pay-refund',
        // The real refund writer sets both ids; the refund document must own the payment.
        sale_id: saleId,
        refund_id: refundId,
        purpose: 'refund',
        created_at: 1000,
      },
      {
        id: 'pay-purchase',
        purchase_id: purchaseId,
        purpose: 'purchase_paid_now',
        created_at: 1000,
      },
      {
        id: 'pay-return',
        supplier_return_id: returnId,
        purpose: 'supplier_refund',
        created_at: 1000,
      },
      {
        id: 'pay-void',
        sale_id: saleId,
        purpose: 'void',
        created_at: 1000,
      },
    ] as never);
    await db.refunds.add({
      id: refundId,
      sale_id: saleId,
      created_at: 1000,
    });
    await db.refund_lines.add({
      id: 'rl1',
      refund_id: refundId,
      sale_line_id: 'sl1',
      created_at: 1000,
    });
    await db.sale_voids.add({
      id: voidId,
      sale_id: saleId,
      created_at: 1000,
    });
    await db.purchases.add({
      id: purchaseId,
      created_at: 1000,
      business_date: '2026-10-27',
    });
    await db.purchase_lines.add({
      id: 'pl1',
      purchase_id: purchaseId,
      created_at: 1000,
    });
    await db.supplier_returns.add({
      id: returnId,
      created_at: 1000,
      business_date: '2026-10-27',
    });
    await db.supplier_return_lines.add({
      id: 'srl1',
      return_id: returnId,
      created_at: 1000,
    });
    await db.ledger_entries.bulkAdd([
      {
        id: 'l-sale',
        source_type: 'sale',
        source_id: saleId,
        created_at: 1000,
      },
      {
        id: 'l-refund',
        source_type: 'refund',
        source_id: refundId,
        created_at: 1000,
      },
      {
        id: 'l-void',
        source_type: 'void',
        source_id: voidId,
        created_at: 1000,
      },
      {
        id: 'l-pay',
        source_type: 'payment',
        source_id: 'pay-sale',
        created_at: 1000,
      },
      {
        id: 'l-purchase',
        source_type: 'purchase',
        source_id: purchaseId,
        created_at: 1000,
      },
      {
        id: 'l-return',
        source_type: 'supplier_return',
        source_id: returnId,
        created_at: 1000,
      },
      {
        id: 'l-adjust',
        source_type: 'adjustment',
        source_id: null,
        created_at: 1000,
      },
    ] as never);
    await db.stock_movements.bulkAdd([
      {
        id: 'm-sale',
        reason_code: 'sale',
        ref_id: saleId,
        product_id: 'prod-1',
        created_at: 1000,
      },
      {
        id: 'm-refund',
        reason_code: 'refund_return',
        ref_id: refundId,
        product_id: 'prod-1',
        created_at: 1000,
      },
      {
        id: 'm-void',
        reason_code: 'void_return',
        ref_id: voidId,
        product_id: 'prod-1',
        created_at: 1000,
      },
      {
        id: 'm-purchase',
        reason_code: 'purchase',
        ref_id: purchaseId,
        product_id: 'prod-1',
        created_at: 1000,
      },
      {
        id: 'm-return',
        reason_code: 'supplier_return',
        ref_id: returnId,
        product_id: 'prod-1',
        created_at: 1000,
      },
      {
        id: 'm-count',
        reason_code: 'count',
        ref_id: null,
        product_id: 'prod-1',
        created_at: 1000,
      },
    ] as never);
    await db.expenses.add({
      id: 'e1',
      created_at: 1000,
      business_date: '2026-10-27',
    });
    await db.cash_moves.add({ id: 'cm1', created_at: 1000 });
    await db.day_closes.add({
      id: 'dc1',
      device_id: 'dev-1',
      period_end: 1000,
      business_date: '2026-10-27',
      created_at: 1000,
    });
    await db.audit_log.bulkAdd([
      {
        id: 'a-void',
        entity: 'sale_voids',
        entity_id: voidId,
        created_at: 1000,
      },
      {
        id: 'a-refund',
        entity: 'refunds',
        entity_id: refundId,
        created_at: 1000,
      },
      { id: 'a-sale', entity: 'sales', entity_id: saleId, created_at: 1000 },
      {
        id: 'a-expense',
        entity: 'expenses',
        entity_id: 'e1',
        created_at: 1000,
      },
      { id: 'a-other', entity: 'staff', entity_id: 'st-1', created_at: 1000 },
    ] as never);

    // Ledger rows are caches' source of truth; give the synthetic rows the fields a
    // real write always has so the replay after restore can rebuild balances.
    await db.ledger_entries
      .toCollection()
      .modify({ amount: 100, party_type: 'customer', party_id: 'c1' });
    for (const tbl of [
      'payments',
      'refunds',
      'sale_voids',
      'purchases',
      'supplier_returns',
      'ledger_entries',
      'stock_movements',
      'expenses',
      'cash_moves',
      'day_closes',
      'audit_log',
    ] as const)
      await db.table(tbl).toCollection().modify({ device_id: 'dev-1' });
    server.tables = {};
    await restoreRecovery(db, 500, 'epoch-2');
    const queued = await db.outbox.toArray();
    expect(new Set(queued.map((op) => op.tbl)).size).toBeGreaterThan(8);
    // A refund payment must travel with its refund, not with the original sale.
    const refundTx = queued.find(
      (op) => op.tbl === 'refunds' && op.row_id === refundId,
    )?.tx_id;
    expect(refundTx).toBeDefined();
    for (const rowId of ['pay-refund', 'rl1', 'l-refund', 'm-refund'])
      expect(queued.find((op) => op.row_id === rowId)?.tx_id).toBe(refundTx);
    const perTx = new Map<string, number>();
    for (const op of queued)
      perTx.set(op.tx_id, (perTx.get(op.tx_id) ?? 0) + 1);
    expect(Math.max(...perTx.values())).toBeLessThanOrEqual(200);
    expect(await getKv(db, 'restore_epoch', null)).toBe('epoch-2');
    expect(await getRuntimeKv(db, 'snapshot_state', null)).toBeNull();
    // Recovery replays the rows it queued so the till is usable before the next push.
    expect(await db.sales.count()).toBe(1);
    expect(await db.sale_voids.count()).toBe(1);
  });

  it('keeps a recovered void & reissue in one transaction (SYNC-H2)', async () => {
    const db = await enrolled('restore-reissue');
    const base = {
      device_id: 'dev-1',
      branch_id: 'br-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: 1000,
    };
    await db.sales.bulkAdd([
      {
        ...base,
        id: 'orig',
        invoice_no: 'A-A-1',
        invoice_seq: 1,
        paid_total: 1000,
        udhaar_amount: 0,
      },
      {
        ...base,
        id: 'replacement',
        invoice_no: 'A-A-2',
        invoice_seq: 2,
        paid_total: 1000,
        udhaar_amount: 0,
        replaces_sale_id: 'orig',
      },
    ] as never);
    await db.sale_lines.bulkAdd([
      { id: 'orig-line', sale_id: 'orig', created_at: 1000 },
      { id: 'repl-line', sale_id: 'replacement', created_at: 1000 },
    ] as never);
    await db.sale_voids.add({
      ...base,
      id: 'void-1',
      sale_id: 'orig',
      reason: 'Wrong Item',
      replacement_sale_id: 'replacement',
    } as never);
    await db.payments.bulkAdd([
      {
        ...base,
        id: 'void-pay',
        direction: 'out',
        method: 'cash',
        purpose: 'void',
        amount: 1000,
        sale_id: 'orig',
      },
      {
        ...base,
        id: 'repl-pay',
        direction: 'in',
        method: 'cash',
        purpose: 'sale',
        amount: 1000,
        sale_id: 'replacement',
      },
    ] as never);
    await db.stock_movements.bulkAdd([
      {
        ...base,
        id: 'void-move',
        product_id: 'prod-1',
        qty_delta_milli: 1000,
        reason_code: 'void_return',
        ref_id: 'void-1',
      },
      {
        ...base,
        id: 'repl-move',
        product_id: 'prod-1',
        qty_delta_milli: -1000,
        reason_code: 'sale',
        ref_id: 'replacement',
      },
    ] as never);
    await db.audit_log.bulkAdd([
      {
        id: 'void-audit',
        action: 'void',
        entity: 'sale_voids',
        entity_id: 'void-1',
        device_id: 'dev-1',
        created_at: 1000,
      },
      {
        id: 'repl-audit',
        action: 'sale_backdated',
        entity: 'sales',
        entity_id: 'replacement',
        device_id: 'dev-1',
        created_at: 1000,
      },
    ] as never);
    server.tables = {};
    await restoreRecovery(db, 500, 'epoch-2');
    const queued = await db.outbox.toArray();
    const voidOp = queued.find(
      (op) => op.tbl === 'sale_voids' && op.row_id === 'void-1',
    );
    expect(voidOp).toBeDefined();
    const groupTx = voidOp?.tx_id;
    for (const [tbl, id] of [
      ['sales', 'replacement'],
      ['sale_lines', 'repl-line'],
      ['payments', 'void-pay'],
      ['payments', 'repl-pay'],
      ['stock_movements', 'void-move'],
      ['stock_movements', 'repl-move'],
      ['audit_log', 'void-audit'],
      ['audit_log', 'repl-audit'],
    ] as const)
      expect(
        queued.find((op) => op.tbl === tbl && op.row_id === id)?.tx_id,
      ).toBe(groupTx);
  });

  it('restore recovery re-sends master rows created or changed after the restore point', async () => {
    const db = await enrolled('restore-master');
    const later = NOW + 1000;
    await db.staff.add({
      id: 'st-new',
      name: 'New cashier',
      role: 'cashier',
      active: 1,
      permissions_json: '{}',
      created_at: later,
      updated_at: later,
      deleted_at: null,
      rev: 1,
      updated_by: 'st-1',
    });
    await db.customers.bulkAdd([
      {
        id: 'c-new',
        name: 'New Customer',
        phone: '',
        created_at: later,
        updated_at: later,
        deleted_at: null,
        rev: 1,
        updated_by: 'st-new',
      },
      {
        id: 'c-old',
        name: 'Old customer',
        phone: '',
        created_at: NOW - 1000,
        updated_at: NOW - 1000,
        deleted_at: null,
        rev: 1,
        updated_by: 'st-1',
      },
      {
        id: 'c-queued',
        name: 'Queued customer',
        phone: '',
        created_at: later,
        updated_at: later,
        deleted_at: null,
        rev: 1,
        updated_by: 'st-1',
      },
    ]);
    await db.products.add({
      id: 'p-new',
      name_en: 'New product',
      price: 100,
      created_at: later,
      updated_at: later,
      deleted_at: null,
      rev: 1,
      updated_by: 'st-new',
    });
    await db.suppliers.add({
      id: 'sup-del',
      name: 'Deleted supplier',
      phone: '',
      created_at: NOW - 1000,
      updated_at: later,
      deleted_at: later,
      rev: 2,
      updated_by: 'st-1',
    });
    await db.outbox.add({
      op_id: 'op-queued',
      tx_id: 'tx-queued',
      tbl: 'customers',
      kind: 'upsert',
      row_id: 'c-queued',
      row: { id: 'c-queued', name: 'Queued customer' },
      base_rev: 1,
      changed_fields: ['name'],
      created_at: later,
      status: 'pending',
      attempts: 0,
    });
    await db.ledger_entries.bulkAdd([
      {
        id: 'l-open-new',
        party_type: 'customer',
        party_id: 'c-new',
        amount: 5000,
        source_type: 'opening',
        source_id: null,
        staff_id: 'st-new',
        device_id: 'dev-1',
        created_at: later,
      },
      {
        id: 'l-open-old',
        party_type: 'customer',
        party_id: 'c-old',
        amount: 7000,
        source_type: 'opening',
        source_id: null,
        staff_id: 'st-1',
        device_id: 'dev-1',
        created_at: later,
      },
      {
        id: 'l-sale',
        party_type: 'customer',
        party_id: 'c-new',
        amount: 1000,
        source_type: 'sale',
        source_id: 's-new',
        staff_id: 'st-new',
        device_id: 'dev-1',
        created_at: later,
      },
    ] as never);
    await db.sales.add({
      id: 's-new',
      invoice_no: 'A-A-1',
      invoice_seq: 1,
      device_id: 'dev-1',
      staff_id: 'st-new',
      created_at: later,
    });
    await db.sale_lines.add({
      id: 'sl-new',
      sale_id: 's-new',
      product_id: 'p-new',
      created_at: later,
    });
    await db.payments.add({
      id: 'pay-new',
      sale_id: 's-new',
      purpose: 'sale',
      amount: 1000,
      staff_id: 'st-new',
      device_id: 'dev-1',
      created_at: later,
    });
    server.tables = {};
    await restoreRecovery(db, NOW + 1, 'epoch-3');

    const outbox = await db.outbox.toArray();
    const byRow = (id: string) => outbox.filter((entry) => entry.row_id === id);
    expect(byRow('c-new')).toHaveLength(1);
    expect(byRow('c-new')[0]).toMatchObject({
      kind: 'upsert',
      tbl: 'customers',
    });
    expect(byRow('p-new')).toHaveLength(1);
    // The server snapshot has no supplier with this id, so sending a delete would
    // fail; the recovered delete is pruned (POS-H3).
    expect(byRow('sup-del')).toHaveLength(0);
    // A row already queued keeps its original op and is not queued twice.
    expect(byRow('c-queued')).toHaveLength(1);
    expect(byRow('c-queued')[0]?.op_id).toBe('op-queued');
    // The opening balance, its party and the new cashier share one transaction.
    const openingTx = byRow('l-open-new')[0]?.tx_id;
    expect(byRow('c-new').some((entry) => entry.tx_id === openingTx)).toBe(
      true,
    );
    expect(byRow('st-new').some((entry) => entry.tx_id === openingTx)).toBe(
      true,
    );
    // An older party is pulled into the opening transaction but not re-sent alone.
    const oldTx = byRow('l-open-old')[0]?.tx_id;
    expect(byRow('c-old').some((entry) => entry.tx_id === oldTx)).toBe(true);
    // The sale document keeps its lines and payment together with its cashier.
    const saleTx = byRow('s-new')[0]?.tx_id;
    expect(byRow('sl-new').some((entry) => entry.tx_id === saleTx)).toBe(true);
    expect(byRow('pay-new').some((entry) => entry.tx_id === saleTx)).toBe(true);
    expect(byRow('st-new').some((entry) => entry.tx_id === saleTx)).toBe(true);
  });

  it('keeps a recovered bundle with its recipe and drops a costed product last_cost', async () => {
    const db = await enrolled('recovery-bundle');
    const later = NOW + 2;
    await db.products.add({
      id: 'b-bundle',
      name_en: 'Bundle',
      sku: 'BND-R',
      kind: 'bundle',
      track_stock: 0,
      price: 10000,
      last_cost: 0,
      created_at: later,
      updated_at: later,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.bundle_items.add({
      id: 'bi-new',
      bundle_id: 'b-bundle',
      component_product_id: 'p-track',
      qty_milli: 1000,
      sort_order: 1,
      created_at: later,
      updated_at: later,
      deleted_at: null,
    } as never);
    await db.products.add({
      id: 'b-old',
      name_en: 'Old bundle',
      sku: 'BND-OLD',
      kind: 'bundle',
      track_stock: 0,
      price: 5000,
      last_cost: 0,
      created_at: NOW - 1000,
      updated_at: NOW - 1000,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.bundle_items.add({
      id: 'bi-old',
      bundle_id: 'b-old',
      component_product_id: 'p-track',
      qty_milli: 1000,
      sort_order: 1,
      created_at: later,
      updated_at: later,
      deleted_at: null,
    } as never);
    await db.products.add({
      id: 'p-track',
      name_en: 'Tracked',
      sku: 'TRK-R',
      kind: 'simple',
      track_stock: 1,
      price: 5000,
      last_cost: 4000,
      created_at: later,
      updated_at: later,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.products.add({
      id: 'p-simple',
      name_en: 'Simple',
      sku: 'SMP-R',
      kind: 'simple',
      track_stock: 0,
      price: 5000,
      last_cost: 4000,
      created_at: later,
      updated_at: later,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_movements.add({
      id: 'm-cost-simple',
      product_id: 'p-simple',
      qty_delta_milli: 1000,
      reason_code: 'purchase',
      ref_type: 'purchase',
      ref_id: 'p-r2',
      unit_cost: 4000,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: later,
    } as never);
    await db.stock_movements.add({
      id: 'm-cost',
      product_id: 'p-track',
      qty_delta_milli: 1000,
      reason_code: 'purchase',
      ref_type: 'purchase',
      ref_id: 'p-r',
      unit_cost: 4000,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: later,
    } as never);
    server.tables = {};
    await restoreRecovery(db, NOW + 1, 'epoch-bundle');
    const entries = await db.outbox.toArray();
    const bundle = entries.find((entry) => entry.row_id === 'b-bundle');
    const recipe = entries.find((entry) => entry.row_id === 'bi-new');
    expect(bundle?.tx_id).toBe(recipe?.tx_id);
    const tracked = entries.find((entry) => entry.row_id === 'p-track');
    expect(tracked?.row).not.toHaveProperty('last_cost');
    // A recipe row whose bundle product is already on the server still gets a unit.
    expect(entries.find((entry) => entry.row_id === 'bi-old')).toBeDefined();
  });

  it('recovers quotations as documents and sequences a terminal transition', async () => {
    const db = await enrolled('recover-quotes');
    const quote = (
      id: string,
      status: 'open' | 'converted' | 'cancelled',
      convertedAt: number | null = null,
      cancelledAt: number | null = null,
    ) => ({
      id,
      quote_no: `QTN-A-${id.slice(-1)}`,
      quote_seq: Number(id.slice(-1)),
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      customer_id: null,
      customer_name: '',
      customer_phone: '',
      business_date: '2026-10-27',
      valid_until: '2026-11-03',
      status,
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 1000,
      item_discount_total: 0,
      subtotal: 1000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      round_total_to: 1,
      rounding: 0,
      total: 1000,
      note: '',
      converted_sale_id: status === 'converted' ? 'sale-1' : null,
      converted_at: convertedAt,
      cancelled_reason: status === 'cancelled' ? 'No' : '',
      cancelled_at: cancelledAt,
      created_at: NOW + 1,
      updated_at: NOW + 1,
      deleted_at: null,
      rev: 1,
      updated_by: 'st-1',
    });
    const line = (id: string, quoteId: string) => ({
      id,
      quote_id: quoteId,
      line_no: 1,
      product_id: 'p1',
      name_snapshot: 'Phone',
      sku_snapshot: 'S',
      qty_milli: 1000,
      unit_price: 1000,
      gross: 1000,
      discount_type: null,
      discount_value: 0,
      discount: 0,
      net: 1000,
      note: '',
      unit_cost_snapshot: 0,
      bundle_id: null,
      bundle_group: null,
      bundle_name: null,
      bundle_qty: null,
      bundle_price: null,
      bundle_component_qty_milli: null,
      bundle_discount: 0,
      created_at: NOW + 1,
      updated_at: NOW + 1,
      deleted_at: null,
      rev: 1,
      updated_by: 'st-1',
    });
    await db.quotations.bulkAdd([
      quote('q1', 'open'),
      quote('q2', 'converted', NOW + 2),
      {
        ...quote('q3', 'cancelled', null, NOW - 50),
        created_at: NOW - 100,
        updated_at: NOW + 1,
        rev: 2,
      },
      {
        ...quote('q4', 'open'),
        created_at: NOW - 100,
        updated_at: NOW - 100,
      },
    ] as never);
    await db.quotation_lines.bulkAdd([
      line('ql1', 'q1'),
      line('ql2', 'q2'),
      line('ql3', 'q3'),
      { ...line('ql4', 'q4'), updated_at: NOW + 1 },
      {
        ...line('ql5', 'q1'),
        created_at: NOW + 1,
        updated_at: NOW + 2,
        deleted_at: NOW + 2,
      },
    ] as never);
    await db.audit_log.add({
      id: 'audit-q1',
      action: 'override',
      entity: 'quotations',
      entity_id: 'q1',
      before_json: null,
      after_json: JSON.stringify({
        permission: 'sale.discount',
        approved_by: 'st-1',
        bound_cart: 'cart',
      }),
      device_id: 'dev-1',
      staff_id: 'st-1',
      created_at: NOW + 1,
    } as never);
    server.tables = {};
    await restoreRecovery(db, NOW + 1, 'epoch-quotes');
    const entries = await db.outbox.toArray();
    const openHeader = entries.find(
      (entry) => entry.tbl === 'quotations' && entry.row_id === 'q1',
    );
    const openLine = entries.find(
      (entry) => entry.tbl === 'quotation_lines' && entry.row_id === 'ql1',
    );
    expect(openHeader?.tx_id).toBe(openLine?.tx_id);
    expect(openHeader?.row).toMatchObject({ status: 'open' });
    // The quote's override audit row must travel in the same transaction, or the
    // Worker rejects the quote for a missing manager approval (POS-H3).
    const openAudit = entries.find(
      (entry) => entry.tbl === 'audit_log' && entry.row_id === 'audit-q1',
    );
    expect(openAudit?.tx_id).toBe(openHeader?.tx_id);
    // A line created after the restore point and then deleted has no server row;
    // its delete must not be queued (POS-H3).
    expect(
      entries.some(
        (entry) => entry.tbl === 'quotation_lines' && entry.row_id === 'ql5',
      ),
    ).toBe(false);
    const convertedOpen = entries.find(
      (entry) =>
        entry.tbl === 'quotations' &&
        entry.row_id === 'q2' &&
        entry.row?.status === 'open',
    );
    const convertedLine = entries.find(
      (entry) => entry.tbl === 'quotation_lines' && entry.row_id === 'ql2',
    );
    expect(convertedOpen?.tx_id).toBe(convertedLine?.tx_id);
    const transition = entries.find(
      (entry) =>
        entry.tbl === 'quotations' &&
        entry.row_id === 'q2' &&
        entry.row?.status === 'converted',
    );
    expect(transition).toBeDefined();
    expect(transition?.tx_id).not.toBe(convertedOpen?.tx_id);
    // A terminal quote whose conversion predates the restore point is already in the
    // restored copy; it must not be re-sent.
    expect(
      entries.some(
        (entry) => entry.tbl === 'quotations' && entry.row_id === 'q3',
      ),
    ).toBe(false);
    // A line newer than its parent header is still recovered with the local header.
    const orphanHeader = entries.find(
      (entry) => entry.tbl === 'quotations' && entry.row_id === 'q4',
    );
    const orphanLine = entries.find(
      (entry) => entry.tbl === 'quotation_lines' && entry.row_id === 'ql4',
    );
    expect(orphanHeader).toBeDefined();
    expect(orphanHeader?.tx_id).toBe(orphanLine?.tx_id);
  });

  it("drops an override audit for another till's new quote during recovery", async () => {
    const db = await enrolled('recover-other-quote');
    await db.quotations.add({
      id: 'q-other',
      quote_no: 'QTN-B-1',
      quote_seq: 1,
      branch_id: 'br-1',
      device_id: 'dev-2',
      staff_id: 'st-1',
      status: 'open',
      created_at: NOW + 1,
      updated_at: NOW + 1,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.audit_log.add({
      id: 'audit-other',
      action: 'override',
      entity: 'quotations',
      entity_id: 'q-other',
      before_json: null,
      after_json: JSON.stringify({ permission: 'sale.discount' }),
      device_id: 'dev-1',
      staff_id: 'st-1',
      created_at: NOW + 1,
    } as never);
    server.tables = {};
    await restoreRecovery(db, NOW + 1, 'epoch-other');
    const entries = await db.outbox.toArray();
    expect(
      entries.some(
        (entry) => entry.tbl === 'quotations' && entry.row_id === 'q-other',
      ),
    ).toBe(false);
    expect(
      entries.some(
        (entry) => entry.tbl === 'audit_log' && entry.row_id === 'audit-other',
      ),
    ).toBe(false);
  });

  it('keeps a no-op quotation header beside a recovered line edit', async () => {
    const db = await readyDb('reconcile-quote-header');
    await db.quotations.add({
      id: 'q1',
      quote_no: 'QTN-A-1',
      quote_seq: 1,
      status: 'open',
      branch_id: 'br-1',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
      updated_by: 'st-1',
    } as never);
    await db.quotation_lines.add({
      id: 'ql1',
      quote_id: 'q1',
      line_no: 1,
      note: 'old',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
      updated_by: 'st-1',
    } as never);
    const tx = newId();
    await db.outbox.bulkAdd([
      {
        op_id: newId(),
        tx_id: tx,
        tbl: 'quotations',
        kind: 'upsert',
        row_id: 'q1',
        row: { id: 'q1', updated_at: NOW, updated_by: 'st-1' },
        base_rev: 1,
        changed_fields: [],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: tx,
        tbl: 'quotation_lines',
        kind: 'upsert',
        row_id: 'ql1',
        row: {
          id: 'ql1',
          note: 'new',
          updated_at: NOW + 1,
          updated_by: 'st-1',
        },
        base_rev: 1,
        changed_fields: ['note'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
    ]);
    await reconcileRecoveredMasterFields(db);
    const entries = await db.outbox.toArray();
    const header = entries.find((entry) => entry.row_id === 'q1');
    const line = entries.find((entry) => entry.row_id === 'ql1');
    expect(header).toMatchObject({ tx_id: tx, changed_fields: [] });
    expect(line).toMatchObject({ tx_id: tx, changed_fields: ['note'] });
  });

  it('narrows recovered master edits to the fields that differ from the restored row', async () => {
    const db = await readyDb('recover-master');
    await db.customers.put({
      id: 'c1',
      name: 'Restored',
      phone: '0300',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 2,
      updated_by: null,
    } as never);
    await db.customers.put({
      id: 'c-newer',
      name: 'Restored newer',
      phone: '0301',
      created_at: NOW,
      updated_at: NOW + 1000,
      deleted_at: null,
      rev: 3,
      updated_by: null,
    } as never);
    await db.customers.put({
      id: 'c-ordinary',
      name: 'Restored ordinary',
      phone: '1',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 2,
      updated_by: null,
    } as never);
    await db.outbox.bulkAdd([
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'customers',
        kind: 'upsert',
        row_id: 'c1',
        row: { id: 'c1', name: 'Mine', phone: '0300' },
        base_rev: 2,
        changed_fields: ['name', 'phone'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'customers',
        kind: 'upsert',
        row_id: 'c-new',
        row: { id: 'c-new', name: 'New' },
        base_rev: 0,
        changed_fields: ['name'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'customers',
        kind: 'upsert',
        row_id: 'c-ordinary',
        row: { id: 'c-ordinary', name: 'Ordinary', phone: '1' },
        base_rev: 0,
        changed_fields: ['name', 'phone'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'customers',
        kind: 'upsert',
        row_id: 'c-no-row',
        base_rev: 0,
        changed_fields: ['name'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'customers',
        kind: 'upsert',
        row_id: 'c-newer',
        row: {
          id: 'c-newer',
          name: 'Old local',
          phone: '0301',
          updated_at: NOW,
        },
        base_rev: 2,
        changed_fields: ['name'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
    ] as never);
    await reconcileRecoveredMasterFields(db);
    const entries = await db.outbox.toArray();
    expect(entries[0]?.changed_fields).toEqual(['name']);
    // No server copy for a row created after the restore point: keep the full upsert.
    expect(entries[1]?.changed_fields).toEqual(['name']);
    expect(entries[2]?.changed_fields).toEqual(['name', 'phone']);
    expect(entries[3]?.changed_fields).toEqual(['name']);
    // The restored row is newer than this local edit, so another till already won; the
    // no-op recovery op and its shadow are dropped instead of pushing a stale base_rev.
    expect(entries).toHaveLength(4);
    expect(entries.some((entry) => entry.row_id === 'c-newer')).toBe(false);
    // Restore cleared the old shadow; recovered edits must get a new one so a later
    // rejection can be discarded back to the restored row.
    expect(await db.pull_shadow.get(['customers', 'c1'])).toBeDefined();
    expect(await db.pull_shadow.get(['customers', 'c-new'])).toBeUndefined();
    // A pre-existing pending edit (not a restore-recovery op) also gets its
    // restore-point shadow back for a possible rejection (POS-H2).
    expect(await db.pull_shadow.get(['customers', 'c-ordinary'])).toMatchObject(
      {
        row: { name: 'Restored ordinary' },
      },
    );
  });

  it('replays recovered deletes and master inserts locally', async () => {
    const db = await readyDb('replay-delete');
    await db.categories.put({
      id: 'c-old',
      name_en: 'Old',
      name_ur: '',
      color: 't1',
      sort_order: 0,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
      updated_by: null,
    } as never);
    await db.categories.put({
      id: 'c-existing',
      name_en: 'Before',
      name_ur: '',
      color: 't1',
      sort_order: 0,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 4,
      updated_by: null,
    } as never);
    await db.outbox.bulkAdd([
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'categories',
        kind: 'upsert',
        row_id: 'c-existing',
        row: { id: 'c-existing', name_en: 'After' },
        base_rev: 4,
        changed_fields: ['name_en'],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'categories',
        kind: 'delete',
        row_id: 'c-old',
        base_rev: 1,
        updated_by: null,
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'categories',
        kind: 'upsert',
        row_id: 'c-new',
        row: { id: 'c-new', name_en: 'New', code: 'new' },
        base_rev: 0,
        changed_fields: [],
        created_at: NOW,
        status: 'pending',
        attempts: 0,
        recovery: true,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'categories',
        kind: 'upsert',
        row_id: 'c-failed',
        row: { id: 'c-failed', name_en: 'Rejected' },
        base_rev: 0,
        changed_fields: [],
        created_at: NOW,
        status: 'failed',
        attempts: 1,
      },
    ] as never);
    await replayOutboxLocally(db);
    expect((await db.categories.get('c-old'))?.deleted_at).toBe(NOW);
    expect((await db.categories.get('c-new'))?.name_en).toBe('New');
    expect((await db.categories.get('c-existing'))?.name_en).toBe('After');
    expect((await db.categories.get('c-existing'))?.rev).toBe(4);
    expect(await db.categories.get('c-failed')).toBeUndefined();
  });

  it('restores refund line local date/product/bundle columns on replay', async () => {
    const db = await readyDb('replay-refund-local');
    await db.refunds.add({
      id: 'r1',
      sale_id: 's1',
      business_date: '2026-10-27',
      created_at: NOW,
    } as never);
    await db.sale_lines.add({
      id: 'sl1',
      sale_id: 's1',
      product_id: 'p1',
      bundle_id: 'b1',
      business_date: '2026-10-27',
      created_at: NOW,
    } as never);
    await db.outbox.add({
      op_id: newId(),
      tx_id: newId(),
      tbl: 'refund_lines',
      kind: 'insert',
      row_id: 'rl1',
      row: {
        id: 'rl1',
        refund_id: 'r1',
        sale_line_id: 'sl1',
        qty_milli: 1000,
        amount: 500,
        restock: 1,
        created_at: NOW,
      },
      created_at: NOW,
      status: 'pending',
      attempts: 0,
    } as never);
    await replayOutboxLocally(db);
    expect(await db.refund_lines.get('rl1')).toMatchObject({
      business_date: '2026-10-27',
      product_id: 'p1',
      bundle_id: 'b1',
    });
  });

  it('recomputes sales.status for replayed refunds and voids (POS-H2)', async () => {
    const db = await readyDb('replay-status');
    await db.sales.bulkAdd([
      {
        id: 's-refund',
        status: 'paid',
        total: 1000,
        paid_total: 1000,
        udhaar_amount: 0,
        created_at: NOW,
        updated_at: NOW,
      },
      {
        id: 's-void',
        status: 'paid',
        total: 1000,
        paid_total: 1000,
        udhaar_amount: 0,
        created_at: NOW,
        updated_at: NOW,
      },
    ] as never);
    await db.sale_lines.add({
      id: 'l-refund',
      sale_id: 's-refund',
      qty_milli: 1000,
      created_at: NOW,
    } as never);
    await db.outbox.bulkAdd([
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'refunds',
        kind: 'insert',
        row_id: 'r1',
        row: { id: 'r1', sale_id: 's-refund', amount: 500, created_at: NOW },
        created_at: NOW,
        status: 'pending',
        attempts: 0,
      },
      {
        op_id: newId(),
        tx_id: newId(),
        tbl: 'sale_voids',
        kind: 'insert',
        row_id: 'v1',
        row: { id: 'v1', sale_id: 's-void', created_at: NOW },
        created_at: NOW,
        status: 'pending',
        attempts: 0,
      },
    ] as never);
    await replayOutboxLocally(db);
    expect(await db.refunds.get('r1')).toBeDefined();
    expect(await db.sale_voids.get('v1')).toBeDefined();
    expect((await db.sales.get('s-refund'))?.status).toBe('part_refunded');
    expect((await db.sales.get('s-void'))?.status).toBe('void');
  });

  it('runSnapshot from scratch on a new device', async () => {
    const db = await enrolled('fresh');
    server.tables = { shop: [{ id: 'shop', name: 'S' }] };
    await runSnapshot(db);
    expect((await db.shop.get('shop'))?.name).toBe('S');
  });
});

describe('status, me and engine (03 §6–7)', () => {
  it('applyStatus stores read-only once with learned_at, support and poll interval', async () => {
    const db = await enrolled('st');
    await applyStatus(
      db,
      {
        tenant_status: { status: 'read_only', since: 5 },
        support: { until: 9, reason: 'r' },
        poll_after_ms: 120_000,
      },
      1000,
    );
    await applyStatus(
      db,
      { tenant_status: { status: 'read_only', since: 5 } },
      2000,
    );
    expect(await getKv(db, 'tenant_status', null)).toEqual({
      status: 'read_only',
      since: 5,
      learned_at: 1000,
    });
    expect(await isReadOnly(db)).toBe(true);
    expect(await getKv(db, 'poll_after_ms', 0)).toBe(120_000);
    expect(await getKv(db, 'support', null)).toEqual({ until: 9, reason: 'r' });
  });

  it('merges a queued push and pull into one full run', () => {
    expect(mergeRun('push', 'pull')).toBe('full');
    expect(mergeRun('pull', 'push')).toBe('full');
    expect(mergeRun(null, 'pull')).toBe('pull');
    expect(mergeRun('push', 'push')).toBe('push');
    expect(mergeRun('pull', 'pull')).toBe('pull');
    expect(mergeRun('full', 'push')).toBe('full');
    expect(mergeRun('push', 'first')).toBe('first');
  });

  it('treats a support device as read-only while the shop is active', async () => {
    const db = await enrolled('support-ro');
    await setKv(db, 'device_kind', 'support');
    expect(await isReadOnly(db)).toBe(true);
  });

  it('refreshMe picks up a new device code after a branch move', async () => {
    const db = await enrolled('me');
    server.device = { ...server.device, device_code: 'C', branch_id: 'br-2' };
    await refreshMe(db);
    expect(await getKv(db, 'device', null)).toMatchObject({
      code: 'C',
      branch_id: 'br-2',
    });
  });

  it('chains a push and a full sync requested while another cycle is running', async () => {
    const db = await enrolled('eng-chain');
    const original = server.fetch;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!blocked && String(input).includes('/sync/pull')) {
          blocked = true;
          await gate;
        }
        return original(input, init);
      },
    );
    const engine = new SyncEngine(db);
    await writeAction(db, (w) => w.create('categories', { name_en: 'Chain' }));
    const first = engine.run('pull');
    await vi.waitFor(() => expect(blocked).toBe(true));
    const pushed = engine.run('push');
    const full = engine.run('full');
    release();
    await Promise.all([first, pushed, full]);
    expect(server.log.some((l) => l.path === '/sync/push')).toBe(true);
    expect(
      server.log.filter((l) => l.path === '/sync/pull').length,
    ).toBeGreaterThan(1);
    engine.stop();
  });

  it('engine: first run syncs, revoked stops, quota waits, offline backs off', async () => {
    const db = await enrolled('eng');
    expect(backoffDelay(1)).toBe(5_000);
    expect(backoffDelay(9)).toBe(300_000);
    expect(retryJitterDelay(1_000, () => 0)).toBe(1_000);
    expect(retryJitterDelay(1_000, () => 1)).toBe(1_250);
    expect(nextPollDelay(60_000, 0, false)).toBe(60_000);
    expect(nextPollDelay(60_000, 1, false)).toBe(120_000);
    expect(nextPollDelay(60_000, 2, false)).toBe(240_000);
    expect(nextPollDelay(60_000, 3, false)).toBe(IDLE_POLL_MAX_MS);
    expect(nextPollDelay(60_000, 0, true)).toBe(IDLE_POLL_MAX_MS);
    const engine = await SyncEngine.start(db);
    expect(engine).not.toBeNull();
    await syncNow();
    await vi.waitFor(() => expect(useSyncState.getState().phase).toBe('idle'));
    expect(useSyncState.getState().lastSyncAt).not.toBeNull();
    expect(server.log.some((l) => l.path === '/me')).toBe(true);

    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 503,
            json: { error: { code: 'TENANT_QUOTA', message: 'q' } },
            headers: { 'retry-after': '60' },
          }
        : undefined;
    await writeAction(db, (w) => w.create('categories', { name_en: 'Q' }));
    await engine?.run('full');
    expect(useSyncState.getState().phase).toBe('quota');
    expect(useSyncState.getState().quotaUntil).toBeGreaterThan(Date.now());
    // The account-wide D1 limit waits the same way (04 §3).
    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 503,
            json: { error: { code: 'D1_LIMIT', message: 'd1' } },
            headers: { 'retry-after': '120' },
          }
        : undefined;
    useSyncState.getState().set({ phase: 'idle', quotaUntil: null });
    await engine?.run('full');
    expect(useSyncState.getState().phase).toBe('quota');

    server.tenantStatus = { status: 'read_only', since: 7 };
    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 403,
            json: {
              error: {
                code: 'TENANT_READ_ONLY',
                message: 'ro',
                details: { since: 7 },
              },
            },
          }
        : undefined;
    await engine?.run('full');
    expect(await isReadOnly(db)).toBe(true);
    expect(await db.outbox.where('status').equals('pending').count()).toBe(1);

    // Routine polls keep pulling while read-only is known instead of pushing the
    // held outbox again on every tick.
    server.override = null;
    server.log = [];
    await engine?.run('full');
    expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(false);
    expect(server.log.some((entry) => entry.path === '/sync/pull')).toBe(true);

    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 403,
            json: { error: { code: 'TENANT_SUSPENDED', message: 's' } },
          }
        : undefined;
    await engine?.run('full', true);
    expect(useSyncState.getState().phase).toBe('suspended');

    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 500,
            json: { error: { code: 'INTERNAL', message: 'boom' } },
          }
        : undefined;
    await engine?.run('push', true);
    expect(useSyncState.getState().phase).toBe('error');

    server.override = null;
    server.online = false;
    await engine?.run('full');
    expect(useSyncState.getState().phase).toBe('offline');
    server.online = true;

    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 409,
            json: { error: { code: 'SCHEMA_OUTDATED', message: 'o' } },
          }
        : undefined;
    await engine?.run('full', true);
    expect(useSyncState.getState().phase).toBe('outdated');
    useSyncState.getState().set({ phase: 'idle' });

    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 401,
            json: { error: { code: 'DEVICE_REVOKED', message: 'r' } },
          }
        : undefined;
    await engine?.run('full', true);
    expect(useSyncState.getState().phase).toBe('revoked');
    expect(await getKv(db, 'revoked', null)).toMatchObject({
      code: 'DEVICE_REVOKED',
    });
    engine?.stop();
    notifyLocalWrite();
  });

  it('does not start a competing engine during the enrolment download (SYNC-H4)', async () => {
    const db = await enrolled('pending-start');
    await setKv(db, 'initial_sync_pending', true);
    expect(await SyncEngine.start(db)).toBeNull();
    await finishInitialSync(db);
    const engine = await SyncEngine.start(db);
    expect(engine).not.toBeNull();
    engine?.stop();
  });

  it('drains pre-acknowledgement writes after a push-first read-only reconnect', async () => {
    const db = await enrolled('ro-reconnect');
    await writeAction(db, (w) =>
      w.create('categories', { name_en: 'Offline' }),
    );
    server.tenantStatus = { status: 'read_only', since: 7 };
    let attempts = 0;
    server.override = ({ path }) => {
      if (path === '/sync/push' && ++attempts === 1)
        return {
          status: 403,
          json: {
            error: {
              code: 'TENANT_READ_ONLY',
              message: 'ro',
              details: { since: 7 },
            },
          },
        };
    };
    const engine = new SyncEngine(db);
    await engine.run('full');
    expect(attempts).toBe(2);
    expect(await db.outbox.count()).toBe(0);
    expect(await isReadOnly(db)).toBe(true);
    engine.stop();
  });

  it('keeps the read-only learned age, records the fallback pull and skips file uploads (SYNC-M6)', async () => {
    const db = await enrolled('ro-poll');
    await writeAction(db, (w) => w.create('categories', { name_en: 'Held' }), {
      now: 42,
    });
    await setKv(db, 'tenant_status', {
      status: 'read_only',
      since: 7,
      learned_at: 111,
    });
    server.tenantStatus = { status: 'read_only', since: 7 };
    await db.file_queue.add({
      kind: 'product_image',
      target_id: 'p1',
      blob: new Blob(['x'], { type: 'image/webp' }),
      sha256: 'a'.repeat(64),
      status: 'pending',
      created_at: 1,
    } as never);
    server.override = ({ path }) =>
      path === '/sync/push'
        ? {
            status: 403,
            json: {
              error: {
                code: 'TENANT_READ_ONLY',
                message: 'ro',
                details: { since: 7 },
              },
            },
          }
        : undefined;
    server.log = [];
    const engine = new SyncEngine(db);
    await engine.run('full');
    expect(await isReadOnly(db)).toBe(true);
    expect(
      (await getKv<{ learned_at?: number } | null>(db, 'tenant_status', null))
        ?.learned_at,
    ).toBe(111);
    expect(
      (await getRuntimeKv(db, 'last_sync_at', 0)) as number,
    ).toBeGreaterThan(0);
    expect(server.log.some((entry) => entry.path.startsWith('/files/'))).toBe(
      false,
    );

    expect(
      server.log.filter((entry) => entry.path === '/sync/push'),
    ).toHaveLength(2);
    // Two refusals hold the unchanged queue. A new recovery op must unblock it.
    await engine.run('full');
    expect(
      server.log.filter((entry) => entry.path === '/sync/push'),
    ).toHaveLength(2);
    await db.outbox.add({
      op_id: newId(),
      tx_id: newId(),
      tbl: 'sales',
      kind: 'insert',
      row_id: 'recovered',
      row: { id: 'recovered' },
      status: 'pending',
      attempts: 0,
      created_at: 1,
    });
    server.override = null;
    server.results = () => ({ result: 'applied', server_rev: 1 });
    server.log = [];
    await engine.run('full');
    expect(server.log.some((entry) => entry.path.startsWith('/files/'))).toBe(
      false,
    );
    expect(await db.file_queue.count()).toBe(1);
    expect(await db.outbox.count()).toBe(0);
    engine.stop();
  });

  it('coalesces follow-up requests into one run while a cycle is slow (SYNC-L5)', async () => {
    const db = await enrolled('engine-coalesce');
    const engine = new SyncEngine(db);
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (engine as unknown as { cycle: (kind: string) => Promise<void> }).cycle =
      async (kind: string) => {
        calls.push(kind);
        if (calls.length === 1) await gate;
      };
    const first = engine.run('pull');
    const pushes = [
      engine.run('push', true),
      engine.run('full', true),
      engine.run('push', true),
    ];
    release();
    await Promise.all([first, ...pushes]);
    expect(calls).toEqual(['pull', 'full']);
    engine.stop();
  });

  it('engine does not start without a token; write debounce pushes after 5 s', async () => {
    const plain = await readyDb('notoken');
    expect(await SyncEngine.start(plain)).toBeNull();
    const db = await enrolled('debounce');
    const engine = await SyncEngine.start(db);
    await syncNow();
    server.log = [];
    await writeAction(db, (w) => w.create('categories', { name_en: 'D' }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    notifyLocalWrite();
    expect(server.log).toHaveLength(0);
    vi.advanceTimersByTime(5_100);
    vi.useRealTimers();
    await vi.waitFor(() =>
      expect(server.log.some((l) => l.path === '/sync/push')).toBe(true),
    );
    engine?.stop();
  });

  it('defers a push during the Share grace and flushes it on return', async () => {
    const db = await enrolled('hidden-share');
    const engine = await SyncEngine.start(db);
    if (engine === null) throw new Error('engine did not start');
    await syncNow();
    server.log = [];
    let visibility: DocumentVisibilityState = 'hidden';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    noteShareOpened();
    try {
      await writeAction(db, (w) => w.create('categories', { name_en: 'H' }));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      engine.schedulePush();
      vi.advanceTimersByTime(5_100);
      await Promise.resolve();
      // Share opened WhatsApp in another tab: no request starts until the till returns.
      expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(
        false,
      );
      // A cycle requested by another trigger (manual, online) waits too.
      await engine.run('push');
      expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(
        false,
      );
      // A visibility event that is still hidden does nothing.
      document.dispatchEvent(new Event('visibilitychange'));
      expect(server.log).toHaveLength(0);

      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      vi.useRealTimers();
      await vi.waitFor(() =>
        expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(
          true,
        ),
      );
      await vi.waitFor(() =>
        expect(server.log.some((entry) => entry.path === '/sync/pull')).toBe(
          true,
        ),
      );
      // Let the deferred full cycle settle, then an ordinary focus pulls only.
      await new Promise((resolve) => setTimeout(resolve, 50));
      server.log = [];
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() =>
        expect(server.log.some((entry) => entry.path === '/sync/pull')).toBe(
          true,
        ),
      );
    } finally {
      vi.useRealTimers();
      delete (document as { visibilityState?: DocumentVisibilityState })
        .visibilityState;
      engine.stop();
    }
  });

  it('keeps syncing while hidden when no Share is open', async () => {
    noteShareOpened(Date.now() - SHARE_SYNC_DEFER_MS);
    const db = await enrolled('hidden-normal');
    const engine = await SyncEngine.start(db);
    if (engine === null) throw new Error('engine did not start');
    await syncNow();
    server.log = [];
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      await writeAction(db, (w) => w.create('categories', { name_en: 'H' }));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      engine.schedulePush();
      vi.advanceTimersByTime(5_100);
      vi.useRealTimers();
      // A minimised window or a locked screen is not a Share: the write still pushes.
      await vi.waitFor(() =>
        expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(
          true,
        ),
      );
    } finally {
      vi.useRealTimers();
      delete (document as { visibilityState?: DocumentVisibilityState })
        .visibilityState;
      engine.stop();
    }
  });

  it('flushes a pending push on pagehide', async () => {
    const db = await enrolled('pagehide');
    const engine = await SyncEngine.start(db);
    if (engine === null) throw new Error('engine did not start');
    await syncNow();
    server.log = [];
    await writeAction(db, (w) => w.create('categories', { name_en: 'P' }));
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() =>
      expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(
        true,
      ),
    );
    engine.stop();
  });

  it('a push cycle does not postpone the poll pull', async () => {
    const db = await enrolled('poll-starvation');
    const engine = new SyncEngine(db);
    await engine.run('full');
    // Re-arm the poll with a short test interval (the full's pull just stored the
    // server's 60 s value).
    await setKv(db, 'poll_after_ms', 200);
    await (
      engine as unknown as { scheduleNext: () => Promise<void> }
    ).scheduleNext();
    server.log = [];
    const start = Date.now();
    while (Date.now() - start < 600) {
      await engine.run('push');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // The initial empty pull backs the 200 ms poll off to 400 ms (M4); that poll
    // must still fire even though pushes keep happening. Before D-231 each push
    // moved it further out, so it never fired.
    expect(server.log.some((entry) => entry.path === '/sync/pull')).toBe(true);
    engine.stop();
  });

  it('pulls stock changes before uploading pending files and keeps pulling even if uploads fail', async () => {
    const db = await enrolled('pull-before-files');
    await db.file_queue.add({
      kind: 'product_image',
      target_id: 'p1',
      blob: new Blob(['photo']),
      sha256: 'b'.repeat(64),
      staff_id: 'st-1',
      status: 'pending',
      created_at: 1,
    } as never);
    server.changes = [
      {
        seq: 1,
        tbl: 'stock_movements',
        op: 'upsert',
        row: {
          id: 'sm-1',
          product_id: 'p1',
          qty_delta_milli: 5000,
          reason_code: 'purchase',
          ref_type: 'purchase',
          ref_id: 'pur-1',
          unit_cost: 10000,
          note: '',
          branch_id: 'br-1',
          device_id: 'dev-other',
          staff_id: 'st-1',
          business_date: '2026-10-27',
          created_at: 100,
        },
      },
    ];
    server.override = ({ method, path }) =>
      method === 'PUT' && path.startsWith('/files/')
        ? {
            status: 503,
            json: { error: { code: 'INTERNAL', message: 'slow media' } },
          }
        : undefined;
    server.log = [];
    const engine = new SyncEngine(db);
    await engine.run('full');
    const pullIdx = server.log.findIndex(
      (entry) => entry.path === '/sync/pull',
    );
    const fileIdx = server.log.findIndex((entry) =>
      entry.path.startsWith('/files/'),
    );
    expect(pullIdx).toBeGreaterThanOrEqual(0);
    expect(fileIdx).toBeGreaterThan(pullIdx);
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(5000);
    engine.stop();
  });

  it('retries once on a fast transport or stream error and wraps terminal body read failures in OfflineError', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('quic reset');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    expect(await request<{ ok: boolean }>('/me')).toEqual({ ok: true });
    expect(calls).toBe(2);

    let streamCalls = 0;
    vi.stubGlobal('fetch', async () => {
      streamCalls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => {
          throw new TypeError('body stream aborted');
        },
      } as unknown as Response;
    });
    await expect(request('/me', { retries: 1 })).rejects.toBeInstanceOf(
      OfflineError,
    );
    expect(streamCalls).toBe(2);
  });

  it('does not retry non-idempotent POSTs by default; GET, PUT and explicit opt-in retry once', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      throw new TypeError('quic reset');
    });
    await expect(
      request('/shop/owner-signin/start', { method: 'POST', json: {} }),
    ).rejects.toBeInstanceOf(OfflineError);
    expect(calls).toBe(1);

    let streamCalls = 0;
    vi.stubGlobal('fetch', async () => {
      streamCalls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => {
          throw new TypeError('body stream aborted');
        },
      } as unknown as Response;
    });
    await expect(
      request('/shop/owner-export/start', { method: 'POST', json: {} }),
    ).rejects.toBeInstanceOf(OfflineError);
    expect(streamCalls).toBe(1);

    let putCalls = 0;
    vi.stubGlobal(
      'fetch',
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        putCalls += 1;
        expect(init?.method).toBe('PUT');
        if (putCalls === 1) throw new TypeError('quic reset');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    expect(
      await request<{ ok: boolean }>('/files/x', { method: 'PUT' }),
    ).toEqual({ ok: true });
    expect(putCalls).toBe(2);

    let postCalls = 0;
    vi.stubGlobal('fetch', async () => {
      postCalls += 1;
      if (postCalls === 1) throw new TypeError('quic reset');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    expect(
      await request<{ ok: boolean }>('/sync/push', {
        method: 'POST',
        retries: 1,
        json: {},
      }),
    ).toEqual({ ok: true });
    expect(postCalls).toBe(2);
  });

  it('manual syncNow probes the server even when navigator.onLine is false', async () => {
    const db = await enrolled('force-online');
    const engine = await SyncEngine.start(db);
    if (engine === null) throw new Error('engine did not start');
    await syncNow();

    const original = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    try {
      server.log = [];
      await engine.run('full');
      expect(useSyncState.getState().phase).toBe('offline');
      expect(server.log).toHaveLength(0);

      await writeAction(db, (w) => w.create('categories', { name_en: 'W' }));
      await syncNow();
      expect(useSyncState.getState().phase).toBe('idle');
      expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(
        true,
      );
      expect(await db.outbox.where('status').equals('pending').count()).toBe(0);
    } finally {
      if (original) Object.defineProperty(navigator, 'onLine', original);
      else Reflect.deleteProperty(navigator, 'onLine');
      engine.stop();
    }
  });

  it('keeps idle sync status when media upload hits OfflineError after data push/pull', async () => {
    const db = await enrolled('upload-offline');
    await db.file_queue.add({
      kind: 'product_image',
      target_id: 'p1',
      blob: new Blob(['photo']),
      sha256: 'c'.repeat(64),
      staff_id: 'st-1',
      status: 'pending',
      created_at: 1,
    } as never);
    const baseFetch = server.fetch;
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/files/')) {
          throw new TypeError('media drop');
        }
        return baseFetch(input, init);
      },
    );
    const engine = new SyncEngine(db);
    await engine.run('full');
    expect(useSyncState.getState().phase).toBe('idle');
    expect(useSyncState.getState().lastSyncAt).not.toBeNull();
    expect(await db.file_queue.where('status').equals('pending').count()).toBe(
      1,
    );
    engine.stop();
  });

  it('pushes recovered outbox ops in the same sync run after restore_epoch recovery', async () => {
    const db = await enrolled('restore-push');
    await setKv(db, 'restore_epoch', '1');
    await db.sales.add({
      id: 's-recover',
      device_id: 'dev-1',
      invoice_seq: 2,
      invoice_no: 'A-A-2',
      created_at: NOW + 1_000,
    });
    server.restoreEpoch = '2';
    server.restorePointAt = NOW;
    server.results = () => ({ result: 'applied', server_rev: 1 });
    server.log = [];

    const engine = new SyncEngine(db);
    await engine.run('full');

    expect(await getKv(db, 'restore_epoch', null)).toBe('2');
    expect(await db.outbox.where('status').equals('pending').count()).toBe(0);
    expect(server.log.some((entry) => entry.path === '/sync/push')).toBe(true);
    engine.stop();
  });
});

describe('restore recovery generated corrections (R03)', () => {
  it('excludes server-authored restock corrections but keeps manual adjustments', async () => {
    const db = await enrolled('restore-r03-fix');
    await setKv(db, 'restore_epoch', '1');
    await db.stock_movements.bulkAdd([
      {
        id: 'fix-generated',
        product_id: 'prod-1',
        qty_delta_milli: -1000,
        reason_code: 'entry_fix',
        ref_type: 'refund',
        ref_id: 'ref-1',
        corrects_id: 'move-1',
        unit_cost: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: '2026-10-27',
        created_at: NOW + 1000,
      },
      {
        id: 'fix-manual',
        product_id: 'prod-1',
        qty_delta_milli: -500,
        reason_code: 'entry_fix',
        ref_type: 'adjustment',
        ref_id: null,
        unit_cost: null,
        note: 'manual fix',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: '2026-10-27',
        created_at: NOW + 1000,
      },
    ] as never);
    server.restoreEpoch = '99';
    server.restorePointAt = NOW + 1;
    server.tables = { stock_movements: [] };
    await pullAll(db);
    const queued = await db.outbox.toArray();
    expect(queued.filter((e) => e.row_id === 'fix-generated')).toHaveLength(0);
    expect(queued.filter((e) => e.row_id === 'fix-manual')).toHaveLength(1);
  });

  it('stops cleanly when pull returns has_more with rows but a stuck cursor', async () => {
    const db = await enrolled('stuck-cursor');
    await setKv(db, 'pull_cursor', 10);
    const calls: number[] = [];
    server.override = ({ path, query }) => {
      if (path !== '/sync/pull') return undefined;
      const since = Number(query.get('since') ?? 0);
      calls.push(since);
      return {
        status: 200,
        json: {
          changes: [
            {
              seq: 10,
              tbl: 'categories',
              row_id: 'cat-stuck',
              op: 'upsert',
              row: {
                id: 'cat-stuck',
                name_en: 'Stuck',
                name_ur: '',
                parent_id: null,
                sort_order: 0,
                created_at: NOW,
                updated_at: NOW,
                deleted_at: null,
                rev: 1,
                updated_by: null,
              },
            },
          ],
          next_since: since,
          has_more: true,
          server_time: NOW,
        },
      };
    };
    const result = await pullAll(db);
    expect(calls).toEqual([10]);
    expect(result.hasMore).toBe(false);
  });
});
