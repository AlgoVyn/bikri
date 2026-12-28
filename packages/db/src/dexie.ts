import type { LedgerTable, MasterTable, OpRow } from '@bikri/core';
import Dexie, { type DexieOptions, type Table, type Transaction } from 'dexie';

/**
 * Till database (02 §3). One Dexie database per tenant, named `bikri-<tenant_id>` (D-073);
 * rows carry no tenant_id. Index strings list only indexed fields; Dexie stores every column.
 */
export const DEXIE_SCHEMA_V1 = {
  // master
  shop: 'id',
  branches: 'id, deleted_at',
  devices: 'id, branch_id',
  staff: 'id, active, deleted_at',
  categories: 'id, sort_order, deleted_at',
  products: 'id, sku, category_id, name_en, updated_at, deleted_at',
  product_barcodes: 'id, barcode, product_id, deleted_at',
  customers: 'id, name, phone, deleted_at',
  suppliers: 'id, name, deleted_at',
  expense_categories: 'id, code, sort_order',
  promises: 'id, customer_id, [status+promised_on]',
  sync_conflicts: 'id, row_id, at',
  // ledger
  sales:
    'id, &invoice_no, business_date, customer_id, created_at, [device_id+invoice_seq], status',
  sale_lines: 'id, sale_id, product_id',
  payments:
    'id, business_date, sale_id, [party_type+party_id], [device_id+created_at]',
  refunds: 'id, sale_id, business_date, [device_id+created_at]',
  refund_lines: 'id, refund_id, sale_line_id',
  sale_voids: 'id, &sale_id',
  ledger_entries: 'id, [party_type+party_id+created_at], source_id',
  stock_movements: 'id, [product_id+created_at], business_date',
  purchases: 'id, [supplier_id+created_at], business_date',
  purchase_lines: 'id, purchase_id, product_id',
  supplier_returns: 'id, [supplier_id+created_at], purchase_id, business_date',
  supplier_return_lines: 'id, return_id, product_id, purchase_line_id',
  expenses: 'id, business_date, category_id, [device_id+created_at]',
  cash_moves: 'id, [device_id+created_at]',
  day_closes: 'id, [device_id+period_end], business_date',
  audit_log: 'id, [entity+entity_id], created_at',
  // local-only
  outbox: '++seq, &op_id, status, created_at, [tbl+row_id]',
  kv: 'key',
  carts: 'id',
  held_bills: 'id, created_at',
  file_queue: '++id, status',
  print_jobs: 'id, status, created_at',
  stock_levels: 'product_id',
  party_balances: '[party_type+party_id]',
  pull_shadow: '[tbl+id]',
} as const;

/** Local-only index additions (print history by document); upgrades existing tills in place. */
export const DEXIE_SCHEMA_V2 = {
  ...DEXIE_SCHEMA_V1,
  print_jobs: 'id, sale_id, refund_id, status, created_at',
} as const;

/** Performance additions: reversal lookup and print history by every document type. */
export const DEXIE_SCHEMA_V3 = {
  ...DEXIE_SCHEMA_V2,
  expenses:
    'id, business_date, category_id, [device_id+created_at], reverses_id',
  print_jobs:
    'id, sale_id, refund_id, day_close_id, supplier_return_id, status, created_at',
} as const;

/**
 * V4 indexes `stock_movements` by its document. A refund/void asks "which products did this
 * sale move?"; without the index that scan reads every movement the shop has ever written
 * while the write transaction holds 14+ stores.
 */
export const DEXIE_SCHEMA_V4 = {
  ...DEXIE_SCHEMA_V3,
  stock_movements:
    'id, [product_id+created_at], [ref_type+ref_id], business_date',
} as const;

/**
 * V5 adds the outbox scan index. `pushAll` needs the oldest pending ops; without
 * `[status+seq]` it loads and sorts every pending row (full payloads) on every round.
 */
export const DEXIE_SCHEMA_V5 = {
  ...DEXIE_SCHEMA_V4,
  outbox: '++seq, &op_id, status, [status+seq], created_at, [tbl+row_id]',
} as const;

/**
 * V6 indexes the local-only logs by age. The daily retention pass deletes completed print
 * jobs and failed uploads older than their window; without these indexes it loaded every
 * done job and every failed blob to filter in memory.
 */
export const DEXIE_SCHEMA_V6 = {
  ...DEXIE_SCHEMA_V5,
  file_queue: '++id, status, created_at',
  print_jobs:
    'id, sale_id, refund_id, day_close_id, supplier_return_id, status, [status+created_at], created_at',
} as const;

/**
 * V7 denormalises the sale's business date onto its lines. Home's today summary, the
 * 30-day best sellers, Sales search and product detail need lines for a date range;
 * without this index they scanned every line the shop had ever written.
 */
