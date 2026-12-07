import type { BikriDb } from '@bikri/db';
import { loadCatalogueMaster } from '../state/catalogue.ts';
import { onLocalWrite } from './write.ts';

export type SearchHit = {
  kind: 'product' | 'customer' | 'bill';
  id: string;
  title: string;
  detail: string;
  /** Product selling price in paisa; the search overlay shows it for price lookups. */
  price?: number;
};

const PER_GROUP = 5;
/** Catalogue/customer/invoice lookups are reused across keystrokes for a short time. */
const CACHE_TTL_MS = 30_000;

type ProductRow = {
  id: string;
  name: string;
  sku: string;
  price: number;
  deleted: boolean;
  /** Name, Urdu name, brand and SKU lower-cased once when the cache fills. */
  haystack: string;
};

type CustomerRow = {
  id: string;
  name: string;
  contactName: string;
  phone: string;
  deleted: boolean;
  searchName: string;
  searchDigits: string;
};

type InvoiceRow = {
  id: string;
  invoice_no: unknown;
  business_date: unknown;
  branch_id?: unknown;
  created_at: unknown;
  /** Lower-cased invoice number, built once per cached row. */
  searchInvoice: string;
};

type RawProductRow = {
  id: unknown;
  name_en?: unknown;
  name_ur?: unknown;
  brand?: unknown;
  sku?: unknown;
  price?: unknown;
  deleted_at?: unknown;
};

type RawCustomerRow = {
  id: unknown;
  name?: unknown;
  contact_name?: unknown;
  phone?: unknown;
  deleted_at?: unknown;
};

type RawInvoiceRow = {
  id: unknown;
  invoice_no: unknown;
  business_date: unknown;
  branch_id?: unknown;
  created_at: unknown;
};

function prepareProduct(row: RawProductRow): ProductRow {
  const name = String(row.name_en ?? '');
  const sku = String(row.sku ?? '');
  return {
    id: String(row.id),
    name,
    sku,
    price: Number(row.price ?? 0),
    deleted: Boolean(row.deleted_at),
    haystack:
      `${name} ${String(row.name_ur ?? '')} ${String(row.brand ?? '')} ${sku}`.toLowerCase(),
  };
}

function prepareCustomer(row: RawCustomerRow): CustomerRow {
  const name = String(row.name ?? '');
  const contactName = String(row.contact_name ?? '').trim();
  const phone = String(row.phone ?? '');
  return {
    id: String(row.id),
    name,
    contactName,
    phone,
    deleted: Boolean(row.deleted_at),
    searchName: `${name} ${contactName}`.trim().toLowerCase(),
    searchDigits: phone.replace(/\D/gu, ''),
  };
}

function prepareInvoice(row: RawInvoiceRow): InvoiceRow {
  return {
    id: String(row.id),
    invoice_no: row.invoice_no,
    business_date: row.business_date,
    branch_id: row.branch_id,
    created_at: row.created_at,
    searchInvoice: String(row.invoice_no).toLowerCase(),
  };
}

type SearchCache = {
  tenant: string;
  at: number;
  products: ProductRow[];
  customers: CustomerRow[];
};

let cache: SearchCache | null = null;
let cacheInFlight: { tenant: string; promise: Promise<SearchCache> } | null =
  null;
let invoiceCache: { tenant: string; at: number; rows: InvoiceRow[] } | null =
  null;
let invoiceInFlight: { tenant: string; promise: Promise<InvoiceRow[]> } | null =
  null;

async function searchCache(db: BikriDb): Promise<SearchCache> {
  if (
    cache !== null &&
    cache.tenant === db.tenantId &&
    Date.now() - cache.at < CACHE_TTL_MS
  )
    return cache;
  if (cacheInFlight?.tenant === db.tenantId) return cacheInFlight.promise;
  let promise!: Promise<SearchCache>;
  promise = (async () => {
    const [master, customers] = await Promise.all([
      loadCatalogueMaster(db),
      db.customers.toArray(),
    ]);
    const next: SearchCache = {
      tenant: db.tenantId,
      at: Date.now(),
      products: (master.products as RawProductRow[]).map(prepareProduct),
      customers: (customers as RawCustomerRow[]).map(prepareCustomer),
    };
    cache = next;
    return next;
  })().finally(() => {
    if (cacheInFlight?.promise === promise) cacheInFlight = null;
  });
  cacheInFlight = { tenant: db.tenantId, promise };
  return promise;
}

/** A substring search falls back to this many recent bills, not the whole shop's history. */
const INVOICE_FALLBACK_LIMIT = 2_000;

async function invoicesFor(db: BikriDb): Promise<InvoiceRow[]> {
  if (
    invoiceCache !== null &&
    invoiceCache.tenant === db.tenantId &&
    Date.now() - invoiceCache.at < CACHE_TTL_MS
  )
    return invoiceCache.rows;
  if (invoiceInFlight?.tenant === db.tenantId) return invoiceInFlight.promise;
  let promise!: Promise<InvoiceRow[]>;
  promise = (async () => {
    const rows = (
      await db.sales
        .orderBy('created_at')
        .reverse()
        .limit(INVOICE_FALLBACK_LIMIT)
        .toArray()
    ).map((row) => prepareInvoice(row as RawInvoiceRow));
    invoiceCache = { tenant: db.tenantId, at: Date.now(), rows };
    return rows;
  })().finally(() => {
    if (invoiceInFlight?.promise === promise) invoiceInFlight = null;
  });
  invoiceInFlight = { tenant: db.tenantId, promise };
  return promise;
}

