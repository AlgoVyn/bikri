import { env } from 'cloudflare:workers';
import { businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import { api, IDS, json, seedShop } from '../helpers/fixtures.ts';
import { op, pushOk, saleOps } from '../helpers/ops.ts';
import {
  insertD1Rows,
  restoreTenantRows,
  snapshotTenantRows,
} from '../helpers/restore.ts';
import { ownerSession, shopApi } from '../helpers/shop.ts';

function refundOps(
  shop: Awaited<ReturnType<typeof seedShop>>,
  saleId: string,
  saleLineId: string,
  refundId: string,
  now: number,
) {
  const tx = newId(now);
  return [
    op(
      'refunds',
      'insert',
      {
        id: refundId,
        sale_id: saleId,
        kind: 'whole',
        reason: 'Faulty',
        method: 'cash',
        exact_amount: 150000,
        udhaar_part: 0,
        rounding: 0,
        amount: 150000,
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.owner,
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
        sale_line_id: saleLineId,
        qty_milli: 1000,
        amount: 150000,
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
        amount: 150000,
        cash_tendered: null,
        change_given: null,
        reference: '',
        sale_id: saleId,
        refund_id: refundId,
        purchase_id: null,
        supplier_return_id: null,
        party_type: null,
        party_id: null,
        note: '',
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.owner,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: tx },
    ),
  ];
}

function voidOps(
  shop: Awaited<ReturnType<typeof seedShop>>,
  saleId: string,
  voidId: string,
  now: number,
) {
  const tx = newId(now);
  return [
    op(
      'sale_voids',
      'insert',
      {
        id: voidId,
        sale_id: saleId,
        reason: 'Wrong item',
        replacement_sale_id: null,
        device_id: shop.admin.id,
        staff_id: IDS.owner,
        business_date: businessDate(now),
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
        device_id: shop.admin.id,
        staff_id: IDS.owner,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: tx },
    ),
  ];
}

describe('23 Dec 2026 review isolation', () => {
  it('R01 restock cap and conflicts stay scoped to the tenant with colliding ids', async () => {
    const a = await seedShop('Iso R01 A');
    const b = await seedShop('Iso R01 B');
    const sharedSale = '01JC000000000000000000R01A';
    const sharedRefund = '01JC000000000000000000R01B';
    const now = Date.now();
    const saleA = saleOps(a, a.till, 1, { saleId: sharedSale, now });
    const saleB = saleOps(b, b.till, 1, { saleId: sharedSale, now });
    await pushOk(a.till, saleA);
    await pushOk(b.till, saleB);
    const lineA = String(saleA[1]?.row?.id);
    const lineB = String(saleB[1]?.row?.id);
    await pushOk(a.till, refundOps(a, sharedSale, lineA, sharedRefund, now));
    await pushOk(b.till, refundOps(b, sharedSale, lineB, sharedRefund, now));
    const voidId = '01JC000000000000000000R01C';
    await pushOk(a.admin, voidOps(a, sharedSale, voidId, now + 1));
    const sum = async (tenantId: string) =>
      Number(
        (
          await env.DB.prepare(
            'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
          )
            .bind(tenantId, IDS.product)
            .first<{ n: number }>()
        )?.n ?? 0,
      );
    expect(await sum(a.tenantId)).toBe(0);
    expect(await sum(b.tenantId)).toBe(0);
    const conflicts = async (tenantId: string) =>
      Number(
        (
          await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM sync_conflicts WHERE tenant_id = ?1 AND kind = 'refund_after_void'",
          )
            .bind(tenantId)
            .first<{ n: number }>()
        )?.n ?? 0,
      );
    expect(await conflicts(a.tenantId)).toBe(1);
    expect(await conflicts(b.tenantId)).toBe(0);
    const status = async (tenantId: string) =>
      (
        await env.DB.prepare(
          'SELECT status FROM sales WHERE tenant_id = ?1 AND id = ?2',
        )
          .bind(tenantId, sharedSale)
          .first<{ status: string }>()
      )?.status;
    expect(await status(a.tenantId)).toBe('void');
    expect(await status(b.tenantId)).toBe('refunded');
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'entry_fix' AND corrects_id IS NOT NULL",
      )
        .bind(b.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
  });

  it('R17 owner export restart stays bound to its tenant and token', async () => {
    const a = await seedShop('Iso R17 restart A');
    const b = await seedShop('Iso R17 restart B');
    const sa = await ownerSession(a, a.ownerEmail ?? '');
    const sb = await ownerSession(b, b.ownerEmail ?? '');
    const startA = await json<{ export_id: string; snapshot_seq: number }>(
      await shopApi(a, sa, '/shop/export', { method: 'POST' }),
    );
    const startB = await json<{ export_id: string; snapshot_seq: number }>(
      await shopApi(b, sb, '/shop/export', { method: 'POST' }),
    );
    const payload = (token: string) =>
      JSON.parse(
        Buffer.from(token.split('.')[0] ?? '', 'base64url').toString(),
      ) as { token_id: string; session_id: string };
    const payloadB = payload(startB.export_id);
    const now = Date.now();
    await pushOk(a.till, [
      op(
        'categories',
        'upsert',
        {
          id: newId(now),
          name_en: 'A only restart',
          sort_order: 1,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          updated_by: IDS.owner,
        },
        { tx_id: newId(now), base_rev: 0, changed_fields: [] },
      ),
    ]);
    const restartedA = await json<{ export_id: string; snapshot_seq: number }>(
      await shopApi(a, sa, '/shop/export/restart', {
        method: 'POST',
        json: { export_id: startA.export_id },
      }),
    );
    expect(restartedA.snapshot_seq).toBeGreaterThan(startA.snapshot_seq);
    // A's export token is not usable by B (even with B's real owner session).
    const cross = await shopApi(b, sb, '/shop/export/restart', {
      method: 'POST',
      json: { export_id: startA.export_id },
    });
    expect(cross.status).toBe(400);
    // B's unchanged export cannot restart just because A changed.
    const unchangedB = await shopApi(b, sb, '/shop/export/restart', {
      method: 'POST',
      json: { export_id: startB.export_id },
    });
    expect(unchangedB.status).toBe(400);
    const pageCross = await api(
      `/shop/export?export_id=${encodeURIComponent(restartedA.export_id)}&tbl=products`,
      { token: b.admin.token },
    );
    expect(pageCross.status).toBe(403);
    expect(startB.snapshot_seq).toBeLessThan(restartedA.snapshot_seq);
    const rowsFor = async (tenantId: string) =>
      Number(
        (
          await env.DB.prepare(
            'SELECT COUNT(*) AS n FROM owner_export_restarts WHERE tenant_id = ?1',
          )
            .bind(tenantId)
            .first<{ n: number }>()
        )?.n ?? 0,
      );
    expect(await rowsFor(a.tenantId)).toBe(1);
    expect(await rowsFor(b.tenantId)).toBe(0);
    // Collide the server-side restart state in A with B's exact token/session ids:
    // B must never read or return A's stored response.
    const bNow = Date.now();
    await pushOk(b.till, [
      op(
        'categories',
        'upsert',
        {
          id: newId(bNow),
          name_en: 'B only restart',
          sort_order: 1,
          created_at: bNow,
          updated_at: bNow,
          deleted_at: null,
          updated_by: IDS.owner,
        },
        { tx_id: newId(bNow), base_rev: 0, changed_fields: [] },
      ),
    ]);
    await env.DB.prepare(
      `INSERT INTO owner_export_restarts (tenant_id, id, session_id, attempt, response_json, created_at)
       VALUES (?1, ?2, ?3, 1, ?4, ?5)`,
    )
      .bind(
        a.tenantId,
        payloadB.token_id,
        payloadB.session_id,
        JSON.stringify({ export_id: 'fake-A-response' }),
        bNow,
      )
      .run();
    const restartedB = await json<{
      export_id: string;
      snapshot_seq: number;
    }>(
      await shopApi(b, sb, '/shop/export/restart', {
        method: 'POST',
        json: { export_id: startB.export_id },
      }),
    );
    expect(restartedB.export_id).not.toBe('fake-A-response');
    expect(restartedB.snapshot_seq).toBeGreaterThan(startB.snapshot_seq);
    expect(await rowsFor(a.tenantId)).toBe(2);
    expect(await rowsFor(b.tenantId)).toBe(1);
  });

  it('R17 export consistency checks are per tenant', async () => {
    const a = await seedShop('Iso R17 A');
    const b = await seedShop('Iso R17 B');
    const startA = await json<{ exported_at: number; snapshot_seq: number }>(
      await api(`/admin/tenants/${a.tenantId}/export`),
    );
    const startB = await json<{ exported_at: number; snapshot_seq: number }>(
      await api(`/admin/tenants/${b.tenantId}/export`),
    );
    const now = Date.now();
    await pushOk(a.till, [
      op(
        'categories',
        'upsert',
        {
          id: newId(now),
          name_en: 'A only',
          sort_order: 1,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          updated_by: IDS.owner,
        },
        { tx_id: newId(now), base_rev: 0, changed_fields: [] },
      ),
    ]);
    expect(
      (
        await api(
          `/admin/tenants/${a.tenantId}/export?tbl=products&snapshot_seq=${startA.snapshot_seq}&before=${startA.exported_at}`,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await api(
          `/admin/tenants/${b.tenantId}/export?tbl=products&snapshot_seq=${startB.snapshot_seq}&before=${startB.exported_at}`,
        )
      ).status,
    ).toBe(200);
  });

  it('R17/S2 D1 restore keeps colliding IDs isolated while importing planner-ordered rows', async () => {
    const a = await seedShop('Iso restore A');
    const b = await seedShop('Iso restore B');
    const sharedSale = '01JC000000000000000000R17D';
    const now = Date.now();
    await pushOk(
      a.till,
      saleOps(a, a.till, 1, { saleId: sharedSale, total: 150000, now }),
    );
    await pushOk(
      b.till,
      saleOps(b, b.till, 1, { saleId: sharedSale, total: 250000, now }),
    );
    const lexId = (band: string, n: number) =>
      `01J${band}${String(n).padStart(22, '0')}`;
    const parentExpense = lexId('Z', 1);
    const reversalExpense = lexId('A', 1);
    const baseExpense = {
      category_id: 'tea_snacks',
      method: 'cash',
      payee: '',
      note: '',
      branch_id: '',
      device_id: '',
      staff_id: IDS.owner,
      business_date: businessDate(now),
      created_at: now,
    };
    for (const [shop, amount] of [
      [a, 1111],
      [b, 2222],
    ] as const) {
      await insertD1Rows(shop.tenantId, 'expenses', [
        {
          ...baseExpense,
          id: parentExpense,
          amount,
          reverses_id: null,
          branch_id: shop.branchId,
          device_id: shop.till.id,
        },
        {
          ...baseExpense,
          id: reversalExpense,
          amount,
          reverses_id: parentExpense,
          branch_id: shop.branchId,
          device_id: shop.till.id,
        },
      ]);
    }
    const bBefore = {
      sale: await env.DB.prepare(
        'SELECT total FROM sales WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(b.tenantId, sharedSale)
        .first<{ total: number }>(),
      expenses: await env.DB.prepare(
        'SELECT id, amount, reverses_id FROM expenses WHERE tenant_id = ?1 ORDER BY id',
      )
        .bind(b.tenantId)
        .all<{ id: string; amount: number; reverses_id: string | null }>(),
      product: await env.DB.prepare(
        'SELECT name_en FROM products WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(b.tenantId, IDS.product)
        .first<{ name_en: string }>(),
    };
    const snapshot = await snapshotTenantRows(a);
    await restoreTenantRows(a, snapshot);
    expect(
      await env.DB.prepare(
        'SELECT total FROM sales WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(a.tenantId, sharedSale)
        .first<{ total: number }>(),
    ).toEqual({ total: 150000 });
    expect(
      (
        await env.DB.prepare(
          'SELECT id, amount, reverses_id FROM expenses WHERE tenant_id = ?1 ORDER BY id',
        )
          .bind(a.tenantId)
          .all<{ id: string; amount: number; reverses_id: string | null }>()
      ).results,
    ).toEqual([
      {
        id: reversalExpense,
        amount: 1111,
        reverses_id: parentExpense,
      },
      { id: parentExpense, amount: 1111, reverses_id: null },
    ]);
    expect(
      await env.DB.prepare(
        'SELECT total FROM sales WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(b.tenantId, sharedSale)
        .first<{ total: number }>(),
    ).toEqual(bBefore.sale);
    expect(
      (
        await env.DB.prepare(
          'SELECT id, amount, reverses_id FROM expenses WHERE tenant_id = ?1 ORDER BY id',
        )
          .bind(b.tenantId)
          .all<{ id: string; amount: number; reverses_id: string | null }>()
      ).results,
    ).toEqual(bBefore.expenses.results);
    expect(
      await env.DB.prepare(
        'SELECT name_en FROM products WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(b.tenantId, IDS.product)
        .first<{ name_en: string }>(),
    ).toEqual(bBefore.product);
  });

  it('rejects owner upserts that soft-delete the shop and preserves both shop rows', async () => {
    const a = await seedShop('Shop guard A');
    const b = await seedShop('Shop guard B');
    const readShop = (tenant: string) =>
      env.DB.prepare(
        "SELECT rev, deleted_at FROM shop WHERE tenant_id = ?1 AND id = 'shop'",
      )
        .bind(tenant)
        .first<{ rev: number; deleted_at: number | null }>();
    const before = await Promise.all([
      readShop(a.tenantId),
      readShop(b.tenantId),
    ]);
    const now = Date.now();
    const result = await pushOk(a.admin, [
      op(
        'shop',
        'upsert',
        {
          id: 'shop',
          updated_at: now,
          updated_by: IDS.owner,
          deleted_at: now,
        },
        { base_rev: before[0]?.rev ?? 1, changed_fields: ['deleted_at'] },
      ),
    ]);
    expect(result.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    expect(
      await Promise.all([readShop(a.tenantId), readShop(b.tenantId)]),
    ).toEqual(before);
  });

  it('0056 guards reject negative/orphan/cross-tenant returns, invalid corrects_id and bad bundle sale_lines (CORE-H1, CORE-H2, CORE-M1)', async () => {
    const a = await seedShop('0056 A');
    const b = await seedShop('0056 B');
    const now = Date.now();
    const saleA = saleOps(a, a.till, 1, { now });
    const saleIdA = String(saleA[0]?.row?.id);
    const saleLineIdA = String(saleA[1]?.row?.id);
    await pushOk(a.till, saleA);
    const saleB = saleOps(b, b.till, 1, { now });
    const saleIdB = String(saleB[0]?.row?.id);
    const saleLineIdB = String(saleB[1]?.row?.id);
    await pushOk(b.till, saleB);
    const refundIdB = newId(now + 10);
    await pushOk(
      b.till,
      refundOps(b, saleIdB, saleLineIdB, refundIdB, now + 10),
    );

    const insertMove = (
      tenantId: string,
      branchId: string,
      deviceId: string,
      fields: Record<string, unknown>,
    ) =>
      env.DB.prepare(
        `INSERT INTO stock_movements (
          tenant_id, id, product_id, qty_delta_milli, reason_code, ref_type, ref_id,
          unit_cost, corrects_id, note, branch_id, device_id, staff_id, business_date, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, '', ?9, ?10, ?11, ?12, ?13)`,
      )
        .bind(
          tenantId,
          newId(now),
          IDS.product,
          fields.qty,
          fields.reason,
          fields.refType,
          fields.refId,
          fields.correctsId ?? null,
          branchId,
          deviceId,
          IDS.owner,
          businessDate(now),
          now,
        )
        .run();

    await expect(
      insertMove(a.tenantId, a.branchId, a.till.id, {
        qty: -1000,
        reason: 'refund_return',
        refType: 'refund',
        refId: null,
      }),
    ).rejects.toThrow(/restock return must be positive/iu);

    for (const refId of [null, 'missing-refund-id', refundIdB]) {
      await expect(
        insertMove(a.tenantId, a.branchId, a.till.id, {
          qty: 1000,
          reason: 'refund_return',
          refType: 'refund',
          refId,
        }),
      ).rejects.toThrow(/restock return has no sale/iu);
    }

    for (const invalid of [
      {
        qty: -1000,
        reason: 'entry_fix',
        refType: null,
        refId: saleIdA,
        correctsId: 'x',
      },
      {
        qty: -1000,
        reason: 'entry_fix',
        refType: 'refund',
        refId: null,
        correctsId: 'x',
      },
      {
        qty: -1000,
        reason: 'sale',
        refType: 'sale',
        refId: saleIdA,
        correctsId: 'x',
      },
      {
        qty: 1000,
        reason: 'entry_fix',
        refType: 'refund',
        refId: null,
        correctsId: 'x',
      },
      {
        qty: -1000,
        reason: 'entry_fix',
        refType: 'adjustment',
        refId: null,
        correctsId: 'x',
      },
      {
        qty: -1000,
        reason: 'entry_fix',
        refType: 'refund',
        refId: null,
        correctsId: '',
      },
    ]) {
      await expect(
        insertMove(a.tenantId, a.branchId, a.till.id, invalid),
      ).rejects.toThrow(/invalid stock correction reference/iu);
    }

    const bundleB = newId(now + 20);
    await env.DB.prepare(
      `INSERT INTO products (tenant_id, id, name_en, kind, track_stock, sku, price, created_at, updated_at, rev)
       VALUES (?1, ?2, 'B Only Bundle', 'bundle', 0, 'BND-B-ONLY', 1000, ?3, ?3, 1)`,
    )
      .bind(b.tenantId, bundleB, now)
      .run();

    const insertBundleSaleLine = (productId: string | null, bundleId: string) =>
      env.DB.prepare(
        `INSERT INTO sale_lines (
          tenant_id, id, sale_id, line_no, product_id, name_snapshot, sku_snapshot,
          qty_milli, unit_price, gross, discount_type, discount_value, discount, net,
          bill_discount_alloc, tax_alloc, rounding_alloc, unit_cost_snapshot, below_cost,
          serial, warranty_until, created_at, bundle_id, bundle_group, bundle_name,
          bundle_qty, bundle_price, bundle_component_qty_milli, bundle_discount
        ) VALUES (?1, ?2, ?3, 9, ?4, 'Comp', 'CMP', 1000, 100, 100, NULL, 0, 0, 100,
          0, 0, 0, 0, 0, '', NULL, ?5, ?6, 'grp-1', 'Pack', 1, 100, 1000, 0)`,
      )
        .bind(a.tenantId, newId(now), saleIdA, productId, now, bundleId)
        .run();

    await expect(insertBundleSaleLine(null, IDS.product)).rejects.toThrow(
      /bundle sale line needs a product/iu,
    );
    await expect(
      insertBundleSaleLine(IDS.product, 'missing-bundle-id'),
    ).rejects.toThrow(/sale_lines bundle_id is not a product/iu);
    await expect(insertBundleSaleLine(IDS.product, bundleB)).rejects.toThrow(
      /sale_lines bundle_id is not a product/iu,
    );
    // Keep TS happy about used variable.
    expect(saleLineIdA).toBeTruthy();
  });

  it('POS-H1: retrying a restored stock_movements chunk containing a full refund_return is idempotent', async () => {
    const shop = await seedShop('POS-H1 retry');
    const now = Date.now();
    const sale = saleOps(shop, shop.till, 1, { now });
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const refundId = newId(now + 10);
    await pushOk(
      shop.till,
      refundOps(shop, saleId, saleLineId, refundId, now + 10),
    );

    const snapshot = await snapshotTenantRows(shop);
    const movements = snapshot.rows.stock_movements ?? [];
    expect(
      movements.some(
        (row) =>
          row.reason_code === 'refund_return' &&
          Number(row.qty_delta_milli) === 1000,
      ),
    ).toBe(true);

    await restoreTenantRows(shop, snapshot);
    // Re-enter maintenance and replay the exact same stock_movements chunk twice.
    expect(
      (
        await api(`/admin/tenants/${shop.tenantId}/maintenance`, {
          method: 'POST',
          json: { on: true, reason: 'retry chunk' },
        })
      ).status,
    ).toBe(200);
    const replay = await api(`/admin/tenants/${shop.tenantId}/import`, {
      method: 'POST',
      json: {
        tbl: 'stock_movements',
        rows: movements,
        reason: 'retry chunk',
      },
    });
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(
      await env.DB.prepare(
        'SELECT COALESCE(SUM(qty_delta_milli), 0) AS net, COUNT(*) AS n FROM stock_movements WHERE tenant_id = ?1',
      )
        .bind(shop.tenantId)
        .first<{ net: number; n: number }>(),
    ).toEqual({ net: 0, n: movements.length });
    await api(`/admin/tenants/${shop.tenantId}/maintenance`, {
      method: 'POST',
      json: { on: false, reason: 'done' },
    });
  });

  it('API-H3: owner and operator exports keep fast-clock rows intact and reject concurrent writes', async () => {
    const emailA = 'export-h3-a@example.com';
    const a = await seedShop('Export H3 A', { ownerEmail: emailA });
    const b = await seedShop('Export H3 B', {
      ownerEmail: 'export-h3-b@example.com',
    });
    const fastAt = Date.now() + 3_600_000;
    const sharedSaleId = newId(fastAt);
    for (const [shop, total] of [
      [a, 123400],
      [b, 999900],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO sales (
          tenant_id, id, invoice_no, invoice_seq, branch_id, device_id, staff_id,
          customer_id, business_date, created_at, line_count, items_qty_milli,
          gross_total, item_discount_total, bundle_discount_total, subtotal,
          bill_discount_type, bill_discount_value, bill_discount, tax_rate_bp,
          tax, tax_inclusive, rounding, total, paid_total, udhaar_amount,
          cash_tendered, change_given, replaces_sale_id, note, status
        ) VALUES (?1, ?2, 'INV-FAST-1', 99, ?3, ?4, ?5, NULL, ?6, ?7, 1, 1000,
          ?8, 0, 0, ?8, NULL, 0, 0, 0, 0, 0, 0, ?8, ?8, 0, ?8, 0, NULL, '', 'paid')`,
      )
        .bind(
          shop.tenantId,
          sharedSaleId,
          shop.branchId,
          shop.till.id,
          IDS.owner,
          businessDate(fastAt),
          fastAt,
          total,
        )
        .run();
    }

    const sessionA = await ownerSession(a, emailA);
    const startOwner = await json<{ export_id: string }>(
      await shopApi(a, sessionA, '/shop/export', { method: 'POST' }),
    );
    const ownerSales = await json<{
      rows: { id: string; total: number }[];
    }>(
      await shopApi(
        a,
        sessionA,
        `/shop/export?tbl=sales&export_id=${encodeURIComponent(startOwner.export_id)}`,
      ),
    );
    expect(ownerSales.rows.find((row) => row.id === sharedSaleId)?.total).toBe(
      123400,
    );
    expect(ownerSales.rows.some((row) => row.total === 999900)).toBe(false);

    const startAdmin = await json<{
      exported_at: number;
      snapshot_seq: number;
    }>(await api(`/admin/tenants/${a.tenantId}/export`));
    const adminSales = await json<{
      rows: { id: string; total: number }[];
    }>(
      await api(
        `/admin/tenants/${a.tenantId}/export?tbl=sales&before=${startAdmin.exported_at}&snapshot_seq=${startAdmin.snapshot_seq}`,
      ),
    );
    expect(adminSales.rows.find((row) => row.id === sharedSaleId)?.total).toBe(
      123400,
    );
    expect(adminSales.rows.some((row) => row.total === 999900)).toBe(false);

    // Mutate A after snapshot start; both owner and operator pages must reject with 409 EXPORT_CHANGED.
    await pushOk(a.till, saleOps(a, a.till, 2));
    const staleOwner = await shopApi(
      a,
      sessionA,
      `/shop/export?tbl=products&export_id=${encodeURIComponent(startOwner.export_id)}`,
    );
    expect(staleOwner.status).toBe(409);
    expect(await json(staleOwner)).toMatchObject({
      error: { code: 'EXPORT_CHANGED' },
    });
    const staleAdmin = await api(
      `/admin/tenants/${a.tenantId}/export?tbl=products&before=${startAdmin.exported_at}&snapshot_seq=${startAdmin.snapshot_seq}`,
    );
    expect(staleAdmin.status).toBe(409);
    expect(await json(staleAdmin)).toMatchObject({
      error: { code: 'EXPORT_CHANGED' },
    });
  });
});
