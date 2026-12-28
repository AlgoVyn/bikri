import { businessDate, hashPin, newId } from '@bikri/core';
import { deleteTenantDb, type SyncedRow } from '@bikri/db';
import {
  ledgerContext,
  saveNewProduct,
  saveProductEdit,
} from '../data/catalog.ts';
import { closeDb, getDb } from '../data/db.ts';
import { ensureLocalTenant } from '../data/localTenant.ts';
import { finishSetup } from '../data/setup.ts';
import { createSupplier } from '../data/suppliers.ts';
import { writeAction, writeScope } from '../data/write.ts';
import { tileBg } from '../lib/tiles.ts';
import type { Photo } from '../products/photo.ts';
import { clearSoldCache, invalidateWarmCatalogue } from '../state/catalogue.ts';
import { useSession } from '../state/session.ts';
import { seedSampleDay } from './sampleDay.ts';

/** Fresh `bikri-dev` database with a finished setup wizard (owner PIN 4826). */
export async function seedReadyShop(): Promise<void> {
  closeDb();
  await deleteTenantDb('dev');
  const db = getDb();
  await ensureLocalTenant(db);
  await finishSetupHere(db);
}

/** Runs the wizard's Finish on the open shop (an enrolled one too: its ops then sync). */
export async function finishSetupHere(db = getDb()): Promise<void> {
  await finishSetup(
    db,
    {
      shop: {
        name: 'Algovyn Mobiles',
        business_type: 'mobile',
        phone: '+923001234567',
        address: 'Hall Road, Lahore',
        city: '',
        ntn: '',
        strn: '',
      },
      owner: { name: 'Adnan', pin: '4826' },
      receipt: {
        header: '',
        footer: '',
        tax_rate_bp: 0,
        inclusive: false,
        round_total_to: 100,
      },
      product: null,
    },
    { pinHash: await hashPin('4826') },
  );
}

export async function resetDevDb(): Promise<void> {
  closeDb();
  await deleteTenantDb('dev');
}

/** Unlocks the till as a new staff member of `role` (stands in for the PIN lock until T-035). */
export async function unlockAs(
  role: 'owner' | 'manager' | 'cashier',
  name = 'Sana',
): Promise<string> {
  const db = getDb();
  const id = newId();
  const now = Date.now();
  await db.staff.add({
    id,
    name,
    role,
    pin_hash: '',
    pin_salt: '',
    pin_iterations: 0,
    active: 1,
    permissions_json: '{}',
    created_at: now,
    updated_at: now,
    deleted_at: null,
    rev: 0,
  });
  useSession.getState().unlock({ staff_id: id, role, unlocked_at: now });
  return id;
}

/** seedSampleDay on today's business date in the dev shop. */
export async function seedTodaySales(): Promise<void> {
  await seedSampleDay(getDb(), businessDate(Date.now()));
}

export type TestProduct = {
  name: string;
  name_ur?: string;
  price: number;
  cost?: number;
  barcode?: string;
  sku?: string;
  stock?: number;
  track?: boolean;
};

/** Products through the real save path (e2e only). Prices and costs in paisa, stock in units. */
export async function seedProducts(list: TestProduct[]): Promise<string[]> {
  const db = getDb();
  const owner = (await db.staff.toArray()).find((s) => s.role === 'owner');
  const ctx = await ledgerContext(db, owner?.id ?? '');
  const ids: string[] = [];
  for (const p of list) {
    const row = await saveNewProduct(
      db,
      {
        name_en: p.name,
        ...(p.name_ur ? { name_ur: p.name_ur } : {}),
        price: p.price,
        cost: p.cost,
        sku: p.sku,
        barcodes: p.barcode ? [p.barcode] : [],
        opening_milli: (p.stock ?? 0) * 1000,
        track_stock: p.track ?? true,
      },
      ctx,
    );
    ids.push(row.id);
  }
  return ids;
}

