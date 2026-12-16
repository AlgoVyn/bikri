import { env } from 'cloudflare:workers';
import { businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import type { PushOp } from '../../src/sync/opSchema.ts';
import { IDS, type Shop, seedShop } from '../helpers/fixtures.ts';
import { op, pullAll, pushOk, saleOps } from '../helpers/ops.ts';

const day = 86400000;
const today = Math.floor(Date.now() / day) * day;
const time = (daysAgo: number, minutes = 0) =>
  today - daysAgo * day + (300 + minutes) * 60000;
const start = time(12);
const p1 = IDS.product,
  p2 = IDS.component2,
  p3 = IDS.component3;

async function fixture() {
  const shop = await seedShop('Recovery');
  const stmt = (sql: string, ...args: unknown[]) =>
    env.DB.prepare(sql).bind(shop.tenantId, ...args);
  await env.DB.batch([
    stmt('UPDATE tenants SET created_at = ?2 WHERE id = ?1', start),
    stmt(
      'UPDATE devices SET enrolled_at = ?2, last_seen_at = ?2 WHERE tenant_id = ?1',
      start,
    ),
    stmt('UPDATE shop SET updated_at = ?2 WHERE tenant_id = ?1', start),
    stmt(
      'UPDATE staff SET created_at = ?2, updated_at = ?2 WHERE tenant_id = ?1',
      start,
    ),
    ...[p2, p3].map((id) =>
      stmt(
        "INSERT INTO products (tenant_id, id, name_en, sku, price, created_at, updated_at) VALUES (?1, ?2, 'Item', ?2, 15000, ?3, ?3)",
        id,
        start,
      ),
    ),
    stmt(
      'UPDATE products SET created_at = ?2, updated_at = ?2 WHERE tenant_id = ?1',
      start,
    ),
    stmt(
      'UPDATE products SET price = 15000, avg_cost = 5000, last_cost = 5000, cost_changed_at = ?2 WHERE tenant_id = ?1',
      start,
    ),
  ]);
  return {
    shop,
    stmt,
    advance: () =>
      stmt(
        'UPDATE devices SET last_seen_at = ?2, prev_seen_at = ?3 WHERE tenant_id = ?1',
        Date.now(),
        time(1, 90),
      ).run(),
  };
}

function retry(entries: PushOp[], owner: string = IDS.owner): PushOp[] {
  return entries.map((o) => ({
    ...o,
    op_id: newId(),
    sale_recovery:
      o.tbl === 'sales'
        ? {
            approved_by: owner,
            rejected_op_ids: entries
              .filter((e) => e.tx_id === o.tx_id)
              .map((e) => e.op_id),
          }
        : undefined,
  }));
}

function base(shop: Shop, at: number) {
  return {
    device_id: shop.till.id,
    branch_id: shop.branchId,
    staff_id: IDS.owner,
    business_date: businessDate(at),
    created_at: at,
  };
}

type Bill = { id: string; products: string[]; total: number; ops: PushOp[] };
function bill(
  shop: Shop,
  seq: number,
  at: number,
  products: string[],
  method: string | null,
  original?: Bill,
): Bill {
  const id = newId(at);
  const total = 15000 * products.length;
  const cash = method === 'cash' ? total : 0;
  const fields = base(shop, at);
  const tx_id = newId();
  const ops: PushOp[] = [];
  const add = (tbl: string, data: Record<string, unknown>) => {
    const row = { id: newId(), created_at: at, ...data };
    ops.push(op(tbl, 'insert', row, { tx_id, created_at: at }));
    return row.id;
  };
  const [header, line, payment] = saleOps(shop, shop.till, seq, {
    now: at,
    staffId: IDS.owner,
    total,
    saleId: id,
    replacesSaleId: original?.id,
  });
  add('sales', {
    ...header?.row,
    id,
    line_count: products.length,
    items_qty_milli: 1000 * products.length,
    cash_tendered: cash,
    paid_total: method ? total : 0,
    udhaar_amount: method ? 0 : total,
    customer_id: method ? null : IDS.customer,
  });
  for (const [i, product_id] of products.entries()) {
    add('sale_lines', {
      ...line?.row,
      id: newId(),
      product_id,
      line_no: i + 1,
      unit_price: 15000,
      gross: 15000,
      net: 15000,
      unit_cost_snapshot: product_id === p1 ? 6000 : 5000,
    });
  }
  for (const product_id of products)
    add('stock_movements', {
      ...fields,
      product_id,
      reason_code: 'sale',
      ref_type: 'sale',
      ref_id: id,
      qty_delta_milli: -1000,
    });
  if (method)
    add('payments', {
      ...payment?.row,
      ...fields,
      method,
      cash_tendered: cash || null,
      change_given: cash ? 0 : null,
    });
  else
    add('ledger_entries', {
      ...fields,
      party_type: 'customer',
      party_id: IDS.customer,
      amount: total,
      source_type: 'sale',
      source_id: id,
    });
  if (original) {
    const voidId = add('sale_voids', {
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: fields.business_date,
      sale_id: original.id,
      replacement_sale_id: id,
      reason: 'Correction',
    });
    add('payments', {
      ...fields,
      method,
      sale_id: original.id,
      direction: 'out',
      purpose: 'void',
      amount: original.total,
    });
    for (const product_id of original.products)
      add('stock_movements', {
        ...fields,
        product_id,
        reason_code: 'void_return',
        ref_type: 'void',
        ref_id: voidId,
        qty_delta_milli: 1000,
      });
    add('audit_log', {
      device_id: shop.till.id,
      staff_id: IDS.owner,
      action: 'reissue',
      entity: 'sale_voids',
      entity_id: voidId,
      after_json: JSON.stringify({
        sale_id: original.id,
        replacement_sale_id: id,
        reason: 'Correction',
      }),
    });
  }
  return { id, products, total, ops };
}

function close(
  shop: Shop,
  from: number,
  at: number,
  opening = 0,
  sales = 0,
  refunds = 0,
) {
  const expected = opening + sales - refunds;
  return op(
    'day_closes',
    'insert',
    {
      ...base(shop, at),
      id: newId(),
      period_start: from,
      period_end: at,
      opening_cash: opening,
      counted_cash: expected,
      expected_cash: expected,
      cash_sales: sales,
      cash_refunds: refunds,
      cash_expenses: 0,
      supplier_cash_out: 0,
      supplier_cash_in: 0,
      udhaar_cash_in: 0,
      pay_ins: 0,
      pay_outs: 0,
      difference: 0,
    },
    { created_at: at },
  );
}

describe('Owner recovery of rejected sales', () => {
  it('recovers 35 legacy ops in order, republishes the unchanged product and is safe to replay', async () => {
    const { shop, stmt, advance } = await fixture();
    const original = bill(shop, 5055, time(1), [p2], 'bank_wallet');
    const prior = close(shop, start, time(2));
    const seed = await pushOk(shop.till, [prior, ...original.ops]);
    expect(seed.results.map((r) => r.result)).toEqual(Array(5).fill('applied'));
    await advance();
    const a = bill(shop, 4972, time(2, 10), [p3, p1], 'cash');
    const entries = [
      ...bill(shop, 4381, time(7), [p1, p2], 'card').ops,
      ...a.ops,
      ...bill(shop, 4978, time(2, 11), [p3], 'cash', a).ops,
      close(shop, time(2), time(2, 20), 0, 45000, 30000),
      close(shop, time(2, 20), time(2, 40), 15000),
      ...bill(shop, 5056, time(1, 1), [p1], 'bank_wallet', original).ops,
      ...bill(shop, 5064, time(1, 2), [p1], null).ops,
    ];
    const rejected = await pushOk(shop.till, entries);
    expect(rejected.results.map((r) => r.error_code)).toEqual([
      ...Array(12).fill('CONSTRAINT_FAILED'),
      ...Array(9).fill('FORBIDDEN'),
      ...Array(14).fill('CONSTRAINT_FAILED'),
    ]);
    expect((await pushOk(shop.till, entries)).results).toEqual(
      rejected.results,
    );
    // Prior releases stored just the wire results in the receipt.
    await env.DB.batch(
      [...new Set(entries.map((o) => o.tx_id))].map((txId) =>
        stmt(
          'UPDATE applied_tx SET results_json = ?3 WHERE tenant_id = ?1 AND tx_id = ?2',
          txId,
          JSON.stringify(
            rejected.results.filter((r) =>
              entries.some((o) => o.tx_id === txId && o.op_id === r.op_id),
            ),
          ),
        ),
      ),
    );
    const approved = retry(entries);
    const accepted = await pushOk(shop.till, approved);
    expect(accepted.results.map((r) => r.error_code ?? r.result)).toEqual(
      Array(35).fill('applied'),
    );
    expect((await pushOk(shop.till, approved)).results).toEqual(
      accepted.results,
    );
    const changes = await pullAll(shop.till, rejected.latest_seq);
    expect(
      changes.some(
        (c) =>
          c.tbl === 'products' &&
          c.row.id === p1 &&
          c.row.avg_cost === 5000 &&
          c.row.rev === 3,
      ),
    ).toBe(true);
    expect(
      changes.filter(
        (c) => c.tbl === 'audit_log' && c.row.action === 'sale_recovered',
      ),
    ).toHaveLength(5);
    expect(
      await stmt(
        'SELECT COUNT(*) AS n FROM sale_lines WHERE tenant_id = ?1 AND product_id = ?2 AND unit_cost_snapshot = 6000',
        p1,
      ).first('n'),
    ).toBe(4);
    expect(
      await stmt(
        'SELECT COUNT(*) AS n FROM day_closes WHERE tenant_id = ?1',
      ).first('n'),
    ).toBe(3);
    expect(
      await stmt(
        'SELECT COUNT(*) AS n FROM ledger_entries WHERE tenant_id = ?1',
      ).first('n'),
    ).toBe(1);
  });

  it('binds approval to this shop, till, rejected op ids and unchanged payload', async () => {
    const { shop, advance } = await fixture();
    const other = await fixture();
    await advance();
    const entries = bill(shop, 1, time(2), [p1], 'cash').ops;
    const rejected = await pushOk(shop.till, entries);
    expect(rejected.results[0]?.error_code).toBe('CONSTRAINT_FAILED');
    const approved = retry(entries);
    for (const [target, dev] of [
      [other.shop, other.shop.till],
      [shop, shop.admin],
    ] as const) {
      const foreign = approved.map((o) => ({
        ...o,
        row: {
          ...o.row,
          ...(o.row?.device_id
            ? { device_id: dev.id, branch_id: target.branchId }
            : {}),
        },
      }));
      expect((await pushOk(dev, foreign)).results[0]?.error_code).toBe(
        'FORBIDDEN',
      );
    }
    const fresh = bill(shop, 2, time(2), [p1], 'cash').ops;
    await pushOk(shop.till, fresh);
    const changed = retry(fresh);
    const line = changed.find((o) => o.tbl === 'sale_lines')?.row;
    if (line) line.unit_cost_snapshot = 6500;
    expect((await pushOk(shop.till, changed)).results[0]?.error_code).toBe(
      'FORBIDDEN',
    );
    const valid = bill(shop, 3, time(2), [p1], 'cash').ops;
    await pushOk(shop.till, valid);
    expect((await pushOk(shop.till, retry(valid))).results[0]?.result).toBe(
      'applied',
    );
    expect(
      (await pullAll(other.shop.till)).some(
        (c) => c.row.action === 'sale_recovered',
      ),
    ).toBe(false);
  });

  it('keeps ordinary date and cost checks, including on owner retries of lower costs or real backdates', async () => {
    const { shop, advance } = await fixture();
    await advance();
    for (const mode of [
      'cashier',
      'lower',
      'backdate',
      'wrongIds',
      'normal',
    ] as const) {
      const entries = bill(shop, 1, time(2), [p1], 'cash').ops;
      for (const o of entries) {
        if (mode === 'lower' && o.tbl === 'sale_lines' && o.row)
          o.row.unit_cost_snapshot = 4000;
        if (mode === 'backdate' && o.row?.business_date)
          o.row.business_date = businessDate(time(3));
      }
      await pushOk(shop.till, entries);
      const next = retry(entries, mode === 'cashier' ? IDS.cashier : IDS.owner);
      const approval = next[0]?.sale_recovery;
      if (approval && mode === 'wrongIds')
        approval.rejected_op_ids[0] = newId();
      if (mode === 'normal') for (const o of next) delete o.sale_recovery;
      const result = await pushOk(shop.till, next);
      expect(result.results[0]?.error_code).toBe(
        mode === 'lower' || mode === 'normal'
          ? 'CONSTRAINT_FAILED'
          : 'FORBIDDEN',
      );
    }
    expect(
      (await pullAll(shop.till)).some(
        (c) => c.tbl === 'sales' || c.row.action === 'sale_recovered',
      ),
    ).toBe(false);
  });
});
