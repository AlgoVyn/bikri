import {
  generateSku,
  isQtyUnit,
  parseMoneyToPaisa,
  parseQtyToMilli,
  qtyAllowsDecimals,
} from '@bikri/core';
import type { BikriDb, MasterRow, SyncedRow } from '@bikri/db';
import { csvCell } from '../lib/csv.ts';
import {
  type LedgerContext,
  openingMovementRow,
  prepareNewProduct,
} from './products.ts';
import {
  type AuditLogInput,
  auditLogMany,
  type WriteOptions,
  writeAction,
  writeScope,
} from './write.ts';

// Import spreadsheet (screens/08 § Import spreadsheet). Parsing of CSV / XLSX files happens in
// the UI (papaparse / read-excel-file, loaded on demand); this module works on a grid of strings.

export const TEMPLATE_COLUMNS = [
  'name_en',
  'name_ur',
  'category',
  'brand',
  'barcode',
  'sku',
  'price',
  'cost',
  'stock',
  'unit',
  'min_stock',
  'track_stock',
] as const;
export type ImportField = (typeof TEMPLATE_COLUMNS)[number];
export type Mapping = Partial<Record<ImportField, number>>;

export const MAX_IMPORT_ROWS = 5000;
/** Rows are grouped by their actual op cost; this is the hard ceiling per transaction. */
const MAX_IMPORT_OPS = 170;
export const MAX_NAME = 80;
/** Mirrors categories.name_en in the D1 schema. */
export const MAX_CATEGORY_NAME = 40;
/** Mirror `TEXT_CAPS.products` in `apps/api/src/sync/applyOpsCheck.ts`. */
const MAX_BRAND = 40;
const MAX_SKU = 40;
const MAX_UNIT = 16;
export const TEMPLATE_FILE = 'bikri-products-template.csv';

/**
 * Header names that map to each field, in English, Roman Urdu (common spellings) and Urdu
 * script, compared after `norm` (lower-case, no spaces, punctuation, brackets or a currency
 * suffix such as "(Rs)").
 */
const SYNONYMS: Record<ImportField, readonly string[]> = {
  name_en: [
    'nameen',
    'name',
    'productname',
    'product',
    'item',
    'itemname',
    'naam',
    'nam',
    'englishname',
    'naamenglish',
    'cheez',
    'cheezkanaam',
    'maalkanaam',
    'نام',
    'آئٹم',
    'چیز',
  ],
  name_ur: [
    'nameur',
    'urdu',
    'urduname',
    'urdunaam',
    'naamurdu',
    'urdumeinnaam',
    'اردونام',
    'ناماردو',
  ],
  category: [
    'category',
    'categoryname',
    'qisam',
    'qism',
    'group',
    'قسم',
    'کیٹیگری',
  ],
  brand: ['brand', 'company', 'make', 'kampani', 'برانڈ', 'کمپنی'],
  barcode: ['barcode', 'barcodes', 'ean', 'upc', 'barcod', 'بارکوڈ'],
  sku: ['sku', 'code', 'itemcode', 'productcode', 'کوڈ'],
  price: [
    'price',
    'saleprice',
    'sellingprice',
    'rate',
    'qeemat',
    'qimat',
    'keemat',
    'kimat',
    'qeematfarokht',
    'farokhtqeemat',
    'bechnekiqeemat',
    'retailprice',
    'قیمت',
    'قیمتفروخت',
    'ریٹ',
  ],
  cost: [
    'cost',
    'costprice',
    'purchaseprice',
    'laagat',
    'lagat',
    'buyprice',
    'khareed',
    'khareedqeemat',
    'qeematkhareed',
    'لاگت',
    'قیمتخرید',
    'خرید',
  ],
  stock: [
    'stock',
    'qty',
    'quantity',
    'openingstock',
    'onhand',
    'miqdar',
    'miqdaar',
    'tadaad',
    'tadad',
    'maal',
    'مقدار',
    'تعداد',
    'اسٹاک',
    'سٹاک',
  ],
  unit: ['unit', 'uom', 'ikai', 'اکائی', 'یونٹ'],
  min_stock: [
    'minstock',
    'lowstock',
    'minimum',
    'reorder',
    'alert',
    'lowstockalert',
    'kamazkam',
    'کمازکم',
  ],
  track_stock: ['trackstock', 'track'],
};

/** Lower-case letters and digits only (any script), without a currency suffix or BOM. */
const norm = (h: string) =>
  h
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/(?:rs|pkr|روپے)$/u, '');

