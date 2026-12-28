/**
 * Push lookups (03 §4.1): one pass over the ops of a push collects the stored rows the
 * checks and server-authored statements need, so planOp does not issue a query per op.
 * Split out of applyOpsServerRows so the row builders stay readable.
 */
import { isLedgerTable, isMasterTable } from '@bikri/core';
import {
  collectBundleDeleted,
  collectBundleRows,
  collectCloseCashMoves,
  collectCloseExpenses,
  collectClosePayments,
  collectCurrent,
  collectExpenses,
  collectLastClose,
  collectLedger,
  collectLedgerExists,
  collectParties,
  collectPartyBalance,
  collectPayments,
  collectProducts,
  collectPurchaseLines,
  collectQuotes,
  collectRefundUdhaar,
  collectRestockUsed,
  collectReversals,
  collectSaleLineSale,
  collectSaleLines,
  collectSaleMoved,
  collectSales,
  collectVoids,
  type LookupCollector,
  quoteLineFromRow,
  saleInfoFromRow,
  saleLineByIdFrom,
  saleLineFromRow,
} from './applyOpsCollectors.ts';
import {
  type ApplyContext,
  changedField,
  key,
  type Lookups,
  type QuoteLineInfo,
  rowInGroup,
  type ShopRules,
  type StaffRow,
} from './applyOpsShared.ts';
import type { PushOp } from './opSchema.ts';