/** Demo bundle: phone + charger + cover + protector, fixed recipe (v1.1). */
export async function seedStarterPack(): Promise<string> {
  const db = getDb();
  const owner = (await db.staff.toArray()).find((s) => s.role === 'owner');
  const ctx = await ledgerContext(db, owner?.id ?? '');
  const products = await db.products.toArray();
  const bySku = new Map(
    products.map((product) => [String(product.sku), product.id]),
  );
  const components = [
    { sku: 'SAM-A15', qty_milli: 1000 },
    { sku: 'CHG-25W', qty_milli: 1000 },
    { sku: 'COV-CLR', qty_milli: 1000 },
    { sku: 'GLS-TMP', qty_milli: 1000 },
  ].flatMap((item) => {
    const id = bySku.get(item.sku);
    return id ? [{ component_product_id: id, qty_milli: item.qty_milli }] : [];
  });
  const existing = products.find((product) => product.sku === 'BND-START');
  if (existing) return existing.id;
  const row = await saveNewProduct(
    db,
    {
      name_en: 'Starter Pack',
      name_ur: 'اسٹارٹر پیک',
      sku: 'BND-START',
      barcodes: ['8800000000999'],
      unit: 'set',
      price: 5_350_000,
      cost: 0,
      track_stock: false,
      kind: 'bundle',
      bundle_items: components,
    },
    ctx,
  );
  return row.id;
}

/** A mobile-shop catalogue for the local demo (paisa, stock in units). */
export const DEMO_PRODUCTS: TestProduct[] = [
  {
    name: 'Samsung Galaxy A15 128 GB',
    name_ur: 'سام سنگ گلیکسی اے 15 128 جی بی',
    price: 5299000,
    cost: 4850000,
    barcode: '8800000000015',
    sku: 'SAM-A15',
    stock: 6,
  },
  {
    name: 'Infinix Hot 40',
    name_ur: 'انفینکس ہاٹ 40',
    price: 3199000,
    cost: 2900000,
    barcode: '8800000000022',
    sku: 'INF-H40',
    stock: 11,
  },
  {
    name: 'Samsung Galaxy A05',
    name_ur: 'سام سنگ گلیکسی اے 05',
    price: 2699000,
    cost: 2450000,
    barcode: '8800000000039',
    sku: 'SAM-A05',
    stock: 4,
  },
  {
    name: 'Bluetooth speaker',
    name_ur: 'بلوٹوتھ اسپیکر',
    price: 289900,
    cost: 210000,
    barcode: '8800000000046',
    sku: 'SPK-BT1',
    stock: 12,
  },
  {
    name: 'Wireless earbuds',
    name_ur: 'وائرلیس ایئربڈز',
    price: 349900,
    cost: 260000,
    barcode: '8800000000053',
    sku: 'EAR-WL1',
    stock: 8,
  },
  {
    name: 'Power bank 10000 mAh',
    name_ur: 'پاور بینک 10000 mAh',
    price: 449900,
    cost: 340000,
    barcode: '8800000000060',
    sku: 'PWB-10K',
    stock: 4,
  },
  {
    name: 'Type-C fast charger 25W',
    name_ur: 'ٹائپ سی فاسٹ چارجر 25W',
    price: 129900,
    cost: 90000,
    barcode: '8800000000077',
    sku: 'CHG-25W',
    stock: 34,
  },
  {
    name: 'USB-C cable 1 m',
    name_ur: 'USB-C کیبل 1 میٹر',
    price: 49900,
    cost: 25000,
    barcode: '8800000000084',
    sku: 'CBL-UC1',
    stock: 60,
  },
  {
    name: 'Clear phone cover',
    name_ur: 'شفاف فون کور',
    price: 39900,
    cost: 18000,
    barcode: '8800000000091',
    sku: 'COV-CLR',
    stock: 25,
  },
  {
    name: 'Tempered glass',
    name_ur: 'ٹمپرڈ گلاس',
    price: 24900,
    cost: 12000,
    barcode: '8800000000107',
    sku: 'GLS-TMP',
    stock: 2,
  },
  {
    name: 'Car mount',
    price: 89900,
    cost: 55000,
    barcode: '8800000000114',
    sku: 'MNT-CAR',
    stock: 9,
  },
  {
    name: '64 GB memory card',
    price: 189900,
    cost: 130000,
    barcode: '8800000000121',
    sku: 'MEM-64',
    stock: 15,
  },
  {
    name: 'SIM ejector pin',
    price: 9900,
    cost: 2000,
    barcode: '8800000000138',
    sku: 'SIM-PIN',
    stock: 0,
  },
  {
    name: 'Screen repair labour',
    price: 150000,
    cost: 0,
    sku: 'SRV-SCR',
    stock: 0,
    track: false,
  },
];

