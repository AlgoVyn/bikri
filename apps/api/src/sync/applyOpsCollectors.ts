/**
 * Row mappers and collectors for the push lookup batch. Each collector owns one query
 * shape, so `applyOpsLookups` can add a statement without carrying a tagged union that
 * has to be decoded again afterwards.
 */
import {
  asPayment,
  key,
  type Lookups,
  type QuoteLineInfo,
  type SaleInfo,
} from './applyOpsShared.ts';

export type LookupRow = Record<string, unknown>;
export type LookupCollector = (
  look: Lookups,
  rows: readonly LookupRow[],
) => void;

type SaleLineLookup = Parameters<Lookups['saleLinesBySale']['set']>[1][number];
type SaleLineByIdLookup = Parameters<Lookups['saleLineById']['set']>[1];

export function saleLineFromRow(r: LookupRow): SaleLineLookup {
  return {
    id: String(r.id),
    product_id: typeof r.product_id === 'string' ? r.product_id : null,
    qty_milli: Number(r.qty_milli ?? 0),
    bundle_group: typeof r.bundle_group === 'string' ? r.bundle_group : null,
    bundle_component_qty_milli: Number(r.bundle_component_qty_milli ?? 0),
    bundle_qty: Number(r.bundle_qty ?? 0),
    bundle_id: typeof r.bundle_id === 'string' ? r.bundle_id : null,
    bundle_name: typeof r.bundle_name === 'string' ? r.bundle_name : null,
    bundle_price: Number(r.bundle_price ?? 0),
    bundle_discount: Number(r.bundle_discount ?? 0),
    name_snapshot: typeof r.name_snapshot === 'string' ? r.name_snapshot : null,
    net: Number(r.net ?? 0),
    unit_price: Number(r.unit_price ?? 0),
  };
}

export function saleLineByIdFrom(
  line: SaleLineLookup,
  saleId: string,
): SaleLineByIdLookup {
  return {
    sale_id: saleId,
    product_id: line.product_id,
    qty_milli: line.qty_milli,
    bundle_group: line.bundle_group,
    bundle_component_qty_milli: line.bundle_component_qty_milli,
    bundle_qty: line.bundle_qty,
    bundle_id: line.bundle_id,
    bundle_name: line.bundle_name,
    bundle_price: line.bundle_price,
    bundle_discount: line.bundle_discount,
    name_snapshot: line.name_snapshot,
    net: line.net,
    unit_price: line.unit_price,
  };
}

export function saleInfoFromRow(r: LookupRow): SaleInfo {
  return {
    business_date: String(r.business_date ?? ''),
    branch_id: String(r.branch_id ?? ''),
    customer_id: typeof r.customer_id === 'string' ? r.customer_id : null,
    udhaar_amount: Number(r.udhaar_amount ?? 0),
    paid_total: Number(r.paid_total ?? 0),
  };
}

export function quoteLineFromRow(r: LookupRow): QuoteLineInfo {
  return {
    id: String(r.id),
    quote_id: String(r.quote_id),
    line_no: Number(r.line_no),
    product_id: typeof r.product_id === 'string' ? r.product_id : null,
    name_snapshot: String(r.name_snapshot),
    sku_snapshot: String(r.sku_snapshot ?? ''),
    qty_milli: Number(r.qty_milli),
    unit_price: Number(r.unit_price),
    gross: Number(r.gross),
    discount_type: typeof r.discount_type === 'string' ? r.discount_type : null,
    discount_value: Number(r.discount_value ?? 0),
    discount: Number(r.discount ?? 0),
    net: Number(r.net),
    note: String(r.note ?? ''),
    unit_cost_snapshot: Number(r.unit_cost_snapshot ?? 0),
    bundle_id: typeof r.bundle_id === 'string' ? r.bundle_id : null,
    bundle_group: typeof r.bundle_group === 'string' ? r.bundle_group : null,
    bundle_name: typeof r.bundle_name === 'string' ? r.bundle_name : null,
    bundle_qty: typeof r.bundle_qty === 'number' ? Number(r.bundle_qty) : null,
    bundle_price:
      typeof r.bundle_price === 'number' ? Number(r.bundle_price) : null,
    bundle_component_qty_milli:
      typeof r.bundle_component_qty_milli === 'number'
        ? Number(r.bundle_component_qty_milli)
        : null,
    bundle_discount: Number(r.bundle_discount ?? 0),
    created_at: Number(r.created_at ?? 0),
    deleted_at: typeof r.deleted_at === 'number' ? Number(r.deleted_at) : null,
    rev: Number(r.rev),
    updated_by: typeof r.updated_by === 'string' ? r.updated_by : null,
  };
}

