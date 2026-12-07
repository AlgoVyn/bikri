import { env } from 'cloudflare:workers';
import { businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import { IDS, seedShop } from './helpers/fixtures.ts';
import {
  op,
  type PushResponse,
  productRow,
  pushOk,
  saleOps,
} from './helpers/ops.ts';

const now = Date.now();
const codes = (res: PushResponse) =>
  res.results.map((row) => row.error_code ?? null);

async function product(shop: Awaited<ReturnType<typeof seedShop>>, id: string) {
  return env.DB.prepare(
    'SELECT avg_cost, last_cost FROM products WHERE tenant_id = ?1 AND id = ?2',
  )
    .bind(shop.tenantId, id)
    .first<{ avg_cost: number; last_cost: number }>();
}

async function stockCache(
  shop: Awaited<ReturnType<typeof seedShop>>,
  id: string,
) {
  return env.DB.prepare(
    'SELECT on_hand_milli, cost_changed_at FROM products WHERE tenant_id = ?1 AND id = ?2',
  )
    .bind(shop.tenantId, id)
    .first<{ on_hand_milli: number; cost_changed_at: number }>();
}

function movement(
  shop: Awaited<ReturnType<typeof seedShop>>,
  productId: string,
  reason: 'opening' | 'purchase',
  qty: number,
  unitCost: number,
  refId: string | null = null,
) {
  return {
    id: newId(now),
    product_id: productId,
    qty_delta_milli: qty,
    reason_code: reason,
    ref_type: reason === 'opening' ? 'opening' : 'purchase',
    ref_id: refId,
    unit_cost: unitCost,
    note: '',
    branch_id: shop.branchId,
    device_id: shop.till.id,
    staff_id: IDS.owner,
    business_date: '2026-10-27',
    created_at: now,
  };
}

function purchase(
  shop: Awaited<ReturnType<typeof seedShop>>,
  productId: string,
  qty: number,
  unitCost: number,
  staffId: string = IDS.owner,
) {
  const purchaseId = newId(now);
  const lineId = newId(now);
  const lineTotal = Math.round((qty * unitCost) / 1000);
  return {
    id: purchaseId,
    rows: [
      {
        id: purchaseId,
        supplier_id: IDS.supplier,
        supplier_invoice_no: 'SUP-1',
        other_charges: 0,
        total: lineTotal,
        paid_now: 0,
        paid_method: null,
        line_count: 1,
        note: '',
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: staffId,
        business_date: '2026-10-27',
        created_at: now,
      },
    ],
    line: {
      id: lineId,
      purchase_id: purchaseId,
      line_no: 1,
      product_id: productId,
      qty_milli: qty,
      unit_cost: unitCost,
      line_total: lineTotal,
      charges_alloc: 0,
      landed_unit_cost: unitCost,
      created_at: now,
    },
    ledger: {
      id: newId(now),
      party_type: 'supplier',
      party_id: IDS.supplier,
      amount: lineTotal,
      source_type: 'purchase',
      source_id: purchaseId,
      note: '',
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: staffId,
      business_date: '2026-10-27',
      created_at: now,
    },
  };
}

function refund(
  shop: Awaited<ReturnType<typeof seedShop>>,
  saleId: string,
  udhaar: number,
  saleLineId: string,
  reason = 'Faulty',
) {
  const id = newId(now);
  return {
    row: {
      id,
      sale_id: saleId,
      kind: 'partial',
      reason,
      method: null,
      exact_amount: udhaar,
      udhaar_part: udhaar,
      rounding: 0,
      amount: 0,
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: '2026-10-27',
      created_at: now,
    },
    line: {
      id: newId(now),
      refund_id: id,
      sale_line_id: saleLineId,
      qty_milli: 1000,
      amount: udhaar,
      restock: 1,
      created_at: now,
    },
    ledger: {
      id: newId(now),
      party_type: 'customer',
      party_id: IDS.customer,
      amount: -udhaar,
      source_type: 'refund',
      source_id: id,
      note: '',
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: '2026-10-27',
      created_at: now,
    },
  };
}

describe('M3 server rules', () => {
  it('computes avg_cost for a product and opening stock in one push (07 §7)', async () => {
    const shop = await seedShop('Avg');
    const id = newId(now);
    const opening = await pushOk(shop.till, [
      op('products', 'upsert', productRow(id, { sku: 'AVG-1' })),
      op(
        'stock_movements',
        'insert',
        movement(shop, id, 'opening', 2000, 10000),
      ),
    ]);
    expect(codes(opening)).toEqual([null, null]);
    expect(await product(shop, id)).toEqual({
      avg_cost: 10000,
      last_cost: 10000,
    });

    const buy = purchase(shop, id, 1000, 20000);
    const buyTx = newId(now);
    const received = await pushOk(shop.till, [
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: buyTx,
      }),
      op('purchase_lines', 'insert', buy.line, { tx_id: buyTx }),
      op('ledger_entries', 'insert', buy.ledger, { tx_id: buyTx }),
      op(
        'stock_movements',
        'insert',
        movement(shop, id, 'purchase', 1000, 20000, buy.id),
        { tx_id: buyTx },
      ),
    ]);
    expect(codes(received)).toEqual([null, null, null, null]);
    expect(await product(shop, id)).toEqual({
      avg_cost: 13333,
      last_cost: 20000,
    });
    expect(await stockCache(shop, id)).toMatchObject({
      on_hand_milli: 3000,
      cost_changed_at: now,
    });
  });

  it('advances cost_changed_at on a same-millisecond last_cost edit', async () => {
    const shop = await seedShop('Same-ms cost');
    const id = newId(now);
    const created = await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(id, {
          sku: 'SAME-MS-1',
          price: 5000,
          track_stock: 0,
          last_cost: 1000,
          created_at: now,
          updated_at: now,
        }),
      ),
    ]);
    expect(codes(created)).toEqual([null]);
    const edit = await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(id, {
          sku: 'SAME-MS-1',
          price: 5000,
          track_stock: 0,
          last_cost: 1500,
          created_at: now,
          updated_at: now,
        }),
        { base_rev: 1, changed_fields: ['last_cost'] },
      ),
    ]);
    expect(codes(edit)).toEqual([null]);
    expect(
      await env.DB.prepare(
        'SELECT last_cost, cost_changed_at FROM products WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, id)
        .first(),
    ).toEqual({ last_cost: 1500, cost_changed_at: now });
  });

  it('keeps the server stock cache in step with movements, including direct inserts', async () => {
    const shop = await seedShop('Stock cache');
    const id = newId(now);
    const opening = movement(shop, id, 'opening', 2000, 10000);
    await pushOk(shop.till, [
      op('products', 'upsert', productRow(id, { sku: 'CACHE-1' })),
      op('stock_movements', 'insert', opening),
    ]);
    expect(await stockCache(shop, id)).toMatchObject({
      on_hand_milli: 2000,
      cost_changed_at: opening.created_at,
    });

    // A direct SQL insert (operator import, test fixture) must move the same cache via
    // the trigger; no application-side bookkeeping is required.
    const direct = movement(shop, id, 'purchase', 500, 12000);
    await env.DB.prepare(
      `INSERT INTO stock_movements
       (tenant_id, id, product_id, qty_delta_milli, reason_code, ref_type, ref_id, unit_cost, note, branch_id, device_id, staff_id, business_date, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
    )
      .bind(
        shop.tenantId,
        direct.id,
        id,
        direct.qty_delta_milli,
        direct.reason_code,
        direct.ref_type,
        direct.ref_id,
        direct.unit_cost,
        direct.note,
        direct.branch_id,
        direct.device_id,
        direct.staff_id,
        direct.business_date,
        direct.created_at,
      )
      .run();
    expect(await stockCache(shop, id)).toMatchObject({
      on_hand_milli: 2500,
      cost_changed_at: direct.created_at,
    });
  });

  it('validates a sale after a delivery in the same push at the new cost', async () => {
    const shop = await seedShop('Same-push cost');
    const buy = purchase(shop, IDS.product, 1000, 100000);
    const buyTx = newId(now);
    const saleTx = newId(now);
    const sale = saleOps(shop, shop.till, 1).map((entry) => {
      if (entry.tbl === 'sale_lines' && entry.row)
        entry.row.unit_cost_snapshot = 100000;
      entry.tx_id = saleTx;
      return entry;
    });
    const res = await pushOk(shop.till, [
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: buyTx,
      }),
      op('purchase_lines', 'insert', buy.line, { tx_id: buyTx }),
      op('ledger_entries', 'insert', buy.ledger, { tx_id: buyTx }),
      op(
        'stock_movements',
        'insert',
        movement(shop, IDS.product, 'purchase', 1000, 100000, buy.id),
        { tx_id: buyTx },
      ),
      ...sale,
    ]);
    expect(codes(res)).toEqual([null, null, null, null, null, null, null]);
  });

  // A delivery recorded before a sale is a later `tx_id` but ranks before `sales` when the
  // transactions are ordered by table. Reordering them made the Worker check the sale
  // against the pre-delivery average cost and reject it (review P1-1).
  it('keeps a sale that follows a delivery in the same push', async () => {
    const shop = await seedShop('Delivery then sale');
    const saleAt = Date.now();
    // A live till has talked to the server recently; the Worker uses this to decide whether
    // the sale could have pulled the delivery's cost change.
    await env.DB.prepare(
      'UPDATE devices SET last_seen_at = ?1 WHERE tenant_id = ?2 AND id = ?3',
    )
      .bind(saleAt, shop.tenantId, shop.till.id)
      .run();
    const buy = purchase(shop, IDS.product, 1000, 100000);
    const buyTx = newId(now);
    const sale = saleOps(shop, shop.till, 2, { now: saleAt }).map((entry) => {
      if (entry.tbl === 'sale_lines' && entry.row)
        entry.row.unit_cost_snapshot = 100000;
      return entry;
    });
    const res = await pushOk(shop.till, [
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: buyTx,
      }),
      op('purchase_lines', 'insert', buy.line, { tx_id: buyTx }),
      op('ledger_entries', 'insert', buy.ledger, { tx_id: buyTx }),
      op(
        'stock_movements',
        'insert',
        movement(shop, IDS.product, 'purchase', 1000, 100000, buy.id),
        { tx_id: buyTx },
      ),
      ...sale,
    ]);
    expect(codes(res)).toEqual([null, null, null, null, null, null, null]);
  });

  it('keeps a sale rung before a later delivery at the old cost', async () => {
    const shop = await seedShop('Sale then delivery');
    const saleAt = Date.now();
    await env.DB.prepare(
      'UPDATE devices SET last_seen_at = ?1 WHERE tenant_id = ?2 AND id = ?3',
    )
      .bind(saleAt, shop.tenantId, shop.till.id)
      .run();
    const sale = saleOps(shop, shop.till, 1, { now: saleAt });
    const buy = purchase(shop, IDS.product, 1000, 100000);
    const buyTx = newId(now);
    const res = await pushOk(shop.till, [
      ...sale,
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: buyTx,
      }),
      op('purchase_lines', 'insert', buy.line, { tx_id: buyTx }),
      op('ledger_entries', 'insert', buy.ledger, { tx_id: buyTx }),
      op(
        'stock_movements',
        'insert',
        movement(shop, IDS.product, 'purchase', 1000, 100000, buy.id),
        { tx_id: buyTx },
      ),
    ]);
    expect(codes(res)).toEqual([null, null, null, null, null, null, null]);
  });

  it('answers a replayed master op with the current revision', async () => {
    const shop = await seedShop('Replay rev');
    const id = newId(now);
    const create = op(
      'products',
      'upsert',
      productRow(id, { sku: 'REPLAY-1' }),
    );
    const first = await pushOk(shop.till, [create]);
    expect(first.results[0]).toMatchObject({ result: 'applied' });
    // The response was lost; the till resends the same op id.
    const replay = await pushOk(shop.till, [create]);
    expect(replay.results[0]).toMatchObject({
      result: 'applied',
      server_rev: 1,
    });
    const edit = op(
      'products',
      'upsert',
      productRow(id, { sku: 'REPLAY-1', price: 60_000 }),
      { base_rev: 1, changed_fields: ['price'] },
    );
    const second = await pushOk(shop.till, [edit]);
    expect(second.results[0]).toMatchObject({
      result: 'applied',
      server_rev: 2,
    });
    // The old op is still in applied_tx; a replay must report the *current* row revision
    // so a till that never saw the first answer can adopt it instead of keeping rev 0.
    const stale = await pushOk(shop.till, [create]);
    expect(stale.results[0]).toMatchObject({
      result: 'applied',
      server_rev: 2,
    });
  });

  it('enforces purchase, cash move and supplier payment permissions (05 §6)', async () => {
    const shop = await seedShop('Perms');
    const buy = purchase(shop, IDS.product, 1000, 5000, IDS.cashier);
    const denied = await pushOk(shop.till, [
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: newId(now),
      }),
      op(
        'cash_moves',
        'insert',
        {
          id: newId(now),
          kind: 'pay_out',
          amount: 1000,
          reason: 'Tea',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: IDS.cashier,
          business_date: '2026-10-27',
          created_at: now,
        },
        { tx_id: newId(now) },
      ),
    ]);
    expect(codes(denied)).toEqual(['FORBIDDEN', 'FORBIDDEN']);

    const payment = await pushOk(shop.till, [
      op('payments', 'insert', {
        id: newId(now),
        direction: 'out',
        method: 'cash',
        purpose: 'supplier_payment',
        amount: 1000,
        cash_tendered: null,
        change_given: null,
        reference: '',
        sale_id: null,
        refund_id: null,
        purchase_id: null,
        supplier_return_id: null,
        party_type: 'supplier',
        party_id: IDS.supplier,
        note: '',
        branch_id: shop.branchId,
        device_id: shop.till.id,
        staff_id: IDS.cashier,
        business_date: '2026-10-27',
        created_at: now,
      }),
    ]);
    expect(codes(payment)).toEqual(['FORBIDDEN']);
  });

  it('checks cumulative udhaar refunds across one push and ignores forged sale rows', async () => {
    const shop = await seedShop('Refund');
    const sale = saleOps(shop, shop.till, 1, { customerId: IDS.customer });
    sale[0]!.row = {
      ...sale[0]!.row,
      paid_total: 70000,
      udhaar_amount: 80000,
      cash_tendered: 70000,
    };
    const saleId = String(sale[0]!.row?.id);
    const tx = sale[0]!.tx_id;
    sale[2]!.row = {
      ...sale[2]!.row,
      amount: 70000,
      cash_tendered: 70000,
      change_given: 0,
    };
    sale.push(
      op(
        'ledger_entries',
        'insert',
        {
          id: newId(now),
          party_type: 'customer',
          party_id: IDS.customer,
          amount: 80000,
          source_type: 'sale',
          source_id: saleId,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: IDS.cashier,
          business_date: '2026-10-27',
          created_at: now,
        },
        { tx_id: tx },
      ),
    );
    const pushedSale = await pushOk(shop.till, sale);
    expect(codes(pushedSale)).toEqual([null, null, null, null]);
    expect(
      await env.DB.prepare(
        'SELECT paid_total, udhaar_amount FROM sales WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, saleId)
        .first(),
    ).toEqual({ paid_total: 70000, udhaar_amount: 80000 });

    const first = refund(shop, saleId, 50000, String(sale[1]?.row?.id));
    const second = refund(shop, saleId, 50000, String(sale[1]?.row?.id));
    const many = await pushOk(shop.till, [
      op('refunds', 'insert', first.row, { tx_id: first.row.id }),
      op('refund_lines', 'insert', first.line, { tx_id: first.row.id }),
      op('ledger_entries', 'insert', first.ledger, {
        tx_id: first.row.id,
      }),
      op('refunds', 'insert', second.row, { tx_id: second.row.id }),
      op('refund_lines', 'insert', second.line, { tx_id: second.row.id }),
      op('ledger_entries', 'insert', second.ledger, {
        tx_id: second.row.id,
      }),
    ]);
    expect(many.results[0]?.error_code ?? null).toBeNull();
    expect(
      many.results
        .slice(3)
        .every((row) => row.error_code === 'CONSTRAINT_FAILED'),
    ).toBe(true);

    const forged = refund(
      shop,
      saleId,
      50000,
      String(sale[1]?.row?.id),
      'Forged',
    );
    const forgedSale = {
      ...sale[0]!.row,
      id: saleId,
      paid_total: 0,
      udhaar_amount: 150000,
    };
    const forgedRefund = op('refunds', 'insert', forged.row, {
      tx_id: forged.row.id,
    });
    const rejected = await pushOk(shop.till, [
      op('sales', 'insert', forgedSale),
      forgedRefund,
      op('ledger_entries', 'insert', forged.ledger, {
        tx_id: forged.row.id,
      }),
    ]);
    expect(
      rejected.results.find((row) => row.op_id === forgedRefund.op_id)
        ?.error_code,
    ).toBe('CONSTRAINT_FAILED');
  });

  it('validates a refund against a sale created in the same push', async () => {
    const shop = await seedShop('Sale refund');
    const sale = saleOps(shop, shop.till, 1, { customerId: IDS.customer });
    sale[0]!.row = {
      ...sale[0]!.row,
      paid_total: 100000,
      udhaar_amount: 50000,
      cash_tendered: 100000,
    };
    const saleId = String(sale[0]!.row?.id);
    const tx = sale[0]!.tx_id;
    sale[2]!.row = {
      ...sale[2]!.row,
      amount: 100000,
      cash_tendered: 100000,
      change_given: 0,
    };
    sale.push(
      op(
        'ledger_entries',
        'insert',
        {
          id: newId(now),
          party_type: 'customer',
          party_id: IDS.customer,
          amount: 50000,
          source_type: 'sale',
          source_id: saleId,
          note: '',
          branch_id: shop.branchId,
          device_id: shop.till.id,
          staff_id: IDS.cashier,
          business_date: '2026-10-27',
          created_at: now,
        },
        { tx_id: tx },
      ),
    );
    const row = refund(shop, saleId, 20000, String(sale[1]?.row?.id));
    const res = await pushOk(shop.till, [
      ...sale,
      op('refunds', 'insert', row.row, { tx_id: row.row.id }),
      op('refund_lines', 'insert', row.line, { tx_id: row.row.id }),
      op('ledger_entries', 'insert', row.ledger, { tx_id: row.row.id }),
    ]);
    expect(codes(res)).toEqual([null, null, null, null, null, null, null]);
  });

  it('rejects a second void of the same sale instead of half-applying it', async () => {
    const shop = await seedShop('Void');
    const sale = saleOps(shop, shop.till, 1);
    const pushedSale = await pushOk(shop.till, sale);
    expect(codes(pushedSale)).toEqual([null, null, null]);
    const saleId = String(sale[0]!.row?.id);
    const voidOps = (id: string) => {
      const tx = newId(now);
      return [
        op(
          'sale_voids',
          'insert',
          {
            id,
            sale_id: saleId,
            reason: 'Changed mind',
            replacement_sale_id: null,
            device_id: shop.till.id,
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
            device_id: shop.till.id,
            staff_id: IDS.owner,
            business_date: businessDate(now),
            created_at: now,
          },
          { tx_id: tx },
        ),
      ];
    };
    const first = await pushOk(shop.till, voidOps(newId(now)));
    expect(codes(first)).toEqual([null, null]);
    const second = await pushOk(shop.till, voidOps(newId(now)));
    expect(codes(second)).toEqual(['CONSTRAINT_FAILED', 'CONSTRAINT_FAILED']);
    const count = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM sale_voids WHERE tenant_id = ?1 AND sale_id = ?2',
    )
      .bind(shop.tenantId, saleId)
      .first<{ n: number }>();
    expect(count).toEqual({ n: 1 });
    const voidPayments = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM payments WHERE tenant_id = ?1 AND sale_id = ?2 AND purpose = 'void'",
    )
      .bind(shop.tenantId, saleId)
      .first<{ n: number }>();
    expect(voidPayments).toEqual({ n: 1 });
  });

  it('validates expense reversals and allows a cashier to reverse a manager expense', async () => {
    const shop = await seedShop('Expense');
    const categoryId = 'electricity';
    await env.DB.prepare(
      "INSERT OR IGNORE INTO expense_categories (tenant_id, id, code, name_en, created_at, updated_at) VALUES (?1, ?2, 'electricity', 'Electricity', ?3, ?3)",
    )
      .bind(shop.tenantId, categoryId, now)
      .run();
    const expenseId = newId(now);
    const base = {
      id: expenseId,
      category_id: categoryId,
      amount: 300000,
      method: 'cash',
      payee: 'K-Electric',
      note: '',
      reverses_id: null,
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: businessDate(now),
      created_at: now,
    };
    await pushOk(shop.till, [op('expenses', 'insert', base)]);

    const reversal = {
      ...base,
      id: newId(now),
      reverses_id: expenseId,
      staff_id: IDS.cashier,
      created_at: now + 1,
    };
    const reversed = await pushOk(shop.till, [
      op('expenses', 'insert', reversal),
    ]);
    expect(codes(reversed)).toEqual([null]);

    const duplicate = await pushOk(shop.till, [
      op('expenses', 'insert', { ...reversal, id: newId(now) }),
    ]);
    expect(codes(duplicate)).toEqual(['CONSTRAINT_FAILED']);

    // A cashier cannot approve another cashier's over-limit expense.
    const overLimitId = newId(now);
    const approvedByCashier = await pushOk(shop.till, [
      op('expenses', 'insert', {
        ...base,
        id: overLimitId,
        amount: 300000,
        staff_id: IDS.cashier,
      }),
      op('audit_log', 'insert', {
        id: newId(now),
        action: 'override',
        entity: 'expenses',
        entity_id: overLimitId,
        before_json: null,
        after_json: JSON.stringify({
          permission: 'expense.create',
          approved_by: IDS.cashier,
        }),
        device_id: shop.till.id,
        staff_id: IDS.cashier,
        created_at: now,
      }),
    ]);
    expect(approvedByCashier.results[0]?.error_code).toBe('FORBIDDEN');
  });
});

describe('API-M2 and API-L1 regressions', () => {
  it('rejects a companion products.last_cost that does not match the delivery', async () => {
    const shop = await seedShop('Cost source mismatch');
    const id = newId(now);
    await env.DB.prepare(
      'UPDATE staff SET permissions_json = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.cashier, '{"purchase.create":true}')
      .run();
    await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(id, {
          sku: 'COST-MISMATCH',
          price: 1000,
          track_stock: 1,
          last_cost: 5000,
        }),
      ),
    ]);
    const buy = purchase(shop, id, 1000, 2000, IDS.cashier);
    const tx = newId(now);
    const res = await pushOk(shop.till, [
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: tx,
      }),
      op('purchase_lines', 'insert', buy.line, { tx_id: tx }),
      op('ledger_entries', 'insert', buy.ledger, { tx_id: tx }),
      op(
        'stock_movements',
        'insert',
        movement(shop, id, 'purchase', 1000, 2000, buy.id),
        { tx_id: tx },
      ),
      op(
        'products',
        'upsert',
        productRow(id, {
          sku: 'COST-MISMATCH',
          price: 1000,
          track_stock: 1,
          last_cost: 0,
          updated_by: IDS.cashier,
        }),
        { tx_id: tx, base_rev: 1, changed_fields: ['last_cost'] },
      ),
    ]);
    expect(codes(res)).toContain('FORBIDDEN');
    expect(await product(shop, id)).toEqual({
      avg_cost: 5000,
      last_cost: 5000,
    });
  });

  it('rejects an arithmetic overflow as a per-op constraint failure', async () => {
    const shop = await seedShop('Range error');
    const buy = purchase(shop, IDS.product, 1000, 1000);
    const purchaseId = newId(now);
    const lineId = newId(now);
    const tx = newId(now);
    const purchaseRow = {
      ...(buy.rows[0] as Record<string, unknown>),
      id: purchaseId,
      total: 0,
      line_count: 1,
    };
    const line = {
      id: lineId,
      purchase_id: purchaseId,
      line_no: 1,
      product_id: IDS.product,
      qty_milli: Number.MAX_SAFE_INTEGER,
      unit_cost: Number.MAX_SAFE_INTEGER,
      line_total: 0,
      charges_alloc: 0,
      landed_unit_cost: 0,
      created_at: now,
    };
    const res = await pushOk(shop.till, [
      op('purchases', 'insert', purchaseRow, { tx_id: tx }),
      op('purchase_lines', 'insert', line, { tx_id: tx }),
    ]);
    expect(codes(res)).toEqual(['CONSTRAINT_FAILED', 'CONSTRAINT_FAILED']);
  });
});

describe('cost-source authorization', () => {
  it('does not let a purchase-only user create a product', async () => {
    const shop = await seedShop('Cost source new product');
    const id = newId(now);
    await env.DB.prepare(
      'UPDATE staff SET permissions_json = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.cashier, '{"purchase.create":true}')
      .run();
    const buy = purchase(shop, id, 1000, 2000, IDS.cashier);
    const tx = newId(now);
    const res = await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(id, {
          sku: 'NEW-ESCALATION',
          price: 999999,
          track_stock: 1,
          last_cost: 2000,
          updated_by: IDS.cashier,
        }),
        { tx_id: tx, base_rev: 0, changed_fields: ['last_cost'] },
      ),
      op('purchases', 'insert', buy.rows[0] as Record<string, unknown>, {
        tx_id: tx,
      }),
      op('purchase_lines', 'insert', buy.line, { tx_id: tx }),
      op('ledger_entries', 'insert', buy.ledger, { tx_id: tx }),
      op(
        'stock_movements',
        'insert',
        movement(shop, id, 'purchase', 1000, 2000, buy.id),
        { tx_id: tx },
      ),
    ]);
    expect(codes(res)).toContain('FORBIDDEN');
    expect(
      await env.DB.prepare(
        'SELECT id FROM products WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, id)
        .first(),
    ).toBeNull();
  });

  it('does not leak a rejected new-product last_cost into later sales in the same push', async () => {
    const shop = await seedShop('Rejected product avg seed');
    const id = newId(now);
    const badTx = newId(now);
    const goodTx = newId(now);
    const badSaleTx = newId(now);
    const goodSaleTx = newId(now);
    const badSaleOps = saleOps(shop, shop.till, 1, { total: 100, now }).map(
      (entry) => {
        entry.tx_id = badSaleTx;
        if (entry.tbl === 'sale_lines' && entry.row) {
          entry.row.product_id = id;
          entry.row.unit_price = 100;
          entry.row.unit_cost_snapshot = 0;
          entry.row.below_cost = 0;
        }
        return entry;
      },
    );
    const goodSaleOps = saleOps(shop, shop.till, 2, { total: 3000, now }).map(
      (entry) => {
        entry.tx_id = goodSaleTx;
        if (entry.tbl === 'sale_lines' && entry.row) {
          entry.row.product_id = id;
          entry.row.unit_price = 3000;
          entry.row.unit_cost_snapshot = 2000;
          entry.row.below_cost = 0;
        }
        return entry;
      },
    );
    const res = await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        productRow(id, {
          name_en: 'X'.repeat(81),
          sku: 'LEAK-1',
          price: 3000,
          track_stock: 0,
          last_cost: 0,
        }),
        { tx_id: badTx },
      ),
      op(
        'products',
        'upsert',
        productRow(id, {
          name_en: 'Valid Product',
          sku: 'LEAK-1',
          price: 3000,
          track_stock: 0,
          last_cost: 2000,
        }),
        { tx_id: goodTx },
      ),
      ...badSaleOps,
      ...goodSaleOps,
    ]);
    expect(res.results[0]?.error_code).toBe('CONSTRAINT_FAILED');
    expect(res.results[1]?.result).toBe('applied');
    expect(res.results[2]?.error_code).toBe('CONSTRAINT_FAILED');
    expect(res.results[5]?.result).toBe('applied');
  });
});