/**
 * Reset the local dev shop to a ready shop with a demo catalogue, a customer, a
 * supplier and today's sample sales (dev only). The caller reloads the app afterwards.
 */
export async function seedDemoShop(): Promise<void> {
  await seedReadyShop();
  const products = await seedProducts(DEMO_PRODUCTS);
  await seedDemoPhotos(products.slice(0, 4));
  await seedStarterPack();
  await seedCustomer({
    name: 'Bilal Ahmed',
    phone: '+923001112233',
    address: '12-A Gulberg III, Lahore',
    balance: 1250000,
    limit: 5000000,
  });
  await seedSupplier({
    name: 'Hall Road Mobiles',
    phone: '+924235761234',
    address: 'Shop 42, Hall Road, Lahore',
    opening: 8500000,
  });
  await seedTodaySales();
}

/**
 * Dev-only: append enough customer/supplier ledger entries to make both statements
 * span multiple A4 pages. Safe to run on an existing demo shop and preserves its
 * printer/settings. Redirects the caller to the customers list.
 */
export async function seedLongStatementHistory(): Promise<void> {
  const db = getDb();
  const owner = (await db.staff.toArray()).find((row) => row.role === 'owner');
  const staffId = owner?.id ?? '';
  const ctx = await ledgerContext(db, staffId);
  const customer =
    (await db.customers.toArray()).find((row) => row.name === 'Bilal Ahmed') ??
    (await db.customers.get(
      await seedCustomer({
        name: 'Bilal Ahmed',
        phone: '+923001112233',
        address: '12-A Gulberg III, Lahore',
        limit: 5000000,
      }),
    ));
  const supplier =
    (await db.suppliers.toArray()).find(
      (row) => row.name === 'Hall Road Mobiles',
    ) ??
    (await db.suppliers.get(
      await seedSupplier({
        name: 'Hall Road Mobiles',
        phone: '+924235761234',
        address: 'Shop 42, Hall Road, Lahore',
      }),
    ));
  if (!customer || !supplier) return;
  const now = Date.now();
  const date = businessDate(now);
  const boundsOf = (type: 'customer' | 'supplier', id: string) =>
    [
      [type, id, 0],
      [type, id, Number.MAX_SAFE_INTEGER],
    ] as const;
  const partyState = async (type: 'customer' | 'supplier', id: string) => {
    const bounds = boundsOf(type, id);
    const [count, opening] = await Promise.all([
      db.ledger_entries
        .where('[party_type+party_id+created_at]')
        .between(bounds[0], bounds[1])
        .count(),
      db.ledger_entries
        .where('[party_type+party_id+created_at]')
        .between(bounds[0], bounds[1])
        .filter((row) => row.source_type === 'opening')
        .first(),
    ]);
    return { count, hasOpening: opening !== undefined };
  };
  const [customerState, supplierState] = await Promise.all([
    partyState('customer', customer.id),
    partyState('supplier', supplier.id),
  ]);
  const seedCustomerHistory = customerState.count < 60;
  const seedSupplierHistory = supplierState.count < 60;
  if (!seedCustomerHistory && !seedSupplierHistory) return;
  await writeAction(
    db,
    async (w) => {
      const rows: SyncedRow[] = [];
      const base = {
        branch_id: ctx.branch_id,
        device_id: ctx.device_id,
        staff_id: staffId,
        source_id: null,
      };
      if (seedCustomerHistory && !customerState.hasOpening) {
        rows.push({
          ...base,
          id: newId(now),
          party_type: 'customer',
          party_id: customer.id,
          amount: 1_250_000,
          source_type: 'opening',
          business_date: date,
          created_at: now,
          note: '',
        });
      }
      if (seedSupplierHistory && !supplierState.hasOpening) {
        rows.push({
          ...base,
          id: newId(now),
          party_type: 'supplier',
          party_id: supplier.id,
          amount: 8_500_000,
          source_type: 'opening',
          business_date: date,
          created_at: now,
          note: '',
        });
      }
      for (let i = 0; i < 64; i += 1) {
        const sale = i % 2 === 0;
        if (seedCustomerHistory) {
          const at = now + 1 + i * 2;
          rows.push({
            ...base,
            id: newId(at),
            party_type: 'customer',
            party_id: customer.id,
            amount: sale
              ? 50_000 + (i % 5) * 10_000
              : -(30_000 + (i % 3) * 5_000),
            source_type: 'adjustment',
            business_date: date,
            created_at: at,
            note: sale
              ? `Credit sale · INV-D-${1200 + i}`
              : 'Payment received · Cash',
          });
        }
        if (seedSupplierHistory) {
          const at = now + 2 + i * 2;
          rows.push({
            ...base,
            id: newId(at),
            party_type: 'supplier',
            party_id: supplier.id,
            amount: sale
              ? 350_000 + (i % 4) * 50_000
              : -(250_000 + (i % 3) * 25_000),
            source_type: 'adjustment',
            business_date: date,
            created_at: at,
            note: sale ? `Delivery · SUP-D-${2200 + i}` : 'Paid · Cash',
          });
        }
      }
      await w.insertMany('ledger_entries', rows);
    },
    {
      now: Date.now(),
      actor: staffId,
      tables: writeScope('ledger_entries', 'party_balances'),
    },
  );
}

