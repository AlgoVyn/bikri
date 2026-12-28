import {
  addDays,
  businessDate,
  type CartResult,
  can,
  creditLimitCheck,
  isBelowCost,
  MAX_OPS_PER_TX,
  newId,
} from '@bikri/core';
import type {
  BikriDb,
  Cart,
  CartLine,
  DexieTableName,
  MasterRow,
  PartyBalance,
  SyncedRow,
} from '@bikri/db';
import { recordSoldSale, recordVoidSold } from '../state/catalogue.ts';
import {
  bundleBasePriceOf,
  bundleDiscountTotal,
  bundleListPriceOf,
  type CartId,
  CartNotEmptyError,
  cartTotals,
  emptyCart,
  isEmptyCart,
  manualDiscountBp,
  overrideMatches,
  type ShopMoney,
  shopMoney,
  unitCostOf,
  updateBundleQty,
} from './cart.ts';
import { isBusinessDate } from './dates.ts';
import { deviceInfo } from './localTenant.ts';
import { queuePrintJob } from './printJobs.ts';
import type { LedgerContext } from './products.ts';
import { BACKDATE_REASON_MAX } from './saleShared.ts';
import { shopTimeZoneValue } from './shopTimeZone.ts';
import { computeVoid, writeVoidRows } from './voidWrite.ts';
import { WRITE_SCOPE_BASE, writeAction } from './write.ts';

export type PayMethod = 'cash' | 'bank_wallet' | 'card' | 'udhaar';
export const PAY_METHODS: readonly PayMethod[] = [
  'cash',
  'bank_wallet',
  'card',
  'udhaar',
];
export const WALLET_PROVIDERS = [
  'JazzCash',
  'Easypaisa',
  'NayaPay',
  'Bank transfer',
  'Other',
] as const;

/** One row of the pay screen. For cash `amount` is what the customer handed over. */
export type PayRow = {
  method: PayMethod;
  amount: number;
  reference?: string;
  provider?: string;
  last4?: string;
};

export type Settlement = {
  /** Cash, card and wallet applied to the bill (payments rows). */
  applied: Record<'cash' | 'card' | 'bank_wallet', number>;
  udhaar: number;
  cashTendered: number;
  change: number;
  /** Still to collect (> 0) — the Done button stays disabled. */
  remaining: number;
  /** Card/wallet/udhaar together exceed the total. */
  overpaid: boolean;
  paidTotal: number;
  valid: boolean;
};

/** Two rows of the same method are merged (screens/06); references are joined. */
export function mergeRows(rows: readonly PayRow[]): PayRow[] {
  const out: PayRow[] = [];
  for (const row of rows) {
    const same = out.find((r) => r.method === row.method);
    if (!same) {
      out.push({ ...row });
      continue;
    }
    same.amount += row.amount;
    for (const k of ['reference', 'provider', 'last4'] as const) {
      const a = same[k];
      const b = row[k];
      if (b && a !== b) same[k] = a ? `${a}, ${b}` : b;
    }
  }
  return out;
}

/** Applies the rows to `total` per 07 §4: only cash can exceed what is due (change). */
export function settle(total: number, rows: readonly PayRow[]): Settlement {
  for (const row of rows) {
    if (!Number.isSafeInteger(row.amount) || row.amount < 0)
      throw new SaleInvalidError('payment amount');
  }
  const sum = (m: PayMethod) =>
    rows.filter((r) => r.method === m).reduce((s, r) => s + r.amount, 0);
  const card = sum('card');
  const bank = sum('bank_wallet');
  const udhaar = sum('udhaar');
  const nonCash = card + bank + udhaar;
  const cashTendered = sum('cash');
  const cashDue = Math.max(0, total - nonCash);
  const cash = cashDue > 0 ? Math.min(cashTendered, cashDue) : 0;
  const overpaid = nonCash > total;
  const remaining = overpaid ? 0 : cashDue - cash;
  const cashCoversNothing = cashDue === 0 && cashTendered > 0;
  return {
    applied: { cash, card, bank_wallet: bank },
    udhaar,
    cashTendered,
    change: cashDue > 0 ? cashTendered - cash : 0,
    remaining,
    overpaid,
    paidTotal: cash + card + bank,
    valid: !overpaid && !cashCoversNothing && remaining === 0 && total > 0,
  };
}

export class SaleInvalidError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SaleInvalidError';
  }
}

export type SaleInput = {
  /** Chosen when the pay screen opens; a second Done with the same id writes nothing (AC 5). */
  saleId: string;
  cartId: CartId;
  cart: Cart;
  money: ShopMoney;
  rows: readonly PayRow[];
  note?: string;
  print: boolean;
  /** Staff limit, to log `discount_over_limit` (07 §3.1). */
  maxDiscountBp: number;
  /** The open quote this sale converts; marked converted in the same transaction. */
  quoteId?: string | null;
};

export type SaleResult = {
  sale: SyncedRow;
  created: boolean;
  /** Customer balance after the sale (udhaar sales; H8). */
  customerBalanceAfter?: number;
};

/** A cart line or bundle group priced below today's catalogue (POS-H2). */
export type CataloguePriceOverrun = { key: string; price: number };

/**
 * Every cart line/group whose price is below the current catalogue price, bound to the
 * cart key the price approval uses. Bundle components are derived by `priceBundle`, so a
 * bundle group is compared as one (shelf) price against its bundle product. On a
 * reissue, an unchanged line/group keeps the replaced bill's price: that is not a new
 * discount, and only changed prices are re-checked (POS-H2).
 */
