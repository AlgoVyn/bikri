import { env } from 'cloudflare:workers';
import { businessDate, newId } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import { addBundleFixture, api, IDS, seedShop } from './helpers/fixtures.ts';
import {
  bundleSaleOps,
  op,
  productRow,
  pushOk,
  quoteOps,
  saleOps,
} from './helpers/ops.ts';

const codes = (res: Awaited<ReturnType<typeof pushOk>>) =>
  res.results.map((row) => row.error_code ?? null);

function discountedSale(
  shop: Awaited<ReturnType<typeof seedShop>>,
  now: number,
) {
  const ops = saleOps(shop, shop.till, 1, { now });
  const line = ops[1]?.row;
  if (line) {
    const gross = Number(line.gross);
    const discount = Math.floor(gross / 10);
    Object.assign(line, {
      discount_type: 'pct',
      discount_value: 1000,
      discount,
      net: gross - discount,
    });
    const sale = ops[0]?.row;
    if (sale)
      Object.assign(sale, {
        item_discount_total: discount,
        subtotal: gross - discount,
        total: gross - discount,
        paid_total: gross - discount,
        cash_tendered: gross - discount,
      });
    const payment = ops[2]?.row;
    if (payment)
      Object.assign(payment, {
        amount: gross - discount,
        cash_tendered: gross - discount,
      });
  }
  return ops;
}

async function setDevice(
  shop: Awaited<ReturnType<typeof seedShop>>,
  seenAt: number,
  enrolledAt: number,
  prevSeenAt: number | null = null,
) {
  await env.DB.prepare(
    'UPDATE devices SET last_seen_at = ?3, enrolled_at = ?4, prev_seen_at = ?5 WHERE tenant_id = ?1 AND id = ?2',
  )
    .bind(shop.tenantId, shop.till.id, seenAt, enrolledAt, prevSeenAt)
    .run();
}