export function collectCurrent(
  look: Lookups,
  rows: readonly LookupRow[],
  tbl: string,
): void {
  for (const r of rows) {
    look.current.set(key(tbl, String(r.id)), {
      id: String(r.id),
      rev: Number(r.rev),
      deleted_at: (r.deleted_at as number | null) ?? null,
      setup_completed_at:
        (r.setup_completed_at as number | null | undefined) ?? null,
      hard_limit: (r.hard_limit as number | null | undefined) ?? null,
    });
  }
}

export function collectLedgerExists(
  look: Lookups,
  rows: readonly LookupRow[],
  tbl: string,
): void {
  for (const r of rows) look.existingLedger.add(key(tbl, String(r.id)));
}

export const collectProducts: LookupCollector = (look, rows) => {
  for (const r of rows) {
    const id = String(r.id);
    const deletedAt = r.deleted_at === null ? null : Number(r.deleted_at ?? 0);
    if (r.rev !== undefined) {
      look.current.set(key('products', id), {
        id,
        rev: Number(r.rev),
        deleted_at: deletedAt,
        setup_completed_at: null,
        hard_limit: null,
      });
    }
    look.products.set(id, {
      price: Number(r.price ?? 0),
      avg_cost: Number(r.avg_cost ?? 0),
      last_cost: Number(r.last_cost ?? 0),
      track_stock: Number(r.track_stock ?? 0),
      updated_at: Number(r.updated_at ?? 0),
      kind: String(r.kind ?? 'simple'),
      bundle_since:
        r.bundle_since === null || r.bundle_since === undefined
          ? null
          : Number(r.bundle_since),
      deleted_at: deletedAt,
      pushed: false,
    });
    look.onHand.set(id, {
      on_hand: Number(r.on_hand),
      avg_cost: Number(r.avg_cost),
      last_cost: Number(r.last_cost ?? 0),
      cost_changed_at: Number(r.cost_changed_at ?? 0),
      pushed: false,
    });
  }
};

export const collectQuotes: LookupCollector = (look, rows) => {
  for (const r of rows) {
    // The full quote row already carries rev/deleted_at, so the separate master-table
    // probe for quotations is redundant (H15).
    look.current.set(key('quotations', String(r.id)), {
      id: String(r.id),
      rev: Number(r.rev),
      deleted_at: (r.deleted_at as number | null) ?? null,
      setup_completed_at: null,
      hard_limit: null,
    });
    look.quotes.set(String(r.id), {
      id: String(r.id),
      rev: Number(r.rev),
      deleted_at: (r.deleted_at as number | null) ?? null,
      quote_no: String(r.quote_no),
      quote_seq: Number(r.quote_seq),
      branch_id: String(r.branch_id),
      device_id: String(r.device_id),
      staff_id: String(r.staff_id),
      customer_id: typeof r.customer_id === 'string' ? r.customer_id : null,
      business_date: String(r.business_date),
      valid_until: String(r.valid_until),
      status: String(r.status),
      line_count: Number(r.line_count),
      items_qty_milli: Number(r.items_qty_milli),
      gross_total: Number(r.gross_total),
      item_discount_total: Number(r.item_discount_total),
      subtotal: Number(r.subtotal),
      bill_discount_type:
        typeof r.bill_discount_type === 'string' ? r.bill_discount_type : null,
      bill_discount_value: Number(r.bill_discount_value),
      bill_discount: Number(r.bill_discount),
      tax_rate_bp: Number(r.tax_rate_bp),
      tax: Number(r.tax),
      tax_inclusive: Number(r.tax_inclusive),
      round_total_to: Number(r.round_total_to ?? 1),
      rounding: Number(r.rounding),
      total: Number(r.total),
      converted_sale_id:
        typeof r.converted_sale_id === 'string' ? r.converted_sale_id : null,
      converted_at: typeof r.converted_at === 'number' ? r.converted_at : null,
      cancelled_reason: String(r.cancelled_reason ?? ''),
      cancelled_at: typeof r.cancelled_at === 'number' ? r.cancelled_at : null,
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
      updated_by: typeof r.updated_by === 'string' ? r.updated_by : null,
    });
  }
};