export function belowCataloguePrices(
  cart: Cart,
  products: ReadonlyMap<string, MasterRow>,
  replacedLines: readonly SyncedRow[] = [],
): CataloguePriceOverrun[] {
  const replacedBundles = new Map<string, number>();
  const replacedSimple = new Map<string, number>();
  for (const row of replacedLines) {
    if (typeof row.bundle_group === 'string') {
      if (!replacedBundles.has(row.bundle_group))
        replacedBundles.set(row.bundle_group, Number(row.bundle_price ?? 0));
      continue;
    }
    if (typeof row.product_id !== 'string') continue;
    const key = `${row.product_id}\u0000${Number(row.unit_price ?? 0)}`;
    replacedSimple.set(key, (replacedSimple.get(key) ?? 0) + 1);
  }
  const out: CataloguePriceOverrun[] = [];
  const seenGroups = new Set<string>();
  for (const line of cart.lines) {
    if (line.bundle_id && line.bundle_group) {
      if (seenGroups.has(line.bundle_group)) continue;
      seenGroups.add(line.bundle_group);
      const bundle = products.get(line.bundle_id);
      if (!bundle) continue;
      const price = bundleBasePriceOf(cart, line.bundle_group);
      if (price >= Number(bundle.price ?? 0)) continue;
      if (replacedBundles.get(line.bundle_group) === price) continue;
      out.push({ key: line.key, price });
      continue;
    }
    // A bundle component price is derived by `priceBundle`, not a manual override:
    // the Worker checks the bundle group total and skips component lines (SYNC-M5).
    if (line.bundle_id || !line.product_id) continue;
    const product = products.get(line.product_id);
    if (!product) continue;
    if (line.unit_price >= Number(product.price ?? 0)) continue;
    const key = `${line.product_id}\u0000${line.unit_price}`;
    const unchanged = replacedSimple.get(key) ?? 0;
    if (unchanged > 0) {
      replacedSimple.set(key, unchanged - 1);
      continue;
    }
    out.push({ key: line.key, price: line.unit_price });
  }
  return out;
}