export async function loadLookups(
  ctx: ApplyContext,
  ops: PushOp[],
): Promise<Lookups> {
  const { db } = ctx;
  const byTable = new Map<string, Set<string>>();
  const ledgerByTable = new Map<string, Set<string>>();
  const products = new Set<string>();
  const saleProductIds = new Set<string>();
  const saleIds = new Set<string>();
  /** Sales whose void is being pushed; only their void payments are needed. */
  const voidSaleIds = new Set<string>();
  const refundIds = new Set<string>();
  const returnIds = new Set<string>();
  const purchaseIds = new Set<string>();
  const purchaseLineIds = new Set<string>();
  const refundLineIds = new Set<string>();
  const expenseIds = new Set<string>();
  const reversalIds = new Set<string>();
  /** Bundle recipes needed by sale lines, recipe edits and kind changes. */
  const bundleIds = new Set<string>();
  /** Recipe rows touched by a bundle_items op (a delete has no row payload). */
  const bundleItemIds = new Set<string>();
  /** Products being deleted or changing kind: is a bundle using them? */
  const componentCandidates = new Set<string>();
  const partyIds = {
    customer: new Set<string>(),
    supplier: new Set<string>(),
  };
  const deleteParties = {
    customer: new Set<string>(),
    supplier: new Set<string>(),
  };
  const closeDevices = new Set<string>();
  const quoteIds = new Set<string>();
  /** Lines whose stored row id is needed even when the op names another quote. */
  const quoteLineIds = new Set<string>();
  let closeStart = Number.POSITIVE_INFINITY;
  let closeEnd = Number.NEGATIVE_INFINITY;
  for (const op of ops) {
    if (
      (op.tbl === 'sale_voids' || op.tbl === 'refunds') &&
      typeof op.row?.sale_id === 'string'
    )
      saleIds.add(op.row.sale_id);
    // A reissued sale is checked against the snapshot of the sale it replaces (07 §6.2),
    // so its lines must be loaded as well.
    if (
      op.tbl === 'sales' &&
      op.kind !== 'delete' &&
      typeof op.row?.replaces_sale_id === 'string'
    )
      saleIds.add(op.row.replaces_sale_id);
    if (
      op.tbl === 'quotations' &&
      op.kind !== 'delete' &&
      typeof op.row?.converted_sale_id === 'string'
    )
      saleIds.add(op.row.converted_sale_id);
    if (op.tbl === 'sale_voids' && typeof op.row?.sale_id === 'string')
      voidSaleIds.add(op.row.sale_id);
    if (op.tbl === 'sales' && typeof op.row?.customer_id === 'string')
      partyIds.customer.add(op.row.customer_id);
    if (
      op.tbl === 'quotations' &&
      op.kind !== 'delete' &&
      typeof op.row?.customer_id === 'string'
    )
      partyIds.customer.add(op.row.customer_id);
    if (op.tbl === 'purchases' && typeof op.row?.supplier_id === 'string')
      partyIds.supplier.add(op.row.supplier_id);
    if (
      op.tbl === 'supplier_returns' &&
      typeof op.row?.supplier_id === 'string'
    )
      partyIds.supplier.add(op.row.supplier_id);
    if (op.tbl === 'refunds' && typeof op.row?.id === 'string')
      refundIds.add(op.row.id);
    if (op.tbl === 'refund_lines' && typeof op.row?.sale_line_id === 'string')
      refundLineIds.add(op.row.sale_line_id);
    if (
      (op.tbl === 'sale_lines' || op.tbl === 'quotation_lines') &&
      typeof op.row?.product_id === 'string'
    ) {
      saleProductIds.add(op.row.product_id);
      products.add(op.row.product_id);
    }
    if (
      (op.tbl === 'sale_lines' || op.tbl === 'quotation_lines') &&
      typeof op.row?.bundle_id === 'string'
    )
      saleProductIds.add(op.row.bundle_id);
    if (op.tbl === 'sale_lines' && typeof op.row?.bundle_id === 'string')
      bundleIds.add(op.row.bundle_id);
    if (op.tbl === 'bundle_items') {
      if (typeof op.row?.bundle_id === 'string')
        bundleIds.add(op.row.bundle_id);
      const itemId = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof itemId === 'string') bundleItemIds.add(itemId);
    }
    if (op.tbl === 'products') {
      const id = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof id === 'string') {
        // Only a delete or a kind change needs "is a bundle using this product?".
        // A normal price/cost edit must stay allowed (D-231).
        if (
          op.kind === 'delete' ||
          op.row?.deleted_at != null ||
          (op.changed_fields ?? []).includes('kind')
        )
          componentCandidates.add(id);
        // The D-229 invariants are checked on the state every product op leaves, so its
        // recipe must be loaded even when the op writes neither `kind` nor `track_stock`
        // (API-H6). A deleted row keeps the old recipe for the delete checks.
        if (op.kind !== 'delete') bundleIds.add(id);
        saleProductIds.add(id);
      }
    }
    if (op.tbl === 'bundle_items') {
      for (const field of ['bundle_id', 'component_product_id'] as const) {
        const id = op.row?.[field];
        if (typeof id === 'string') saleProductIds.add(id);
      }
    }
    if (
      (op.tbl === 'purchase_lines' || op.tbl === 'supplier_return_lines') &&
      typeof op.row?.product_id === 'string'
    )
      saleProductIds.add(op.row.product_id);
    if (
      op.tbl === 'day_closes' &&
      op.kind === 'insert' &&
      typeof op.row?.device_id === 'string'
    ) {
      const start = Number(op.row.period_start);
      const end = Number(op.row.period_end);
      if (
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start <= end
      ) {
        closeDevices.add(op.row.device_id);
        closeStart = Math.min(closeStart, start);
        closeEnd = Math.max(closeEnd, end);
      }
    }
    if (op.tbl === 'supplier_returns' && typeof op.row?.id === 'string')
      returnIds.add(op.row.id);
    if (
      op.tbl === 'purchases' &&
      op.kind === 'insert' &&
      typeof op.row?.id === 'string'
    )
      purchaseIds.add(op.row.id);
    if (
      op.tbl === 'supplier_return_lines' &&
      typeof op.row?.purchase_line_id === 'string'
    )
      purchaseLineIds.add(op.row.purchase_line_id);
    if (
      (op.kind === 'delete' ||
        (op.kind === 'upsert' && op.row?.deleted_at != null)) &&
      (op.tbl === 'customers' || op.tbl === 'suppliers')
    ) {
      const partyId = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof partyId === 'string')
        deleteParties[op.tbl === 'customers' ? 'customer' : 'supplier'].add(
          partyId,
        );
    }
    if (op.tbl === 'quotations') {
      const id = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof id === 'string') quoteIds.add(id);
    }
    if (op.tbl === 'quotation_lines' && typeof op.row?.quote_id === 'string')
      quoteIds.add(op.row.quote_id);
    if (op.tbl === 'quotation_lines') {
      const id = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof id === 'string' && id !== '') quoteLineIds.add(id);
    }
    if (isMasterTable(op.tbl)) {
      const id =
        op.kind === 'delete'
          ? op.row_id
          : typeof op.row?.id === 'string'
            ? op.row.id
            : undefined;
      if (id) {
        const set = byTable.get(op.tbl) ?? new Set<string>();
        set.add(id);
        byTable.set(op.tbl, set);
      }
    }
    if (isLedgerTable(op.tbl) && typeof op.row?.id === 'string') {
      const set = ledgerByTable.get(op.tbl) ?? new Set<string>();
      set.add(op.row.id);
      ledgerByTable.set(op.tbl, set);
    }
    if (op.tbl === 'stock_movements' && typeof op.row?.product_id === 'string')
      products.add(op.row.product_id);
    if (
      (op.tbl === 'purchase_lines' || op.tbl === 'supplier_return_lines') &&
      typeof op.row?.product_id === 'string'
    )
      products.add(op.row.product_id);
    if (
      op.tbl === 'expenses' &&
      op.kind === 'insert' &&
      typeof op.row?.reverses_id === 'string'
    ) {
      reversalIds.add(op.row.reverses_id);
      expenseIds.add(op.row.reverses_id);
    }
    if (
      (op.tbl === 'payments' || op.tbl === 'ledger_entries') &&
      typeof op.row?.party_id === 'string'
    ) {
      if (op.row.party_type === 'customer')
        partyIds.customer.add(op.row.party_id);
      if (op.row.party_type === 'supplier')
        partyIds.supplier.add(op.row.party_id);
    }
  }
  const preloadedQuoteLines: QuoteLineInfo[] = [];
  let preRowsRead = 0;
  const quoteLineColumns = `id, quote_id, line_no, product_id, name_snapshot, sku_snapshot,
    qty_milli, unit_price, gross, discount_type, discount_value, discount,
    net, note, unit_cost_snapshot, bundle_id, bundle_group, bundle_name,
    bundle_qty, bundle_price, bundle_component_qty_milli, bundle_discount,
    created_at, deleted_at, rev, updated_by`;
  if (quoteLineIds.size > 0 || quoteIds.size > 0) {
    // One budgeted batch replaces two sequential preload loops and the duplicate
    // full-column query in the main batch (H9). A line referenced by id and also
    // belonging to a touched quote may come back twice; the maps below de-duplicate it.
    const lineIds = [...quoteLineIds];
    const quoteList = [...quoteIds];
    const stmts: D1PreparedStatement[] = [];
    let lineAt = 0;
    let quoteAt = 0;
    while (lineAt < lineIds.length || quoteAt < quoteList.length) {
      const lineCap =
        quoteList.length > 0 && quoteList.length <= 15
          ? 90 - quoteList.length
          : 90;
      const lineChunk = lineIds.slice(lineAt, lineAt + lineCap);
      const quoteChunk =
        quoteAt === 0 && quoteList.length <= 90 - lineChunk.length
          ? quoteList
          : quoteList.slice(
              quoteAt,
              quoteAt + Math.max(0, 90 - lineChunk.length),
            );
      const selects: string[] = [];
      const params: string[] = [];
      const quoteParamStart = 2 + lineChunk.length;
      const excludeList =
        quoteChunk.length > 0
          ? quoteChunk
          : quoteList.length > 0 && quoteList.length <= 90 - lineChunk.length
            ? quoteList
            : [];
      const excludeParamStart = 2 + lineChunk.length;
      if (lineChunk.length > 0) {
        // Lines of a touched quote are already returned by the second branch; do not
        // return each edited line twice (H15).
        const excludeQuotes =
          excludeList.length === 0
            ? ''
            : ` AND quote_id NOT IN (${excludeList
                .map((_, j) => `?${excludeParamStart + j}`)
                .join(', ')})`;
        selects.push(
          `SELECT ${quoteLineColumns} FROM quotation_lines WHERE tenant_id = ?1 AND id IN (${lineChunk
            .map((_, j) => `?${2 + j}`)
            .join(', ')})${excludeQuotes}`,
        );
        params.push(...lineChunk);
        if (quoteChunk.length === 0 && excludeList.length > 0)
          params.push(...excludeList);
      }
      if (quoteChunk.length > 0) {
        selects.push(
          `SELECT ${quoteLineColumns} FROM quotation_lines WHERE tenant_id = ?1 AND quote_id IN (${quoteChunk
            .map((_, j) => `?${quoteParamStart + j}`)
            .join(', ')})`,
        );
        params.push(...quoteChunk);
      }
      if (selects.length === 0) break;
      // UNION ALL (not OR) keeps both tenant-leading index probes: an OR over `id` and
      // `quote_id` made SQLite scan every quotation line of the tenant (H9).
      stmts.push(db.prepare(selects.join(' UNION ALL '), ...params));
      lineAt += lineChunk.length;
      quoteAt += quoteChunk.length;
    }
    ctx.budget.take();
    const res = await db.batch(stmts);
    for (const result of res) preRowsRead += Number(result.meta.rows_read ?? 0);
    for (const result of res) {
      for (const row of (result.results ?? []) as Array<
        Record<string, unknown>
      >) {
        const line = quoteLineFromRow(row);
        preloadedQuoteLines.push(line);
        // A header-only edit still validates every stored line, so its product and
        // bundle rows must be in `look.products`; the op payload carries no line
        // columns (API-M2).
        if (line.product_id !== null) {
          products.add(line.product_id);
          saleProductIds.add(line.product_id);
        }
        if (line.bundle_id !== null) saleProductIds.add(line.bundle_id);
        // A recovery line op may omit `quote_id`; the stored parent is authoritative and
        // the main batch must still load that quote header and its other lines.
        quoteIds.add(line.quote_id);
      }
    }
    // Every referenced line is in `preloadedQuoteLines`, including its `rev` and
    // `deleted_at`; the master batch must not read it a third time (H15). The full
    // quotation rows above also populate `look.current`, so the header probe is
    // redundant too.
    byTable.delete('quotation_lines');
    byTable.delete('quotations');
  }

  // Fold `products`, `customers` and `suppliers` master-table revision checks into
  // their richer queries below so edited rows are read once, not twice (M11).
  const productList = [...new Set([...products, ...saleProductIds])];
  const productSet = new Set(productList);
  for (const id of byTable.get('products') ?? []) {
    if (!productSet.has(id)) {
      productSet.add(id);
      productList.push(id);
    }
  }
  byTable.delete('products');
  for (const id of byTable.get('customers') ?? []) partyIds.customer.add(id);
  byTable.delete('customers');
  for (const id of byTable.get('suppliers') ?? []) partyIds.supplier.add(id);
  byTable.delete('suppliers');

  const stmts: D1PreparedStatement[] = [
    db.prepare(
      'SELECT id, role, permissions_json, max_discount_bp, active, deleted_at, created_at, updated_at, rev FROM staff WHERE tenant_id = ?1',
    ),
    db.prepare(
      `SELECT b.id, b.bill_prefix, b.deleted_at,
         (SELECT COUNT(*) FROM devices d
          WHERE d.tenant_id = ?1 AND d.branch_id = b.id
            AND d.revoked_at IS NULL) AS active_devices
       FROM branches b WHERE b.tenant_id = ?1`,
    ),
    // Shop rules travel in the same batch: a separate `db.first` after it cost one D1
    // round trip (and one budget slot) on every push and retry round.
    db.prepare(
      'SELECT tax_rate_bp, tax_mode, cost_method, round_total_to, default_credit_limit, timezone, updated_at FROM shop WHERE tenant_id = ?1',
    ),
  ];
  // `stmts` starts with staff, branches and shop; `collectors` stays aligned with
  // every statement after those three.
  const collectors: LookupCollector[] = [];
  for (const [tbl, ids] of byTable) {
    const list = [...ids];
    for (let i = 0; i < list.length; i += 90) {
      const chunk = list.slice(i, i + 90);
      const extra = tbl === 'shop' ? ', setup_completed_at' : '';
      stmts.push(
        db.prepare(
          `SELECT id, rev, deleted_at${extra} FROM ${tbl} WHERE tenant_id = ?1 AND id IN (${chunk.map((_, j) => `?${j + 2}`).join(', ')})`,
          ...chunk,
        ),
      );
      collectors.push((look, rows) => collectCurrent(look, rows, tbl));
    }
  }
  for (const [tbl, ids] of ledgerByTable) {
    const list = [...ids];
    for (let i = 0; i < list.length; i += 90) {
      const chunk = list.slice(i, i + 90);
      stmts.push(
        db.prepare(
          `SELECT id FROM ${tbl} WHERE tenant_id = ?1 AND id IN (${chunk.map((_, j) => `?${j + 2}`).join(', ')})`,
          ...chunk,
        ),
      );
      collectors.push((look, rows) => collectLedgerExists(look, rows, tbl));
    }
  }
  const productQuery = (params: string) =>
    `SELECT id, rev, price, avg_cost, last_cost, track_stock, updated_at, kind,
      bundle_since, deleted_at, on_hand_milli AS on_hand, cost_changed_at
     FROM products WHERE tenant_id = ?1 AND id IN (${params})`;
  for (let i = 0; i < productList.length; i += 90) {
    const chunk = productList.slice(i, i + 90);
    const params = chunk.map((_, j) => `?${j + 2}`).join(', ');
    stmts.push(db.prepare(productQuery(params), ...chunk));
    collectors.push(collectProducts);
  }
  // A narrowed bundle_items update carries only the changed columns, so its bundle and
  // component ids are known only from the stored row. Load those products too; the
  // recipe check cannot resolve them from the op payload alone.
  const bundleItemList = [...bundleItemIds];
  for (let i = 0; i < bundleItemList.length; i += 90) {
    const chunk = bundleItemList.slice(i, i + 90);
    const params = chunk.map((_, j) => `?${j + 2}`).join(', ');
    stmts.push(
      db.prepare(
        `SELECT id, price, avg_cost, last_cost, track_stock, updated_at, kind,
          bundle_since, deleted_at, on_hand_milli AS on_hand, cost_changed_at
         FROM products WHERE tenant_id = ?1 AND id IN (
           SELECT bundle_id FROM bundle_items WHERE tenant_id = ?1 AND id IN (${params})
           UNION
           SELECT component_product_id FROM bundle_items WHERE tenant_id = ?1 AND id IN (${params})
         )`,
        ...chunk,
      ),
    );
    collectors.push(collectProducts);
  }
  const chunked = (
    ids: Set<string>,
    sql: (params: string) => string,
    collect: LookupCollector,
  ) => {
    const list = [...ids];
    for (let i = 0; i < list.length; i += 90) {
      const chunk = list.slice(i, i + 90);
      stmts.push(
        db.prepare(sql(chunk.map((_, j) => `?${j + 2}`).join(', ')), ...chunk),
      );
      collectors.push(collect);
    }
  };
  chunked(
    quoteIds,
    (p) =>
      `SELECT id, rev, deleted_at, quote_no, quote_seq, branch_id, device_id, staff_id,
        customer_id, business_date, valid_until, status, line_count, items_qty_milli,
        gross_total, item_discount_total, subtotal, bill_discount_type,
        bill_discount_value, bill_discount, tax_rate_bp, tax, tax_inclusive,
        round_total_to, rounding, total, converted_sale_id, converted_at,
        cancelled_reason, cancelled_at, created_at, updated_at, updated_by
       FROM quotations WHERE tenant_id = ?1 AND id IN (${p})`,
    collectQuotes,
  );
  chunked(
    saleIds,
    (p) =>
      `SELECT id, business_date, branch_id, customer_id, udhaar_amount, paid_total FROM sales WHERE tenant_id = ?1 AND id IN (${p})`,
    collectSales,
  );
  chunked(
    saleIds,
    (p) =>
      `SELECT sale_id AS id, SUM(udhaar_part) AS n, SUM(amount) AS amount FROM refunds WHERE tenant_id = ?1 AND sale_id IN (${p}) GROUP BY sale_id`,
    collectRefundUdhaar,
  );
  chunked(
    refundLineIds,
    (p) =>
      `SELECT id, sale_id FROM sale_lines WHERE tenant_id = ?1 AND id IN (${p})`,
    collectSaleLineSale,
  );
  chunked(
    saleIds,
    (p) =>
      `SELECT r.sale_id AS sale_id, m.product_id AS product_id,
              m.qty_delta_milli AS qty
       FROM refunds r CROSS JOIN stock_movements m
         ON m.tenant_id = r.tenant_id AND m.ref_id = r.id
        AND m.reason_code = 'refund_return'
       WHERE r.tenant_id = ?1 AND m.tenant_id = ?1 AND r.sale_id IN (${p})
       UNION ALL
       SELECT r.sale_id, m.product_id, m.qty_delta_milli
       FROM refunds r CROSS JOIN stock_movements m
         ON m.tenant_id = r.tenant_id AND m.ref_type = 'refund'
        AND m.ref_id = r.id AND m.reason_code = 'entry_fix'
        AND m.qty_delta_milli < 0
       WHERE r.tenant_id = ?1 AND m.tenant_id = ?1 AND r.sale_id IN (${p})
       UNION ALL
       SELECT v.sale_id, m.product_id, m.qty_delta_milli
       FROM sale_voids v CROSS JOIN stock_movements m
         ON m.tenant_id = v.tenant_id AND m.ref_id = v.id
        AND m.reason_code = 'void_return'
       WHERE v.tenant_id = ?1 AND m.tenant_id = ?1 AND v.sale_id IN (${p})
       UNION ALL
       SELECT v.sale_id, m.product_id, m.qty_delta_milli
       FROM sale_voids v CROSS JOIN stock_movements m
         ON m.tenant_id = v.tenant_id AND m.ref_type = 'void'
        AND m.ref_id = v.id AND m.reason_code = 'entry_fix'
        AND m.qty_delta_milli < 0
       WHERE v.tenant_id = ?1 AND m.tenant_id = ?1 AND v.sale_id IN (${p})`,
    collectRestockUsed,
  );
  chunked(
    refundIds,
    (p) =>
      `SELECT refund_id AS id, direction, purpose, method, amount FROM payments WHERE tenant_id = ?1 AND refund_id IN (${p})`,
    (look, rows) => collectPayments(look, rows, 'refund'),
  );
  chunked(
    returnIds,
    (p) =>
      `SELECT supplier_return_id AS id, direction, purpose, method, amount FROM payments WHERE tenant_id = ?1 AND supplier_return_id IN (${p})`,
    (look, rows) => collectPayments(look, rows, 'sret'),
  );
  chunked(
    purchaseIds,
    (p) =>
      `SELECT purchase_id AS id, direction, purpose, method, amount FROM payments WHERE tenant_id = ?1 AND purchase_id IN (${p})`,
    (look, rows) => collectPayments(look, rows, 'purchase'),
  );
  chunked(
    voidSaleIds,
    (p) =>
      `SELECT sale_id AS id, direction, purpose, method, amount FROM payments WHERE tenant_id = ?1 AND purpose = 'void' AND sale_id IN (${p})`,
    (look, rows) => collectPayments(look, rows, 'sale'),
  );
  chunked(
    saleIds,
    (p) =>
      `SELECT id, sale_id, product_id, qty_milli, bundle_group, bundle_component_qty_milli, bundle_qty, bundle_id, bundle_name, bundle_price, bundle_discount, name_snapshot, net, unit_price FROM sale_lines WHERE tenant_id = ?1 AND sale_id IN (${p})`,
    collectSaleLines,
  );
  // Only the recipes this push can affect: the bundles named by sale/recipe/product ops,
  // the bundles of touched recipe rows (a delete has no row payload) and the bundles that
  // use a product being deleted or re-kinded. A normal sale with no bundle costs zero
  // reads here (D-231). Soft-deleted rows are included so a fresh-sale check can tell the
  // stored recipe apart from the one the till sold (API-M2); the active maps filter them out.
  const bundleSql = (where: string) =>
    `SELECT id, bundle_id, component_product_id, qty_milli, sort_order, updated_at, deleted_at FROM bundle_items WHERE tenant_id = ?1 AND ${where}`;
  chunked(
    bundleIds,
    (p) => bundleSql(`bundle_id IN (${p})`),
    collectBundleRows,
  );
  chunked(
    bundleItemIds,
    (p) =>
      bundleSql(
        `bundle_id IN (SELECT bundle_id FROM bundle_items WHERE tenant_id = ?1 AND id IN (${p}))`,
      ),
    collectBundleRows,
  );
  chunked(
    componentCandidates,
    (p) => bundleSql(`component_product_id IN (${p})`),
    collectBundleRows,
  );
  chunked(
    componentCandidates,
    (p) =>
      `SELECT p.id FROM products p JOIN bundle_items bi ON bi.tenant_id = p.tenant_id AND bi.bundle_id = p.id WHERE p.tenant_id = ?1 AND bi.tenant_id = ?1 AND bi.deleted_at IS NULL AND p.deleted_at IS NOT NULL AND bi.component_product_id IN (${p})`,
    collectBundleDeleted,
  );
  chunked(
    saleIds,
    (p) =>
      `SELECT ref_id AS sale_id, product_id, SUM(-qty_delta_milli) AS qty FROM stock_movements WHERE tenant_id = ?1 AND reason_code = 'sale' AND ref_id IN (${p}) AND qty_delta_milli < 0 GROUP BY ref_id, product_id`,
    collectSaleMoved,
  );
  chunked(
    refundIds,
    (p) =>
      `SELECT source_id AS id, party_type, party_id, amount FROM ledger_entries WHERE tenant_id = ?1 AND source_type = 'refund' AND source_id IN (${p})`,
    collectLedger,
  );
  chunked(
    saleIds,
    (p) =>
      `SELECT sale_id AS id FROM sale_voids WHERE tenant_id = ?1 AND sale_id IN (${p})`,
    collectVoids,
  );
  chunked(
    purchaseLineIds,
    (p) =>
      `SELECT pl.id AS id, pu.supplier_id AS supplier_id FROM purchase_lines pl JOIN purchases pu ON pu.tenant_id = ?1 AND pu.id = pl.purchase_id WHERE pl.tenant_id = ?1 AND pl.id IN (${p})`,
    collectPurchaseLines,
  );
  chunked(
    expenseIds,
    (p) =>
      `SELECT id, amount, method, reverses_id, business_date FROM expenses WHERE tenant_id = ?1 AND id IN (${p})`,
    collectExpenses,
  );
  chunked(
    reversalIds,
    (p) =>
      `SELECT reverses_id AS id FROM expenses WHERE tenant_id = ?1 AND reverses_id IN (${p})`,
    collectReversals,
  );
  chunked(
    partyIds.customer,
    (p) =>
      `SELECT id, rev, deleted_at, hard_limit FROM customers WHERE tenant_id = ?1 AND id IN (${p})`,
    (look, rows) => collectParties(look, rows, 'customer'),
  );
  chunked(
    partyIds.supplier,
    (p) =>
      `SELECT id, rev, deleted_at FROM suppliers WHERE tenant_id = ?1 AND id IN (${p})`,
    (look, rows) => collectParties(look, rows, 'supplier'),
  );
  for (const type of ['customer', 'supplier'] as const) {
    chunked(
      deleteParties[type],
      (p) =>
        `SELECT party_id AS id, COALESCE(SUM(amount), 0) AS n FROM ledger_entries WHERE tenant_id = ?1 AND party_type = '${type}' AND party_id IN (${p}) GROUP BY party_id`,
      collectPartyBalance(type),
    );
  }
  // One indexed equality probe per device returns its latest close; the old correlated
  // NOT EXISTS scanned every close the device had ever recorded (H11).
  for (const deviceId of closeDevices) {
    stmts.push(
      db.prepare(
        `SELECT device_id AS id, id AS close_id, period_end, counted_cash
         FROM day_closes WHERE tenant_id = ?1 AND device_id = ?2
         ORDER BY period_end DESC LIMIT 1`,
        deviceId,
      ),
    );
    collectors.push(collectLastClose);
  }
  const closeList = [...closeDevices];
  if (
    closeList.length > 0 &&
    Number.isFinite(closeStart) &&
    Number.isFinite(closeEnd)
  ) {
    for (let i = 0; i < closeList.length; i += 90) {
      const chunk = closeList.slice(i, i + 90);
      const params = chunk.map((_, j) => `?${j + 4}`).join(', ');
      stmts.push(
        db.prepare(
          `SELECT id, device_id, direction, purpose, method, amount, created_at FROM payments WHERE tenant_id = ?1 AND created_at > ?2 AND created_at <= ?3 AND method = 'cash' AND device_id IN (${params})`,
          closeStart,
          closeEnd,
          ...chunk,
        ),
      );
      collectors.push(collectClosePayments);
      stmts.push(
        db.prepare(
          `SELECT id, device_id, kind, amount, created_at FROM cash_moves WHERE tenant_id = ?1 AND created_at > ?2 AND created_at <= ?3 AND device_id IN (${params})`,
          closeStart,
          closeEnd,
          ...chunk,
        ),
      );
      collectors.push(collectCloseCashMoves);
      stmts.push(
        db.prepare(
          `SELECT id, device_id, amount, method, reverses_id, created_at FROM expenses WHERE tenant_id = ?1 AND created_at > ?2 AND created_at <= ?3 AND method = 'cash' AND device_id IN (${params})`,
          closeStart,
          closeEnd,
          ...chunk,
        ),
      );
      collectors.push(collectCloseExpenses);
    }
  }
  ctx.budget.take();
  const res = await db.batch(stmts);
  if (res.length !== collectors.length + 3)
    throw new Error('applyOps lookup batch does not match its collectors');
  const shop = (res[2]?.results?.[0] ?? null) as ShopRules | null;
  const look: Lookups = {
    sales: new Map(),
    pushedSales: new Map(),
    refundUdhaar: new Map(),
    refundAmount: new Map(),
    pushedRefundUdhaar: new Map(),
    pushedRefundAmount: new Map(),
    existingVoids: new Set(),
    linkedPayments: new Map(),
    linkedLedger: new Map(),
    purchaseLineSupplier: new Map(),
    saleLineSale: new Map(),
    saleLinesBySale: new Map(),
    saleLineById: new Map(),
    bundleRecipes: new Map(),
    bundleRecipeHistory: new Map(),
    bundleItemById: new Map(),
    bundleItemRows: new Map(),
    bundleOfComponent: new Map(),
    bundleDeleted: new Set(),
    saleMoved: new Map(),
    restockUsed: new Map(),
    customers: new Set(),
    suppliers: new Set(),
    forwardParties: new Set(),
    forwardPartyDeleted: new Map(),
    partyDeleted: new Map(),
    staff: new Map(),
    branches: new Map(),
    current: new Map(),
    existingLedger: new Set(),
    onHand: new Map(),
    expenses: new Map(),
    existingReversals: new Set(),
    pushedCreates: new Set(),
    shop,
    partyBalances: new Map(),
    products: new Map(),
    quotes: new Map(),
    quoteLinesByQuote: new Map(),
    quoteLineById: new Map(),
    lastClose: new Map(),
    pushedCloses: new Map(),
    closePayments: new Map(),
    closeCashMoves: new Map(),
    closeExpenses: new Map(),
    rowsRead:
      preRowsRead +
      res.reduce((sum, result) => sum + (result.meta.rows_read ?? 0), 0),
  };
  const seenQuoteLines = new Set<string>();
  for (const line of preloadedQuoteLines) {
    if (seenQuoteLines.has(line.id)) continue;
    seenQuoteLines.add(line.id);
    look.quoteLineById.set(line.id, line);
    look.current.set(key('quotation_lines', line.id), {
      id: line.id,
      rev: line.rev,
      deleted_at: line.deleted_at,
    });
    const list = look.quoteLinesByQuote.get(line.quote_id) ?? [];
    list.push(line);
    look.quoteLinesByQuote.set(line.quote_id, list);
  }
  for (const s of (res[0]?.results ?? []) as StaffRow[])
    look.staff.set(s.id, s);
  for (const b of (res[1]?.results ?? []) as {
    id: string;
    bill_prefix: string;
    deleted_at: number | null;
    active_devices: number;
  }[])
    look.branches.set(b.id, {
      bill_prefix: b.bill_prefix,
      deleted_at: b.deleted_at,
      active_devices: Number(b.active_devices ?? 0),
    });
  // A sale/purchase may reference a party created in a later transaction of this push;
  // the batch orders parents first, and the real FK rejects a parent whose create was
  // rejected. Payments/ledger rows have no such FK and deliberately do not use this set.
  for (const op of ops) {
    if (op.kind === 'delete' || typeof op.row?.id !== 'string') continue;
    if (op.tbl === 'customers') {
      const partyKey = key('customer', op.row.id);
      look.forwardParties.add(partyKey);
      look.forwardPartyDeleted.set(
        partyKey,
        op.row.deleted_at === null || op.row.deleted_at === undefined
          ? null
          : Number(op.row.deleted_at),
      );
    }
    if (op.tbl === 'suppliers') {
      const partyKey = key('supplier', op.row.id);
      look.forwardParties.add(partyKey);
      look.forwardPartyDeleted.set(
        partyKey,
        op.row.deleted_at === null || op.row.deleted_at === undefined
          ? null
          : Number(op.row.deleted_at),
      );
    }
  }
  collectors.forEach((collect, index) => {
    collect(
      look,
      (res[index + 3]?.results ?? []) as Array<Record<string, unknown>>,
    );
  });
  return look;
}