export const DEXIE_SCHEMA_V7 = {
  ...DEXIE_SCHEMA_V6,
  sale_lines:
    'id, sale_id, product_id, business_date, [product_id+business_date]',
  // `refreshPromises` reads the customer payments since the earliest open promise in
  // one range instead of one ledger query per customer.
  payments:
    'id, business_date, sale_id, [party_type+party_id], [device_id+created_at], created_at',
  // Statement pages read the latest rows for one party by business date; the old
  // index only ordered by created_at, so a range/page could not be pushed down.
  ledger_entries:
    'id, [party_type+party_id+created_at], [party_type+party_id+business_date+created_at], source_id',
} as const;

/**
 * V8 adds bundles: the {@link MasterRow} kind index, the fixed recipe table and the
 * bundle id on sale lines. Every existing product row is backfilled to `simple` because
 * an indexed field must exist on every row.
 */
export const DEXIE_SCHEMA_V8 = {
  ...DEXIE_SCHEMA_V7,
  products: 'id, sku, category_id, name_en, updated_at, deleted_at, kind',
  bundle_items: 'id, bundle_id, component_product_id, deleted_at',
  sale_lines:
    'id, sale_id, product_id, business_date, bundle_id, [product_id+business_date]',
} as const;

/**
 * V9 indexes the Home attention probes and the promise/print pickers. The previous
 * passes fixed the `anyOf` shape; these avoid reading every product, customer and
 * conflict row when only the flagged ones matter (D-231).
 */
export const DEXIE_SCHEMA_V9 = {
  ...DEXIE_SCHEMA_V8,
  products:
    'id, sku, category_id, name_en, updated_at, deleted_at, kind, track_stock',
  customers: 'id, name, phone, deleted_at, credit_limit',
  sync_conflicts: 'id, row_id, at, resolution',
} as const;

/**
 * V10 denormalises the refund's business date onto its lines. Reports count refunds on
 * their own date; with only `refund_id`/`sale_line_id` indexes a busy range above the old
 * key threshold fell back to scanning every refund line the shop had ever written.
 */
export const DEXIE_SCHEMA_V10 = {
  ...DEXIE_SCHEMA_V9,
  refund_lines: 'id, refund_id, sale_line_id, business_date',
} as const;

/**
 * V11 adds the bundle+date index (a bundle's 14-day chart no longer scans every
 * component line ever sold) and backfills `party_balances.last_payment_at` for the
 * chase list. Both are local caches; no server schema changes.
 */
export const DEXIE_SCHEMA_V11 = {
  ...DEXIE_SCHEMA_V10,
  sale_lines:
    'id, sale_id, product_id, business_date, bundle_id, [product_id+business_date], [bundle_id+business_date]',
  // Restore recovery reads ledger rows created since the restore point; without a
  // created_at index it had to load every sale line/movement/ledger row.
  refunds: 'id, sale_id, business_date, [device_id+created_at], created_at',
  sale_voids: 'id, &sale_id, created_at',
  ledger_entries:
    'id, [party_type+party_id+created_at], [party_type+party_id+business_date+created_at], source_id, created_at',
  stock_movements:
    'id, [product_id+created_at], [ref_type+ref_id], business_date, created_at',
  purchases: 'id, [supplier_id+created_at], business_date, created_at',
  supplier_returns:
    'id, [supplier_id+created_at], purchase_id, business_date, created_at',
  expenses:
    'id, business_date, category_id, [device_id+created_at], reverses_id, created_at',
  cash_moves: 'id, [device_id+created_at], created_at',
  day_closes: 'id, [device_id+period_end], business_date, created_at',
} as const;

/**
 * V12 removes indexes no query uses (and three prefix indexes already covered by a
 * compound one), and adds the compound indexes the remaining scans need. Dropping an
 * index is local-only; IndexedDB rebuilds the rest from stored rows.
 */
// `file_queue.status` stays as a standalone index: a compound `[status+created_at]`
// index omits rows that have no `created_at`, and an old queued upload would vanish
// from `.where('status')`. `sale_lines.bundle_id` has no such caller and is dropped in V14.
export const DEXIE_SCHEMA_V12 = {
  ...DEXIE_SCHEMA_V11,
  products: 'id, sku, category_id, deleted_at, track_stock',
  customers: 'id, phone, credit_limit',
  suppliers: 'id',
  sales:
    'id, &invoice_no, business_date, created_at, [device_id+invoice_seq], status',
  sale_lines:
    'id, sale_id, business_date, bundle_id, [product_id+business_date], [bundle_id+business_date]',
  sale_voids: 'id, &sale_id, created_at, business_date',
  purchase_lines: 'id, purchase_id',
  supplier_return_lines: 'id, return_id, purchase_line_id',
  expenses:
    'id, business_date, [device_id+created_at], reverses_id, created_at',
  ledger_entries:
    'id, [party_type+party_id+created_at], [party_type+party_id+business_date+created_at], created_at',
  outbox: '++seq, &op_id, [status+seq], created_at, [tbl+row_id]',
  file_queue: '++id, status, created_at, [status+created_at]',
  print_jobs:
    'id, sale_id, refund_id, day_close_id, supplier_return_id, [status+created_at], created_at',
  sync_conflicts: 'id, resolution',
} as const;