/** Sale recipe (02 §5): one Dexie transaction with its outbox ops; then the cart tab is empty. */
export async function completeSale(
  db: BikriDb,
  input: SaleInput,
  ctx: LedgerContext,
  now = Date.now(),
): Promise<SaleResult> {
  const { cart, money } = input;
  if (cart.lines.length === 0) throw new SaleInvalidError('empty cart');
  const reissue = cart.reissue ?? null;
  const backdate = cart.backdate ?? null;
  if (backdate && reissue) throw new SaleInvalidError('backdate reissue');
  const customerId = cart.customer_id ?? null;
  const productIds = [
    ...new Set(
      cart.lines
        .flatMap((line) => [line.product_id, line.bundle_id])
        .filter((id): id is string => typeof id === 'string' && id !== ''),
    ),
  ];
  const staffIds = [
    ...new Set(backdate ? [ctx.staff_id, backdate.staff_id] : [ctx.staff_id]),
  ];
  // Start every independent read before the pricing work so they resolve in one
  // IndexedDB wait together instead of 6-7 sequential awaits (H8).
  const productsPromise = db.products.bulkGet(productIds);
  const customerPromise =
    customerId !== null
      ? db.customers.get(customerId)
      : Promise.resolve(undefined);
  const shopPromise =
    ctx.timeZone === undefined
      ? db.shop.get('shop')
      : Promise.resolve(undefined);
  const devicePromise = ctx.device ?? deviceInfo(db);
  const branchPromise = ctx.branch ?? db.branches.get(ctx.branch_id);
  const staffPromise = db.staff.bulkGet(staffIds);
  const replacedLinesPromise = reissue
    ? db.sale_lines.where('sale_id').equals(reissue.sale_id).toArray()
    : Promise.resolve([]);
  // Early validation below can throw before the combined Promise.all awaits these;
  // mark any rejection handled so it cannot become an unhandled rejection.
  for (const early of [
    productsPromise,
    customerPromise,
    shopPromise,
    devicePromise,
    branchPromise,
    staffPromise,
    replacedLinesPromise,
  ])
    void Promise.resolve(early).catch(() => undefined);

  const products = new Map<string, MasterRow>();
  for (const p of await productsPromise) if (p) products.set(p.id, p);
  // Costs may have changed since the line was added (e.g. a delivery synced from another
  // till). Re-price the cart now (bundles included) so the below-cost decision, the
  // component split and the payment settle against the same totals the server checks.
  let pricedCart = cart;
  for (const group of new Set(
    cart.lines
      .map((line) => line.bundle_group)
      .filter((value): value is string => typeof value === 'string'),
  )) {
    const qty = Number(
      pricedCart.lines.find((line) => line.bundle_group === group)
        ?.bundle_qty ?? 0,
    );
    pricedCart = updateBundleQty(
      pricedCart,
      group,
      qty,
      products,
      money.cost_method,
    );
  }
  const totals: CartResult = cartTotals(
    {
      ...pricedCart,
      lines: pricedCart.lines.map((line) => {
        const product = line.product_id
          ? products.get(line.product_id)
          : undefined;
        return product
          ? { ...line, unit_cost: unitCostOf(product, money.cost_method) }
          : line;
      }),
    },
    money,
  );
  const rows = mergeRows(input.rows);
  const s = settle(totals.total, rows);
  if (!s.valid) throw new SaleInvalidError('payments do not cover the total');
  const balancePromise =
    s.udhaar > 0 && customerId !== null
      ? db.party_balances.get(['customer', customerId])
      : Promise.resolve(undefined);
  const [
    customerRow,
    shop,
    device,
    branch,
    staffRows,
    replacedLines,
    balanceRow,
  ] = await Promise.all([
    customerPromise,
    shopPromise,
    devicePromise,
    branchPromise,
    staffPromise,
    replacedLinesPromise,
    balancePromise,
  ]);
  if (customerId !== null && (!customerRow || customerRow.deleted_at)) {
    // A customer soft-deleted from another till is a constraint failure on D1
    // (partyUsableAt); reject before writing a paid sale that cannot sync.
    throw new SaleInvalidError('customer deleted');
  }
  if (s.udhaar > 0 && customerId === null)
    throw new SaleInvalidError('udhaar needs a customer');
  if (s.udhaar > 0) {
    const credit = creditLimitCheck(
      Number(balanceRow?.balance ?? 0),
      s.udhaar,
      customerRow?.credit_limit === null ||
        customerRow?.credit_limit === undefined
        ? null
        : Number(customerRow.credit_limit),
      Number(customerRow?.hard_limit ?? 0) === 1,
    );
    if (
      credit.hard_blocked &&
      !overrideMatches(cart, 'udhaar.hard_limit', { udhaar: s.udhaar })
    )
      throw new SaleInvalidError('hard limit');
  }
  if (
    !device ||
    !branch ||
    device.id !== ctx.device_id ||
    branch.id !== ctx.branch_id
  )
    throw new SaleInvalidError('device not set up');
  const timeZone = ctx.timeZone ?? shopTimeZoneValue(shop);
  const today = businessDate(now, timeZone);
  let date = today;
  let sellerId = ctx.staff_id;
  const staffById = new Map<string, MasterRow | undefined>();
  staffIds.forEach((id, index) => {
    staffById.set(id, staffRows[index]);
  });
  if (backdate) {
    const actor = staffById.get(ctx.staff_id);
    if (
      actor?.active !== 1 ||
      actor.deleted_at ||
      !can(
        String(actor.role) as 'owner' | 'manager' | 'cashier',
        String(actor.permissions_json ?? '{}'),
        'sale.backdate',
      )
    )
      throw new SaleInvalidError('backdate permission');
    if (!isBusinessDate(backdate.business_date))
      throw new SaleInvalidError('backdate date');
    if (backdate.business_date > today)
      throw new SaleInvalidError('backdate range');
    const reason = backdate.reason.trim();
    if (reason.length === 0 || reason.length > BACKDATE_REASON_MAX)
      throw new SaleInvalidError('backdate reason');
    const attributed = staffById.get(backdate.staff_id);
    if (attributed?.active !== 1 || attributed.deleted_at)
      throw new SaleInvalidError('backdate staff');
    date = backdate.business_date;
    sellerId = backdate.staff_id;
  }
  const voidOverride = overrideMatches(cart, 'sale.void')
    ? cart.overrides?.find((o) => o.permission === 'sale.void')
    : undefined;
  const base = {
    branch_id: ctx.branch_id,
    device_id: ctx.device_id,
    staff_id: sellerId,
    business_date: date,
    created_at: now,
  };
  const manualDiscount = manualDiscountBp(pricedCart, totals);

  const seller = staffById.get(sellerId);
  const sellerPerm = (permission: Parameters<typeof can>[2]) =>
    Boolean(
      seller &&
        can(
          seller.role as 'owner' | 'manager' | 'cashier',
          String(seller.permissions_json ?? '{}'),
          permission,
        ),
    );
  const sellerLimit = backdate
    ? Number(seller?.max_discount_bp ?? input.maxDiscountBp)
    : input.maxDiscountBp;
  const recorder = backdate ? staffById.get(ctx.staff_id) : undefined;
  const recorderCanEdit = Boolean(
    recorder &&
      can(
        recorder.role as 'owner' | 'manager' | 'cashier',
        String(recorder.permissions_json ?? '{}'),
        'catalog.edit',
      ),
  );
  const priceAudits: { lineKey: string; price: number }[] = [];
  // A bundle sold below its snapshot shelf price is a manual discount; one at the
  // shelf price but under today's catalogue price still needs an approval (POS-H2).
  const seenBundleGroups = new Set<string>();
  // A bundle at or above both its snapshot shelf price and today's catalogue price
  // needs no `catalog.edit` approval: its component prices are derived, and the Worker
  // never price-checks a bundle component line (SYNC-M5). A stale approval for it is
  // not audited.
  const unapprovedBundleGroups = new Set<string>();
  // `products` already holds component and bundle rows from the single combined read.
  const catalogue = products;
  for (const line of cart.lines) {
    if (!line.bundle_group || seenBundleGroups.has(line.bundle_group)) continue;
    seenBundleGroups.add(line.bundle_group);
    const price = bundleBasePriceOf(pricedCart, line.bundle_group);
    const bundle = line.bundle_id
      ? catalogue.get(String(line.bundle_id))
      : undefined;
    if (
      price >= bundleListPriceOf(pricedCart, line.bundle_group) &&
      (!bundle || price >= Number(bundle.price ?? 0))
    )
      unapprovedBundleGroups.add(line.bundle_group);
  }
  // Every sale, not only a backdated one: a held bill, an open cart or a reissue can
  // carry yesterday's price across a catalogue increase, and the Worker checks the
  // attributed seller against today's catalogue (POS-H2).
  for (const overrun of belowCataloguePrices(
    pricedCart,
    catalogue,
    replacedLines,
  )) {
    if (sellerPerm('catalog.edit')) continue;
    if (
      overrideMatches(pricedCart, 'catalog.edit', {
        line: overrun.key,
        price: overrun.price,
      })
    )
      continue;
    if (backdate && recorderCanEdit) {
      // The recorder authorizes the attributed seller's price with the same line-bound
      // override audit the normal path writes (POS-M2).
      priceAudits.push({ lineKey: overrun.key, price: overrun.price });
      continue;
    }
    throw new SaleInvalidError(
      pricedCart.lines.find((line) => line.key === overrun.key)?.bundle_group
        ? 'bundle price approval'
        : 'price approval',
    );
  }
  if (
    totals.lines.some((line) => line.below_cost === 1) &&
    !sellerPerm('sale.below_cost') &&
    !overrideMatches(cart, 'sale.below_cost')
  )
    throw new SaleInvalidError('below-cost approval');
  if (manualDiscount > 0 && !sellerPerm('sale.discount'))
    throw new SaleInvalidError('discount permission');
  if (manualDiscount > sellerLimit && !overrideMatches(cart, 'sale.discount'))
    throw new SaleInvalidError('discount override');
  if (s.udhaar > 0 && !sellerPerm('sale.udhaar'))
    throw new SaleInvalidError('udhaar permission');

  // A past sale is attributed to another staff member, so every check the Worker makes
  // against that seller has to run locally too.
  if (backdate) {
    if (!sellerPerm('sale.create'))
      throw new SaleInvalidError('seller cannot create sales');
  }

  // A simple cash sale needs far fewer stores than the old static 17-store scope:
  // `products`/`shop`/`staff` are only read, and the optional documents (udhaar ledger,
  // void & reissue) join only when the bill actually writes them.
  const writes = new Set<DexieTableName>(['carts', 'sales', 'sale_lines']);
  if (s.applied.cash + s.applied.card + s.applied.bank_wallet > 0)
    writes.add('payments');
  if (input.quoteId) {
    writes.add('quotations');
    writes.add('audit_log');
  }
  const tracked = cart.lines.some((line) => {
    const product = line.product_id ? products.get(line.product_id) : undefined;
    return product?.track_stock === 1;
  });
  if (tracked) {
    writes.add('stock_movements');
    writes.add('stock_levels');
  }
  if (s.udhaar > 0) {
    writes.add('ledger_entries');
    writes.add('party_balances');
  }
  const audited =
    reissue !== null ||
    backdate !== null ||
    priceAudits.length > 0 ||
    manualDiscount > sellerLimit ||
    (cart.overrides?.some((override) => override.permission !== 'sale.void') ??
      false);
  if (audited) writes.add('audit_log');
  const reads: DexieTableName[] = ['products'];
  if (customerId) reads.push('customers');
  if (s.udhaar > 0) reads.push('party_balances');
  if (cart.lines.some((line) => line.bundle_id && line.bundle_group))
    reads.push('bundle_items');
  if (reissue) {
    // `computeVoid` and `writeVoidRows` read the sale's documents and write the reversal.
    for (const table of [
      'sale_voids',
      'refunds',
      'staff',
      'shop',
      'payments',
      'stock_movements',
      'stock_levels',
      'ledger_entries',
      'party_balances',
      'audit_log',
    ] as const) {
      reads.push(table);
      if (table !== 'refunds' && table !== 'staff' && table !== 'shop')
        writes.add(table);
    }
  }
  const scope = [
    ...new Set<DexieTableName>([...WRITE_SCOPE_BASE, ...reads, ...writes]),
  ];

  let created = false;
  const reissuedVoids: { sale: SyncedRow; lines: SyncedRow[] }[] = [];
  let customerBalanceAfter = 0;
  const sale = await writeAction(
    db,
    async (w) => {
      const kv = w.table<{ key: string; value: unknown }>('kv');
      const txProductIds = productIds;
      const liveCustomerPromise =
        s.udhaar > 0 && customerId
          ? w.table<MasterRow, string>('customers').get(customerId)
          : Promise.resolve(undefined);
      const liveBalancePromise =
        s.udhaar > 0 && customerId
          ? w
              .table<PartyBalance, [string, string]>('party_balances')
              .get(['customer', customerId])
          : Promise.resolve(undefined);
      // One round trip for the pre-checks inside the transaction (H8).
      const [
        existing,
        live,
        lastRow,
        currentRows,
        liveCustomer,
        liveBalanceRow,
      ] = await Promise.all([
        w.table<SyncedRow, string>('sales').get(input.saleId),
        w.table<Cart, string>('carts').get(input.cartId),
        kv.get('cart_last_sale'),
        w.table<MasterRow, string>('products').bulkGet(txProductIds),
        liveCustomerPromise,
        liveBalancePromise,
      ]);
      if (existing) return existing;
      // Another tab may have added/removed a line after this pay screen opened.
      // Writing the caller's stale cart would silently drop that work.
      const signature = (value: Cart) =>
        JSON.stringify({
          customer_id: value.customer_id ?? null,
          lines: value.lines.map((line) => [
            line.key,
            line.product_id,
            line.qty_milli,
            line.unit_price,
            line.discount_type,
            line.discount_value,
          ]),
          bill_discount: value.bill_discount ?? null,
          reissue: value.reissue ?? null,
          backdate: value.backdate ?? null,
          quote: value.quote ?? null,
        });
      if (
        live &&
        live.updated_at >= cart.updated_at &&
        signature(live) !== signature(cart)
      )
        throw new SaleInvalidError('cart changed');
      const last = lastRow?.value as
        | { cart_id?: string; at?: number }
        | undefined;
      if (
        last?.cart_id === input.cartId &&
        Number(last.at ?? 0) >= Number(cart.updated_at)
      )
        throw new SaleInvalidError('cart already paid in another tab');
      // Re-check credit under the write lock: two carts opened on one till can both
      // pass the Pay screen's pre-check on the old balance. The transaction sees the
      // committed balance from the first save and requires a fresh approval for the
      // second instead of letting the hard limit be exceeded silently.
      if (s.udhaar > 0 && customerId) {
        if (!liveCustomer || liveCustomer.deleted_at)
          throw new SaleInvalidError('customer deleted');
        const liveBalance = Number(liveBalanceRow?.balance ?? 0);
        const credit = creditLimitCheck(
          liveBalance,
          s.udhaar,
          liveCustomer.credit_limit === null ||
            liveCustomer.credit_limit === undefined
            ? null
            : Number(liveCustomer.credit_limit),
          Number(liveCustomer.hard_limit ?? 0) === 1,
        );
        if (
          credit.hard_blocked &&
          !overrideMatches(cart, 'udhaar.hard_limit', { udhaar: s.udhaar })
        )
          throw new SaleInvalidError('hard limit');
      }
      const currentProducts = new Map(
        currentRows
          .filter((row): row is MasterRow => row !== undefined)
          .map((row) => [row.id, row]),
      );
      // A stale cart must not sell a product whose live kind/recipe changed (for
      // example a simple product converted to a bundle) as a single line, or keep a
      // bundle whose recipe changed. Stop before writing and keep the cart for review.
      for (const line of cart.lines) {
        if (!line.product_id || line.bundle_group) continue;
        const current = currentProducts.get(line.product_id);
        if (current && String(current.kind ?? 'simple') === 'bundle')
          throw new SaleInvalidError('product changed');
      }
      const checkedBundleGroups = new Set<string>();
      for (const line of cart.lines) {
        const group = line.bundle_group;
        if (!group || checkedBundleGroups.has(group)) continue;
        checkedBundleGroups.add(group);
        const bundleId = line.bundle_id;
        if (!bundleId) throw new SaleInvalidError('product changed');
        const bundle = currentProducts.get(bundleId);
        if (
          !bundle ||
          bundle.deleted_at ||
          String(bundle.kind ?? 'simple') !== 'bundle'
        )
          throw new SaleInvalidError('product changed');
        const groupLines = cart.lines.filter(
          (row) => row.bundle_group === group,
        );
        const liveRecipe = (
          await w
            .table<
              {
                component_product_id: string;
                qty_milli: number;
                deleted_at?: number | null;
              },
              string
            >('bundle_items')
            .where('bundle_id')
            .equals(bundleId)
            .toArray()
        ).filter(
          (item) => item.deleted_at === null || item.deleted_at === undefined,
        );
        const expected = new Map(
          liveRecipe.map((item) => [
            String(item.component_product_id),
            Number(item.qty_milli ?? 0),
          ]),
        );
        const actual = new Map(
          groupLines.map((row) => [
            String(row.product_id ?? ''),
            Number(row.bundle_component_qty_milli ?? 0),
          ]),
        );
        if (
          expected.size === 0 ||
          expected.size !== actual.size ||
          [...expected].some(
            ([productId, qty]) => actual.get(productId) !== qty,
          )
        )
          throw new SaleInvalidError('product changed');
      }
      created = true;
      // Void & reissue (screens/10): the old bill's reversal is part of this same action.
      const reissuePlan = reissue
        ? await computeVoid(w, reissue.sale_id, {
            staffId: ctx.staff_id,
            approvedBy: voidOverride?.approved_by ?? null,
            now,
          })
        : null;
      if (reissuePlan) {
        // One reissue writes the void and the replacement bill in one transaction. The
        // server accepts at most 200 ops per transaction; refuse before writing a tx
        // that can never leave the outbox. The estimate deliberately over-counts.
        const newBillOps =
          1 +
          cart.lines.length * 2 +
          3 + // one payment row per method (cash/card/bank)
          1 + // udhaar ledger
          (cart.overrides?.length ?? 0) +
          (backdate ? 1 : 0) +
          2; // discount/share audits
        const voidOps =
          1 +
          reissuePlan.payments.length +
          (reissuePlan.udhaar > 0 ? 1 : 0) +
          reissuePlan.productOf.size +
          2; // void + optional override audit
        if (newBillOps + voidOps > MAX_OPS_PER_TX)
          throw new SaleInvalidError('too many ops');
      }
      const seq = Number((await kv.get('invoice_seq'))?.value ?? 0) + 1;
      await kv.put({ key: 'invoice_seq', value: seq });
      const bill =
        cart.bill_discount && cart.bill_discount.value > 0
          ? cart.bill_discount
          : null;
      const saleRow: SyncedRow = {
        ...base,
        id: input.saleId,
        invoice_no: `${String(branch.bill_prefix ?? 'A')}-${device.code}-${seq}`,
        invoice_seq: seq,
        customer_id: pricedCart.customer_id ?? null,
        line_count: pricedCart.lines.length,
        items_qty_milli: pricedCart.lines.reduce((n, l) => n + l.qty_milli, 0),
        gross_total: totals.gross_total,
        item_discount_total: totals.item_discount_total,
        bundle_discount_total: bundleDiscountTotal(pricedCart),
        subtotal: totals.subtotal,
        bill_discount_type: bill
          ? bill.type === 'percent'
            ? 'pct'
            : 'rs'
          : null,
        bill_discount_value: bill?.value ?? 0,
        bill_discount: totals.bill_discount,
        tax_rate_bp: money.tax_rate_bp,
        tax: totals.tax,
        tax_inclusive: money.tax_mode === 'inclusive' ? 1 : 0,
        rounding: totals.rounding,
        total: totals.total,
        paid_total: s.paidTotal,
        udhaar_amount: s.udhaar,
        cash_tendered: s.cashTendered,
        change_given: s.change,
        status: 'paid',
        replaces_sale_id: reissue ? reissue.sale_id : null,
        note: (input.note ?? '').trim().slice(0, 120),
      };
      await w.insert('sales', saleRow);
      // Cart lines are newest-first; the bill lists them in the order they were added.
      const ordered = pricedCart.lines
        .map((line, i) => ({ line, r: totals.lines[i] }))
        .reverse();
      // Costs may have changed between the pre-transaction pricing read and this
      // transaction (a delivery pulled on another till). Abort before writing a bill
      // whose bundle split or below_cost stamp was computed from the old cost.
      for (const line of cart.lines) {
        if (!line.product_id) continue;
        const before = products.get(line.product_id);
        const current = currentProducts.get(line.product_id);
        if (
          before &&
          current &&
          unitCostOf(before, money.cost_method) !==
            unitCostOf(current, money.cost_method)
        )
          throw new SaleInvalidError('cost changed');
        if (
          before &&
          current &&
          Number(before.track_stock ?? 0) !== Number(current.track_stock ?? 0)
        )
          throw new SaleInvalidError('product changed');
      }
      let lineNo = 0;
      const saleLineIds = new Map<string, string>();
      const saleLineRows: SyncedRow[] = [];
      const movementRows: SyncedRow[] = [];
      for (const { line, r } of ordered) {
        if (!r) continue;
        lineNo += 1;
        const product = line.product_id
          ? products.get(line.product_id)
          : undefined;
        const currentProduct = line.product_id
          ? currentProducts.get(line.product_id)
          : undefined;
        const unitCost = currentProduct
          ? unitCostOf(currentProduct, money.cost_method)
          : line.unit_cost;
        const warranty = Number(
          (currentProduct ?? product)?.warranty_days ?? 0,
        );
        const discounted = line.discount_type && line.discount_value > 0;
        const bundleBasePrice =
          line.bundle_base_price ?? line.bundle_price ?? 0;
        const bundleDiscount = Math.max(
          0,
          bundleBasePrice - Number(line.bundle_price ?? 0),
        );
        const saleLineId = newId(now);
        saleLineIds.set(line.key, saleLineId);
        saleLineRows.push({
          id: saleLineId,
          sale_id: input.saleId,
          line_no: lineNo,
          product_id: line.product_id,
          business_date: date,
          name_snapshot: line.name,
          sku_snapshot: line.sku,
          qty_milli: line.qty_milli,
          unit_price: line.unit_price,
          gross: r.gross,
          discount_type: discounted
            ? line.discount_type === 'percent'
              ? 'pct'
              : 'rs'
            : null,
          discount_value: discounted ? line.discount_value : 0,
          discount: r.discount,
          net: r.net,
          bill_discount_alloc: r.bill_discount_alloc,
          tax_alloc: r.tax_alloc,
          rounding_alloc: r.rounding_alloc,
          unit_cost_snapshot: unitCost,
          below_cost: isBelowCost(r.revenue, line.qty_milli, unitCost) ? 1 : 0,
          serial: line.note ? line.note : null,
          warranty_until: warranty > 0 ? addDays(date, warranty) : null,
          ...(line.bundle_id && line.bundle_group
            ? {
                bundle_id: line.bundle_id,
                bundle_group: line.bundle_group,
                bundle_name: line.bundle_name ?? '',
                bundle_qty: Number(line.bundle_qty ?? 0),
                bundle_price: Number(bundleBasePrice),
                bundle_discount: Number(bundleDiscount),
                bundle_component_qty_milli: Number(
                  line.bundle_component_qty_milli ?? 0,
                ),
              }
            : {}),
          created_at: now,
        });
        const tracked =
          currentProduct !== undefined
            ? Number(currentProduct.track_stock ?? 0) === 1
            : Number(product?.track_stock ?? 0) === 1;
        if (tracked) {
          movementRows.push({
            ...base,
            id: newId(now),
            product_id: String(currentProduct?.id ?? product?.id ?? ''),
            qty_delta_milli: -line.qty_milli,
            reason_code: 'sale',
            ref_type: 'sale',
            ref_id: input.saleId,
            unit_cost: null,
            note: '',
          });
        }
      }
      await w.insertMany('sale_lines', saleLineRows);
      if (movementRows.length > 0)
        await w.insertMany('stock_movements', movementRows);
      const paymentRows: SyncedRow[] = [];
      for (const method of ['cash', 'bank_wallet', 'card'] as const) {
        const amount = s.applied[method];
        if (amount <= 0) continue;
        const row = rows.find((r) => r.method === method);
        paymentRows.push({
          ...base,
          id: newId(now),
          direction: 'in',
          method,
          purpose: 'sale',
          amount,
          cash_tendered: method === 'cash' ? s.cashTendered : null,
          change_given: method === 'cash' ? s.change : null,
          reference: [row?.reference, row?.last4 ? `****${row.last4}` : '']
            .filter(Boolean)
            .join(' ')
            .slice(0, 40),
          sale_id: input.saleId,
          refund_id: null,
          purchase_id: null,
          supplier_return_id: null,
          party_type: cart.customer_id ? 'customer' : null,
          party_id: cart.customer_id ?? null,
          note: method === 'bank_wallet' ? (row?.provider ?? '') : '',
        });
      }
      if (paymentRows.length > 0) await w.insertMany('payments', paymentRows);
      if (s.udhaar > 0 && cart.customer_id) {
        await w.insert(
          'ledger_entries',
          {
            ...base,
            id: newId(now),
            party_type: 'customer',
            party_id: cart.customer_id,
            amount: s.udhaar,
            source_type: 'sale',
            source_id: input.saleId,
            note: saleRow.invoice_no,
          },
          { balance: liveBalanceRow ?? null },
        );
      }
      const auditRows: SyncedRow[] = [];
      const audit = (action: string, after: unknown) => {
        auditRows.push({
          id: newId(now),
          action,
          entity: 'sales',
          entity_id: input.saleId,
          before_json: null,
          after_json: JSON.stringify(after),
          device_id: ctx.device_id,
          staff_id: ctx.staff_id,
          created_at: now,
        });
      };
      for (const o of cart.overrides ?? []) {
        if (o.permission === 'sale.void') continue;
        // Approving a derived component price of an undiscounted bundle never gated
        // the bill; writing the audit row would only add noise (and the Worker ignores
        // bundle component lines). A discounted bundle keeps its group approval.
        if (
          o.permission === 'catalog.edit' &&
          typeof o.bound_line === 'string'
        ) {
          const approved = cart.lines.find((line) => line.key === o.bound_line);
          if (
            approved?.bundle_group &&
            unapprovedBundleGroups.has(approved.bundle_group)
          )
            continue;
        }
        // `bound_cart` is a large local signature used only by overrideMatches; the
        // server ignores it and the audit row has a 4,000-character column cap.
        const { bound_cart: _boundCart, ...approval } = o;
        // A price approval is bound to the cart key it was given for; store the bill's
        // line id so the Worker can link the audit row to the exact sale line.
        const boundLine =
          typeof o.bound_line === 'string'
            ? saleLineIds.get(o.bound_line)
            : undefined;
        audit(
          'override',
          boundLine === undefined
            ? approval
            : { ...approval, bound_line: boundLine },
        );
      }
      // The recorder authorized a past price for the attributed seller. Write the same
      // line-bound audit the normal price-override path writes.
      for (const price of priceAudits) {
        const boundLine = saleLineIds.get(price.lineKey);
        if (!boundLine) continue;
        audit('override', {
          permission: 'catalog.edit',
          approved_by: ctx.staff_id,
          approved_at: now,
          bound_line: boundLine,
          bound_price: price.price,
        });
      }
      if (manualDiscount > sellerLimit)
        audit('discount_over_limit', {
          discount_share_bp: manualDiscount,
          limit_bp: sellerLimit,
          approved_by: overrideMatches(cart, 'sale.discount')
            ? (cart.overrides?.find((o) => o.permission === 'sale.discount')
                ?.approved_by ?? null)
            : null,
        });
      if (backdate)
        audit('sale_backdated', {
          attributed_staff_id: sellerId,
          business_date: date,
          reason: backdate.reason.trim(),
          recorded_at: now,
        });
      if (input.quoteId) {
        const quote = await w
          .table<SyncedRow, string>('quotations')
          .get(input.quoteId);
        if (!quote) throw new SaleInvalidError('quote');
        if (String(quote.status) === 'cancelled')
          throw new SaleInvalidError('quote cancelled');
        if (String(quote.status) === 'converted')
          throw new SaleInvalidError('quote converted');
        await w.update(
          'quotations',
          input.quoteId,
          {
            status: 'converted',
            converted_sale_id: input.saleId,
            converted_at: now,
            cancelled_at: null,
            cancelled_reason: '',
          },
          { changedFields: ['cancelled_at', 'cancelled_reason'] },
        );
        auditRows.push({
          id: newId(now),
          action: 'quote_convert',
          entity: 'quotations',
          entity_id: input.quoteId,
          before_json: JSON.stringify({
            status: quote.status,
            converted_sale_id: quote.converted_sale_id ?? null,
          }),
          after_json: JSON.stringify({
            sale_id: input.saleId,
            invoice_no: saleRow.invoice_no,
          }),
          device_id: ctx.device_id,
          staff_id: ctx.staff_id,
          created_at: now,
        });
      }
      if (auditRows.length > 0) await w.insertMany('audit_log', auditRows);
      if (reissue && reissuePlan) {
        reissuedVoids.push({
          sale: reissuePlan.sale,
          lines: reissuePlan.lines,
        });
        await writeVoidRows(w, reissuePlan, ctx, {
          voidId: reissue.void_id,
          reason: reissue.reason,
          timeZone,
          replacementSaleId: input.saleId,
          override: voidOverride
            ? { approved_by: voidOverride.approved_by }
            : null,
        });
      }
      if (s.udhaar > 0 && customerId) {
        const voidUdhaar =
          reissuePlan &&
          reissuePlan.sale.customer_id !== null &&
          String(reissuePlan.sale.customer_id) === customerId
            ? reissuePlan.udhaar
            : 0;
        customerBalanceAfter =
          Number(liveBalanceRow?.balance ?? 0) + s.udhaar - voidUdhaar;
      }
      await kv.put({
        key: 'cart_last_sale',
        value: {
          cart_id: input.cartId,
          at: Math.max(now, Number(cart.updated_at)),
        },
      });
      await w.table<Cart, string>('carts').put(emptyCart(input.cartId, now));
      return saleRow;
    },
    { now, actor: ctx.staff_id, tables: scope, changedTables: [...writes] },
  );
  if (!created) {
    const balanceCustomerId = sale.customer_id
      ? String(sale.customer_id)
      : customerId;
    const currentBalance =
      balanceCustomerId !== null
        ? await db.party_balances.get(['customer', balanceCustomerId])
        : undefined;
    return {
      sale,
      created: false,
      customerBalanceAfter: Number(currentBalance?.balance ?? 0),
    };
  }
  // Keep the 30-day best-seller snapshot warm in place (new sale + voided replacement).
  recordSoldSale(pricedCart.lines, date, today, now);
  for (const reissuedVoid of reissuedVoids)
    recordVoidSold(reissuedVoid.sale, reissuedVoid.lines, today, now);
  // 06 §9: the print job is a separate, best-effort write; the sale is already committed.
  if (input.print)
    await queuePrintJob(db, { sale_id: input.saleId, kind: 'sale' }, now).catch(
      () => undefined,
    );
  return { sale, created: true, customerBalanceAfter };
}

