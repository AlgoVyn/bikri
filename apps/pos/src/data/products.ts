import { businessDate, generateSku, newId, type OpRow } from '@bikri/core';
import type { MasterRow, SyncedRow } from '@bikri/db';
import type { DeviceInfo } from './localTenant.ts';
import type { Writer } from './write.ts';

export type NewProduct = {
  /** Pre-chosen id (photo keys need it before the row exists). */
  id?: string;
  /** Relative photo key (`products/<id>/<sha256>.webp`). */
  image_key?: string | null;
  name_en: string;
  name_ur?: string;
  brand?: string;
  category_id?: string | null;
  sku?: string;
  barcodes?: string[];
  unit?: string;
  price: number;
  cost?: number;
  track_stock?: boolean;
  /** Opening stock in milli-units; with `cost` it becomes an `opening` movement (02 §5). */
  opening_milli?: number;
  warranty_days?: number;
  /** Low-stock alert (0 = off). */
  min_stock_milli?: number;
  notes?: string;
  /** Bundle products track no stock of their own. */
  kind?: 'simple' | 'bundle';
};

export type LedgerContext = {
  branch_id: string;
  device_id: string;
  staff_id: string;
  timeZone?: string;
  /** Preloaded by `ledgerContext` so one action does not read them twice. */
  device?: DeviceInfo;
  branch?: MasterRow;
};

export type PreparedNewProduct = {
  row: OpRow & { id?: string };
  barcodes: string[];
  opening: { qtyMilli: number; unitCost: number } | null;
};

/** Shared row preparation for the single-product and batched import paths. */
export function prepareNewProduct(input: NewProduct): PreparedNewProduct {
  const name = input.name_en.trim();
  const kind = input.kind ?? 'simple';
  const row: OpRow & { id?: string } = {
    name_en: name,
    name_ur: input.name_ur?.trim() ?? '',
    brand: input.brand?.trim() ?? '',
    category_id: input.category_id ?? null,
    sku: input.sku?.trim() || generateSku(name),
    unit: input.unit ?? 'pc',
    price: input.price,
    last_cost: kind === 'bundle' ? 0 : (input.cost ?? 0),
    avg_cost: kind === 'bundle' ? 0 : (input.cost ?? 0),
    min_stock_milli: kind === 'bundle' ? 0 : (input.min_stock_milli ?? 0),
    track_stock: kind === 'bundle' || input.track_stock === false ? 0 : 1,
    warranty_days: kind === 'bundle' ? 0 : (input.warranty_days ?? 0),
    kind,
    image_key: input.image_key ?? null,
    notes: input.notes?.trim() ?? '',
  };
  if (input.id) row.id = input.id;
  const barcodes: string[] = [];
  for (const barcode of input.barcodes ?? []) {
    const code = barcode.trim();
    if (code) barcodes.push(code);
  }
  const openingMilli = input.opening_milli ?? 0;
  const opening =
    openingMilli !== 0 && row.track_stock === 1
      ? { qtyMilli: openingMilli, unitCost: input.cost ?? 0 }
      : null;
  return { row, barcodes, opening };
}

/** Opening-stock ledger row for a new product (same shape for single and bulk creates). */
export function openingMovementRow(
  now: number,
  productId: string,
  opening: { qtyMilli: number; unitCost: number },
  ctx: LedgerContext,
): SyncedRow {
  return {
    id: newId(now),
    product_id: productId,
    qty_delta_milli: opening.qtyMilli,
    reason_code: 'opening',
    ref_type: 'opening',
    ref_id: productId,
    unit_cost: opening.unitCost,
    note: '',
    branch_id: ctx.branch_id,
    device_id: ctx.device_id,
    staff_id: ctx.staff_id,
    business_date: businessDate(now, ctx.timeZone),
    created_at: now,
  };
}

/** Creates a product with its barcodes and opening stock in the caller's action. */
export async function createProduct(
  w: Writer,
  input: NewProduct,
  ctx: LedgerContext,
): Promise<MasterRow> {
  const { row, barcodes, opening } = prepareNewProduct(input);
  const product = await w.create('products', row);
  for (const barcode of barcodes) {
    await w.create('product_barcodes', {
      product_id: product.id,
      barcode,
    });
  }
  if (opening) {
    await w.insert(
      'stock_movements',
      openingMovementRow(w.now, product.id, opening, ctx),
    );
  }
  return product;
}
