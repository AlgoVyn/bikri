import { env } from 'cloudflare:workers';
import { addDays, businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import { READ_ONLY_DRAIN_MS } from '../src/routes/sync.ts';
import { CallBudget } from '../src/sync/applyOpsShared.ts';
import { IDS, json, seedShop, setStatus } from './helpers/fixtures.ts';
import { op, productRow, push, pushOk, saleOps } from './helpers/ops.ts';

describe('API-L2: the D1 call budget counts real calls', () => {
  it('counts an over-budget call instead of hiding it', () => {
    const budget = new CallBudget(2);
    expect(budget.take()).toBe(true);
    expect(budget.take(2)).toBe(false);
    expect(budget.used).toBe(3);
  });

  it('keeps counting after the soft cap', () => {
    const budget = new CallBudget(1);
    budget.take();
    budget.take();
    budget.take();
    expect(budget.used).toBe(3);
  });
});

describe('2026-12-27 review API fixes', () => {
  it('API-M1: a cashier can create a supplier with a shop customer credit default', async () => {
    const shop = await seedShop('M1 supplier default');
    await env.DB.prepare(
      'UPDATE shop SET default_credit_limit = 500000 WHERE tenant_id = ?1',
    )
      .bind(shop.tenantId)
      .run();
    const now = Date.now();
    const res = await pushOk(shop.till, [
      op(
        'suppliers',
        'upsert',
        {
          id: newId(now),
          name: 'New Supplier',
          phone: '',
          address: '',
          note: '',
          created_at: now,
          updated_at: now,
          deleted_at: null,
          updated_by: IDS.cashier,
        },
        { base_rev: 0, changed_fields: [] },
      ),
    ]);
    expect(res.results[0]?.result).toBe('applied');
    expect(res.results[0]?.error_code ?? null).toBeNull();
  });

  it('API-L2: rejects future-dated ledger inserts, shop deletes and last active branch deletes', async () => {
    const shop = await seedShop('L2 guards');
    const now = Date.now();
    const tomorrow = businessDate(now + 2 * 86_400_000, 'Asia/Karachi');
    const future = await pushOk(shop.admin, [
      op('stock_movements', 'insert', {
        id: newId(now),
        product_id: IDS.product,
        qty_delta_milli: 1000,
        reason_code: 'count',
        ref_type: 'adjustment',
        ref_id: null,
        unit_cost: null,
        note: '',
        branch_id: shop.branchId,
        device_id: shop.admin.id,
        staff_id: IDS.owner,
        business_date: tomorrow,
        created_at: now,
      }),
    ]);
    expect(future.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    const shopDelete = await pushOk(shop.admin, [
      op('shop', 'delete', { id: 'shop' }, { updated_by: IDS.owner }),
    ]);
    expect(shopDelete.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    const branchDelete = await pushOk(shop.admin, [
      op(
        'branches',
        'delete',
        { id: shop.branchId },
        { updated_by: IDS.owner },
      ),
    ]);
    expect(branchDelete.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    const branchRow = await env.DB.prepare(
      'SELECT * FROM branches WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, shop.branchId)
      .first<Record<string, unknown>>();
    const branchSoftDelete = await pushOk(shop.admin, [
      op(
        'branches',
        'upsert',
        {
          ...(branchRow ?? {}),
          id: shop.branchId,
          deleted_at: now,
          updated_at: now,
          updated_by: IDS.owner,
        },
        {
          base_rev: Number(branchRow?.rev ?? 0),
          changed_fields: ['deleted_at'],
        },
      ),
    ]);
    expect(branchSoftDelete.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    // D-115: cashiers cannot backdate customer_payment; owners may (up to 7 days).
    const today = businessDate(now, 'Asia/Karachi');
    const yesterday = addDays(today, -1);
    const makeCustomerPayment = (
      staffId: string,
      paymentDate: string,
      createdAt: number,
    ) => {
      const tx = newId(createdAt);
      const paymentId = newId(createdAt);
      return [
        op(
          'payments',
          'insert',
          {
            id: paymentId,
            direction: 'in',
            method: 'cash',
            purpose: 'customer_payment',
            amount: 1000,
            cash_tendered: 1000,
            change_given: 0,
            reference: '',
            sale_id: null,
            refund_id: null,
            purchase_id: null,
            supplier_return_id: null,
            party_type: 'customer',
            party_id: IDS.customer,
            note: '',
            branch_id: shop.branchId,
            device_id: shop.till.id,
            staff_id: staffId,
            business_date: paymentDate,
            created_at: createdAt,
          },
          { tx_id: tx },
        ),
        op(
          'ledger_entries',
          'insert',
          {
            id: newId(createdAt),
            party_type: 'customer',
            party_id: IDS.customer,
            amount: -1000,
            source_type: 'payment',
            source_id: paymentId,
            note: '',
            branch_id: shop.branchId,
            device_id: shop.till.id,
            staff_id: staffId,
            business_date: paymentDate,
            created_at: createdAt,
          },
          { tx_id: tx },
        ),
      ];
    };
    const cashierBackdate = await pushOk(
      shop.till,
      makeCustomerPayment(IDS.cashier, yesterday, now),
    );
    expect(cashierBackdate.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'FORBIDDEN',
    });
    const ownerBackdate = await pushOk(
      shop.till,
      makeCustomerPayment(IDS.owner, yesterday, now + 1),
    );
    expect(ownerBackdate.results.map((r) => r.result)).toEqual([
      'applied',
      'applied',
    ]);
  });

  it('CORE-H2: client-supplied corrects_id on stock_movements is stripped on push', async () => {
    const shop = await seedShop('CORE-H2 strip');
    const now = Date.now();
    const moveId = newId(now);
    const res = await pushOk(shop.admin, [
      op('stock_movements', 'insert', {
        id: moveId,
        product_id: IDS.product,
        qty_delta_milli: -1000,
        reason_code: 'entry_fix',
        ref_type: 'refund',
        ref_id: null,
        unit_cost: null,
        corrects_id: 'forged-id',
        note: 'Manual fix',
        branch_id: shop.branchId,
        device_id: shop.admin.id,
        staff_id: IDS.owner,
        business_date: businessDate(now),
        created_at: now,
      }),
    ]);
    expect(res.results[0]?.result).toBe('applied');
    expect(
      await env.DB.prepare(
        'SELECT corrects_id FROM stock_movements WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, moveId)
        .first<{ corrects_id: string | null }>(),
    ).toEqual({ corrects_id: null });
  });

  it('API-H1: clears stale restockExcessByRow when a retry round re-plans a valid refund', async () => {
    const shop = await seedShop('API-H1 retry');
    const now = Date.now();
    const sale = saleOps(shop, shop.till, 1, { now });
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);

    const makeRefund = (at: number) => {
      const tx = newId(at);
      const refundId = newId(at);
      return {
        tx,
        ops: [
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
              device_id: shop.admin.id,
              staff_id: IDS.owner,
              business_date: businessDate(at),
              created_at: at,
            },
            { tx_id: tx },
          ),
          op(
            'refund_lines',
            'insert',
            {
              id: newId(at),
              refund_id: refundId,
              sale_line_id: saleLineId,
              qty_milli: 1000,
              amount: 150000,
              restock: 1,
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
              device_id: shop.admin.id,
              staff_id: IDS.owner,
              business_date: businessDate(at),
              created_at: at,
            },
            { tx_id: tx },
          ),
          op(
            'stock_movements',
            'insert',
            {
              id: newId(at),
              product_id: IDS.product,
              qty_delta_milli: 1000,
              reason_code: 'refund_return',
              ref_type: 'refund',
              ref_id: refundId,
              unit_cost: null,
              note: '',
              branch_id: shop.branchId,
              device_id: shop.admin.id,
              staff_id: IDS.owner,
              business_date: businessDate(at),
              created_at: at,
            },
            { tx_id: tx },
          ),
        ],
      };
    };

    const tx1 = makeRefund(now + 10);
    // Force tx1 to pass JS planning (setting restockUsed = 1000) and fail in D1
    // with a duplicate SKU so round 2 re-plans tx2 with the same row object.
    tx1.ops.push(
      op(
        'products',
        'upsert',
        productRow(newId(now + 11), { sku: 'PHN-0001' }, now + 11),
        { tx_id: tx1.tx, base_rev: 0, changed_fields: [] },
      ),
    );
    const tx2 = makeRefund(now + 20);
    const res = await pushOk(shop.admin, [...tx1.ops, ...tx2.ops]);
    const tx1Results = res.results.filter((r) =>
      tx1.ops.some((entry) => entry.op_id === r.op_id),
    );
    const tx2Results = res.results.filter((r) =>
      tx2.ops.some((entry) => entry.op_id === r.op_id),
    );
    expect(tx1Results.every((r) => r.result === 'rejected')).toBe(true);
    expect(tx2Results.every((r) => r.result === 'applied')).toBe(true);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'entry_fix'",
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
    expect(
      await env.DB.prepare(
        'SELECT COALESCE(SUM(qty_delta_milli), 0) AS net FROM stock_movements WHERE tenant_id = ?1 AND product_id = ?2',
      )
        .bind(shop.tenantId, IDS.product)
        .first<{ net: number }>(),
    ).toEqual({ net: 0 });
  });

  it('API-H2: rejects fabricated rounding on over-refunds while accepting honest ones', async () => {
    const shop = await seedShop('API-H2 refund rounding');
    const now = Date.now();
    const sale = saleOps(shop, shop.till, 1, {
      now,
      total: 10000,
      staffId: IDS.owner,
    });
    const saleId = String(sale[0]?.row?.id);
    const saleLineId = String(sale[1]?.row?.id);
    await pushOk(shop.till, sale);

    const makeRefund = (
      at: number,
      exact: number,
      amount: number,
      rounding: number,
      qty: number,
    ) => {
      const tx = newId(at);
      const refundId = newId(at);
      return [
        op(
          'refunds',
          'insert',
          {
            id: refundId,
            sale_id: saleId,
            kind: qty >= 1000 ? 'whole' : 'partial',
            reason: 'Faulty',
            method: 'cash',
            exact_amount: exact,
            udhaar_part: 0,
            rounding,
            amount,
            branch_id: shop.branchId,
            device_id: shop.admin.id,
            staff_id: IDS.owner,
            business_date: businessDate(at),
            created_at: at,
          },
          { tx_id: tx },
        ),
        op(
          'refund_lines',
          'insert',
          {
            id: newId(at),
            refund_id: refundId,
            sale_line_id: saleLineId,
            qty_milli: qty,
            amount: exact,
            restock: 0,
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
            purpose: 'refund',
            amount,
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
            device_id: shop.admin.id,
            staff_id: IDS.owner,
            business_date: businessDate(at),
            created_at: at,
          },
          { tx_id: tx },
        ),
      ];
    };

    const first = await pushOk(
      shop.admin,
      makeRefund(now + 10, 10000, 10000, 0, 1000),
    );
    expect(first.results.every((r) => r.result === 'applied')).toBe(true);

    const bogus = await pushOk(
      shop.admin,
      makeRefund(now + 20, 100, 10_000_000, 9_999_900, 10),
    );
    expect(bogus.results[0]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });

    const honest = await pushOk(
      shop.admin,
      makeRefund(now + 30, 10000, 10000, 0, 1000),
    );
    expect(honest.results.every((r) => r.result === 'applied')).toBe(true);
    expect(
      await env.DB.prepare(
        'SELECT COUNT(*) AS n FROM refunds WHERE tenant_id = ?1',
      )
        .bind(shop.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 2 });
    const conflicts = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sync_conflicts WHERE tenant_id = ?1 AND kind = 'over_refund'",
    )
      .bind(shop.tenantId)
      .first<{ n: number }>();
    expect(Number(conflicts?.n ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it('API-M2: refuses read-only drains after the 24-hour server-clock window', async () => {
    const shop = await seedShop('M2 drain');
    const now = Date.now();
    await setStatus(shop.tenantId, 'read_only', now - 1000);
    await env.DB.prepare(
      'UPDATE devices SET read_only_seen_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, shop.till.id, now - READ_ONLY_DRAIN_MS - 1)
      .run();
    const res = await push(shop.till, saleOps(shop, shop.till, 1, { now }));
    expect(res.status).toBe(403);
    expect(await json<{ error: { code: string } }>(res)).toMatchObject({
      error: { code: 'TENANT_READ_ONLY' },
    });
  });

  it('keeps the last active branch when two transactions delete branches in one push', async () => {
    const shop = await seedShop('branch guard multi-tx');
    const now = Date.now();
    const branchA = newId(now);
    const branchB = newId(now + 1);
    for (const [id, code] of [
      [branchA, 'BA'],
      [branchB, 'BB'],
    ] as const)
      await env.DB.prepare(
        `INSERT INTO branches
         (tenant_id, id, name, bill_prefix, address, phone, is_default, created_at, updated_at, rev)
         VALUES (?1, ?2, ?4, ?5, '', '', 0, ?3, ?3, 1)`,
      )
        .bind(shop.tenantId, id, now, `Branch ${code}`, code)
        .run();
    // Keep the seeded default branch out of the active set; its devices stay
    // attached but do not guard delete for branchA/branchB.
    await env.DB.prepare(
      'UPDATE branches SET deleted_at = ?2, rev = rev + 1 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(shop.tenantId, now, shop.branchId)
      .run();
    const rowA = await env.DB.prepare(
      'SELECT * FROM branches WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, branchA)
      .first<Record<string, unknown>>();
    const rowB = await env.DB.prepare(
      'SELECT * FROM branches WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, branchB)
      .first<Record<string, unknown>>();
    const txA = newId(now);
    const txB = newId(now + 1);
    const pushed = await pushOk(shop.admin, [
      op(
        'branches',
        'upsert',
        {
          ...(rowA ?? {}),
          id: branchA,
          deleted_at: now + 2,
          updated_at: now + 2,
          updated_by: IDS.owner,
        },
        {
          tx_id: txA,
          base_rev: Number(rowA?.rev ?? 0),
          changed_fields: ['deleted_at'],
        },
      ),
      op(
        'branches',
        'delete',
        { id: branchB },
        {
          tx_id: txB,
          base_rev: Number(rowB?.rev ?? 0),
          updated_by: IDS.owner,
        },
      ),
    ]);
    expect(pushed.results[0]).toMatchObject({ result: 'applied' });
    expect(pushed.results[1]).toMatchObject({
      result: 'rejected',
      error_code: 'CONSTRAINT_FAILED',
    });
    const active = await env.DB.prepare(
      'SELECT id FROM branches WHERE tenant_id = ?1 AND deleted_at IS NULL',
    )
      .bind(shop.tenantId)
      .all<{ id: string }>();
    expect(active.results.map((row) => row.id)).toEqual([branchB]);
  });

  it('does not reorder a purchase repair ahead of a costed adjustment', async () => {
    const shop = await seedShop('purchase repair order');
    const now = Date.now();
    const product = await env.DB.prepare(
      'SELECT rev FROM products WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .first<{ rev: number }>();
    const txAdjust = newId(now);
    const txPurchase = newId(now + 1);
    const purchaseId = newId(now + 1);
    const pushed = await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(IDS.product, {
          last_cost: 100000,
          updated_at: now,
          updated_by: IDS.owner,
        }),
        {
          tx_id: txAdjust,
          base_rev: Number(product?.rev ?? 0),
          changed_fields: ['last_cost'],
        },
      ),
      op(
        'stock_movements',
        'insert',
        {
          id: newId(now),
          product_id: IDS.product,
          qty_delta_milli: 1000,
          reason_code: 'received_godown',
          ref_type: 'adjustment',
          ref_id: null,
          unit_cost: 100000,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: IDS.owner,
          business_date: businessDate(now),
          created_at: now,
        },
        { tx_id: txAdjust },
      ),
      // This delivery omits both the stock movement and the product upsert;
      // the Worker must synthesize the costed purchase movement.
      op(
        'purchases',
        'insert',
        {
          id: purchaseId,
          supplier_id: IDS.supplier,
          supplier_invoice_no: '',
          other_charges: 0,
          total: 200000,
          paid_now: 0,
          paid_method: null,
          line_count: 1,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: IDS.owner,
          business_date: businessDate(now),
          created_at: now + 1,
        },
        { tx_id: txPurchase },
      ),
      op(
        'purchase_lines',
        'insert',
        {
          id: newId(now + 1),
          purchase_id: purchaseId,
          line_no: 1,
          product_id: IDS.product,
          qty_milli: 1000,
          unit_cost: 200000,
          line_total: 200000,
          charges_alloc: 0,
          landed_unit_cost: 200000,
          created_at: now + 1,
        },
        { tx_id: txPurchase },
      ),
      op(
        'ledger_entries',
        'insert',
        {
          id: newId(now + 1),
          party_type: 'supplier',
          party_id: IDS.supplier,
          amount: 200000,
          source_type: 'purchase',
          source_id: purchaseId,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: IDS.owner,
          business_date: businessDate(now),
          created_at: now + 1,
        },
        { tx_id: txPurchase },
      ),
    ]);
    expect(pushed.results.every((r) => r.result === 'applied')).toBe(true);
    const stored = await env.DB.prepare(
      'SELECT avg_cost, last_cost, on_hand_milli, rev FROM products WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .first<{
        avg_cost: number;
        last_cost: number;
        on_hand_milli: number;
        rev: number;
      }>();
    expect(stored).toMatchObject({
      avg_cost: 150000,
      last_cost: 200000,
      on_hand_milli: 2000,
    });
  });

  it('accepts a retained replacement sale with owner backdate approval after a later pull', async () => {
    const shop = await seedShop('replacement retry backdate');
    const now = Date.now();
    const saleAt = now - 86_400_000;
    const saleDate = businessDate(saleAt);
    const ops = saleOps(shop, shop.till, 1, { now: saleAt });
    const sale = ops[0];
    if (!sale?.row || typeof sale.row.id !== 'string')
      throw new Error('missing sale row');
    const auditAt = now;
    ops.push(
      op(
        'audit_log',
        'insert',
        {
          id: newId(auditAt),
          action: 'sale_backdated',
          entity: 'sales',
          entity_id: sale.row.id,
          before_json: null,
          after_json: JSON.stringify({
            attributed_staff_id: IDS.cashier,
            business_date: saleDate,
            reason: 'Replacement sale confirmed after void conflict',
            recorded_at: auditAt,
          }),
          device_id: shop.till.id,
          staff_id: IDS.owner,
          created_at: auditAt,
        },
        { tx_id: sale.tx_id, created_at: auditAt },
      ),
    );
    await env.DB.prepare(
      'UPDATE devices SET last_seen_at = ?2 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(shop.tenantId, now, shop.till.id)
      .run();
    const pushed = await pushOk(shop.till, ops);
    expect(pushed.results.every((r) => r.result === 'applied')).toBe(true);
  });
});