/** V14 drops the unused standalone `sale_lines.bundle_id` index (the compound index remains). */
export const DEXIE_SCHEMA_V14 = {
  ...DEXIE_SCHEMA_V12,
  // `tx_id` lets discardFailed read one rejected transaction instead of the whole queue.
  outbox: '++seq, &op_id, tx_id, [status+seq], created_at, [tbl+row_id]',
  sale_lines:
    'id, sale_id, business_date, [product_id+business_date], [bundle_id+business_date]',
} as const;

/** V15 drops `outbox.created_at`; every outbox read uses seq/status/tbl. */
export const DEXIE_SCHEMA_V15 = {
  ...DEXIE_SCHEMA_V14,
  outbox: '++seq, &op_id, tx_id, [status+seq], [tbl+row_id]',
} as const;

/** V16 adds quotations and the quotation print-job document id (D-305). */
export const DEXIE_SCHEMA_V16 = {
  ...DEXIE_SCHEMA_V15,
  quotations:
    'id, &quote_no, business_date, customer_id, [status+valid_until], converted_sale_id',
  quotation_lines: 'id, quote_id, product_id',
  print_jobs:
    'id, sale_id, refund_id, quotation_id, day_close_id, supplier_return_id, [status+created_at], created_at',
} as const;

/** V17 adds the quote-sequence compound index and drops two unqueried quote indexes (CORE-L1). */
export const DEXIE_SCHEMA_V17 = {
  ...DEXIE_SCHEMA_V16,
  quotations:
    'id, &quote_no, business_date, [device_id+quote_seq], [status+valid_until], converted_sale_id, [status+converted_at], [status+cancelled_at]',
  quotation_lines: 'id, quote_id',
} as const;

/**
 * V18 is the 27 Nov performance-review cleanup (D-308). It drops indexes with no
 * `.where` caller, adds the conflict lookup used by bill detail, and backfills the
 * supplier last-delivery date onto `party_balances` so the supplier list never scans
 * lifetime purchases. Local schema/cache only: no server or wire change.
 */
export const DEXIE_SCHEMA_V18 = {
  ...DEXIE_SCHEMA_V17,
  product_barcodes: 'id, barcode, product_id',
  bundle_items: 'id, bundle_id, component_product_id',
  payments: 'id, business_date, sale_id, [device_id+created_at], created_at',
  supplier_returns: 'id, purchase_id, business_date, created_at',
  file_queue: '++id, status, [status+created_at]',
  // Bill detail resolves conflicts from the document/line ids it already loaded. For a
  // bill, the server writes the conflicted refund/refund-line/void id to `row_id`, never
  // the sale id; `[tbl+row_id]` keeps those lookups bounded and collision-safe.
  sync_conflicts: 'id, resolution, [tbl+row_id]',
} as const;

/** Latest local schema, for diagnostics and tests (D-320). */
export const DEXIE_SCHEMA_VERSION = 23;

/**
 * V19 adds `sales.[device_id+created_at]` so a day close reads only its till's bills
 * instead of every till's sales for the period (M17). Local index only; the wire
 * schema is unchanged.
 */
export const DEXIE_SCHEMA_V19 = {
  ...DEXIE_SCHEMA_V18,
  sales:
    'id, &invoice_no, business_date, created_at, [device_id+invoice_seq], status, [device_id+created_at]',
} as const;

/**
 * V20 separates sync runtime keys from user settings. `last_sync_at`/`last_pull_at`
 * are written on every sync cycle; keeping them next to `kv` settings made every
 * idle poll invalidate live queries that only read a setting (H8).
 */
export const DEXIE_SCHEMA_V20 = {
  ...DEXIE_SCHEMA_V19,
  kv_runtime: 'key',
} as const;

/**
 * V21 is a data-only repair for cache rows written by v1.2.13–v1.2.16: non-sale
 * movements stamped `null` on legacy `last_sold_date` values, and the report backfill
 * race could clobber `on_hand_milli`. Recompute on-hand from `stock_movements` and clear
 * the date once; `slowMoversReport` rebuilds it from non-voided `sale_lines` on the next
 * report. No index or wire change.
 */
export const DEXIE_SCHEMA_V21 = DEXIE_SCHEMA_V20;

/**
 * V22 (7 Dec performance review, H11/L5) adds `payments.[purpose+created_at]`,
 * `sales.[branch_id+business_date]`, and `sales.[device_id+business_date]`, and drops
 * 7 small-table indexes (`branches.deleted_at`, `devices.branch_id`, `staff.active`,
 * `staff.deleted_at`, `categories.deleted_at`, `expense_categories.{code,sort_order}`).
 * Local-only index upgrade: no row rewrite, no server or wire change.
 */