export const collectSales: LookupCollector = (look, rows) => {
  for (const r of rows) look.sales.set(String(r.id), saleInfoFromRow(r));
};

export const collectRefundUdhaar: LookupCollector = (look, rows) => {
  for (const r of rows) {
    look.refundUdhaar.set(String(r.id), Number(r.n ?? 0));
    look.refundAmount.set(String(r.id), Number(r.amount ?? 0));
  }
};

export function collectPayments(
  look: Lookups,
  rows: readonly LookupRow[],
  kind: 'refund' | 'sret' | 'purchase' | 'sale',
): void {
  for (const r of rows) {
    const paymentKey = `${kind}:${String(r.id)}`;
    const payments = look.linkedPayments.get(paymentKey);
    if (payments) payments.push(asPayment(r));
    else look.linkedPayments.set(paymentKey, [asPayment(r)]);
  }
}

export const collectLedger: LookupCollector = (look, rows) => {
  for (const r of rows) {
    const ledger = look.linkedLedger.get(String(r.id));
    const entry = {
      party_type: String(r.party_type),
      party_id: String(r.party_id),
      amount: Number(r.amount),
    };
    if (ledger) ledger.push(entry);
    else look.linkedLedger.set(String(r.id), [entry]);
  }
};

export const collectPurchaseLines: LookupCollector = (look, rows) => {
  for (const r of rows)
    look.purchaseLineSupplier.set(String(r.id), String(r.supplier_id));
};

export const collectSaleLineSale: LookupCollector = (look, rows) => {
  for (const r of rows) look.saleLineSale.set(String(r.id), String(r.sale_id));
};

export const collectSaleLines: LookupCollector = (look, rows) => {
  for (const r of rows) {
    const saleId = String(r.sale_id);
    const line = saleLineFromRow(r);
    const list = look.saleLinesBySale.get(saleId) ?? [];
    list.push(line);
    look.saleLinesBySale.set(saleId, list);
    look.saleLineById.set(line.id, saleLineByIdFrom(line, saleId));
  }
};

export const collectSaleMoved: LookupCollector = (look, rows) => {
  for (const r of rows) {
    const saleId = String(r.sale_id);
    const moved = look.saleMoved.get(saleId) ?? new Map<string, number>();
    moved.set(String(r.product_id), Number(r.qty ?? 0));
    look.saleMoved.set(saleId, moved);
  }
};

export const collectRestockUsed: LookupCollector = (look, rows) => {
  for (const r of rows) {
    const saleId = String(r.sale_id);
    const productId = String(r.product_id);
    const map = look.restockUsed.get(saleId) ?? new Map<string, number>();
    map.set(productId, (map.get(productId) ?? 0) + Number(r.qty ?? 0));
    look.restockUsed.set(saleId, map);
  }
};

export function collectParties(
  look: Lookups,
  rows: readonly LookupRow[],
  type: 'customer' | 'supplier',
): void {
  const set = type === 'customer' ? look.customers : look.suppliers;
  const tbl = type === 'customer' ? 'customers' : 'suppliers';
  for (const r of rows) {
    const id = String(r.id);
    const deletedAt =
      r.deleted_at === null || r.deleted_at === undefined
        ? null
        : Number(r.deleted_at);
    set.add(id);
    look.partyDeleted.set(key(type, id), deletedAt);
    if (r.rev !== undefined) {
      look.current.set(key(tbl, id), {
        id,
        rev: Number(r.rev),
        deleted_at: deletedAt,
        setup_completed_at: null,
        hard_limit: (r.hard_limit as number | null | undefined) ?? null,
      });
    }
  }
}

export const collectPartyBalance: (
  type: 'customer' | 'supplier',
) => LookupCollector = (type) => (look, rows) => {
  for (const r of rows)
    look.partyBalances.set(key(type, String(r.id)), Number(r.n ?? 0));
};

