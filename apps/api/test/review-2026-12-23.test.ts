import { env } from 'cloudflare:workers';
import { businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import { api, IDS, json, seedShop } from './helpers/fixtures.ts';
import { op, pushOk, saleOps } from './helpers/ops.ts';
import {
  insertD1Rows,
  restoreTenantRows,
  snapshotTenantRows,
} from './helpers/restore.ts';
import { ownerSession, shopApi } from './helpers/shop.ts';

const movementSum = async (tenantId: string, productId = IDS.product) =>
  Number(
    (
      await env.DB.prepare(
        'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
      )
        .bind(tenantId, productId)
        .first<{ n: number }>()
    )?.n ?? 0,
  );

function refundOps(
  shop: Awaited<ReturnType<typeof seedShop>>,
  input: {
    saleId: string;
    saleLineId: string;
    deviceId: string;
    refundId?: string;
    qty?: number;
    amount?: number;
    restock?: boolean;
    withMovement?: boolean;
    movementId?: string;
    now?: number;
  },
) {
  const now = input.now ?? Date.now();
  const refundId = input.refundId ?? newId(now);
  const qty = input.qty ?? 1000;
  const amount = input.amount ?? 150000;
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
        device_id: input.deviceId,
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
        sale_line_id: input.saleLineId,
        qty_milli: qty,
        amount,
        restock: input.restock === false ? 0 : 1,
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
        device_id: input.deviceId,
        staff_id: IDS.owner,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: tx },
    ),
  ];
  const movementId = input.movementId ?? newId(now);
  if (input.withMovement) {
    ops.push(
      op(
        'stock_movements',
        'insert',
        {
          id: movementId,
          product_id: IDS.product,
          qty_delta_milli: qty,
          reason_code: 'refund_return',
          ref_type: 'refund',
          ref_id: refundId,
          unit_cost: null,
          note: '',
          branch_id: shop.branchId,
          device_id: input.deviceId,
          staff_id: IDS.owner,
          business_date: businessDate(now),
          created_at: now,
        },
        { tx_id: tx },
      ) as never,
    );
  }
  return { refundId, movementId, ops };
}

function voidOps(
  shop: Awaited<ReturnType<typeof seedShop>>,
  input: {
    saleId: string;
    deviceId: string;
    amount?: number;
    withMovement?: boolean;
    movementId?: string;
    now?: number;
  },
) {
  const now = input.now ?? Date.now();
  const tx = newId(now);
  const voidId = newId(now);
  const amount = input.amount ?? 150000;
  const ops = [
    op(
      'sale_voids',
      'insert',
      {
        id: voidId,
        sale_id: input.saleId,
        reason: 'Wrong item',
        replacement_sale_id: null,
        device_id: input.deviceId,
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
        amount,
        cash_tendered: null,
        change_given: null,
        reference: '',
        sale_id: input.saleId,
        refund_id: null,
        purchase_id: null,
        supplier_return_id: null,
        party_type: null,
        party_id: null,
        note: '',
        branch_id: shop.branchId,
        device_id: input.deviceId,
        staff_id: IDS.owner,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: tx },
    ),
  ];
  const movementId = input.movementId ?? newId(now);
  if (input.withMovement) {
    ops.push(
      op(
        'stock_movements',
        'insert',
        {
          id: movementId,
          product_id: IDS.product,
          qty_delta_milli: amount === 150000 ? 1000 : 1000,
          reason_code: 'void_return',
          ref_type: 'void',
          ref_id: voidId,
          unit_cost: null,
          note: '',
          branch_id: shop.branchId,
          device_id: input.deviceId,
          staff_id: IDS.owner,
          business_date: businessDate(now),
          created_at: now,
        },
        { tx_id: tx },
      ) as never,
    );
  }
  return { voidId, movementId, ops };
}