export const DEXIE_SCHEMA_V22 = {
  ...DEXIE_SCHEMA_V21,
  branches: 'id',
  devices: 'id',
  staff: 'id',
  categories: 'id, sort_order',
  expense_categories: 'id',
  payments:
    'id, business_date, sale_id, [device_id+created_at], created_at, [purpose+created_at]',
  sales:
    'id, &invoice_no, business_date, created_at, [device_id+invoice_seq], status, [device_id+created_at], [branch_id+business_date], [device_id+business_date]',
} as const;

/**
 * V23 (28 Dec performance review, H12) denormalises the refunded sale line's
 * `product_id` and `bundle_id` onto `refund_lines` and indexes
 * `[product_id+business_date]` / `[bundle_id+business_date]`, so Product detail
 * reads only this product's refunds in the 14-day chart window instead of scanning
 * every shop refund line and its original sale lines. The upgrade backfills both
 * local-only columns from `sale_lines`.
 */
export const DEXIE_SCHEMA_V23 = {
  ...DEXIE_SCHEMA_V22,
  refund_lines:
    'id, refund_id, sale_line_id, business_date, product_id, bundle_id, [product_id+business_date], [bundle_id+business_date]',
} as const;

export type DexieTableName = keyof typeof DEXIE_SCHEMA_V23;

export const LOCAL_ONLY_TABLES = [
  'outbox',
  'kv',
  'kv_runtime',
  'carts',
  'held_bills',
  'file_queue',
  'print_jobs',
  'stock_levels',
  'party_balances',
  'pull_shadow',
] as const satisfies readonly DexieTableName[];

/** Database name for a tenant (D-073). */
export function tenantDbName(tenantId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) {
    throw new Error(`invalid tenant id '${tenantId}'`);
  }
  return `bikri-${tenantId}`;
}

/** Any synced row: ULID id plus columns named as in 02 §2 (no tenant_id). */
export type SyncedRow = OpRow & { id: string };

export type MasterRow = SyncedRow & {
  created_at: number;
  updated_at: number;
  deleted_at?: number | null;
  /** Last server revision seen; 0 until the row has been pushed and pulled back. */
  rev: number;
  updated_by?: string | null;
};

export type OutboxStatus = 'pending' | 'sending' | 'failed';

/** 02 §3.1 / 03 §3. */
export type OutboxEntry = {
  seq?: number;
  op_id: string;
  tx_id: string;
  tbl: MasterTable | LedgerTable;
  kind: 'insert' | 'upsert' | 'delete';
  row_id: string;
  row?: OpRow;
  base_rev?: number;
  changed_fields?: string[];
  /** Delete ops: who deleted (the server checks the permission, D-104). */
  updated_by?: string | null;
  created_at: number;
  status: OutboxStatus;
  /** When a push claimed this row. A later push reclaims it: an unfinished claim may be
   * left by a reload, a closed tab or a stopped engine, and later ops must not overtake it. */
  sending_at?: number;
  /** When this op was first sent to the server. Such an op is never coalesced: its old op id
   * may already be in `applied_tx`, so only a fresh op id can safely carry a newer edit. */
  sent_at?: number;
  /** Token of the tab/claim that owns this sending row; a late response must match it. */
  claim_token?: string;
  attempts: number;
  last_error?: string;
  /** Local-only marker for rows re-queued by restore recovery. */
  recovery?: boolean;
  /** Owner-approved retry of this sale. Kept across lost push responses. */
  sale_recovery?: { approved_by: string; rejected_op_ids: string[] };
};

export type KvRow = { key: string; value: unknown };
export type StockLevel = {
  product_id: string;
  on_hand_milli: number;
  /** Latest non-voided sale business date (local cache; missing on pre-v1.2.13 rows). */
  last_sold_date?: string | null;
};
export type PartyType = 'customer' | 'supplier';
export type PartyBalance = {
  party_type: PartyType;
  party_id: string;
  balance: number;
  last_activity_at: number;
  oldest_unpaid_at: number | null;
  /** When the party last made a customer/supplier payment (local cache, V11). */
  last_payment_at?: number | null;
  /** Latest supplier delivery business date (local cache, V18; supplier rows only). */
  last_delivery_date?: string | null;
};

