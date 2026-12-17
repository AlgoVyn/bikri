#!/usr/bin/env node
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
/**
 * T-062 measurement: build a scratch SQLite DB from the real migrations, put
 * 1,000 products / 500 customers in two shops, add 20,000 bills over 120 days
 * per shop, and report page-size growth per bill and per shop-year.
 *
 *   node tools/perf/measure-d1.mjs [--bills 20000] [--days 120]
 *
 * Uses Node's built-in `node:sqlite`; it never touches D1.
 */
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = Date.UTC(2026, 9, 28, 12, 0);
const DAY = 86_400_000;

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value < 1) throw new Error(`bad --${key}`);
      out[key] = value;
      i += 1;
    }
  }
  return out;
}

export function bytes(db) {
  const page = db.prepare('PRAGMA page_size').get();
  const count = db.prepare('PRAGMA page_count').get();
  return Number(page.page_size) * Number(count.page_count);
}

export function isoDate(at) {
  return new Date(at).toISOString().slice(0, 10);
}

const ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Deterministic 26-character Crockford-base32 identifier (valid ULID shape, matching
 * the length and alphabet Bikri stores) derived from a stable logical key.
 */
export function fullId(prefix, ...parts) {
  const text = `${prefix.toUpperCase()}|${parts.map(String).join('|')}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ c, 0x27d4eb2f) >>> 0;
    h4 = Math.imul(h4 ^ c, 0x165667b1) >>> 0;
  }
  let value =
    (BigInt(h1) << 96n) |
    (BigInt(h2) << 64n) |
    (BigInt(h3) << 32n) |
    BigInt(h4);
  let out = '';
  for (let i = 0; i < 26; i += 1) {
    out = ID_ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

export function productRow(tenant, index, now) {
  return {
    id: fullId('P', tenant, index),
    name_en: `Product ${index}`,
    name_ur: '',
    brand: 'Perf',
    category_id: null,
    sku: `SKU-${tenant}-${index}`,
    unit: 'pc',
    price: 100_000 + (index % 50) * 1_000,
    last_cost: 80_000,
    avg_cost: 80_000,
    min_stock_milli: 0,
    track_stock: 1,
    tax_rate_bp: null,
    track_serial: 0,
    warranty_days: 0,
    pack_size_milli: null,
    image_key: null,
    notes: '',
    created_at: now,
    updated_at: now,
    deleted_at: null,
    rev: 1,
    updated_by: null,
  };
}

export function customerRow(tenant, index, now) {
  return {
    id: fullId('C', tenant, index),
    name: `Customer ${index}`,
    phone: `+92300${String(index).padStart(7, '0')}`,
    address: '',
    note: '',
    credit_limit: null,
    hard_limit: 0,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    rev: 1,
    updated_by: null,
  };
}

export function saleRows(tenant, bill, products, customer, day) {
  const saleId = fullId('S', tenant, bill);
  const unit = 100_000 + (bill % 50) * 1_000;
  const total = 3 * unit;
  const paid = Math.floor(total / 2);
  const udhaar = total - paid;
  const sale = {
    id: saleId,
    invoice_no: `INV-${tenant}-${bill}`,
    invoice_seq: bill,
    branch_id: fullId('B', tenant),
    device_id: fullId('D', tenant),
    staff_id: fullId('W', tenant),
    customer_id: customer,
    business_date: isoDate(day),
    created_at: day,
    line_count: 3,
    items_qty_milli: 3000,
    gross_total: total,
    item_discount_total: 0,
    subtotal: total,
    bill_discount_type: null,
    bill_discount_value: 0,
    bill_discount: 0,
    tax_rate_bp: 0,
    tax: 0,
    tax_inclusive: 0,
    rounding: 0,
    total,
    paid_total: paid,
    udhaar_amount: udhaar,
    cash_tendered: paid,
    change_given: 0,
    status: 'paid',
    replaces_sale_id: null,
    note: '',
  };
  const lines = [0, 1, 2].map((n) => ({
    id: fullId('L', tenant, bill, n),
    sale_id: saleId,
    line_no: n + 1,
    product_id: products[(bill * 3 + n) % products.length],
    business_date: isoDate(day),
    name_snapshot: `Product ${(bill * 3 + n) % products.length}`,
    sku_snapshot: `SKU-${tenant}-${(bill * 3 + n) % products.length}`,
    qty_milli: 1000,
    unit_price: unit,
    gross: unit,
    discount_type: null,
    discount_value: 0,
    discount: 0,
    net: unit,
    bill_discount_alloc: 0,
    tax_alloc: 0,
    rounding_alloc: 0,
    unit_cost_snapshot: 80_000,
    below_cost: 0,
    serial: null,
    warranty_until: null,
    created_at: day,
  }));
  const payment = {
    id: fullId('Y', tenant, bill),
    direction: 'in',
    method: 'cash',
    purpose: 'sale',
    amount: paid,
    cash_tendered: paid,
    change_given: 0,
    reference: '',
    sale_id: saleId,
    refund_id: null,
    purchase_id: null,
    supplier_return_id: null,
    party_type: null,
    party_id: null,
    note: '',
    branch_id: fullId('B', tenant),
    device_id: fullId('D', tenant),
    staff_id: fullId('W', tenant),
    business_date: isoDate(day),
    created_at: day,
  };
  const ledger = {
    id: fullId('E', tenant, bill),
    party_type: 'customer',
    party_id: customer,
    amount: udhaar,
    source_type: 'sale',
    source_id: saleId,
    note: '',
    branch_id: fullId('B', tenant),
    device_id: fullId('D', tenant),
    staff_id: fullId('W', tenant),
    business_date: isoDate(day),
    created_at: day,
  };
  const movements = lines.map((line, n) => ({
    id: fullId('M', tenant, bill, n),
    product_id: line.product_id,
    qty_delta_milli: -1000,
    reason_code: 'sale',
    ref_type: 'sale',
    ref_id: saleId,
    unit_cost: null,
    note: '',
    branch_id: fullId('B', tenant),
    device_id: fullId('D', tenant),
    staff_id: fullId('W', tenant),
    business_date: isoDate(day),
    created_at: day,
  }));
  return { sale, lines, payment, ledger, movements };
}

const preparedStatements = new WeakMap();

function prepareCached(db, sql) {
  let cache = preparedStatements.get(db);
  if (cache === undefined) {
    cache = new Map();
    preparedStatements.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (stmt === undefined) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

export function insert(db, table, row) {
  const fields = Object.keys(row);
  const sql = `INSERT INTO "${table}" (${fields.map((f) => `"${f}"`).join(',')}) VALUES (${fields.map(() => '?').join(',')})`;
  prepareCached(db, sql).run(...fields.map((field) => row[field]));
}

function writeBill(db, tenant, tenantId, bill, products, customer, day) {
  const { sale, lines, payment, ledger, movements } = saleRows(
    tenant,
    bill,
    products,
    customer,
    day,
  );
  insert(db, 'sales', { tenant_id: tenantId, ...sale });
  for (const line of lines)
    insert(db, 'sale_lines', { tenant_id: tenantId, ...line });
  insert(db, 'payments', { tenant_id: tenantId, ...payment });
  insert(db, 'ledger_entries', { tenant_id: tenantId, ...ledger });
  for (const movement of movements)
    insert(db, 'stock_movements', { tenant_id: tenantId, ...movement });
  const all = [
    ['sales', sale],
    ...lines.map((line) => ['sale_lines', line]),
    ['payments', payment],
    ['ledger_entries', ledger],
    ...movements.map((movement) => ['stock_movements', movement]),
  ];
  const changeLogStmt = prepareCached(
    db,
    'INSERT INTO change_log (tenant_id, tbl, row_id, op, row_json, device_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const [table, row] of all) {
    changeLogStmt.run(
      tenantId,
      table,
      row.id,
      'upsert',
      JSON.stringify(row),
      fullId('D', tenant),
      day,
    );
  }
  const results = Array.from({ length: 9 }, (_, index) => ({
    op_id: fullId('O', tenant, bill, index),
    result: 'applied',
  }));
  prepareCached(
    db,
    'INSERT INTO applied_tx (tenant_id, tx_id, device_id, applied_at, result, results_json) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    tenantId,
    fullId('X', tenant, bill),
    fullId('D', tenant),
    day,
    'applied',
    JSON.stringify(results),
  );
}

export function measure({ bills = 20_000, days = 120 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bikri-perf-'));
  const file = join(dir, 'perf.sqlite');
  const db = new DatabaseSync(file);
  try {
    for (const name of readdirSync(join(ROOT, 'packages/db/migrations'))
      .filter((file) => /^\d{4}_.+\.sql$/u.test(file))
      .sort())
      db.exec(readFileSync(join(ROOT, 'packages/db/migrations', name), 'utf8'));
    // Sizing only: no need to materialise every parent row.
    db.exec('PRAGMA foreign_keys = OFF');
    const tenantKeys = ['perf-a', 'perf-b'];
    const productsByTenant = new Map();
    const customersByTenant = new Map();
    for (const key of tenantKeys) {
      const tenantId = fullId('T', key);
      db.prepare(
        'INSERT INTO tenants (id, slug, display_name, restore_epoch, created_by_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(tenantId, key, key, String(NOW), 'operator@test', NOW, NOW);
      const mine = [];
      const myCustomers = [];
      for (let i = 0; i < 1000; i += 1) {
        const row = productRow(key, i, NOW);
        mine.push(row.id);
        insert(db, 'products', { tenant_id: tenantId, ...row });
      }
      for (let i = 0; i < 500; i += 1) {
        const row = customerRow(key, i, NOW);
        myCustomers.push(row.id);
        insert(db, 'customers', { tenant_id: tenantId, ...row });
      }
      productsByTenant.set(key, mine);
      customersByTenant.set(key, myCustomers);
    }
    const baseline = bytes(db);
    db.exec('BEGIN');
    for (const key of tenantKeys) {
      const tenantId = fullId('T', key);
      const mine = productsByTenant.get(key) ?? [];
      const myCustomers = customersByTenant.get(key) ?? [];
      for (let bill = 1; bill <= bills; bill += 1) {
        const day = NOW - (bill % days) * DAY;
        writeBill(
          db,
          key,
          tenantId,
          bill,
          mine,
          myCustomers[bill % myCustomers.length],
          day,
        );
      }
    }
    db.exec('COMMIT');
    // Same retention as the nightly prune: change_log 30 days, applied_tx 90.
    db.prepare('DELETE FROM change_log WHERE at < ?').run(NOW - 30 * DAY);
    db.prepare('DELETE FROM applied_tx WHERE applied_at < ?').run(
      NOW - 90 * DAY,
    );
    db.exec('VACUUM');
    const retainedFinal = bytes(db);
    // Separate the unbounded ledger tables from the retention-limited sync tables.
    db.exec('DELETE FROM change_log; DELETE FROM applied_tx; VACUUM');
    const unboundedFinal = bytes(db);
    const baselinePerShop = baseline / tenantKeys.length;
    const unboundedPerShop = (unboundedFinal - baseline) / tenantKeys.length;
    const retainedPerShop =
      (retainedFinal - unboundedFinal) / tenantKeys.length;
    const billsPerDay = bills / days;
    const bytesPerBill = unboundedPerShop / bills;
    // Reference shop = 150 bills/day. The retained sync tables are already at
    // steady state and scale with daily volume, not with a full year.
    const bytesPerShopYear =
      bytesPerBill * 150 * 365 +
      retainedPerShop * (150 / billsPerDay) +
      baselinePerShop;
    return {
      billsPerShop: bills,
      days,
      billsPerDay,
      tenants: tenantKeys.length,
      baselineBytes: baseline,
      retainedFinalBytes: retainedFinal,
      unboundedFinalBytes: unboundedFinal,
      bytesPerBill: Math.round(bytesPerBill),
      bytesPerShopYear: Math.round(bytesPerShopYear),
      bytesPerShopDay: Math.round(bytesPerShopYear / 365),
      logicalRowsPerBill: 19,
    };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = parseArgs(process.argv.slice(2));
  console.log(JSON.stringify(measure(args), null, 2));
}