/** The same without bracketed parts: "Qeemat (Rs)" → "qeemat". */
const normBare = (h: string) => norm(h.replace(/\([^)]*\)|\[[^\]]*\]/gu, ''));

/**
 * Matches headers to fields by English / Roman Urdu / Urdu names; each column used once.
 * Whole headers match first ("Naam (Urdu)" → name_ur), then without brackets.
 */
export function autoMap(headers: readonly string[]): Mapping {
  const mapping: Mapping = {};
  const used = new Set<number>();
  for (const form of [norm, normBare]) {
    for (const field of TEMPLATE_COLUMNS) {
      if (mapping[field] !== undefined) continue;
      const index = headers.findIndex(
        (h, i) => !used.has(i) && SYNONYMS[field].includes(form(h)),
      );
      if (index >= 0) {
        mapping[field] = index;
        used.add(index);
      }
    }
  }
  return mapping;
}

export function toCsv(rows: readonly (readonly string[])[]): string {
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** `bikri-products-template.csv`: the header and one example row. */
export function templateCsv(): string {
  return toCsv([
    [...TEMPLATE_COLUMNS],
    [
      'Type-C cable 1 m',
      'ٹائپ سی کیبل',
      'Cables',
      'Anker',
      '8901234567890',
      '',
      '450',
      '300',
      '20',
      'pc',
      '5',
      'yes',
    ],
  ]);
}

export type ErrorCode =
  | 'name_required'
  | 'name_too_long'
  | 'category_too_long'
  | 'brand_too_long'
  | 'sku_too_long'
  | 'unit_too_long'
  | 'price_required'
  | 'price_invalid'
  | 'cost_invalid'
  | 'stock_invalid'
  | 'unit_invalid'
  | 'unit_stock_fractional'
  | 'min_stock_invalid'
  | 'track_invalid'
  | 'barcode_length'
  | 'barcode_taken'
  | 'barcode_repeat'
  | 'sku_repeat'
  | 'sku_taken'
  | 'too_many_rows'
  | 'bundle_row';

export type RowError = {
  field: ImportField | 'row';
  code: ErrorCode;
  name?: string;
};

export type ParsedRow = {
  name_en: string;
  name_ur: string;
  category: string;
  brand: string;
  barcodes: string[];
  sku: string;
  price: number | null;
  cost: number | null;
  stock_milli: number | null;
  unit: string;
  /** The unit cell was filled (otherwise `unit` is the default `pc`). */
  unit_given: boolean;
  min_stock_milli: number | null;
  track_stock: boolean | null;
};

export type PreviewRow = {
  /** 1-based line in the sheet (the header is line 1). */
  line: number;
  cells: string[];
  action: 'new' | 'update' | 'error';
  productId: string | null;
  parsed: ParsedRow;
  errors: RowError[];
  /** Columns given for a matched product that the import does not apply. */
  ignored: ('stock' | 'cost')[];
};

export type ImportPreview = {
  headers: string[];
  rows: PreviewRow[];
  summary: { new: number; updates: number; errors: number };
};

/** Preview already scanned every product SKU; reuse it instead of a second full scan (M8). */
const previewUsedSkus = new WeakMap<ImportPreview, Set<string>>();

const TRUE = new Set(['1', 'yes', 'y', 'true', 'haan', 'han', 'ha']);
const FALSE = new Set(['0', 'no', 'n', 'false', 'nahin', 'nahi', 'na']);

function cellOf(
  cells: readonly string[],
  mapping: Mapping,
  field: ImportField,
): string {
  const index = mapping[field];
  return index === undefined ? '' : String(cells[index] ?? '').trim();
}

function parseRow(
  cells: readonly string[],
  mapping: Mapping,
  errors: RowError[],
): ParsedRow {
  const get = (f: ImportField) => cellOf(cells, mapping, f);
  const unitRaw = get('unit').toLowerCase();
  const unit = unitRaw || 'pc';
  if (!isQtyUnit(unit)) errors.push({ field: 'unit', code: 'unit_invalid' });
  const qty = (raw: string, field: ImportField, code: ErrorCode) => {
    if (!raw) return null;
    const v = parseQtyToMilli(raw, isQtyUnit(unit) ? unit : 'pc');
    if (v === null || v < 0) {
      errors.push({ field, code });
      return null;
    }
    return v;
  };
  const money = (raw: string, field: ImportField, code: ErrorCode) => {
    if (!raw) return null;
    const v = parseMoneyToPaisa(raw);
    if (v === null) {
      errors.push({ field, code });
      return null;
    }
    return v;
  };
  const trackRaw = get('track_stock').toLowerCase();
  let track: boolean | null = null;
  if (trackRaw) {
    if (TRUE.has(trackRaw)) track = true;
    else if (FALSE.has(trackRaw)) track = false;
    else errors.push({ field: 'track_stock', code: 'track_invalid' });
  }
  const barcodes = get('barcode')
    .split(';')
    .map((b) => b.trim())
    .filter(Boolean);
  for (const b of barcodes) {
    if (b.length < 3 || b.length > 64)
      errors.push({ field: 'barcode', code: 'barcode_length' });
  }
  const name = get('name_en');
  if (name.length > MAX_NAME)
    errors.push({ field: 'name_en', code: 'name_too_long' });
  const nameUr = get('name_ur');
  if (nameUr.length > MAX_NAME)
    errors.push({ field: 'name_ur', code: 'name_too_long' });
  const category = get('category');
  if (category.length > MAX_CATEGORY_NAME)
    errors.push({ field: 'category', code: 'category_too_long' });
  const brand = get('brand');
  if (brand.length > MAX_BRAND)
    errors.push({ field: 'brand', code: 'brand_too_long' });
  const sku = get('sku');
  if (sku.length > MAX_SKU) errors.push({ field: 'sku', code: 'sku_too_long' });
  // The whole chunk would fail on the Worker's `TEXT_CAPS.products`, not just this row.
  if (unit.length > MAX_UNIT)
    errors.push({ field: 'unit', code: 'unit_too_long' });
  return {
    name_en: name,
    name_ur: nameUr,
    category,
    brand,
    barcodes: [...new Set(barcodes)],
    sku,
    price: money(get('price'), 'price', 'price_invalid'),
    cost: money(get('cost'), 'cost', 'cost_invalid'),
    stock_milli: qty(get('stock'), 'stock', 'stock_invalid'),
    unit,
    unit_given: unitRaw !== '',
    min_stock_milli: qty(get('min_stock'), 'min_stock', 'min_stock_invalid'),
    track_stock: track,
  };
}

/** Validates every row against this shop's products; nothing is written. */
export async function previewImport(
  db: BikriDb,
  grid: readonly (readonly string[])[],
  mapping: Mapping,
): Promise<ImportPreview> {
  const [headerRow, ...body] = grid;
  const headers = (headerRow ?? []).map((h) => String(h ?? ''));
  const kindIndex = headers.findIndex((h) => norm(h) === 'kind');
  const allProducts = await db.products.toArray();
  const products = allProducts.filter((p) => !p.deleted_at);
  const byId = new Map(products.map((p) => [p.id, p]));
  const levels = new Map(
    (await db.stock_levels.toArray()).map((level) => [
      level.product_id,
      Number(level.on_hand_milli ?? 0),
    ]),
  );
  const bySku = new Map(products.map((p) => [String(p.sku ?? ''), p.id]));
  // A soft-deleted row still owns its SKU in D1. Do not silently invent another one
  // during the import; show the same taken-SKU error as the live collision (POS-L6).
  const deletedSkus = new Set(
    allProducts.filter((p) => p.deleted_at).map((p) => String(p.sku ?? '')),
  );
  const byBarcode = new Map<string, string>();
  for (const b of await db.product_barcodes.toArray()) {
    if (!b.deleted_at && byId.has(String(b.product_id)))
      byBarcode.set(String(b.barcode), String(b.product_id));
  }
  const fileSkus = new Set<string>();
  const fileBarcodes = new Set<string>();
  const matched = new Set<string>();
  const rows: PreviewRow[] = [];
  body.forEach((raw, i) => {
    const cells = raw.map((c) => String(c ?? ''));
    if (cells.every((c) => c.trim() === '')) return;
    const errors: RowError[] = [];
    const line = i + 2;
    if (rows.length >= MAX_IMPORT_ROWS)
      errors.push({ field: 'row', code: 'too_many_rows' });
    const parsed = parseRow(cells, mapping, errors);
    if (parsed.sku && deletedSkus.has(parsed.sku))
      errors.push({ field: 'sku', code: 'sku_taken' });
    let productId: string | null = parsed.sku
      ? (bySku.get(parsed.sku) ?? null)
      : null;
    // A SKU decides the match; only rows without one are matched by barcode.
    if (!parsed.sku) {
      for (const b of parsed.barcodes) {
        const owner = byBarcode.get(b);
        if (owner) {
          productId = owner;
          break;
        }
      }
    }
    for (const b of parsed.barcodes) {
      const owner = byBarcode.get(b);
      if (owner && owner !== productId) {
        errors.push({
          field: 'barcode',
          code: 'barcode_taken',
          name: String(byId.get(owner)?.name_en ?? ''),
        });
      } else if (fileBarcodes.has(b)) {
        errors.push({ field: 'barcode', code: 'barcode_repeat' });
      }
    }
    if (parsed.sku && fileSkus.has(parsed.sku))
      errors.push({ field: 'sku', code: 'sku_repeat' });
    if (productId && matched.has(productId))
      errors.push({ field: 'sku', code: 'sku_repeat' });
    // Bundles are managed on the bundle screen; a normal import must never create a
    // simple product from a bundle export row or strip an existing bundle's recipe.
    const kindCell =
      kindIndex >= 0
        ? String(cells[kindIndex] ?? '')
            .trim()
            .toLowerCase()
        : '';
    if (
      kindCell === 'bundle' ||
      (productId !== null && byId.get(productId)?.kind === 'bundle')
    )
      errors.push({ field: 'row', code: 'bundle_row' });
    if (!productId) {
      if (!parsed.name_en)
        errors.push({ field: 'name_en', code: 'name_required' });
      if (parsed.price === null && !errors.some((e) => e.field === 'price'))
        errors.push({ field: 'price', code: 'price_required' });
    }
    // A CSV update must not switch a tracked product to an integer unit (or re-enable
    // tracking) while its live stock or minimum is fractional. The same guard runs
    // again inside runImport against the live row.
    if (productId) {
      const before = byId.get(productId);
      const nextUnit = parsed.unit_given
        ? parsed.unit
        : String(before?.unit ?? 'pc');
      const tracked =
        parsed.track_stock ?? Number(before?.track_stock ?? 0) === 1;
      const onHand = levels.get(productId) ?? 0;
      const minStock =
        parsed.min_stock_milli ?? Number(before?.min_stock_milli ?? 0);
      if (tracked && !qtyAllowsDecimals(nextUnit)) {
        if (onHand % 1000 !== 0 || minStock % 1000 !== 0)
          errors.push({ field: 'unit', code: 'unit_stock_fractional' });
      }
    }
    const ok = errors.length === 0;
    if (ok) {
      for (const b of parsed.barcodes) fileBarcodes.add(b);
      if (parsed.sku) fileSkus.add(parsed.sku);
      if (productId) matched.add(productId);
    }
    const ignored: ('stock' | 'cost')[] = [];
    if (productId) {
      if (parsed.stock_milli !== null) ignored.push('stock');
      if (parsed.cost !== null) ignored.push('cost');
    }
    rows.push({
      line,
      cells,
      action: ok ? (productId ? 'update' : 'new') : 'error',
      productId,
      parsed,
      errors,
      ignored,
    });
  });
  const preview: ImportPreview = {
    headers,
    rows,
    summary: {
      new: rows.filter((r) => r.action === 'new').length,
      updates: rows.filter((r) => r.action === 'update').length,
      errors: rows.filter((r) => r.action === 'error').length,
    },
  };
  previewUsedSkus.set(
    preview,
    new Set(allProducts.map((p) => String(p.sku ?? ''))),
  );
  return preview;
}

/** `import-errors.csv`: the skipped rows as they were, plus line and reason. */
export function errorsCsv(
  preview: ImportPreview,
  message: (e: RowError) => string,
): string {
  return toCsv([
    ['line', ...preview.headers, 'errors'],
    ...preview.rows
      .filter((r) => r.action === 'error')
      .map((r) => [
        String(r.line),
        ...r.cells,
        r.errors.map(message).join('; '),
      ]),
  ]);
}

export type ImportResult = {
  created: number;
  updated: number;
  skipped: number;
};

/**
 * Writes the valid rows in chunks of 50 per action. New products get their barcodes and, with
 * stock, an `opening` movement at the row's cost; matched products get the given fields and
 * any new barcodes (stock and cost are ignored). Unknown categories are created once.
 */
export async function runImport(
  db: BikriDb,
  preview: ImportPreview,
  ctx: LedgerContext,
  opts: WriteOptions & {
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<ImportResult> {
  const valid = preview.rows.filter((r) => r.action !== 'error');
  const categoryRows = await db.categories.toArray();
  const categories = new Map<string, string>();
  for (const c of categoryRows) {
    if (!c.deleted_at)
      categories.set(
        String(c.name_en ?? '')
          .trim()
          .toLowerCase(),
        c.id,
      );
  }
  let sortOrder = categoryRows.reduce(
    (m, c) => Math.max(m, Number(c.sort_order ?? 0)),
    0,
  );
  const knownSkus = previewUsedSkus.get(preview);
  const usedSkus =
    knownSkus !== undefined
      ? new Set(knownSkus)
      : new Set((await db.products.toArray()).map((p) => String(p.sku ?? '')));
  const result: ImportResult = {
    created: 0,
    updated: 0,
    skipped: preview.summary.errors,
  };
  let index = 0;
  while (index < valid.length) {
    const chunk: PreviewRow[] = [];
    let cost = 0;
    while (index < valid.length) {
      const row = valid[index] as PreviewRow;
      // product + its barcodes + an opening movement/category; a large barcode list
      // must shrink the chunk instead of overflowing the 200-op action limit.
      const rowCost =
        // product + opening movement + any price/track-stock audit
        2 +
        (row.action === 'update' ? 2 : 0) +
        row.parsed.barcodes.length +
        (row.parsed.category ? 1 : 0);
      if (chunk.length > 0 && cost + rowCost > MAX_IMPORT_OPS) break;
      chunk.push(row);
      cost += rowCost;
      index += 1;
    }
    await writeAction(
      db,
      async (w) => {
        const categoryId = async (name: string): Promise<string | null> => {
          const key = name.trim().toLowerCase();
          if (!key) return null;
          const known = categories.get(key);
          if (known) return known;
          sortOrder += 1;
          const row = await w.create('categories', {
            name_en: name.trim(),
            name_ur: '',
            color: 't1',
            sort_order: sortOrder,
          });
          categories.set(key, row.id);
          return row.id;
        };
        const updateIds = chunk
          .filter((r) => r.action === 'update' && r.productId)
          .map((r) => r.productId as string);
        const beforeById = new Map<string, MasterRow>();
        const levelById = new Map<string, number>();
        const barcodesByProduct = new Map<string, Set<string>>();
        if (updateIds.length > 0) {
          const [beforeRows, levelRows, barcodeRows] = await Promise.all([
            w.table<MasterRow>('products').bulkGet(updateIds),
            w
              .table<{ id: string; on_hand_milli: number }, string>(
                'stock_levels',
              )
              .bulkGet(updateIds),
            w
              .table<MasterRow>('product_barcodes')
              .where('product_id')
              .anyOf(updateIds)
              .toArray(),
          ]);
          for (let i = 0; i < updateIds.length; i += 1) {
            const id = updateIds[i];
            const row = beforeRows[i];
            if (id && row) beforeById.set(id, row);
            const lvl = levelRows[i];
            if (id && lvl) levelById.set(id, Number(lvl.on_hand_milli ?? 0));
          }
          for (const b of barcodeRows) {
            if (b.deleted_at) continue;
            const pid = String(b.product_id);
            let set = barcodesByProduct.get(pid);
            if (!set) {
              set = new Set<string>();
              barcodesByProduct.set(pid, set);
            }
            set.add(String(b.barcode));
          }
        }
        const productUpdates: {
          id: string;
          patch: Record<string, string | number | null>;
        }[] = [];
        const newProducts: ReturnType<typeof prepareNewProduct>[] = [];
        const barcodeCreates: { product_id: string; barcode: string }[] = [];
        const audits: AuditLogInput[] = [];
        for (const r of chunk) {
          const p = r.parsed;
          if (r.action === 'new') {
            let sku = p.sku;
            while (!sku || usedSkus.has(sku)) sku = generateSku(p.name_en);
            usedSkus.add(sku);
            newProducts.push(
              prepareNewProduct({
                name_en: p.name_en,
                name_ur: p.name_ur,
                brand: p.brand,
                category_id: await categoryId(p.category),
                sku,
                barcodes: p.barcodes,
                unit: p.unit,
                price: p.price ?? 0,
                cost: p.cost ?? 0,
                track_stock: p.track_stock ?? true,
                opening_milli: p.stock_milli ?? 0,
                min_stock_milli: p.min_stock_milli ?? 0,
              }),
            );
            continue;
          }
          const id = r.productId as string;
          const before = beforeById.get(id);
          if (!before || before.deleted_at) continue;
          // Re-check the live value here, not only in preview: a sync or sale between
          // preview and confirm must not switch a tracked product to an integer unit
          // (or re-enable tracking) while its stock/minimum is fractional.
          const nextUnit = p.unit_given ? p.unit : String(before.unit ?? 'pc');
          const willTrack =
            p.track_stock === null
              ? Number(before.track_stock) === 1
              : p.track_stock;
          if (willTrack && !qtyAllowsDecimals(nextUnit)) {
            const onHand = levelById.get(id) ?? 0;
            const minStock =
              p.min_stock_milli ?? Number(before.min_stock_milli ?? 0);
            if (onHand % 1000 !== 0 || minStock % 1000 !== 0) {
              result.skipped += 1;
              continue;
            }
          }
          const patch: Record<string, string | number | null> = {};
          if (p.name_en) patch.name_en = p.name_en;
          if (p.name_ur) patch.name_ur = p.name_ur;
          if (p.brand) patch.brand = p.brand;
          if (p.category) patch.category_id = await categoryId(p.category);
          if (p.price !== null) patch.price = p.price;
          if (p.unit_given) patch.unit = p.unit;
          if (p.min_stock_milli !== null)
            patch.min_stock_milli = p.min_stock_milli;
          if (p.track_stock !== null) patch.track_stock = p.track_stock ? 1 : 0;
          productUpdates.push({ id, patch });
          if (p.price !== null && Number(before.price) !== p.price) {
            audits.push({
              action: 'price_change',
              entity: 'products',
              entity_id: id,
              before_json: JSON.stringify({ price: before.price }),
              after_json: JSON.stringify({ price: p.price }),
              device_id: ctx.device_id,
              staff_id: ctx.staff_id,
              created_at: w.now,
            });
          }
          const beforeTrack = Number(before.track_stock) === 1 ? 1 : 0;
          const afterTrack =
            p.track_stock === null ? beforeTrack : p.track_stock ? 1 : 0;
          if (beforeTrack !== afterTrack) {
            const minBefore = Number(before.min_stock_milli ?? 0);
            const minAfter =
              p.min_stock_milli !== null ? p.min_stock_milli : minBefore;
            const auditBefore: Record<string, number> = {
              track_stock: beforeTrack,
            };
            const auditAfter: Record<string, number> = {
              track_stock: afterTrack,
            };
            if (minBefore !== minAfter) {
              auditBefore.min_stock_milli = minBefore;
              auditAfter.min_stock_milli = minAfter;
            }
            audits.push({
              action: 'track_stock_change',
              entity: 'products',
              entity_id: id,
              before_json: JSON.stringify(auditBefore),
              after_json: JSON.stringify(auditAfter),
              device_id: ctx.device_id,
              staff_id: ctx.staff_id,
              created_at: w.now,
            });
          }
          const have = barcodesByProduct.get(id) ?? new Set<string>();
          for (const b of p.barcodes) {
            if (!have.has(b)) {
              have.add(b);
              barcodeCreates.push({ product_id: id, barcode: b });
            }
          }
          result.updated += 1;
        }
        const movements: SyncedRow[] = [];
        if (newProducts.length > 0) {
          const created = await w.createMany(
            'products',
            newProducts.map((prepared) => prepared.row),
          );
          for (let i = 0; i < created.length; i += 1) {
            const product = created[i];
            const prepared = newProducts[i];
            if (!product || !prepared) continue;
            for (const barcode of prepared.barcodes)
              barcodeCreates.push({ product_id: product.id, barcode });
            if (prepared.opening)
              movements.push(
                openingMovementRow(w.now, product.id, prepared.opening, ctx),
              );
            result.created += 1;
          }
        }
        await w.updateMany('products', productUpdates);
        await w.createMany('product_barcodes', barcodeCreates);
        if (movements.length > 0)
          await w.insertMany('stock_movements', movements);
        await auditLogMany(w, audits);
      },
      {
        actor: ctx.staff_id,
        ...opts,
        tables: writeScope(
          'categories',
          'products',
          'product_barcodes',
          'stock_movements',
          'stock_levels',
          'audit_log',
        ),
      },
    );
    opts.onProgress?.(index, valid.length);
  }
  return result;
}