export type CartLine = {
  key: string;
  product_id: string | null;
  name: string;
  /** Urdu name snapshot for the live cart; receipts keep the sold name snapshot. */
  name_ur?: string;
  sku: string;
  qty_milli: number;
  unit_price: number;
  discount_type?: 'amount' | 'percent';
  discount_value: number;
  unit_cost: number;
  image_key?: string;
  /** Product price when added; `unit_price` below it is a price override (screens/05). */
  list_price?: number;
  /** Serial no / IMEI (0–60 chars). A line with a note never merges. */
  note?: string;
  track_stock?: 0 | 1;
  unit?: string;
  /** Bundle snapshot; set together on every component line of one bundle group. */
  bundle_id?: string;
  bundle_group?: string;
  bundle_name?: string;
  bundle_name_ur?: string;
  bundle_qty?: number;
  /** Effective bundle price in the cart (can be edited at Sell). */
  bundle_price?: number;
  /** Bundle shelf price when it was added; a lower `bundle_price` is an override. */
  bundle_list_price?: number;
  /** Price after a manual price edit, before any discount. */
  bundle_base_price?: number;
  /** Sell-time group discount; `bundle_price` already holds the net group price. */
  bundle_discount_type?: 'amount' | 'percent';
  bundle_discount_value?: number;
  bundle_component_qty_milli?: number;
};

/**
 * A manager approval given on this cart (05 §4.1); written to audit_log with the sale.
 * The bound fields make the approval apply only to the cart/amount it was given for:
 * changing the lines, discount, customer or price asks for a fresh PIN.
 */
export type CartOverride = {
  permission: string;
  approved_by: string;
  approved_at?: number;
  /** `cartSignature` of the cart at approval time (all permissions except catalog.edit). */
  bound_cart?: string;
  /** The udhaar part the manager approved (udhaar.hard_limit). */
  bound_udhaar?: number;
  /** Line key and price approved for a below-list price (catalog.edit). */
  bound_line?: string;
  bound_price?: number;
};

/** A cart opened by "Void & reissue": on payment the old bill is voided in the same action. */
export type CartReissue = { sale_id: string; void_id: string; reason: string };

/**
 * A cart opened by "Record a past sale" (owner-only): the sale is written on this device,
 * with the chosen business date and the attributed cashier (D-173).
 */
export type CartBackdate = {
  business_date: string;
  staff_id: string;
  reason: string;
};

/**
 * A cart opened in quotation mode (D-305). `new` creates a quote on save; `edit`
 * updates an existing open quote; `convert` is a sale started from a quote and marks
 * it converted in the same transaction.
 */
export type CartQuote = {
  quote_id: string | null;
  quote_no: string | null;
  valid_until: string | null;
  terms: string;
  mode: 'new' | 'edit' | 'convert';
  /** Digest of the quote header/lines when edit mode loaded, for stale-save detection. */
  base_signature?: string;
};

export type Cart = {
  id: 'c1' | 'c2' | 'c3';
  customer_id?: string | null;
  lines: CartLine[];
  bill_discount?: { type: 'amount' | 'percent'; value: number } | null;
  note: string;
  updated_at: number;
  overrides?: CartOverride[];
  reissue?: CartReissue | null;
  backdate?: CartBackdate | null;
  quote?: CartQuote | null;
};

export type HeldBill = Omit<Cart, 'id'> & {
  id: string;
  held_at: number;
  held_by: string;
  label: string;
  created_at: number;
};

export type PrintJob = {
  id: string;
  sale_id?: string;
  refund_id?: string;
  quotation_id?: string;
  day_close_id?: string;
  supplier_return_id?: string;
  kind:
    | 'sale'
    | 'refund'
    | 'void'
    | 'quotation'
    | 'test'
    | 'day_close'
    | 'statement'
    | 'supplier';
  status: 'queued' | 'printing' | 'done' | 'failed';
  /** Set when a print starts; used to recover a tab that closed mid-print. */
  started_at?: number;
  error?: string;
  /** Prints "REPRINT" under the title (screens/07 AC 3). */
  reprint?: boolean;
  /** Manual sale printing never opens the drawer, even for the first printed copy. */
  suppress_drawer?: boolean;
  /** Queue completion is not proof of print when the browser opened a dialog. */
  completed_via?: 'system_dialog' | 'printer';
  created_at: number;
};

export type FileQueueEntry = {
  id?: number;
  kind: 'product_image' | 'logo';
  target_id: string;
  blob: Blob;
  sha256: string;
  /** The staff member who chose the file; the server checks their permission. */
  staff_id?: string | null;
  status: 'pending' | 'uploading' | 'failed';
  /** When the file was queued; the daily retention pass trims old failures. */
  created_at?: number;
};

type Rows<T> = Table<T, string>;

/**
 * Repairs refund lines stored without the till-only `business_date` (a V10 column).
 * A line pulled on the same page as its refund, or replayed from the outbox, could
 * miss it; without the date the range indexes silently drop it from reports.
 */
async function backfillRefundLineDates(tx: Transaction): Promise<void> {
  const dates = new Map<string, string>();
  await (tx.table('refunds') as Table<Record<string, unknown>, string>).each(
    (refund) => {
      const id = refund.id;
      const date = refund.business_date;
      if (typeof id === 'string' && typeof date === 'string')
        dates.set(id, date);
    },
  );
  if (dates.size === 0) return;
  await (tx.table('refund_lines') as Table<Record<string, unknown>, string>)
    .toCollection()
    .modify((line) => {
      if (typeof line.business_date === 'string' && line.business_date !== '')
        return;
      const date = dates.get(String(line.refund_id));
      if (date !== undefined) line.business_date = date;
    });
}