export class ReissueNotAllowedError extends Error {
  readonly code: 'missing' | 'voided' | 'refunded' | 'reason' | 'cart';
  constructor(code: ReissueNotAllowedError['code']) {
    super(code);
    this.name = 'ReissueNotAllowedError';
    this.code = code;
  }
}

/**
 * Opens "Void & reissue" (screens/10): writes the original bill's lines and discounts into a free
 * cart tab. Nothing is voided until the new sale is paid, so Cancel writes nothing.
 */
export async function startReissue(
  db: BikriDb,
  input: {
    saleId: string;
    cartId: CartId;
    reason: string;
    now?: number;
  },
): Promise<Cart> {
  const now = input.now ?? Date.now();
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 120)
    throw new ReissueNotAllowedError('reason');
  const sale = await db.sales.get(input.saleId);
  if (!sale) throw new ReissueNotAllowedError('missing');
  if (sale.status === 'void') throw new ReissueNotAllowedError('voided');
  const refunds = await db.refunds
    .where('sale_id')
    .equals(input.saleId)
    .count();
  if (refunds > 0) throw new ReissueNotAllowedError('refunded');
  const target = await db.carts.get(input.cartId);
  if (target && !isEmptyCart(target)) throw new CartNotEmptyError();
  // The cart stores newest-first and `createSale` reverses it back to line order.
  const lines = (
    await db.sale_lines.where('sale_id').equals(input.saleId).sortBy('line_no')
  ).reverse();
  const products = new Map(
    (
      await db.products.bulkGet([
        ...new Set(
          lines
            .map((l) => l.product_id)
            .filter((id): id is string => typeof id === 'string'),
        ),
      ])
    )
      .filter((p): p is MasterRow => p !== undefined)
      .map((p) => [p.id, p]),
  );
  const shop = await db.shop.get('shop');
  const money = shopMoney(shop);
  const cartLines: CartLine[] = lines.map((line) => {
    const product = line.product_id
      ? products.get(String(line.product_id))
      : undefined;
    return {
      key: newId(now),
      product_id: line.product_id ? String(line.product_id) : null,
      name: String(line.name_snapshot),
      sku: String(line.sku_snapshot),
      qty_milli: Number(line.qty_milli),
      unit_price: Number(line.unit_price),
      ...(line.discount_type === 'pct'
        ? { discount_type: 'percent' as const }
        : line.discount_type === 'rs'
          ? { discount_type: 'amount' as const }
          : {}),
      discount_value: Number(line.discount_value ?? 0),
      unit_cost: product
        ? unitCostOf(product, money.cost_method)
        : Number(line.unit_cost_snapshot ?? 0),
      ...(product?.image_key ? { image_key: String(product.image_key) } : {}),
      list_price: product ? Number(product.price) : Number(line.unit_price),
      ...(line.serial ? { note: String(line.serial) } : {}),
      track_stock: product?.track_stock === 1 ? 1 : 0,
      unit: String(product?.unit ?? 'pc'),
      ...(line.bundle_id
        ? {
            bundle_id: String(line.bundle_id),
            bundle_group: String(line.bundle_group),
            bundle_name: String(line.bundle_name ?? ''),
            bundle_qty: Number(line.bundle_qty ?? 0),
            bundle_price:
              Number(line.bundle_price ?? 0) -
              Number(line.bundle_discount ?? 0),
            bundle_list_price: Number(line.bundle_price ?? 0),
            bundle_base_price: Number(line.bundle_price ?? 0),
            bundle_discount_type:
              Number(line.bundle_discount ?? 0) > 0 ? 'amount' : undefined,
            bundle_discount_value: Number(line.bundle_discount ?? 0),
            bundle_component_qty_milli: Number(
              line.bundle_component_qty_milli ?? 0,
            ),
          }
        : {}),
    };
  });
  const discountValue = Number(sale.bill_discount_value ?? 0);
  const cart: Cart = {
    id: input.cartId,
    customer_id: sale.customer_id ? String(sale.customer_id) : null,
    lines: cartLines,
    bill_discount:
      sale.bill_discount_type === 'pct' && discountValue > 0
        ? { type: 'percent', value: discountValue }
        : sale.bill_discount_type === 'rs' && discountValue > 0
          ? { type: 'amount', value: discountValue }
          : null,
    note: String(sale.note ?? ''),
    updated_at: now,
    reissue: {
      sale_id: input.saleId,
      void_id: newId(now),
      reason,
    },
  };
  await db.carts.put(cart);
  return cart;
}

/** Credit check for the udhaar part (07 §4.1). */
export type UdhaarCheckResult = {
  balance: number;
  limit: number | null;
  over_limit: boolean;
  over_by: number;
  balance_after: number;
  hard_blocked: boolean;
};

export async function udhaarCheck(
  db: BikriDb,
  customerId: string,
  udhaar: number,
): Promise<UdhaarCheckResult> {
  const [c, balanceRow] = await Promise.all([
    db.customers.get(customerId),
    db.party_balances.get(['customer', customerId]),
  ]);
  const bal = balanceRow?.balance ?? 0;
  const limit =
    c?.credit_limit === null || c?.credit_limit === undefined
      ? null
      : Number(c.credit_limit);
  return {
    balance: bal,
    limit,
    ...creditLimitCheck(bal, udhaar, limit, Number(c?.hard_limit ?? 0) === 1),
  };
}