/**
 * Applies the lookups of a successfully planned transaction to the next transaction in
 * the push. These were previously pre-loaded from every op, so a rejected transaction
 * could leak a customer/supplier/sale/refund into a later one (API-H2).
 */
export function applyLookupChanges(
  look: Lookups,
  ops: PushOp[],
  now: number,
): void {
  // A later transaction in the same push may refund the same sale again; map the
  // refund and sale-line ids of this transaction before walking it so the restock
  // overlay can account for them regardless of op order.
  const refundSale = new Map<string, string>();
  const saleLineProduct = new Map<string, string>();
  const saleLineInfo = new Map<
    string,
    Map<string, { qty: number; latest: number }>
  >();
  const movementSaleQty = new Map<string, number>();
  for (const op of ops) {
    if (op.kind === 'delete' || !op.row) continue;
    if (
      op.tbl === 'refunds' &&
      typeof op.row.id === 'string' &&
      typeof op.row.sale_id === 'string'
    )
      refundSale.set(op.row.id, op.row.sale_id);
    if (
      op.tbl === 'sale_lines' &&
      typeof op.row.id === 'string' &&
      typeof op.row.product_id === 'string'
    ) {
      saleLineProduct.set(op.row.id, op.row.product_id);
      if (typeof op.row.sale_id === 'string') {
        const byProduct =
          saleLineInfo.get(op.row.sale_id) ??
          new Map<string, { qty: number; latest: number }>();
        const qty = Number(op.row.qty_milli ?? 0);
        if (Number.isSafeInteger(qty) && qty > 0) {
          const info = byProduct.get(op.row.product_id) ?? {
            qty: 0,
            latest: 0,
          };
          info.qty += qty;
          info.latest = Math.max(info.latest, Number(op.row.created_at ?? 0));
          byProduct.set(op.row.product_id, info);
        }
        saleLineInfo.set(op.row.sale_id, byProduct);
      }
    }
    if (
      op.tbl === 'stock_movements' &&
      op.row.reason_code === 'sale' &&
      typeof op.row.ref_id === 'string' &&
      typeof op.row.product_id === 'string' &&
      Number(op.row.qty_delta_milli ?? 0) < 0
    ) {
      const key = `${op.row.ref_id}\u0000${op.row.product_id}`;
      movementSaleQty.set(
        key,
        (movementSaleQty.get(key) ?? 0) - Number(op.row.qty_delta_milli ?? 0),
      );
    }
  }
  for (const op of ops) {
    if (op.tbl === 'customers' || op.tbl === 'suppliers') {
      const type = op.tbl === 'customers' ? 'customer' : 'supplier';
      const set = type === 'customer' ? look.customers : look.suppliers;
      const id = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof id !== 'string' || id === '') continue;
      set.add(id);
      const deleted =
        op.kind === 'delete'
          ? now
          : op.row?.deleted_at === null || op.row?.deleted_at === undefined
            ? null
            : Number(op.row.deleted_at);
      const previous = look.partyDeleted.get(key(type, id));
      // A soft-deleted party is never resurrected by an edit later in the push (API-M2).
      look.partyDeleted.set(
        key(type, id),
        previous === null || previous === undefined ? deleted : previous,
      );
      continue;
    }
    if (op.tbl === 'branches') {
      const id = op.kind === 'delete' ? op.row_id : op.row?.id;
      if (typeof id !== 'string' || id === '') continue;
      if (op.kind === 'delete') {
        look.branches.delete(id);
        continue;
      }
      const row = op.row;
      if (!row) continue;
      const previous = look.branches.get(id);
      if (!previous) {
        look.branches.set(id, {
          bill_prefix: String(row.bill_prefix ?? ''),
          deleted_at:
            row.deleted_at === undefined || row.deleted_at === null
              ? null
              : Number(row.deleted_at),
          active_devices: 0,
        });
        continue;
      }
      const billPrefix =
        changedField(op, 'bill_prefix') && typeof row.bill_prefix === 'string'
          ? row.bill_prefix
          : previous.bill_prefix;
      let deletedAt = previous.deleted_at;
      // planOp never resurrects a soft-deleted branch; only a live branch can
      // become deleted through an edit later in the same push.
      if (
        (deletedAt === null || deletedAt === undefined) &&
        changedField(op, 'deleted_at')
      )
        deletedAt =
          row.deleted_at === undefined || row.deleted_at === null
            ? null
            : Number(row.deleted_at);
      look.branches.set(id, {
        bill_prefix: billPrefix,
        deleted_at: deletedAt,
        active_devices: previous.active_devices,
      });
      continue;
    }
    if (op.kind === 'delete' || typeof op.row?.id !== 'string') continue;
    const id = op.row.id;
    if (
      op.kind === 'upsert' &&
      (op.base_rev ?? 0) === 0 &&
      isMasterTable(op.tbl)
    )
      look.pushedCreates.add(key(op.tbl, id));
    if (op.tbl === 'sales') {
      look.pushedSales.set(id, saleInfoFromRow(op.row));
      // A sale whose tracked movement is server-repaired still removed those units;
      // later transactions of the same push must see the repaired remainder in the
      // restock cap, matching stockRepairStatements exactly (including its product
      // track-stock and freshness guards, and partial client movements).
      for (const [productId, info] of saleLineInfo.get(id) ?? []) {
        const product = look.products.get(productId);
        if (
          product?.track_stock !== 1 ||
          info.latest < Number(product.updated_at ?? 0)
        )
          continue;
        const clientMoved = movementSaleQty.get(`${id}\u0000${productId}`) ?? 0;
        const missing = info.qty - clientMoved;
        if (missing <= 0) continue;
        const moved = look.saleMoved.get(id) ?? new Map<string, number>();
        moved.set(productId, (moved.get(productId) ?? 0) + missing);
        look.saleMoved.set(id, moved);
      }
      continue;
    }
    if (op.tbl === 'sale_lines' && op.kind === 'insert') {
      const saleId = typeof op.row.sale_id === 'string' ? op.row.sale_id : '';
      if (saleId === '' || look.saleLineById.has(id)) continue;
      const line = saleLineFromRow({ ...op.row, id });
      look.saleLineById.set(id, saleLineByIdFrom(line, saleId));
      look.saleLineSale.set(id, saleId);
      const list = look.saleLinesBySale.get(saleId) ?? [];
      list.push(line);
      look.saleLinesBySale.set(saleId, list);
      continue;
    }
    if (
      op.tbl === 'refunds' &&
      op.kind === 'insert' &&
      typeof op.row.sale_id === 'string'
    ) {
      const saleId = op.row.sale_id;
      look.pushedRefundUdhaar.set(
        saleId,
        (look.pushedRefundUdhaar.get(saleId) ?? 0) +
          Number(op.row.udhaar_part ?? 0),
      );
      look.pushedRefundAmount.set(
        saleId,
        (look.pushedRefundAmount.get(saleId) ?? 0) + Number(op.row.amount ?? 0),
      );
    }
    if (op.tbl === 'refund_lines' && op.kind === 'insert') {
      const restock = op.row.restock === undefined ? 1 : Number(op.row.restock);
      if (restock === 1) {
        const qty = Number(op.row.qty_milli ?? 0);
        const refundId = String(op.row.refund_id ?? '');
        const saleLineId = String(op.row.sale_line_id ?? '');
        const saleId = refundSale.get(refundId);
        const productId =
          saleLineProduct.get(saleLineId) ??
          look.saleLineById.get(saleLineId)?.product_id ??
          null;
        if (saleId && productId && Number.isSafeInteger(qty) && qty > 0) {
          const map = look.restockUsed.get(saleId) ?? new Map<string, number>();
          map.set(productId, (map.get(productId) ?? 0) + qty);
          look.restockUsed.set(saleId, map);
        }
      }
    }
    if (op.tbl === 'stock_movements' && op.kind === 'insert') {
      const reason = String(op.row.reason_code ?? '');
      const qty = Number(op.row.qty_delta_milli ?? 0);
      if (
        reason === 'sale' &&
        qty < 0 &&
        typeof op.row.ref_id === 'string' &&
        typeof op.row.product_id === 'string'
      ) {
        const saleId = op.row.ref_id;
        const moved = look.saleMoved.get(saleId) ?? new Map<string, number>();
        moved.set(op.row.product_id, (moved.get(op.row.product_id) ?? 0) - qty);
        look.saleMoved.set(saleId, moved);
      }
    }
    if (op.tbl === 'sale_voids' && typeof op.row.sale_id === 'string') {
      const saleId = op.row.sale_id;
      look.existingVoids.add(saleId);
      // A void returns every sold tracked unit of the bill to stock (client movement or
      // server repair fills the remainder), so no later transaction of this push may
      // restock the same sale/product again.
      const markFull = (productId: string) => {
        if (productId === '') return;
        const map = look.restockUsed.get(saleId) ?? new Map<string, number>();
        map.set(productId, Number.MAX_SAFE_INTEGER);
        look.restockUsed.set(saleId, map);
      };
      for (const line of look.saleLinesBySale.get(saleId) ?? []) {
        if (line.product_id) markFull(line.product_id);
      }
      for (const candidate of ops) {
        if (
          candidate.tbl === 'sale_lines' &&
          candidate.kind === 'insert' &&
          candidate.row?.sale_id === saleId &&
          typeof candidate.row.product_id === 'string'
        )
          markFull(candidate.row.product_id);
      }
    }
    if (op.tbl === 'expenses' && op.kind === 'insert') {
      // An offline expense and its reversal are separate transactions of one push; the
      // reversal check must see the original and its existing reversal (API-M1).
      const reverses =
        typeof op.row.reverses_id === 'string' ? op.row.reverses_id : null;
      look.expenses.set(id, {
        amount: Number(op.row.amount ?? 0),
        method: String(op.row.method ?? ''),
        reverses_id: reverses,
        business_date: String(op.row.business_date ?? ''),
      });
      if (reverses !== null) look.existingReversals.add(reverses);
    }
    if (
      op.tbl === 'purchase_lines' &&
      op.kind === 'insert' &&
      typeof op.row.purchase_id === 'string'
    ) {
      // A supplier return in a later transaction of this push links to the delivery line
      // pushed earlier; its supplier must still be verified (API-M1).
      const supplier = rowInGroup(
        ops,
        'purchases',
        op.row.purchase_id,
      )?.supplier_id;
      if (typeof supplier === 'string')
        look.purchaseLineSupplier.set(id, supplier);
    }
  }
}