/**
 * Backfills the V18 supplier last-delivery cache from the stored purchases. The supplier
 * list used to scan every purchase on a cache miss; keeping the latest business date on
 * `party_balances` makes that a single indexed read of the cache it already loads.
 * A supplier whose purchases are all free (no ledger row) still gets a zero-balance row so
 * the list keeps showing its latest delivery.
 */
async function backfillSupplierDeliveryDates(tx: Transaction): Promise<void> {
  const latest = new Map<string, string>();
  await (tx.table('purchases') as Table<Record<string, unknown>, string>).each(
    (purchase) => {
      const supplierId = purchase.supplier_id;
      const date = purchase.business_date;
      if (
        typeof supplierId !== 'string' ||
        supplierId === '' ||
        typeof date !== 'string' ||
        date === ''
      )
        return;
      if (date > (latest.get(supplierId) ?? '')) latest.set(supplierId, date);
    },
  );
  if (latest.size === 0) return;
  const balances = tx.table('party_balances') as Table<
    Record<string, unknown>,
    [string, string]
  >;
  const seen = new Set<string>();
  await balances.toCollection().modify((row) => {
    if (row.party_type !== 'supplier') return;
    const supplierId = String(row.party_id);
    const date = latest.get(supplierId);
    if (date === undefined) return;
    seen.add(supplierId);
    const current =
      typeof row.last_delivery_date === 'string' ? row.last_delivery_date : '';
    if (current < date) row.last_delivery_date = date;
  });
  const missing = [...latest].filter(([supplierId]) => !seen.has(supplierId));
  if (missing.length === 0) return;
  await balances.bulkPut(
    missing.map(([party_id, last_delivery_date]) => ({
      party_type: 'supplier',
      party_id,
      balance: 0,
      last_activity_at: 0,
      oldest_unpaid_at: null,
      last_payment_at: null,
      last_delivery_date,
    })),
  );
}

/** Runtime sync keys that must not share a store with user settings (D-320/H8). */
export const KV_RUNTIME_KEYS = [
  'last_sync_at',
  'last_pull_at',
  'last_push_at',
  'clock_skew_ms',
] as const;

async function moveRuntimeKv(tx: Transaction): Promise<void> {
  const kv = tx.table('kv') as Table<KvRow, string>;
  const runtime = tx.table('kv_runtime') as Table<KvRow, string>;
  for (const key of KV_RUNTIME_KEYS) {
    const row = await kv.get(key);
    if (row === undefined) continue;
    await runtime.put(row);
    await kv.delete(key);
  }
}

/** V23 also finishes the snapshot checkpoint move to runtime storage (M14). */
async function moveSnapshotState(tx: Transaction): Promise<void> {
  const kv = tx.table('kv') as Table<KvRow, string>;
  const runtime = tx.table('kv_runtime') as Table<KvRow, string>;
  const row = await kv.get('snapshot_state');
  if (row === undefined) return;
  if ((await runtime.get('snapshot_state')) === undefined)
    await runtime.put(row);
  await kv.delete('snapshot_state');
}

/** V21 repairs stock balances and clears the slow-mover date cache for a backfill. */
async function repairStockCache(tx: Transaction): Promise<void> {
  const stock = new Map<string, number>();
  await (
    tx.table('stock_movements') as Table<Record<string, unknown>, string>
  ).each((movement) => {
    const id = movement.product_id;
    if (typeof id !== 'string' || id === '') return;
    stock.set(id, (stock.get(id) ?? 0) + Number(movement.qty_delta_milli ?? 0));
  });
  const levels = tx.table('stock_levels') as Table<StockLevel, string>;
  const existing = await levels.toArray();
  const seen = new Set<string>();
  const next: StockLevel[] = existing.map((level) => {
    seen.add(level.product_id);
    return {
      product_id: level.product_id,
      on_hand_milli: stock.get(level.product_id) ?? 0,
    };
  });
  // A movement can exist without its derived level after an interrupted cache write.
  // Insert the missing rows so the one-time repair is complete; `last_sold_date` stays
  // absent so `slowMoversReport` backfills it from non-voided sale lines.
  for (const [product_id, on_hand_milli] of stock) {
    if (!seen.has(product_id)) next.push({ product_id, on_hand_milli });
  }
  if (next.length > 0) await levels.bulkPut(next);
}