describe('4 Dec freshness fixes', () => {
  it('accepts a sale whose price changed before it but was pulled after it', async () => {
    const shop = await seedShop('fresh price');
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE products SET price = 200000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, now - 20_000)
      .run();
    expect(
      codes(await pushOk(shop.till, saleOps(shop, shop.till, 1, { now }))),
    ).toEqual([null, null, null]);
  });

  it('rejects a tampered sale time when the previous pull already had the price', async () => {
    const shop = await seedShop('fresh prev price');
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000, now - 30_000);
    await env.DB.prepare(
      'UPDATE products SET price = 200000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, now - 40_000)
      .run();
    expect(
      codes(await pushOk(shop.till, saleOps(shop, shop.till, 1, { now }))),
    ).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
  });

  it('keeps an unknown price when it changed after the previous pull', async () => {
    const shop = await seedShop('fresh prev price unknown');
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000, now - 30_000);
    await env.DB.prepare(
      'UPDATE products SET price = 200000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, now - 20_000)
      .run();
    expect(
      codes(await pushOk(shop.till, saleOps(shop, shop.till, 1, { now }))),
    ).toEqual([null, null, null]);
  });

  it('rejects an unrelated unit cost when the cost is known but the shop method is not', async () => {
    const shop = await seedShop('fresh cost method');
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000, now - 30_000);
    await env.DB.prepare('UPDATE shop SET updated_at = ?2 WHERE tenant_id = ?1')
      .bind(shop.tenantId, now - 20_000)
      .run();
    await env.DB.prepare(
      'UPDATE products SET avg_cost = 10000, last_cost = 10000, cost_changed_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, now - 40_000)
      .run();
    expect(
      codes(await pushOk(shop.till, saleOps(shop, shop.till, 1, { now }))),
    ).toEqual(['CONSTRAINT_FAILED', 'CONSTRAINT_FAILED', 'CONSTRAINT_FAILED']);
  });

  it('rejects the same price change when the till had already pulled it', async () => {
    const shop = await seedShop('fresh price known');
    const now = Date.now();
    await setDevice(shop, now - 10_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE products SET price = 200000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, now - 20_000)
      .run();
    expect(
      codes(await pushOk(shop.till, saleOps(shop, shop.till, 1, { now }))),
    ).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
  });

  it('accepts an offline sale under the old cashier limit, and rejects it once pulled', async () => {
    const offline = await seedShop('fresh limit offline');
    const now = Date.now();
    await setDevice(offline, now + 5_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE staff SET max_discount_bp = 0, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(offline.tenantId, IDS.cashier, now - 20_000)
      .run();
    expect(
      codes(await pushOk(offline.till, discountedSale(offline, now))),
    ).toEqual([null, null, null]);

    const known = await seedShop('fresh limit known');
    await setDevice(known, now - 10_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE staff SET max_discount_bp = 0, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(known.tenantId, IDS.cashier, now - 20_000)
      .run();
    expect(codes(await pushOk(known.till, discountedSale(known, now)))).toEqual(
      ['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN'],
    );
  });

  it('accepts an offline sale under the old tax settings, and rejects it once pulled', async () => {
    const offline = await seedShop('fresh tax offline');
    const now = Date.now();
    await setDevice(offline, now + 5_000, now - 60_000);
    await env.DB.prepare(
      "UPDATE shop SET tax_rate_bp = 1700, updated_at = ?2 WHERE tenant_id = ?1 AND id = 'shop'",
    )
      .bind(offline.tenantId, now - 20_000)
      .run();
    expect(
      codes(
        await pushOk(offline.till, saleOps(offline, offline.till, 1, { now })),
      ),
    ).toEqual([null, null, null]);

    const known = await seedShop('fresh tax known');
    await setDevice(known, now - 10_000, now - 60_000);
    await env.DB.prepare(
      "UPDATE shop SET tax_rate_bp = 1700, updated_at = ?2 WHERE tenant_id = ?1 AND id = 'shop'",
    )
      .bind(known.tenantId, now - 20_000)
      .run();
    expect(
      codes(await pushOk(known.till, saleOps(known, known.till, 1, { now }))),
    ).toEqual(['CONSTRAINT_FAILED', 'CONSTRAINT_FAILED', 'CONSTRAINT_FAILED']);
  });

  it('checks a same-push costed movement even when the shop pull is newer', async () => {
    const shop = await seedShop('fresh same-push cost');
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000);
    await env.DB.prepare(
      "UPDATE shop SET updated_at = ?2 WHERE tenant_id = ?1 AND id = 'shop'",
    )
      .bind(shop.tenantId, now - 20_000)
      .run();
    const sale = saleOps(shop, shop.till, 1, { now });
    const movement = {
      id: newId(now),
      product_id: IDS.product,
      qty_delta_milli: 1000,
      reason_code: 'opening',
      ref_type: 'opening',
      ref_id: null,
      unit_cost: 100_000,
      note: '',
      branch_id: shop.branchId,
      device_id: shop.till.id,
      staff_id: IDS.owner,
      business_date: businessDate(now),
      created_at: now,
    };
    const res = await pushOk(shop.till, [
      op('stock_movements', 'insert', movement, { tx_id: newId(now) }),
      ...sale,
    ]);
    expect(codes(res)).toEqual([
      null,
      'CONSTRAINT_FAILED',
      'CONSTRAINT_FAILED',
      'CONSTRAINT_FAILED',
    ]);
  });

  it('accepts an offline sale after an untracked last_cost edit advances cost_changed_at', async () => {
    const shop = await seedShop('fresh last cost');
    const now = Date.now();
    await setDevice(shop, now - 10_000, now - 60_000);
    await env.DB.prepare(
      "UPDATE shop SET updated_at = ?2, cost_method = 'last' WHERE tenant_id = ?1 AND id = 'shop'",
    )
      .bind(shop.tenantId, now - 30_000)
      .run();
    await env.DB.prepare(
      'UPDATE products SET track_stock = 0, last_cost = 1000, avg_cost = 1000, cost_changed_at = 0 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product)
      .run();
    const updated = await pushOk(shop.till, [
      op(
        'products',
        'upsert',
        { ...productRow(IDS.product), last_cost: 1500, updated_at: now },
        { base_rev: 3, changed_fields: ['last_cost'] },
      ),
    ]);
    expect(codes(updated)).toEqual([null]);
    const sale = saleOps(shop, shop.till, 1, { now: now + 1_000 });
    sale[1]!.row!.unit_cost_snapshot = 1000;
    // The till rang the sale after the edit but before its next pull: the old
    // snapshot is historical truth, not a stale value it should have known.
    expect(codes(await pushOk(shop.till, sale))).toEqual([null, null, null]);
    expect(
      await env.DB.prepare(
        'SELECT cost_changed_at FROM products WHERE tenant_id = ?1 AND id = ?2',
      )
        .bind(shop.tenantId, IDS.product)
        .first(),
    ).toMatchObject({ cost_changed_at: now });
  });

  it('accepts a bundle sale whose recipe changed before it but was pulled after it', async () => {
    const shop = await seedShop('fresh bundle');
    const bundle = await addBundleFixture(shop);
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE products SET updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, bundle.bundleId, now - 30_000)
      .run();
    await env.DB.prepare(
      'UPDATE bundle_items SET updated_at = ?3 WHERE tenant_id = ?1 AND bundle_id = ?2',
    )
      .bind(shop.tenantId, bundle.bundleId, now - 20_000)
      .run();
    await env.DB.prepare(
      'UPDATE bundle_items SET qty_milli = 2000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, bundle.itemIds[0], now - 20_000)
      .run();
    expect(
      codes(
        await pushOk(
          shop.till,
          bundleSaleOps(shop, shop.till, 1, bundle, { now }),
        ),
      ),
    ).toEqual(new Array(6).fill(null));

    const known = await seedShop('fresh bundle known');
    const knownBundle = await addBundleFixture(known);
    await setDevice(known, now - 10_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE products SET updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(known.tenantId, knownBundle.bundleId, now - 30_000)
      .run();
    await env.DB.prepare(
      'UPDATE bundle_items SET updated_at = ?3 WHERE tenant_id = ?1 AND bundle_id = ?2',
    )
      .bind(known.tenantId, knownBundle.bundleId, now - 20_000)
      .run();
    await env.DB.prepare(
      'UPDATE bundle_items SET qty_milli = 2000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(known.tenantId, knownBundle.itemIds[0], now - 20_000)
      .run();
    const rejected = await pushOk(
      known.till,
      bundleSaleOps(known, known.till, 1, knownBundle, { now }),
    );
    expect(codes(rejected)).toContain('CONSTRAINT_FAILED');
  });

  it('accepts a quote whose product price changed before it but was pulled after it', async () => {
    const shop = await seedShop('fresh quote');
    const now = Date.now();
    await setDevice(shop, now + 5_000, now - 60_000);
    await env.DB.prepare(
      'UPDATE products SET price = 200000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, now - 20_000)
      .run();
    const quote = quoteOps(shop, shop.till, 1, { now });
    const res = await pushOk(shop.till, quote.ops);
    expect(codes(res)).toEqual([null, null]);
  });

  it('rejects a same-day entryAt = prev_seen_at - 1 bypass once prev_seen_at covers the edit', async () => {
    const shop = await seedShop('fresh prev_seen_at same day');
    const now = Date.now();
    const seenAt = now - 60_000;
    const prevSeenAt = now - 15 * 60_000;
    const priceChangedAt = prevSeenAt - 60_000;
    await setDevice(shop, seenAt, now - 60 * 60_000, prevSeenAt);
    await env.DB.prepare(
      'UPDATE products SET price = 200000, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, IDS.product, priceChangedAt)
      .run();
    const tamperedAt = prevSeenAt - 1;
    expect(
      codes(
        await pushOk(
          shop.till,
          saleOps(shop, shop.till, 1, { now: tamperedAt }),
        ),
      ),
    ).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
  });

  it('rotates prev_seen_at on completed pulls at most once per 15 minutes', async () => {
    const shop = await seedShop('pull prev_seen_at rotate');
    const now = Date.now();
    const firstSeen = now - 20 * 60_000;
    await setDevice(shop, firstSeen, now - 60 * 60_000, null);
    const firstPull = await api('/sync/pull?since=0&limit=1000', {
      token: shop.till.token,
    });
    expect(firstPull.status).toBe(200);
    const afterFirst = await env.DB.prepare(
      'SELECT last_seen_at, prev_seen_at FROM devices WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, shop.till.id)
      .first<{ last_seen_at: number; prev_seen_at: number | null }>();
    expect(afterFirst?.prev_seen_at).toBe(firstSeen);
    expect(Number(afterFirst?.last_seen_at ?? 0)).toBeGreaterThan(firstSeen);

    const secondPull = await api('/sync/pull?since=0&limit=1000', {
      token: shop.till.token,
    });
    expect(secondPull.status).toBe(200);
    const afterSecond = await env.DB.prepare(
      'SELECT last_seen_at, prev_seen_at FROM devices WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(shop.tenantId, shop.till.id)
      .first<{ last_seen_at: number; prev_seen_at: number | null }>();
    expect(afterSecond).toEqual(afterFirst);
  });
});