describe('2026-12-23 review server regressions', () => {
  it('R01: refund then void caps restock at the sold quantity and keeps both money events', async () => {
    const shop = await seedShop('R01 cap');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const refund = refundOps(shop, {
      saleId,
      saleLineId,
      deviceId: shop.till.id,
    });
    expect(
      (await pushOk(shop.till, refund.ops)).results.map(
        (r) => r.error_code ?? null,
      ),
    ).toEqual([null, null, null]);
    const voidTx = voidOps(shop, { saleId, deviceId: shop.admin.id });
    expect(
      (await pushOk(shop.admin, voidTx.ops)).results.map(
        (r) => r.error_code ?? null,
      ),
    ).toEqual([null, null]);
    expect(await movementSum(shop.tenantId)).toBe(0);
    const rows = await env.DB.prepare(
      'SELECT reason_code, qty_delta_milli FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2 ORDER BY id',
    )
      .bind(shop.tenantId, IDS.product)
      .all<{ reason_code: string; qty_delta_milli: number }>();
    expect(rows.results.map((r) => [r.reason_code, r.qty_delta_milli])).toEqual(
      [
        ['sale', -1000],
        ['refund_return', 1000],
      ],
    );
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sync_conflicts WHERE tenant_id = ?1 AND kind = 'refund_after_void' AND row_id = ?2",
      )
        .bind(shop.tenantId, voidTx.voidId)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM payments WHERE tenant_id = ?1 AND purpose IN ('refund','void')",
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 2 });
    expect(
      await env.DB.prepare(
        'SELECT COUNT(*) AS n FROM refunds WHERE tenant_id = ?1',
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });
    expect(
      await env.DB.prepare(
        'SELECT COUNT(*) AS n FROM sale_voids WHERE tenant_id = ?1',
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });
    expect(
      (
        await env.DB.prepare(
          'SELECT status FROM sales WHERE tenant_id = ?1 AND id = ?2',
        )
          .bind(shop.tenantId, saleId)
          .first<{ status: string }>()
      )?.status,
    ).toBe('void');
  });

  it('R01: an explicit void movement after a refund gets a linked compensating entry_fix', async () => {
    const shop = await seedShop('R01 explicit');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const refund = refundOps(shop, {
      saleId,
      saleLineId,
      deviceId: shop.till.id,
      withMovement: true,
    });
    await pushOk(shop.till, refund.ops);
    const voidMovementId = newId();
    const voidTx = voidOps(shop, {
      saleId,
      deviceId: shop.admin.id,
      withMovement: true,
      movementId: voidMovementId,
    });
    expect(
      (await pushOk(shop.admin, voidTx.ops)).results.map(
        (r) => r.error_code ?? null,
      ),
    ).toEqual([null, null, null]);
    const correction = await env.DB.prepare(
      "SELECT id, qty_delta_milli, reason_code, ref_type, ref_id, corrects_id FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'entry_fix'",
    )
      .bind(shop.tenantId)
      .first<{
        id: string;
        qty_delta_milli: number;
        reason_code: string;
        ref_type: string;
        ref_id: string;
        corrects_id: string;
      }>();
    expect(correction).toMatchObject({
      qty_delta_milli: -1000,
      reason_code: 'entry_fix',
      ref_type: 'void',
      ref_id: voidTx.voidId,
      corrects_id: voidMovementId,
    });
    expect(String(correction?.id) < voidMovementId).toBe(true);
    expect(await movementSum(shop.tenantId)).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sync_conflicts WHERE tenant_id = ?1 AND kind = 'refund_after_void'",
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });
  });

  it('R01: a repaired partial sale movement in the same push does not over-correct a refund', async () => {
    const shop = await seedShop('R01 partial sale movement');
    const now = Date.now() + 5000;
    const sale = saleOps(shop, shop.till, 1, { now });
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    const saleTx = String(sale[0]?.tx_id ?? '');
    const partialSaleMovement = op(
      'stock_movements',
      'insert',
      {
        id: newId(now),
        product_id: IDS.product,
        qty_delta_milli: -500,
        reason_code: 'sale',
        ref_type: 'sale',
        ref_id: saleId,
        unit_cost: null,
        note: '',
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.cashier,
        business_date: businessDate(now),
        created_at: now,
      },
      { tx_id: saleTx },
    );
    const refund = refundOps(shop, {
      saleId,
      saleLineId,
      deviceId: shop.till.id,
      withMovement: true,
      now: now + 1,
    });
    const res = await pushOk(shop.till, [
      ...sale,
      partialSaleMovement,
      ...refund.ops,
    ]);
    expect(res.results.every((row) => row.error_code === undefined)).toBe(true);
    expect(await movementSum(shop.tenantId)).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'entry_fix'",
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
  });

  it('R01/F2: D1 trigger shares refund and void totals across both directions', async () => {
    const insertReturn = (
      shop: Awaited<ReturnType<typeof seedShop>>,
      id: string,
      reason: string,
      refType: string,
      refId: string,
      now: number,
    ) =>
      env.DB.prepare(
        `INSERT INTO stock_movements (tenant_id, id, product_id, qty_delta_milli, reason_code, ref_type, ref_id, unit_cost, note, branch_id, device_id, staff_id, business_date, created_at)
         VALUES (?1, ?2, ?3, 1000, ?4, ?5, ?6, NULL, '', ?7, ?8, ?9, ?10, ?11)`,
      )
        .bind(
          shop.tenantId,
          id,
          IDS.product,
          reason,
          refType,
          refId,
          shop.branchId,
          shop.till.id,
          IDS.owner,
          businessDate(now),
          now,
        )
        .run();

    const now = Date.now() + 10_000;
    const shop = await seedShop('F2 trigger refund-void');
    const sale = saleOps(shop, shop.till, 1, { now });
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const refund = refundOps(shop, {
      saleId,
      saleLineId,
      deviceId: shop.till.id,
      withMovement: true,
      now: now + 1,
    });
    await pushOk(shop.till, refund.ops);
    const voidTx = voidOps(shop, {
      saleId,
      deviceId: shop.till.id,
      now: now + 2,
    });
    await pushOk(shop.till, voidTx.ops);
    // The refund already used the shared sold quantity; a direct void return must
    // fail at D1 even though the Worker planner would have capped/repaired it.
    await expect(
      insertReturn(
        shop,
        newId(now + 3),
        'void_return',
        'void',
        voidTx.voidId,
        now + 3,
      ),
    ).rejects.toThrow(/restock exceeds/iu);

    const shop2 = await seedShop('F2 trigger void-refund');
    const sale2 = saleOps(shop2, shop2.till, 1, { now: now + 100 });
    const saleId2 = String(sale2[0]?.row?.id);
    const lineId2 = String(sale2[1]?.row?.id);
    await pushOk(shop2.till, sale2);
    const void2 = voidOps(shop2, {
      saleId: saleId2,
      deviceId: shop2.till.id,
      withMovement: true,
      now: now + 101,
    });
    await pushOk(shop2.till, void2.ops);
    const refund2 = refundOps(shop2, {
      saleId: saleId2,
      saleLineId: lineId2,
      deviceId: shop2.till.id,
      now: now + 102,
    });
    await pushOk(shop2.till, refund2.ops);
    await expect(
      insertReturn(
        shop2,
        newId(now + 103),
        'refund_return',
        'refund',
        refund2.refundId,
        now + 103,
      ),
    ).rejects.toThrow(/restock exceeds/iu);
  });

  it('R01: reverse arrival order (void then refund) and same-push transactions share the cap', async () => {
    const shop = await seedShop('R01 reverse');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const voidTx = voidOps(shop, { saleId, deviceId: shop.till.id });
    await pushOk(shop.till, voidTx.ops);
    const refund = refundOps(shop, {
      saleId,
      saleLineId,
      deviceId: shop.admin.id,
      withMovement: true,
    });
    expect(
      (await pushOk(shop.admin, refund.ops)).results.map(
        (r) => r.error_code ?? null,
      ),
    ).toEqual([null, null, null, null]);
    expect(await movementSum(shop.tenantId)).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'entry_fix' AND ref_type = 'refund'",
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sync_conflicts WHERE tenant_id = ?1 AND kind = 'refund_after_void'",
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 1 });

    const shop2 = await seedShop('R01 same push');
    const sale2 = saleOps(shop2, shop2.till, 1);
    const saleId2 = String(sale2[0]?.row?.id);
    const lineId2 = String(sale2[1]?.row?.id);
    await pushOk(shop2.till, sale2);
    const now = Date.now();
    const refund2 = refundOps(shop2, {
      saleId: saleId2,
      saleLineId: lineId2,
      deviceId: shop2.till.id,
      withMovement: true,
      now,
    });
    const void2 = voidOps(shop2, {
      saleId: saleId2,
      deviceId: shop2.till.id,
      withMovement: true,
      now: now + 1,
    });
    const res = await pushOk(shop2.till, [...refund2.ops, ...void2.ops]);
    expect(res.results.every((row) => row.error_code === undefined)).toBe(true);
    expect(await movementSum(shop2.tenantId)).toBe(0);
  });

  it('R01: partial and non-restocked refunds only consume the units they returned', async () => {
    const shop = await seedShop('R01 partial');
    const sale = saleOps(shop, shop.till, 1);
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);
    const partial = refundOps(shop, {
      saleId,
      saleLineId,
      qty: 400,
      amount: 60000,
      deviceId: shop.till.id,
    });
    await pushOk(shop.till, partial.ops);
    expect(await movementSum(shop.tenantId)).toBe(-600);
    const voidTx = voidOps(shop, { saleId, deviceId: shop.admin.id });
    await pushOk(shop.admin, voidTx.ops);
    expect(await movementSum(shop.tenantId)).toBe(0);
    const voidRow = await env.DB.prepare(
      "SELECT qty_delta_milli FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'void_return'",
    )
      .bind(shop.tenantId)
      .first<{ qty_delta_milli: number }>();
    expect(voidRow?.qty_delta_milli).toBe(600);

    const shop2 = await seedShop('R01 no restock');
    const sale2 = saleOps(shop2, shop2.till, 1);
    const saleId2 = String(sale2[0]?.row?.id);
    const lineId2 = String(sale2[1]?.row?.id);
    await pushOk(shop2.till, sale2);
    const noRestock = refundOps(shop2, {
      saleId: saleId2,
      saleLineId: lineId2,
      restock: false,
      deviceId: shop2.till.id,
    });
    await pushOk(shop2.till, noRestock.ops);
    expect(await movementSum(shop2.tenantId)).toBe(-1000);
    await pushOk(
      shop2.admin,
      voidOps(shop2, { saleId: saleId2, deviceId: shop2.admin.id }).ops,
    );
    expect(await movementSum(shop2.tenantId)).toBe(0);
  });

  it('R17: operator and owner export pages reject concurrent edits; owner restart gets a fresh cutoff', async () => {
    const shop = await seedShop('R17 export changed');
    const ownerSessionToken = await ownerSession(shop, shop.ownerEmail ?? '');
    const start = await json<{ exported_at: number; snapshot_seq: number }>(
      await api(`/admin/tenants/${shop.tenantId}/export`),
    );
    const beforePage = await api(
      `/admin/tenants/${shop.tenantId}/export?tbl=products&snapshot_seq=${start.snapshot_seq}&before=${start.exported_at}`,
    );
    expect(beforePage.status).toBe(200);
    const addCategory = async (name: string) => {
      const now = Date.now();
      const cat = newId(now);
      const pushed = await pushOk(shop.till, [
        op(
          'categories',
          'upsert',
          {
            id: cat,
            name_en: name,
            sort_order: 1,
            created_at: now,
            updated_at: now,
            deleted_at: null,
            updated_by: IDS.owner,
          },
          { tx_id: newId(now), base_rev: 0, changed_fields: [] },
        ),
      ]);
      expect(pushed.results[0]?.error_code ?? null).toBeNull();
    };
    await addCategory('New cat');
    const stale = await api(
      `/admin/tenants/${shop.tenantId}/export?tbl=products&snapshot_seq=${start.snapshot_seq}&before=${start.exported_at}`,
    );
    expect(stale.status).toBe(409);
    expect((await json<{ error?: { code?: string } }>(stale)).error?.code).toBe(
      'EXPORT_CHANGED',
    );

    // Owner restart: no-change is refused, a changed export gets a fresh cutoff,
    // and a repeated restart of the same old token is idempotent.
    const ownerStart = await json<{
      export_id: string;
      snapshot_seq: number;
      exported_at: number;
    }>(
      await shopApi(shop, ownerSessionToken, '/shop/export', {
        method: 'POST',
      }),
    );
    const unchanged = await shopApi(
      shop,
      ownerSessionToken,
      '/shop/export/restart',
      { method: 'POST', json: { export_id: ownerStart.export_id } },
    );
    expect(unchanged.status).toBe(400);
    await addCategory('New cat 2');
    const oldPage = await shopApi(
      shop,
      ownerSessionToken,
      `/shop/export?export_id=${encodeURIComponent(ownerStart.export_id)}&tbl=products`,
    );
    expect(oldPage.status).toBe(409);
    const restarted = await json<{
      export_id: string;
      snapshot_seq: number;
      exported_at: number;
    }>(
      await shopApi(shop, ownerSessionToken, '/shop/export/restart', {
        method: 'POST',
        json: { export_id: ownerStart.export_id },
      }),
    );
    expect(restarted.snapshot_seq).toBeGreaterThan(ownerStart.snapshot_seq);
    expect(restarted.exported_at).toBeGreaterThanOrEqual(
      ownerStart.exported_at,
    );
    const repeated = await json<{ export_id: string }>(
      await shopApi(shop, ownerSessionToken, '/shop/export/restart', {
        method: 'POST',
        json: { export_id: ownerStart.export_id },
      }),
    );
    expect(repeated.export_id).toBe(restarted.export_id);
    expect(
      (
        await shopApi(
          shop,
          ownerSessionToken,
          `/shop/export?export_id=${encodeURIComponent(restarted.export_id)}&tbl=products`,
        )
      ).status,
    ).toBe(200);
  });

  it('R17/S2: D1 restore imports planner order across chunks, reversed ULIDs, corrections, self refs and legacy row shapes', async () => {
    const shop = await seedShop('Restore D1 order');
    const now = Date.now();
    const lexId = (band: string, n: number) =>
      `01J${band}${String(n).padStart(22, '0')}`;
    // Reversed ULIDs: child rows sort before the parents they reference.
    const parentSaleId = lexId('Z', 1);
    const childSaleId = lexId('A', 1);
    const parentExpenseId = lexId('Z', 2);
    const reversalExpenseId = lexId('A', 2);
    const saleMoveId = lexId('Z', 3);
    const returnMoveId = lexId('A', 3);
    const correctionId = lexId('A', 4);
    const refundId = lexId('A', 5);
    const day = businessDate(now);
    const baseSale = saleOps(shop, shop.till, 901, {
      saleId: parentSaleId,
      now,
    }).find((entry) => entry.tbl === 'sales')?.row;
    expect(baseSale).toBeDefined();
    const parentSale = { ...(baseSale as Record<string, unknown>) };
    const childSale = {
      ...parentSale,
      id: childSaleId,
      invoice_no: 'INV-B-902',
      invoice_seq: 902,
      replaces_sale_id: parentSaleId,
    };
    await insertD1Rows(shop.tenantId, 'sales', [parentSale, childSale]);
    await insertD1Rows(shop.tenantId, 'expenses', [
      {
        id: parentExpenseId,
        category_id: 'tea_snacks',
        amount: 1000,
        method: 'cash',
        payee: '',
        note: '',
        reverses_id: null,
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.owner,
        business_date: day,
        created_at: now,
      },
      {
        id: reversalExpenseId,
        category_id: 'tea_snacks',
        amount: 1000,
        method: 'cash',
        payee: '',
        note: '',
        reverses_id: parentExpenseId,
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.owner,
        business_date: day,
        created_at: now,
      },
    ]);
    await insertD1Rows(shop.tenantId, 'refunds', [
      {
        id: refundId,
        sale_id: parentSaleId,
        kind: 'whole',
        reason: 'Faulty',
        method: 'cash',
        exact_amount: 1000,
        udhaar_part: 0,
        rounding: 0,
        amount: 1000,
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.owner,
        business_date: day,
        created_at: now,
      },
    ]);
    const movementBase = {
      product_id: IDS.product,
      unit_cost: null,
      note: '',
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: day,
      created_at: now,
    };
    const openings = Array.from({ length: 252 }, (_, index) => ({
      ...movementBase,
      id: lexId('M', index + 1),
      qty_delta_milli: 1000,
      reason_code: 'opening',
      ref_type: 'opening',
      ref_id: null,
      unit_cost: 0,
    }));
    await insertD1Rows(shop.tenantId, 'stock_movements', [
      ...openings,
      {
        ...movementBase,
        id: saleMoveId,
        qty_delta_milli: -1000,
        reason_code: 'sale',
        ref_type: 'sale',
        ref_id: parentSaleId,
      },
      {
        ...movementBase,
        id: correctionId,
        qty_delta_milli: -1000,
        reason_code: 'entry_fix',
        ref_type: 'refund',
        ref_id: refundId,
        corrects_id: returnMoveId,
      },
      {
        ...movementBase,
        id: returnMoveId,
        qty_delta_milli: 2000,
        reason_code: 'refund_return',
        ref_type: 'refund',
        ref_id: refundId,
      },
    ]);
    const snapshot = await snapshotTenantRows(shop);
    expect(snapshot.rows.sales?.map((row) => row.id)).toContain(childSaleId);
    expect(snapshot.rows.sales?.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.rows.stock_movements?.length).toBe(255);
    // Raw export pages arrive in id order; the planner moves each parent first.
    expect(
      snapshot.rows.sales?.findIndex((row) => row.id === childSaleId),
    ).toBeLessThan(
      snapshot.rows.sales?.findIndex((row) => row.id === parentSaleId) ?? 0,
    );
    await restoreTenantRows(shop, snapshot);
    const count = async (tbl: string) =>
      Number(
        (
          await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM ${tbl} WHERE tenant_id = ?1`,
          )
            .bind(shop.tenantId)
            .first<{ n: number }>()
        )?.n ?? 0,
      );
    expect(await count('stock_movements')).toBe(255);
    expect(
      await env.DB.prepare(
        'SELECT replaces_sale_id FROM sales WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, childSaleId)
        .first<{ replaces_sale_id: string }>(),
    ).toEqual({ replaces_sale_id: parentSaleId });
    expect(
      await env.DB.prepare(
        'SELECT reverses_id FROM expenses WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, reversalExpenseId)
        .first<{ reverses_id: string }>(),
    ).toEqual({ reverses_id: parentExpenseId });
    const net = await env.DB.prepare(
      'SELECT COALESCE(SUM(qty_delta_milli), 0) AS n FROM stock_movements WHERE tenant_id = ?1 AND reason_code <> ?2',
    )
      .bind(shop.tenantId, 'opening')
      .first<{ n: number }>();
    expect(net).toEqual({ n: 0 });
  });
});