/** V23: copy product_id/bundle_id from each refund line's original sale line. */
async function backfillRefundLineProducts(tx: Transaction): Promise<void> {
  const lines = tx.table('refund_lines') as Table<
    Record<string, unknown>,
    string
  >;
  const saleLineIds = new Set<string>();
  await lines.toCollection().each((line) => {
    const id = line.sale_line_id;
    if (typeof id === 'string' && id !== '') saleLineIds.add(id);
  });
  if (saleLineIds.size === 0) return;
  const saleLines = new Map<string, Record<string, unknown>>();
  const saleTable = tx.table('sale_lines') as Table<
    Record<string, unknown>,
    string
  >;
  const ids = [...saleLineIds];
  for (let at = 0; at < ids.length; at += 500) {
    const rows = (await saleTable.bulkGet(ids.slice(at, at + 500))) as Array<
      Record<string, unknown> | undefined
    >;
    for (const row of rows)
      if (row && typeof row.id === 'string') saleLines.set(row.id, row);
  }
  await lines.toCollection().modify((line) => {
    const saleLine = saleLines.get(String(line.sale_line_id));
    if (!saleLine) return;
    line.product_id = saleLine.product_id ?? null;
    line.bundle_id = saleLine.bundle_id ?? null;
  });
}

export class BikriDb extends Dexie {
  readonly tenantId: string;
  shop!: Rows<MasterRow>;
  branches!: Rows<MasterRow>;
  devices!: Rows<SyncedRow>;
  staff!: Rows<MasterRow>;
  categories!: Rows<MasterRow>;
  products!: Rows<MasterRow>;
  bundle_items!: Rows<MasterRow>;
  product_barcodes!: Rows<MasterRow>;
  customers!: Rows<MasterRow>;
  suppliers!: Rows<MasterRow>;
  expense_categories!: Rows<MasterRow>;
  promises!: Rows<MasterRow>;
  quotations!: Rows<MasterRow>;
  quotation_lines!: Rows<MasterRow>;
  sync_conflicts!: Rows<SyncedRow>;
  sales!: Rows<SyncedRow>;
  sale_lines!: Rows<SyncedRow>;
  payments!: Rows<SyncedRow>;
  refunds!: Rows<SyncedRow>;
  refund_lines!: Rows<SyncedRow>;
  sale_voids!: Rows<SyncedRow>;
  ledger_entries!: Rows<SyncedRow>;
  stock_movements!: Rows<SyncedRow>;
  purchases!: Rows<SyncedRow>;
  purchase_lines!: Rows<SyncedRow>;
  supplier_returns!: Rows<SyncedRow>;
  supplier_return_lines!: Rows<SyncedRow>;
  expenses!: Rows<SyncedRow>;
  cash_moves!: Rows<SyncedRow>;
  day_closes!: Rows<SyncedRow>;
  audit_log!: Rows<SyncedRow>;
  outbox!: Table<OutboxEntry, number>;
  kv!: Rows<KvRow>;
  kv_runtime!: Rows<KvRow>;
  carts!: Rows<Cart>;
  held_bills!: Rows<HeldBill>;
  file_queue!: Table<FileQueueEntry, number>;
  print_jobs!: Rows<PrintJob>;
  stock_levels!: Rows<StockLevel>;
  party_balances!: Table<PartyBalance, [PartyType, string]>;
  pull_shadow!: Table<
    {
      tbl: string;
      id: string;
      row: OpRow;
      /** `server` shadows must be applied when the local op settles; `local` ones are restore points. */
      source?: 'local' | 'server';
    },
    [string, string]
  >;