const DEMO_PHOTO_COLORS = ['t1', 't3', 't5', 't7'] as const;

/** Read a design token from a throwaway element; demo photos never hard-code colours. */
function tokenColor(
  className: string,
  property: 'background-color' | 'color',
): string {
  const probe = document.createElement('span');
  probe.className = className;
  probe.style.display = 'none';
  document.body.append(probe);
  const color = getComputedStyle(probe).getPropertyValue(property).trim();
  probe.remove();
  if (!color) throw new Error(`Missing colour token: ${className}`);
  return color;
}

/** A simple branded placeholder so the demo shop exercises every photo surface. */
async function demoPhoto(label: string, tile: string): Promise<Photo> {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable');
  const gradient = ctx.createLinearGradient(0, 0, 512, 512);
  gradient.addColorStop(0, tokenColor(tileBg(tile), 'background-color'));
  gradient.addColorStop(1, tokenColor('bg-t2', 'background-color'));
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 512);
  ctx.fillStyle = tokenColor('text-tile-ink', 'color');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const words = label.split(/\s+/).filter(Boolean);
  const lines =
    words.length > 2
      ? [words.slice(0, 2).join(' '), words.slice(2).join(' ')]
      : [label];
  let fontSize = 58;
  ctx.font = `bold ${fontSize}px sans-serif`;
  while (
    fontSize > 24 &&
    lines.some((line) => ctx.measureText(line).width > 432)
  ) {
    fontSize -= 4;
    ctx.font = `bold ${fontSize}px sans-serif`;
  }
  for (const [index, line] of lines.entries())
    ctx.fillText(line, 256, 256 + (index - (lines.length - 1) / 2) * 72);
  const png = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob ? resolve(blob) : reject(new Error('Could not draw demo photo')),
      'image/png',
    );
  });
  const { processPhoto } = await import('../products/photo.ts');
  return processPhoto(png);
}