/** Tests and "leave shop" clear the session cache. */
export function clearSearchCache(): void {
  cache = null;
  cacheInFlight = null;
  invoiceCache = null;
  invoiceInFlight = null;
}

export function clearCatalogueSearchCache(): void {
  cache = null;
  cacheInFlight = null;
}

export function clearInvoiceSearchCache(): void {
  invoiceCache = null;
  invoiceInFlight = null;
}

const CATALOGUE_TABLES = new Set(['products', 'product_barcodes', 'customers']);
const INVOICE_TABLES = new Set(['sales', 'refunds', 'sale_voids']);

// A product/customer/sale written on this device must be searchable immediately. A sale
// only changes the invoice-number fallback; it must not evict the 5k products/customers
// cache that every keystroke reads.
onLocalWrite((_count, tables) => {
  let catalogue = false;
  let invoice = false;
  for (const table of tables) {
    if (CATALOGUE_TABLES.has(table)) catalogue = true;
    if (INVOICE_TABLES.has(table)) invoice = true;
  }
  if (catalogue) clearCatalogueSearchCache();
  if (invoice) clearInvoiceSearchCache();
});

/** Product ids matching every word in the cached name/Urdu name/brand/SKU haystack. */
export async function searchProductIds(
  db: BikriDb,
  raw: string,
  limit: number,
): Promise<string[]> {
  const q = raw.trim().toLowerCase();
  if (q === '') return [];
  const words = q.split(/\s+/u);
  const data = await searchCache(db);
  const ids: string[] = [];
  for (const product of data.products) {
    if (product.deleted) continue;
    if (words.every((word) => product.haystack.includes(word))) {
      ids.push(product.id);
      if (ids.length >= limit) break;
    }
  }
  return ids;
}

/** Top-bar search (screens/04): name, SKU, barcode, phone or bill number; 5 hits per group. */
export async function searchAll(
  db: BikriDb,
  raw: string,
  scope?: {
    allDates: boolean;
    today: string;
    branchId?: string | null;
    includeCustomers?: boolean;
  },
): Promise<SearchHit[]> {
  const q = raw.trim().toLowerCase();
  if (q === '') return [];
  // 0300… and +92300… are the same number: drop a local leading 0.
  const digits = q.replace(/\D/gu, '').replace(/^0/u, '');
  const words = q.split(/\s+/u);
  const data = await searchCache(db);
  const trimmed = raw.trim();
  const barcodeHits =
    trimmed.length >= 3
      ? new Set(
          (await db.product_barcodes.where('barcode').equals(trimmed).toArray())
            .filter((b) => !b.deleted_at)
            .map((b) => String(b.product_id)),
        )
      : new Set<string>();
  const products: SearchHit[] = [];
  for (const p of data.products) {
    if (p.deleted) continue;
    if (
      words.every((word) => p.haystack.includes(word)) ||
      barcodeHits.has(p.id)
    ) {
      products.push({
        kind: 'product',
        id: p.id,
        title: p.name,
        detail: p.sku,
        price: p.price,
      });
      if (products.length === PER_GROUP) break;
    }
  }
  const customers: SearchHit[] = [];
  for (const c of scope?.includeCustomers === false ? [] : data.customers) {
    if (c.deleted) continue;
    if (
      c.searchName.includes(q) ||
      (digits.length >= 3 && c.searchDigits.includes(digits))
    ) {
      customers.push({
        kind: 'customer',
        id: c.id,
        title: c.name,
        detail: c.contactName
          ? `${c.contactName}${c.phone ? ` · ${c.phone}` : ''}`
          : c.phone,
      });
      if (customers.length === PER_GROUP) break;
    }
  }
  const billMatch = (row: InvoiceRow): boolean => {
    if (scope && !scope.allDates && String(row.business_date) !== scope.today)
      return false;
    if (
      scope?.branchId &&
      String(row.branch_id ?? '') !== String(scope.branchId)
    )
      return false;
    return row.searchInvoice.includes(q);
  };
  const bills: SearchHit[] = [];
  const seen = new Set<string>();
  const matchedBills: InvoiceRow[] = [];
  const addBill = (row: InvoiceRow) => {
    if (seen.has(row.id) || !billMatch(row)) return;
    seen.add(row.id);
    matchedBills.push(row);
  };
  // A typed prefix is the common case and uses the unique invoice index directly.
  const prefix = raw.trim().toUpperCase();
  if (prefix !== '') {
    for (const row of await db.sales
      .where('invoice_no')
      .startsWith(prefix)
      .limit(PER_GROUP * 8)
      .toArray())
      addBill(prepareInvoice(row as RawInvoiceRow));
  }
  if (matchedBills.length < PER_GROUP && /[\d-]/u.test(trimmed)) {
    for (const row of await invoicesFor(db)) addBill(row);
  }
  matchedBills.sort(
    (a, b) =>
      Number(b.created_at ?? 0) - Number(a.created_at ?? 0) ||
      String(b.id).localeCompare(String(a.id)),
  );
  for (const row of matchedBills.slice(0, PER_GROUP))
    bills.push({
      kind: 'bill',
      id: row.id,
      title: String(row.invoice_no),
      detail: String(row.business_date),
    });
  return [...products, ...customers, ...bills];
}
