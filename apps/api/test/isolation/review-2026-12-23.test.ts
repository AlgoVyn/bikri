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
});