async function seedDemoPhotos(ids: readonly string[]): Promise<void> {
  const db = getDb();
  const owner = (await db.staff.toArray()).find(
    (staff) => staff.role === 'owner',
  );
  const ctx = await ledgerContext(db, owner?.id ?? '');
  for (const [index, id] of ids.entries()) {
    const product = await db.products.get(id);
    if (!product) continue;
    const color = DEMO_PHOTO_COLORS[index % DEMO_PHOTO_COLORS.length] ?? 't1';
    try {
      const photo = await demoPhoto(String(product.name_en), color);
      await saveProductEdit(
        db,
        id,
        {
          name_en: String(product.name_en),
          name_ur: String(product.name_ur ?? ''),
          brand: String(product.brand ?? ''),
          category_id: product.category_id ? String(product.category_id) : null,
          sku: String(product.sku),
          unit: String(product.unit ?? 'pc'),
          price: Number(product.price),
          cost: Number(product.last_cost ?? 0),
          track_stock: Number(product.track_stock) === 1,
          min_stock_milli: Number(product.min_stock_milli ?? 0),
          warranty_days: Number(product.warranty_days ?? 0),
          notes: String(product.notes ?? ''),
          kind: product.kind === 'bundle' ? 'bundle' : 'simple',
          photo,
        },
        ctx,
      );
    } catch (error) {
      // Demo photos are a convenience; the catalogue seed must still finish.
      console.warn('demo photo skipped', error);
    }
  }
}

/** Supplier for E2E admin screens; returns its id. */
export async function seedSupplier(s: {
  name: string;
  phone?: string;
  address?: string;
  opening?: number;
}): Promise<string> {
  const db = getDb();
  const owner = (await db.staff.toArray()).find((row) => row.role === 'owner');
  const ctx = await ledgerContext(db, owner?.id ?? '');
  const row = await createSupplier(
    db,
    {
      name: s.name,
      phone: s.phone ?? '',
      address: s.address ?? '',
      opening: s.opening ?? 0,
    },
    ctx,
    owner?.id ?? null,
  );
  return row.id;
}

/** `n` products in one bulk write for the Sell performance check (screens/05 AC 2). */
export async function seedManyProducts(n: number): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const words = [
    'Cable',
    'Charger',
    'Cover',
    'Earbuds',
    'Glass',
    'Battery',
    'Stand',
    'Card',
    'Adapter',
    'Speaker',
  ];
  const rows = Array.from({ length: n }, (_, i) => ({
    id: newId(),
    name_en: `${words[i % words.length]} ${String(i).padStart(4, '0')}`,
    name_ur: '',
    brand: '',
    category_id: null,
    sku: `BULK-${i}`,
    unit: 'pc',
    price: 10000 + i * 100,
    last_cost: 0,
    avg_cost: 0,
    min_stock_milli: 0,
    track_stock: 0,
    warranty_days: 0,
    image_key: null,
    notes: '',
    created_at: now,
    updated_at: now,
    deleted_at: null,
    rev: 1,
  }));
  await db.products.bulkAdd(rows);
  // The seeder writes the table directly; production writes go through the repository
  // and pull/restore already clear these caches.
  invalidateWarmCatalogue();
  clearSoldCache();
}

/** A customer with an optional credit limit and opening balance (paisa), e2e only. */
export async function seedCustomer(c: {
  name: string;
  contact_name?: string;
  phone?: string;
  address?: string;
  limit?: number | null;
  hard?: boolean;
  balance?: number;
}): Promise<string> {
  const db = getDb();
  const owner = (await db.staff.toArray()).find((s) => s.role === 'owner');
  const ctx = await ledgerContext(db, owner?.id ?? '');
  return writeAction(db, async (w) => {
    const row = await w.create('customers', {
      name: c.name,
      contact_name: c.contact_name ?? '',
      phone: c.phone ?? '',
      address: c.address ?? '',
      note: '',
      credit_limit: c.limit ?? null,
      hard_limit: c.hard ? 1 : 0,
    });
    if (c.balance) {
      const now = Date.now();
      await w.insert('ledger_entries', {
        id: newId(now),
        party_type: 'customer',
        party_id: row.id,
        amount: c.balance,
        source_type: 'opening',
        source_id: null,
        note: '',
        branch_id: ctx.branch_id,
        device_id: ctx.device_id,
        staff_id: ctx.staff_id,
        business_date: businessDate(now),
        created_at: now,
      });
    }
    return row.id;
  });
}
