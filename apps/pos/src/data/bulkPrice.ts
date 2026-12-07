import { mulDivRound, roundTo } from '@bikri/core';
import type { BikriDb, MasterRow } from '@bikri/db';
import type { LedgerContext } from './products.ts';
import {
  type AuditLogInput,
  auditLogMany,
  type WriteOptions,
  writeAction,
  writeScope,
} from './write.ts';

// Update prices (bulk), screens/08.

export type PriceChange =
  | { kind: 'percent'; bp: number }
  | { kind: 'amount'; paisa: number }
  | { kind: 'set'; paisa: number };

/** Rounding step in paisa: none, Rs 1, Rs 5, Rs 10. */
export const ROUNDINGS = [0, 100, 500, 1000] as const;
export type Rounding = (typeof ROUNDINGS)[number];
export const PRICE_CHUNK = 100;

/** New price: change, then round to the step (half away from zero); never below 0. */
export function newPrice(
  old: number,
  change: PriceChange,
  rounding: Rounding,
): number {
  let next =
    change.kind === 'percent'
      ? mulDivRound(old, 10_000 + change.bp, 10_000)
      : change.kind === 'amount'
        ? old + change.paisa
        : change.paisa;
  if (rounding > 0) next = roundTo(next, rounding);
  return Math.max(0, next);
}

export type PriceFilter = {
  categoryId?: string | null;
  brand?: string;
  /** Explicit selection (Select mode); wins over category / brand. */
  ids?: readonly string[];
};

export type PricePreviewRow = { product: MasterRow; old: number; next: number };

export async function pricePreview(
  db: BikriDb,
  filter: PriceFilter,
  change: PriceChange,
  rounding: Rounding,
): Promise<PricePreviewRow[]> {
  const ids = filter.ids ? new Set(filter.ids) : null;
  const brand = filter.brand?.trim().toLowerCase() ?? '';
  const source = ids
    ? (await db.products.bulkGet([...ids])).filter(
        (product): product is MasterRow => product !== undefined,
      )
    : filter.categoryId
      ? await db.products
          .where('category_id')
          .equals(filter.categoryId)
          .toArray()
      : await db.products.toArray();
  const products = source.filter((p) => {
    if (p.deleted_at || p.kind === 'bundle') return false;
    if (ids) return ids.has(p.id);
    if (
      brand &&
      String(p.brand ?? '')
        .trim()
        .toLowerCase() !== brand
    )
      return false;
    return true;
  });
  products.sort((a, b) => String(a.name_en).localeCompare(String(b.name_en)));
  return products.map((product) => {
    const old = Number(product.price ?? 0);
    return { product, old, next: newPrice(old, change, rounding) };
  });
}

/** One update + `price_change` audit per changed product, 100 products per action. */
export async function applyPrices(
  db: BikriDb,
  rows: readonly PricePreviewRow[],
  ctx: LedgerContext,
  opts: WriteOptions = {},
): Promise<number> {
  const changed = rows.filter((r) => r.next !== r.old);
  for (let start = 0; start < changed.length; start += PRICE_CHUNK) {
    const chunk = changed.slice(start, start + PRICE_CHUNK);
    await writeAction(
      db,
      async (w) => {
        const beforeRows = await w
          .table<MasterRow>('products')
          .bulkGet(chunk.map((r) => r.product.id));
        const updates: { id: string; patch: { price: number } }[] = [];
        const audits: AuditLogInput[] = [];
        for (let i = 0; i < chunk.length; i += 1) {
          const r = chunk[i];
          const before = beforeRows[i];
          if (!r || !before || before.deleted_at) continue;
          if (Number(before.price) === r.next) continue;
          updates.push({ id: r.product.id, patch: { price: r.next } });
          audits.push({
            action: 'price_change',
            entity: 'products',
            entity_id: r.product.id,
            before_json: JSON.stringify({ price: before.price }),
            after_json: JSON.stringify({ price: r.next }),
            device_id: ctx.device_id,
            staff_id: ctx.staff_id,
            created_at: w.now,
          });
        }
        await w.updateMany('products', updates);
        await auditLogMany(w, audits);
      },
      {
        actor: ctx.staff_id,
        ...opts,
        tables: writeScope('products', 'audit_log'),
      },
    );
  }
  return changed.length;
}