/**
 * Add a successfully planned transaction's cash rows and closes to the day-close view of
 * the next transaction (API-L5). Pre-loading them from every op of the push let a later
 * close be validated against payments from an earlier transaction that was rejected.
 */
export function applyCloseChanges(look: Lookups, ops: PushOp[]): void {
  for (const op of ops) {
    if (op.kind !== 'insert' || !op.row) continue;
    const id = typeof op.row.id === 'string' ? op.row.id : '';
    const deviceId =
      typeof op.row.device_id === 'string' ? op.row.device_id : '';
    if (id === '' || deviceId === '') continue;
    const at = Number(op.row.created_at ?? 0);
    if (op.tbl === 'day_closes') {
      const list = look.pushedCloses.get(deviceId) ?? [];
      list.push({
        id,
        period_end: Number(op.row.period_end),
        counted_cash: Number(op.row.counted_cash),
      });
      look.pushedCloses.set(deviceId, list);
    } else if (op.tbl === 'payments') {
      const method = String(op.row.method);
      if (method !== 'cash') continue;
      look.closePayments.set(id, {
        id,
        device_id: deviceId,
        direction: String(op.row.direction),
        purpose: String(op.row.purpose),
        method,
        amount: Number(op.row.amount),
        created_at: at,
      });
    } else if (op.tbl === 'cash_moves') {
      look.closeCashMoves.set(id, {
        id,
        device_id: deviceId,
        kind: String(op.row.kind),
        amount: Number(op.row.amount),
        created_at: at,
      });
    } else if (op.tbl === 'expenses') {
      const method = String(op.row.method);
      if (method !== 'cash') continue;
      look.closeExpenses.set(id, {
        id,
        device_id: deviceId,
        amount: Number(op.row.amount),
        method,
        reverses_id:
          typeof op.row.reverses_id === 'string' ? op.row.reverses_id : null,
        created_at: at,
      });
    }
  }
}