export const collectBundleDeleted: LookupCollector = (look, rows) => {
  for (const r of rows) look.bundleDeleted.add(String(r.id));
};

export const collectBundleRows: LookupCollector = (look, rows) => {
  for (const r of rows) {
    const bundleId = String(r.bundle_id);
    const deletedAt =
      r.deleted_at === null || r.deleted_at === undefined
        ? null
        : Number(r.deleted_at);
    const history = look.bundleRecipeHistory.get(bundleId) ?? [];
    history.push({
      updated_at: Number(r.updated_at ?? 0),
      deleted_at: deletedAt,
    });
    look.bundleRecipeHistory.set(bundleId, history);
    look.bundleItemRows.set(String(r.id), {
      id: String(r.id),
      bundle_id: bundleId,
      component_product_id: String(r.component_product_id),
      qty_milli: Number(r.qty_milli ?? 0),
      sort_order: Number(r.sort_order ?? 0),
      updated_at: Number(r.updated_at ?? 0),
      deleted_at: deletedAt,
    });
    // Active rows only: a deleted or soft-deleted recipe row no longer makes the
    // product a component nor counts toward the recipe.
    if (deletedAt !== null) continue;
    const recipeRow = {
      id: String(r.id),
      component_product_id: String(r.component_product_id),
      qty_milli: Number(r.qty_milli ?? 0),
      sort_order: Number(r.sort_order ?? 0),
      updated_at: Number(r.updated_at ?? 0),
      deleted_at: null,
    };
    const recipe = look.bundleRecipes.get(bundleId);
    if (recipe) recipe.push(recipeRow);
    else look.bundleRecipes.set(bundleId, [recipeRow]);
    look.bundleItemById.set(String(r.id), {
      bundle_id: bundleId,
      component_product_id: String(r.component_product_id),
    });
    const componentId = String(r.component_product_id);
    const usedBy = look.bundleOfComponent.get(componentId) ?? [];
    if (!usedBy.includes(bundleId)) usedBy.push(bundleId);
    look.bundleOfComponent.set(componentId, usedBy);
  }
};

export const collectLastClose: LookupCollector = (look, rows) => {
  for (const r of rows) {
    look.lastClose.set(String(r.id), {
      id: String(r.close_id ?? ''),
      period_end: Number(r.period_end ?? 0),
      counted_cash: Number(r.counted_cash ?? 0),
    });
  }
};

export const collectClosePayments: LookupCollector = (look, rows) => {
  for (const r of rows) {
    look.closePayments.set(String(r.id), {
      id: String(r.id),
      device_id: String(r.device_id),
      direction: String(r.direction),
      purpose: String(r.purpose),
      method: String(r.method),
      amount: Number(r.amount),
      created_at: Number(r.created_at),
    });
  }
};

export const collectCloseCashMoves: LookupCollector = (look, rows) => {
  for (const r of rows) {
    look.closeCashMoves.set(String(r.id), {
      id: String(r.id),
      device_id: String(r.device_id),
      kind: String(r.kind),
      amount: Number(r.amount),
      created_at: Number(r.created_at),
    });
  }
};

export const collectCloseExpenses: LookupCollector = (look, rows) => {
  for (const r of rows) {
    look.closeExpenses.set(String(r.id), {
      id: String(r.id),
      device_id: String(r.device_id),
      amount: Number(r.amount),
      method: String(r.method),
      reverses_id: typeof r.reverses_id === 'string' ? r.reverses_id : null,
      created_at: Number(r.created_at),
    });
  }
};

export const collectExpenses: LookupCollector = (look, rows) => {
  for (const r of rows) {
    look.expenses.set(String(r.id), {
      amount: Number(r.amount),
      method: String(r.method),
      reverses_id: typeof r.reverses_id === 'string' ? r.reverses_id : null,
      business_date: String(r.business_date ?? ''),
    });
  }
};

export const collectReversals: LookupCollector = (look, rows) => {
  for (const r of rows) look.existingReversals.add(String(r.id));
};

export const collectVoids: LookupCollector = (look, rows) => {
  for (const r of rows) look.existingVoids.add(String(r.id));
};