  constructor(tenantId: string, options?: DexieOptions) {
    super(tenantDbName(tenantId), options);
    this.tenantId = tenantId;
    this.version(1).stores(DEXIE_SCHEMA_V1);
    this.version(2).stores(DEXIE_SCHEMA_V2);
    this.version(3).stores(DEXIE_SCHEMA_V3);
    this.version(4).stores(DEXIE_SCHEMA_V4);
    this.version(5).stores(DEXIE_SCHEMA_V5);
    this.version(6).stores(DEXIE_SCHEMA_V6);
    this.version(7)
      .stores(DEXIE_SCHEMA_V7)
      .upgrade(async (tx) => {
        // One-time local backfill for a V6 database. New rows carry the date from the
        // sale write; pulled rows carry it from the server. Stream the sales instead of
        // materialising a multi-year shop in one array while the upgrade transaction
        // holds every store.
        const dates = new Map<string, string>();
        await (
          tx.table('sales') as Table<Record<string, unknown>, string>
        ).each((sale) => {
          const id = sale.id;
          const date = sale.business_date;
          if (typeof id === 'string' && typeof date === 'string')
            dates.set(id, date);
        });
        const lines = tx.table('sale_lines') as Table<
          Record<string, unknown>,
          string
        >;
        await lines.toCollection().modify((line) => {
          if (
            typeof line.business_date === 'string' &&
            line.business_date !== ''
          )
            return;
          const date = dates.get(String(line.sale_id));
          if (date !== undefined) line.business_date = date;
        });
      });
    this.version(8)
      .stores(DEXIE_SCHEMA_V8)
      .upgrade(async (tx) => {
        const products = tx.table('products') as Table<
          Record<string, unknown>,
          string
        >;
        await products.toCollection().modify((product) => {
          if (typeof product.kind !== 'string' || product.kind === '')
            product.kind = 'simple';
        });
      });
    // V9 only adds indexes; IndexedDB backfills them from the stored rows.
    this.version(9).stores(DEXIE_SCHEMA_V9);
    this.version(10)
      .stores(DEXIE_SCHEMA_V10)
      .upgrade((tx) => backfillRefundLineDates(tx));
    this.version(11)
      .stores(DEXIE_SCHEMA_V11)
      .upgrade(async (tx) => {
        // Backfill the chase list's last customer payment from the ledger cache's
        // source. A payment row always has a matching ledger entry.
        const last = new Map<string, number>();
        await (
          tx.table('ledger_entries') as Table<Record<string, unknown>, string>
        ).each((entry) => {
          if (entry.source_type !== 'payment') return;
          const key = `${String(entry.party_type)}\u0000${String(entry.party_id)}`;
          const at = Number(entry.created_at ?? 0);
          if (at > (last.get(key) ?? 0)) last.set(key, at);
        });
        if (last.size === 0) return;
        await (
          tx.table('party_balances') as Table<Record<string, unknown>, string>
        )
          .toCollection()
          .modify((row) => {
            const at = last.get(
              `${String(row.party_type)}\u0000${String(row.party_id)}`,
            );
            if (at !== undefined) row.last_payment_at = at;
          });
      });
    // V12 only removes/adds indexes; IndexedDB rebuilds them from stored rows.
    this.version(12).stores(DEXIE_SCHEMA_V12);
    // V13 repairs refund lines that were pulled (or replayed) without the V10
    // business_date; the schema is unchanged.
    this.version(13)
      .stores(DEXIE_SCHEMA_V12)
      .upgrade((tx) => backfillRefundLineDates(tx));
    // V14 only drops an unused index; IndexedDB rebuilds the store from stored rows.
    this.version(14).stores(DEXIE_SCHEMA_V14);
    // V15 drops the unused outbox.created_at index (an index-only upgrade).
    this.version(15).stores(DEXIE_SCHEMA_V15);
    // V16 adds quotations and the quotation print-job id (D-305).
    this.version(16).stores(DEXIE_SCHEMA_V16);
    // V17 adds `[device_id+quote_seq]` and drops two unqueried quote indexes (CORE-L1).
    this.version(17).stores(DEXIE_SCHEMA_V17);
    // V18 drops unqueried indexes, adds the bill-conflict lookup and backfills supplier
    // last-delivery dates (D-308).
    this.version(18)
      .stores(DEXIE_SCHEMA_V18)
      .upgrade((tx) => backfillSupplierDeliveryDates(tx));
    // V19 is an index-only addition for the day-close device scan (M17).
    this.version(19).stores(DEXIE_SCHEMA_V19);
    // V20 moves sync runtime keys out of `kv` so an idle poll no longer invalidates
    // setting live queries; the upgrade copies the existing values (H8).
    this.version(20)
      .stores(DEXIE_SCHEMA_V20)
      .upgrade((tx) => moveRuntimeKv(tx));
    // V21 repairs pre-v1.2.17 stock/dates once; the report backfills dates on demand.
    this.version(21)
      .stores(DEXIE_SCHEMA_V21)
      .upgrade((tx) => repairStockCache(tx));
    // V22 adds hot compound indexes and drops 7 unqueried small-table indexes.
    this.version(22).stores(DEXIE_SCHEMA_V22);
    // V23 denormalises refund line product/bundle ids for Product detail refunds
    // and moves the snapshot checkpoint out of user settings.
    this.version(DEXIE_SCHEMA_VERSION)
      .stores(DEXIE_SCHEMA_V23)
      .upgrade(async (tx) => {
        await backfillRefundLineProducts(tx);
        await moveSnapshotState(tx);
      });
  }
}

/** Opens (creating if needed) the database of one tenant. */
export function openTenantDb(
  tenantId: string,
  options?: DexieOptions,
): BikriDb {
  return new BikriDb(tenantId, options);
}

/** Deletes a tenant's local database ("Leave this shop", T-034). */
export function deleteTenantDb(
  tenantId: string,
  options?: DexieOptions,
): Promise<void> {
  return new Dexie(tenantDbName(tenantId), options).delete();
}

/**
 * Empties a tenant's local database without deleting it. `indexedDB.deleteDatabase`
 * waits forever while another tab still holds a connection; clearing every store gives
 * the same privacy result (no sales, customers, PIN hashes or cached photos readable)
 * without blocking a handover or re-enrolment on a shared tablet.
 */
export async function clearTenantDb(
  tenantId: string,
  options?: DexieOptions,
): Promise<void> {
  const db = openTenantDb(tenantId, options);
  try {
    await db.open();
    await db.transaction('rw', db.tables, async () => {
      for (const table of db.tables) await table.clear();
    });
  } finally {
    db.close();
  }
}
