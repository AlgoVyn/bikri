import { env } from 'cloudflare:workers';
import { businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import { addBundleFixture, IDS, seedShop } from './helpers/fixtures.ts';
import { op, productRow, pushOk, quoteOps, saleOps } from './helpers/ops.ts';

const DAY = 86_400_000;

const codes = (res: Awaited<ReturnType<typeof pushOk>>) =>
  res.results.map((row) => row.error_code ?? null);

async function addBackdateAudit(
  shop: Awaited<ReturnType<typeof seedShop>>,
  ops: ReturnType<typeof saleOps>,
  date: string,
  now = Date.now(),
) {
  const saleId = String(ops[0]?.row?.id ?? '');
  for (const entry of ops) {
    if (entry.row && 'business_date' in entry.row)
      entry.row.business_date = date;
  }
  ops.push(
    op(
      'audit_log',
      'insert',
      {
        id: newId(now),
        action: 'sale_backdated',
        entity: 'sales',
        entity_id: saleId,
        before_json: null,
        after_json: JSON.stringify({
          attributed_staff_id: IDS.cashier,
          business_date: date,
          reason: 'Old bill fixture',
        }),
        device_id: shop.till.id,
        staff_id: IDS.owner,
        created_at: now,
      },
      { tx_id: ops[0]?.tx_id },
    ),
  );
  return saleId;
}

function refundOps(
  shop: Awaited<ReturnType<typeof seedShop>>,
  input: {
    saleId: string;
    saleLineId: string;
    refundId?: string;
    qty?: number;
    amount?: number;
    withMovement?: boolean;
    staffId?: string;
    deviceId?: string;
    now?: number;
  },
) {
  const now = input.now ?? Date.now();
  const refundId = input.refundId ?? newId(now);
  const qty = input.qty ?? 1000;
  const amount = input.amount ?? 150000;
  const deviceId = input.deviceId ?? shop.till.id;
  const staffId = input.staffId ?? IDS.owner;
  const tx = newId(now);
  const ops = [
    op(
      'refunds',
      'insert',
      {
        id: refundId,
        sale_id: input.saleId,
        kind: qty >= 1000 ? 'whole' : 'partial',
        reason: 'Faulty',
        method: 'cash',
        exact_amount: amount,
        udhaar_part: 0,
        rounding: 0,
        amount,
        branch_id: shop.branchId,
        device_id: deviceId,
        staff_id: staffId,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: tx },
    ),
    op(
      'refund_lines',
      'insert',
      {
        id: newId(now),
        refund_id: refundId,
        sale_line_id: input.saleLineId,
        qty_milli: qty,
        amount,
        restock: 1,
        created_at: now,
      },
      { tx_id: tx },
    ),
    op(
      'payments',
      'insert',
      {
        id: newId(now),
        direction: 'out',
        method: 'cash',
        purpose: 'refund',
        amount,
        cash_tendered: null,
        change_given: null,
        reference: '',
        sale_id: input.saleId,
        refund_id: refundId,
        purchase_id: null,
        supplier_return_id: null,
        party_type: null,
        party_id: null,
        note: '',
        branch_id: shop.branchId,
        device_id: deviceId,
        staff_id: staffId,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: tx },
    ),
  ];
  if (input.withMovement) {
    ops.push(
      op(
        'stock_movements',
        'insert',
        {
          id: newId(now),
          product_id: IDS.product,
          qty_delta_milli: qty,
          reason_code: 'refund_return',
          ref_type: 'refund',
          ref_id: refundId,
          unit_cost: null,
          note: '',
          branch_id: shop.branchId,
          device_id: deviceId,
          staff_id: staffId,
          business_date: businessDate(now),
          created_at: now,
        },
        { tx_id: tx },
      ),
    );
  }
  return { refundId, ops };
}

async function restoreRecoveryShop(name: string) {
  const shop = await seedShop(name);
  const now = Date.now();
  const yesterday = businessDate(now - DAY);
  const midday = Date.parse(`${yesterday}T12:00:00+05:00`);
  const restorePoint = midday - 2 * 3_600_000;
  await env.DB.prepare(
    'UPDATE tenants SET created_at = ?2, restore_epoch = ?3, restore_point_at = ?4 WHERE id = ?1',
  )
    .bind(shop.tenantId, midday - 10 * DAY, String(now), restorePoint)
    .run();
  await env.DB.prepare(
    'UPDATE devices SET enrolled_at = ?2, last_seen_at = ?3, prev_seen_at = ?2 WHERE tenant_id = ?1 AND id = ?4',
  )
    .bind(shop.tenantId, midday - 5 * DAY, now, shop.till.id)
    .run();
  return { shop, now, yesterday, midday, restorePoint };
}

describe('15 Dec 2026 review fixes', () => {
  it('API-H1: rejects a sale with an unbounded past timestamp and no backdate audit', async () => {
    const shop = await seedShop('H1 past sale');
    const oldAt = Date.UTC(1971, 0, 1);
    const ops = saleOps(shop, shop.till, 1);
    const sale = ops[0]?.row;
    const line = ops[1]?.row;
    const payment = ops[2]?.row;
    if (sale && line && payment) {
      Object.assign(sale, {
        created_at: oldAt,
        business_date: businessDate(oldAt),
        total: 100,
        paid_total: 100,
        cash_tendered: 100,
        gross_total: 100,
        subtotal: 100,
      });
      Object.assign(line, {
        created_at: oldAt,
        unit_price: 100,
        gross: 100,
        net: 100,
        unit_cost_snapshot: 0,
      });
      Object.assign(payment, {
        created_at: oldAt,
        business_date: businessDate(oldAt),
        amount: 100,
        cash_tendered: 100,
      });
    }
    const res = await pushOk(shop.till, ops);
    expect(codes(res)).toEqual([
      'CONSTRAINT_FAILED',
      'CONSTRAINT_FAILED',
      'CONSTRAINT_FAILED',
    ]);
  });

  it('API-H1: rejects a claimed sale dated before the device was enrolled', async () => {
    const shop = await seedShop('H1 before enrol');
    const now = Date.now();
    const saleAt = now - 3_600_000;
    const ops = saleOps(shop, shop.till, 1, { now: saleAt });
    for (const entry of ops) {
      entry.created_at = saleAt;
      if (entry.row && 'business_date' in entry.row)
        entry.row.business_date = businessDate(now - DAY);
    }
    const res = await pushOk(shop.till, ops);
    expect(res.results[0]?.error_code).toBe('FORBIDDEN');
  });

  it('API-H2: accepts an honest offline same-day void made by a manager', async () => {
    const shop = await seedShop('H2 honest void');
    const now = Date.now();
    const date = businessDate(now);
    const midday = Date.parse(`${date}T12:00:00+05:00`);
    const manager = newId(now);
    await env.DB.prepare(
      `INSERT INTO staff (tenant_id, id, name, role, pin_hash, pin_salt, created_at, updated_at) VALUES (?1, ?2, 'Manager', 'manager', ?3, ?4, ?5, ?5)`,
    )
      .bind(shop.tenantId, manager, 'a'.repeat(44), 'a'.repeat(24), now)
      .run();
    await env.DB.prepare(
      'UPDATE devices SET last_seen_at = ?2, enrolled_at = ?2 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(shop.tenantId, midday, shop.till.id)
      .run();
    await env.DB.prepare('UPDATE tenants SET created_at = ?2 WHERE id = ?1')
      .bind(shop.tenantId, midday - 2 * DAY)
      .run();
    const sale = saleOps(shop, shop.till, 1, { now: midday });
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    const saleId = String(sale[0]?.row?.id);
    const at = midday + 60_000;
    const tx = newId(at);
    const res = await pushOk(shop.till, [
      op(
        'sale_voids',
        'insert',
        {
          id: newId(at),
          sale_id: saleId,
          reason: 'Wrong item',
          replacement_sale_id: null,
          device_id: shop.till.id,
          staff_id: manager,
          business_date: date,
          created_at: at,
        },
        { tx_id: tx },
      ),
      op(
        'payments',
        'insert',
        {
          id: newId(at),
          direction: 'out',
          method: 'cash',
          purpose: 'void',
          amount: 150000,
          cash_tendered: null,
          change_given: null,
          reference: '',
          sale_id: saleId,
          refund_id: null,
          purchase_id: null,
          supplier_return_id: null,
          party_type: null,
          party_id: null,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: manager,
          business_date: date,
          created_at: at,
        },
        { tx_id: tx },
      ),
    ]);
    expect(res.results[0]?.result).toBe('applied');
  });

  it('API-H2: a manager cannot void an old bill by forging both void timestamps', async () => {
    const shop = await seedShop('H2 void backdate');
    const manager = newId();
    await env.DB.prepare(
      `INSERT INTO staff (tenant_id, id, name, role, pin_hash, pin_salt, created_at, updated_at) VALUES (?1, ?2, 'Manager', 'manager', ?3, ?4, ?5, ?5)`,
    )
      .bind(shop.tenantId, manager, 'a'.repeat(44), 'a'.repeat(24), Date.now())
      .run();
    await env.DB.prepare('UPDATE tenants SET created_at = ?2 WHERE id = ?1')
      .bind(shop.tenantId, Date.now() - 3 * DAY)
      .run();
    const oldDate = businessDate(Date.now() - DAY);
    const oldSale = saleOps(shop, shop.till, 1);
    const saleId = await addBackdateAudit(shop, oldSale, oldDate);
    expect(codes(await pushOk(shop.till, oldSale))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    const forgedAt = Date.parse(`${oldDate}T12:00:00+05:00`);
    const tx = newId();
    const res = await pushOk(shop.till, [
      op(
        'sale_voids',
        'insert',
        {
          id: newId(),
          sale_id: saleId,
          reason: 'Wrong item',
          replacement_sale_id: null,
          device_id: shop.till.id,
          staff_id: manager,
          business_date: oldDate,
          created_at: forgedAt,
        },
        { tx_id: tx },
      ),
      op(
        'payments',
        'insert',
        {
          id: newId(),
          direction: 'out',
          method: 'cash',
          purpose: 'void',
          amount: 150000,
          cash_tendered: null,
          change_given: null,
          reference: '',
          sale_id: saleId,
          refund_id: null,
          purchase_id: null,
          supplier_return_id: null,
          party_type: null,
          party_id: null,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: manager,
          business_date: oldDate,
          created_at: forgedAt,
        },
        { tx_id: tx },
      ),
    ]);
    expect(res.results[0]?.error_code).toBe('FORBIDDEN');
  });

  it('API-H3: caps a refund restock exceeding the quantity sold via a correction row', async () => {
    const shop = await seedShop('H3 restock cap');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    const tooMuch = refundOps(shop, {
      saleId,
      saleLineId,
      qty: 2000,
      withMovement: true,
    });
    expect(codes(await pushOk(shop.till, tooMuch.ops))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    const afterFirst = await env.DB.prepare(
      'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .first<{ n: number }>();
    expect(afterFirst?.n).toBe(0);
    const correction = await env.DB.prepare(
      "SELECT id, qty_delta_milli, reason_code, ref_type, ref_id FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'entry_fix'",
    )
      .bind(shop.tenantId)
      .first<{
        id: string;
        qty_delta_milli: number;
        reason_code: string;
        ref_type: string;
        ref_id: string;
      }>();
    expect(correction).toMatchObject({
      qty_delta_milli: -1000,
      reason_code: 'entry_fix',
      ref_type: 'refund',
      ref_id: tooMuch.refundId,
    });
    const movementId = String(
      tooMuch.ops.find((entry) => entry.tbl === 'stock_movements')?.row?.id,
    );
    expect(String(correction?.id) < movementId).toBe(true);
    const published = await env.DB.prepare(
      "SELECT row_json FROM change_log WHERE tenant_id = ?1 AND tbl = 'stock_movements' AND row_id = ?2",
    )
      .bind(shop.tenantId, correction?.id)
      .first<{ row_json: string }>();
    expect(JSON.parse(String(published?.row_json)).qty_delta_milli).toBe(-1000);

    const second = refundOps(shop, {
      saleId,
      saleLineId,
      withMovement: true,
    });
    expect(codes(await pushOk(shop.till, second.ops))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    const sum = await env.DB.prepare(
      'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .first<{ n: number }>();
    expect(sum?.n).toBe(0);
  });

  it('API-H3: caps refund restock across transactions in one push', async () => {
    const shop = await seedShop('H3 same push');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    const now = Date.now();
    const first = refundOps(shop, {
      saleId,
      saleLineId,
      now,
      withMovement: true,
    });
    const second = refundOps(shop, {
      saleId,
      saleLineId,
      now: now + 1,
      withMovement: true,
    });
    const res = await pushOk(shop.till, [...first.ops, ...second.ops]);
    expect(res.results.every((row) => row.error_code === undefined)).toBe(true);
    const sum = await env.DB.prepare(
      'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .first<{ n: number }>();
    expect(sum?.n).toBe(0);
  });

  it('API-H3: caps server-authored refund repair across transactions in one push', async () => {
    const shop = await seedShop('H3 same push repair');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    const now = Date.now();
    const first = refundOps(shop, { saleId, saleLineId, now });
    const second = refundOps(shop, { saleId, saleLineId, now: now + 1 });
    const res = await pushOk(shop.till, [...first.ops, ...second.ops]);
    expect(res.results.every((row) => row.error_code === undefined)).toBe(true);
    const sum = await env.DB.prepare(
      'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .first<{ n: number }>();
    expect(sum?.n).toBe(0);
  });

  it('API-H3: database trigger stops an over-restock inserted behind the push checks', async () => {
    const shop = await seedShop('H3 trigger');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const now = Date.now();
    const first = refundOps(shop, {
      saleId,
      saleLineId,
      now,
      withMovement: true,
    });
    expect(codes(await pushOk(shop.till, first.ops))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    const extraId = newId(now + 1);
    await expect(
      env.DB.prepare(
        `INSERT INTO stock_movements (tenant_id, id, product_id, qty_delta_milli, reason_code, ref_type, ref_id, unit_cost, note, branch_id, device_id, staff_id, business_date, created_at)
         VALUES (?1, ?2, ?3, 1000, 'refund_return', 'refund', ?4, NULL, '', ?5, ?6, ?7, ?8, ?9)`,
      )
        .bind(
          shop.tenantId,
          extraId,
          IDS.product,
          first.refundId,
          shop.branchId,
          shop.till.id,
          IDS.owner,
          businessDate(now),
          now,
        )
        .run(),
    ).rejects.toThrow(/refund restock exceeds sold quantity/iu);
  });

  it('API-H4: an equal-cost delivery price change publishes a products change_log row', async () => {
    const shop = await seedShop('H4 delivery price');
    const now = Date.now();
    const day = businessDate(now);
    const cost = 50000;
    await env.DB.prepare(
      `UPDATE products SET track_stock = 1, price = 150000, last_cost = ?3, avg_cost = ?3, cost_changed_at = ?4, updated_at = ?4
       WHERE tenant_id = ?1 AND id = ?2`,
    )
      .bind(shop.tenantId, IDS.product, cost, now)
      .run();
    const tx = newId(now);
    const purchaseId = newId(now);
    const res = await pushOk(shop.admin, [
      op(
        'purchases',
        'insert',
        {
          id: purchaseId,
          supplier_id: IDS.supplier,
          supplier_invoice_no: 'H4-DEL-1',
          other_charges: 0,
          total: cost,
          paid_now: 0,
          paid_method: null,
          line_count: 1,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.admin.id,
          staff_id: IDS.owner,
          business_date: day,
          created_at: now,
        },
        { tx_id: tx },
      ),
      op(
        'purchase_lines',
        'insert',
        {
          id: newId(now),
          purchase_id: purchaseId,
          line_no: 1,
          product_id: IDS.product,
          qty_milli: 1000,
          unit_cost: cost,
          line_total: cost,
          charges_alloc: 0,
          landed_unit_cost: cost,
          created_at: now,
        },
        { tx_id: tx },
      ),
      op(
        'ledger_entries',
        'insert',
        {
          id: newId(now),
          party_type: 'supplier',
          party_id: IDS.supplier,
          amount: cost,
          source_type: 'purchase',
          source_id: purchaseId,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.admin.id,
          staff_id: IDS.owner,
          business_date: day,
          created_at: now,
        },
        { tx_id: tx },
      ),
      op(
        'stock_movements',
        'insert',
        {
          id: newId(now),
          product_id: IDS.product,
          qty_delta_milli: 1000,
          reason_code: 'purchase',
          ref_type: 'purchase',
          ref_id: purchaseId,
          unit_cost: cost,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.admin.id,
          staff_id: IDS.owner,
          business_date: day,
          created_at: now,
        },
        { tx_id: tx },
      ),
      op(
        'products',
        'upsert',
        productRow(IDS.product, {
          price: 160000,
          last_cost: cost,
          updated_at: now + 1,
        }),
        { tx_id: tx, base_rev: 3, changed_fields: ['price', 'last_cost'] },
      ),
    ]);
    expect(codes(res)).toEqual([null, null, null, null, null]);
    const logs = await env.DB.prepare(
      "SELECT row_json FROM change_log WHERE tenant_id = ?1 AND tbl = 'products' AND row_id = ?2 ORDER BY seq DESC LIMIT 1",
    )
      .bind(shop.tenantId, IDS.product)
      .first<{ row_json: string }>();
    expect(logs).not.toBeNull();
    expect(JSON.parse(String(logs?.row_json)).price).toBe(160000);
  });

  it('API-M1: merges two offline quote edits made more than ten minutes apart', async () => {
    const shop = await seedShop('M1 quote merge');
    const t0 = Date.now();
    const quote = quoteOps(shop, shop.till, 1, { now: t0 });
    await pushOk(shop.till, quote.ops);
    const tA = t0 + 20 * 60_000;
    const tB = t0 + 60_000;
    const editA = op(
      'quotations',
      'upsert',
      { ...quote.row, note: 'A terms', updated_at: tA, updated_by: IDS.owner },
      { base_rev: 1, changed_fields: ['note'], created_at: tA },
    );
    expect((await pushOk(shop.admin, [editA])).results[0]?.result).toBe(
      'applied',
    );
    const editB = op(
      'quotations',
      'upsert',
      { ...quote.row, note: 'B terms', updated_at: tB, updated_by: IDS.owner },
      { base_rev: 1, changed_fields: ['note'], created_at: tB },
    );
    const resB = await pushOk(shop.till, [editB]);
    expect(resB.results[0]).toMatchObject({ result: 'conflict_merged' });
    const stored = await env.DB.prepare(
      'SELECT note, updated_at FROM quotations WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, quote.quoteId)
      .first<{ note: string; updated_at: number }>();
    expect(stored?.note).toBe('B terms');
    expect(stored?.updated_at).toBe(tA);
  });

  it('API-M1: rejects a staled policy edit even when base_rev is stale', async () => {
    const shop = await seedShop('M1 quote policy timestamp');
    const t0 = Date.now();
    const quote = quoteOps(shop, shop.till, 1, { now: t0 });
    await pushOk(shop.till, quote.ops);
    const tA = t0 + 20 * 60_000;
    await pushOk(shop.admin, [
      op(
        'quotations',
        'upsert',
        {
          ...quote.row,
          note: 'A terms',
          updated_at: tA,
          updated_by: IDS.owner,
        },
        { base_rev: 1, changed_fields: ['note'], created_at: tA },
      ),
    ]);
    await env.DB.prepare(
      'UPDATE devices SET last_seen_at = ?2 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(shop.tenantId, tA, shop.till.id)
      .run();
    const tB = t0 + 60_000;
    const stalePolicy = op(
      'quotations',
      'upsert',
      {
        ...quote.row,
        bill_discount_type: 'rs',
        bill_discount_value: 50000,
        bill_discount: 50000,
        subtotal: 150000,
        total: 100000,
        updated_at: tB,
        updated_by: IDS.owner,
      },
      {
        base_rev: 1,
        changed_fields: [
          'bill_discount_type',
          'bill_discount_value',
          'bill_discount',
          'subtotal',
          'total',
        ],
        created_at: tB,
      },
    );
    const res = await pushOk(shop.till, [stalePolicy]);
    expect(res.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    const stored = await env.DB.prepare(
      'SELECT total FROM quotations WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, quote.quoteId)
      .first<{ total: number }>();
    expect(stored?.total).toBe(150000);
  });

  it('API-M1: merges a concurrent offline policy edit when the other edit is unseen', async () => {
    const shop = await seedShop('M1 quote concurrent policy');
    const t0 = Date.now();
    const quote = quoteOps(shop, shop.till, 1, { now: t0 });
    await pushOk(shop.till, quote.ops);
    const t1 = t0 + 60_000;
    const t2 = t1 + 20 * 60_000;
    await pushOk(shop.admin, [
      op(
        'quotations',
        'upsert',
        {
          ...quote.row,
          note: 'B terms',
          updated_at: t2,
          updated_by: IDS.owner,
        },
        { base_rev: 1, changed_fields: ['note'], created_at: t2 },
      ),
    ]);
    const editTx = newId(t1);
    const header = {
      ...quote.row,
      items_qty_milli: 2000,
      gross_total: 300000,
      subtotal: 300000,
      total: 300000,
      updated_at: t1,
      updated_by: IDS.owner,
    };
    const line = {
      ...quote.line,
      qty_milli: 2000,
      gross: 300000,
      net: 300000,
      updated_at: t1,
      updated_by: IDS.owner,
    };
    const res = await pushOk(shop.till, [
      op('quotations', 'upsert', header, {
        tx_id: editTx,
        base_rev: 1,
        changed_fields: ['items_qty_milli', 'gross_total', 'subtotal', 'total'],
        created_at: t1,
      }),
      op('quotation_lines', 'upsert', line, {
        tx_id: editTx,
        base_rev: 1,
        changed_fields: ['qty_milli', 'gross', 'net'],
        created_at: t1,
      }),
    ]);
    expect(res.results.map((row) => row.result)).toEqual([
      'conflict_merged',
      'applied',
    ]);
    const stored = await env.DB.prepare(
      'SELECT note, total, updated_at FROM quotations WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, quote.quoteId)
      .first<{ note: string; total: number; updated_at: number }>();
    expect(stored).toEqual({
      note: 'B terms',
      total: 300000,
      updated_at: t2,
    });
  });

  it('API-M1: merges an offline policy edit after a reconnect pull fetched the other edit', async () => {
    const shop = await seedShop('M1 quote pull-before-push');
    const t0 = Date.now();
    const quote = quoteOps(shop, shop.till, 1, { now: t0 });
    await pushOk(shop.till, quote.ops);
    const t1 = t0 + 60_000;
    const t2 = t1 + 20 * 60_000;
    await pushOk(shop.admin, [
      op(
        'quotations',
        'upsert',
        {
          ...quote.row,
          note: 'B terms',
          updated_at: t2,
          updated_by: IDS.owner,
        },
        { base_rev: 1, changed_fields: ['note'], created_at: t2 },
      ),
    ]);
    // The till reconnected and completed a pull before pushing its offline edit:
    // last_seen_at is now after the other edit, but prev_seen_at is the pull the till
    // had before editing.
    await env.DB.prepare(
      'UPDATE devices SET prev_seen_at = ?2, last_seen_at = ?3 WHERE tenant_id = ?1 AND id = ?4',
    )
      .bind(shop.tenantId, t0, t2 + 120_000, shop.till.id)
      .run();
    const editTx = newId(t1);
    const header = {
      ...quote.row,
      items_qty_milli: 2000,
      gross_total: 300000,
      subtotal: 300000,
      total: 300000,
      updated_at: t1,
      updated_by: IDS.owner,
    };
    const line = {
      ...quote.line,
      qty_milli: 2000,
      gross: 300000,
      net: 300000,
      updated_at: t1,
      updated_by: IDS.owner,
    };
    const res = await pushOk(shop.till, [
      op('quotations', 'upsert', header, {
        tx_id: editTx,
        base_rev: 1,
        changed_fields: ['items_qty_milli', 'gross_total', 'subtotal', 'total'],
        created_at: t1,
      }),
      op('quotation_lines', 'upsert', line, {
        tx_id: editTx,
        base_rev: 1,
        changed_fields: ['qty_milli', 'gross', 'net'],
        created_at: t1,
      }),
    ]);
    expect(res.results.map((row) => row.result)).toEqual([
      'conflict_merged',
      'applied',
    ]);
  });

  it('API-H1: restore recovery accepts a historical sale created after the restore point', async () => {
    const { shop, midday, restorePoint } = await restoreRecoveryShop(
      'restore sale recovery',
    );
    const sale = saleOps(shop, shop.till, 1, { now: midday });
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);

    const beforePoint = saleOps(shop, shop.till, 2, {
      now: restorePoint - 60_000,
    });
    expect(codes(await pushOk(shop.till, beforePoint))[0]).toBe('FORBIDDEN');
  });

  it('API-H2: restore recovery allows a manager same-day void before the restore point day', async () => {
    const { shop, now, yesterday, midday, restorePoint } =
      await restoreRecoveryShop('restore void recovery');
    const sale = saleOps(shop, shop.till, 1, { now: midday });
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    const saleId = String(sale[0]?.row?.id);
    const manager = newId(now);
    await env.DB.prepare(
      `INSERT INTO staff (tenant_id, id, name, role, pin_hash, pin_salt, created_at, updated_at) VALUES (?1, ?2, 'Manager', 'manager', ?3, ?4, ?5, ?5)`,
    )
      .bind(shop.tenantId, manager, 'a'.repeat(44), 'a'.repeat(24), now)
      .run();
    expect(restorePoint).toBeLessThan(midday + 3_600_000);
    const voidAt = midday + 3_600_000;
    const tx = newId(voidAt);
    const res = await pushOk(shop.till, [
      op(
        'sale_voids',
        'insert',
        {
          id: newId(voidAt),
          sale_id: saleId,
          reason: 'Wrong item',
          replacement_sale_id: null,
          device_id: shop.till.id,
          staff_id: manager,
          business_date: yesterday,
          created_at: voidAt,
        },
        { tx_id: tx },
      ),
      op(
        'payments',
        'insert',
        {
          id: newId(voidAt),
          direction: 'out',
          method: 'cash',
          purpose: 'void',
          amount: 150000,
          cash_tendered: null,
          change_given: null,
          reference: '',
          sale_id: saleId,
          refund_id: null,
          purchase_id: null,
          supplier_return_id: null,
          party_type: null,
          party_id: null,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: manager,
          business_date: yesterday,
          created_at: voidAt,
        },
        { tx_id: tx },
      ),
    ]);
    expect(res.results[0]?.result).toBe('applied');
  });

  it('API-M2: restore recovery allows a cashier same-day expense reversal', async () => {
    const { shop, yesterday, midday, restorePoint } = await restoreRecoveryShop(
      'restore reversal recovery',
    );
    const originalId = newId(midday);
    const original = {
      id: originalId,
      category_id: 'tea_snacks',
      amount: 5000,
      method: 'cash',
      payee: 'Tea',
      note: '',
      reverses_id: null,
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.cashier,
      business_date: yesterday,
      created_at: midday,
    };
    expect(
      codes(await pushOk(shop.till, [op('expenses', 'insert', original)])),
    ).toEqual([null]);
    const reversalAt = midday + 3_600_000;
    expect(restorePoint).toBeLessThan(reversalAt);
    const reversal = {
      ...original,
      id: newId(reversalAt),
      reverses_id: originalId,
      created_at: reversalAt,
    };
    expect(
      codes(await pushOk(shop.till, [op('expenses', 'insert', reversal)])),
    ).toEqual([null]);
  });

  it('API-M2: refuses a cashier expense reversal backdated to an older day', async () => {
    const shop = await seedShop('M2 expense backdate');
    await env.DB.prepare('UPDATE tenants SET created_at = ?2 WHERE id = ?1')
      .bind(shop.tenantId, Date.now() - 3 * DAY)
      .run();
    const oldDate = businessDate(Date.now() - DAY);
    const now = Date.now();
    const originalId = newId(now);
    const original = {
      id: originalId,
      category_id: 'tea_snacks',
      amount: 5000,
      method: 'cash',
      payee: 'Tea',
      note: '',
      reverses_id: null,
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: oldDate,
      created_at: now,
    };
    expect(
      (await pushOk(shop.till, [op('expenses', 'insert', original)])).results[0]
        ?.error_code ?? null,
    ).toBeNull();
    const forgedAt = Date.parse(`${oldDate}T12:00:00+05:00`);
    const reversal = {
      ...original,
      id: newId(now),
      reverses_id: originalId,
      staff_id: IDS.cashier,
      created_at: forgedAt,
    };
    const res = await pushOk(shop.till, [op('expenses', 'insert', reversal)]);
    expect(res.results[0]?.error_code).toBe('FORBIDDEN');
  });

  it('API-M3: accepts historical simple sale and quotation lines predating the bundle conversion', async () => {
    const shop = await seedShop('M3 bundle history');
    const bundle = await addBundleFixture(shop);
    const productId = newId();
    await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(productId, {
          sku: 'HIST-1',
          price: 150000,
          track_stock: 1,
          last_cost: 0,
        }),
      ),
    ]);
    const saleAt = Date.now() - 60_000;
    const saleDate = businessDate(saleAt);
    const midday = Date.parse(`${saleDate}T12:00:00+05:00`);
    await env.DB.prepare(
      'UPDATE devices SET last_seen_at = ?2, enrolled_at = ?2 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(shop.tenantId, midday, shop.till.id)
      .run();
    await env.DB.prepare('UPDATE tenants SET created_at = ?2 WHERE id = ?1')
      .bind(shop.tenantId, midday - 2 * DAY)
      .run();
    const sale = saleOps(shop, shop.till, 1, { now: saleAt });
    sale[1]!.row!.product_id = productId;
    sale[1]!.row!.name_snapshot = 'Historical product';
    const quoteAt = Date.now() - 5 * 60_000;
    const quote = quoteOps(shop, shop.till, 1, {
      now: quoteAt,
      productId,
    });
    await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(productId, {
          sku: 'HIST-1',
          price: 150000,
          track_stock: 0,
          kind: 'bundle',
          last_cost: 0,
          updated_at: Date.now(),
        }),
        { base_rev: 1, changed_fields: ['kind', 'track_stock'] },
      ),
      op('bundle_items', 'upsert', {
        id: newId(),
        bundle_id: productId,
        component_product_id: bundle.componentIds[1],
        qty_milli: 1000,
        sort_order: 0,
        created_at: Date.now(),
        updated_at: Date.now(),
        updated_by: IDS.owner,
      }),
    ]);
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    expect(codes(await pushOk(shop.till, quote.ops))).toEqual([null, null]);
  });
});
