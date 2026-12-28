import {
  addDays,
  businessDate,
  can as canDo,
  type Permission,
  type Role,
} from '@bikri/core';
import type { Cart, CartLine, HeldBill, MasterRow } from '@bikri/db';
import { useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { ProductsIcon, SearchIcon } from '../components/icons.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { OverrideDialog } from '../components/OverrideDialog.tsx';
import { isRapidBarcode } from '../components/SearchBox.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';

import {
  addBundle,
  addOverride,
  addProduct,
  addQuickSale,
  bundleListPriceOf,
  bundleQtyOf,
  CART_IDS,
  CartFullError,
  type CartId,
  CartNotEmptyError,
  cartSignature,
  cartTotals,
  deleteHeld,
  EmptyBundleError,
  emptyCart,
  findByCode,
  holdCart,
  isEmptyCart,
  manualDiscountBp,
  overrideMatches,
  parseQtyPrefix,
  paymentChecks,
  qtyRejectsFraction,
  removeBundle,
  removeLine,
  resumeHeld,
  saleApprovers,
  setBundleDiscount,
  updateBundlePrice,
  updateBundleQty,
  updateLine,
} from '../data/cart.ts';
import { loadBundleRecipe } from '../data/catalog.ts';
import { getDb } from '../data/db.ts';
import { deviceInfo } from '../data/localTenant.ts';
import { belowCataloguePrices } from '../data/sale.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { beep } from '../lib/beep.ts';
import { composing, flushFocusedField, useHotkey } from '../lib/hotkeys.ts';
import { unitLabelKey } from '../lib/i18nKeys.ts';
import { useDevicePrefs } from '../shell/DevicePrefsContext.tsx';
import {
  catalogueLookups,
  getLoadedCatalogueMaster,
  useCatalogueMaster,
} from '../state/catalogue.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { CartPanel } from './CartPanel.tsx';
import { cartItemCount } from './itemCount.ts';
import { PayDialog } from './PayDialog.tsx';
import { ProductGrid } from './ProductGrid.tsx';
import {
  BillDiscountDialog,
  CustomerDialog,
  HeldBillsDialog,
  HoldDialog,
  QuickSaleDialog,
  RemarksDialog,
  timeOf,
} from './SellDialogs.tsx';
import { useSellStore } from './sellStore.ts';
import {
  cartsSettled,
  filterRows,
  mutateCart,
  type SellRow,
  useCarts,
  useCustomer,
  useSellProducts,
  useShopMoney,
} from './useSell.ts';

const QuoteDialog = lazy(() =>
  import('../quotes/QuoteDialog.tsx').then((module) => ({
    default: module.QuoteDialog,
  })),
);

type OverridePermission = Permission | 'udhaar.hard_limit';
type OverrideRequest = {
  permission: OverridePermission;
  /** Restrict the PIN approver, e.g. an earlier-day void needs the owner. */
  roles?: Role[];
  onApproved: (approvedBy: string) => void;
};

const EMPTY_STOCK: ReadonlyMap<string, number> = new Map();

const fKey = (key: string) => (e: KeyboardEvent) =>
  e.key === key && !e.altKey && !e.ctrlKey && !e.metaKey;

/** Sell (screens/05). */
export function SellPage() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const navigate = useNavigate();
  const { staff, can, role } = useCurrentStaff();
  const timeZone = useShopTimeZone();
  const readOnly = useReadOnly();
  const money = useShopMoney();
  const { rows, stockLevels } = useSellProducts(money.cost_method);
  const carts = useCarts();
  const device = useLiveQuery(() => deviceInfo(getDb()), []);
  const prefs = useDevicePrefs();
  const heldCount = useLiveQuery(() => getDb().held_bills.count(), []) ?? 0;
  const master = useCatalogueMaster();
  const lookups = useMemo(() => catalogueLookups(master), [master]);
  const { byCode, productById } = lookups;
  const active = useSellStore((s) => s.active);
  const setActive = useSellStore((s) => s.setActive);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const [nextQty, setNextQty] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [quoteSaving, setQuoteSaving] = useState(false);
  const quoteGuard = useSubmitGuard();
  const [dialog, setDialog] = useState<
    | null
    | 'quick'
    | 'discount'
    | 'remarks'
    | 'hold'
    | 'held'
    | 'customer'
    | 'clear'
    | 'cancel-quote'
    | 'pay'
  >(null);
  const [quickName, setQuickName] = useState('');
  const [override, setOverride] = useState<OverrideRequest | null>(null);
  const [priceReset, setPriceReset] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stamps = useRef<number[]>([]);

  const cart: Cart = carts?.[active] ?? emptyCart(active, 0);
  const totals = useMemo(() => cartTotals(cart, money), [cart, money]);
  const cartQty = useMemo(() => {
    const map = new Map<string, number>();
    const seenBundles = new Set<string>();
    for (const line of cart.lines) {
      if (line.bundle_id && line.bundle_group) {
        if (seenBundles.has(line.bundle_group)) continue;
        seenBundles.add(line.bundle_group);
        map.set(
          line.bundle_id,
          (map.get(line.bundle_id) ?? 0) + Number(line.bundle_qty ?? 0) * 1000,
        );
        continue;
      }
      if (line.product_id)
        map.set(
          line.product_id,
          (map.get(line.product_id) ?? 0) + line.qty_milli,
        );
    }
    return map;
  }, [cart.lines]);
  const today = businessDate(Date.now(), timeZone);
  const quoteDefaultDate = addDays(today, 7);
  const quoteBusinessDate =
    useLiveQuery(async () => {
      const id = cart.quote?.mode === 'edit' ? cart.quote.quote_id : null;
      if (!id) return '';
      return String((await getDb().quotations.get(id))?.business_date ?? '');
    }, [cart.quote?.mode, cart.quote?.quote_id]) ?? '';
  const quoteMaxDate = addDays(quoteBusinessDate || today, 365);
  const prefix = parseQtyPrefix(query);
  const term = prefix ? prefix.rest : query;
  // The barcode/scanner Enter path reads the input value synchronously; only the
  // visible grid filtering is deferred, so a fast scan never waits for a paint.
  const deferredTerm = useDeferredValue(term);
  const results = useMemo(
    () => (rows ? filterRows(rows, deferredTerm) : []),
    [rows, deferredTerm],
  );
  const stock = stockLevels ?? EMPTY_STOCK;
  const searching = term.trim() !== '';

  useEffect(() => {
    searchRef.current?.focus();
  }, []);
  useEffect(() => {
    setHighlight(searching && results.length > 0 ? 0 : -1);
  }, [searching, results.length]);

  const mutate = (fn: (c: Cart) => Cart) =>
    mutateCart(active, fn).catch((err: unknown): Cart | undefined => {
      if (err instanceof CartFullError) {
        toast.push(t('sell.cart_full'), 'error');
        return undefined;
      }
      throw err;
    });

  /**
   * Focus the scan box and select its text: a preserved search stays visible, while a
   * scanner's first character replaces it instead of appending to the query.
   */
  const focusSearch = () => {
    const input = searchRef.current;
    if (!input) return;
    input.focus();
    input.select();
  };

  const add = (product: MasterRow, qty?: number) => {
    const qtyMilli = qty ?? nextQty ?? 1000;
    setNextQty(null);
    const unit = String(product.unit ?? 'pc');
    // `1.5*` typed for a whole-unit product (pc, box, pack…) would put half a piece in
    // the cart and a fractional stock movement on the wire (UI-H6).
    if (qtyRejectsFraction(unit, qtyMilli)) {
      toast.push(
        t('sell.qty_whole_only', { unit: t(unitLabelKey(unit)) }),
        'error',
      );
      focusSearch();
      return;
    }
    beep();
    if (product.kind === 'bundle') {
      void (async () => {
        const db = getDb();
        const loaded = master ?? getLoadedCatalogueMaster(db.tenantId);
        let recipe: { product: MasterRow; qty_milli: number }[] | null = null;
        const loadedLookups =
          loaded === master ? lookups : catalogueLookups(loaded);
        if (loaded) {
          const items = loadedLookups.bundleItemsByBundle.get(product.id) ?? [];
          if (items.length > 0) {
            const missingIds: string[] = [];
            for (const row of items) {
              const cid = String(row.component_product_id);
              if (!loadedLookups.productById.has(cid)) missingIds.push(cid);
            }
            if (missingIds.length === 0) {
              recipe = items.flatMap((row) => {
                const component = loadedLookups.productById.get(
                  String(row.component_product_id),
                );
                return component && !component.deleted_at
                  ? [{ product: component, qty_milli: Number(row.qty_milli) }]
                  : [];
              });
            }
          }
        }
        if (recipe === null) {
          const items = await loadBundleRecipe(db, product.id);
          const products = await db.products.bulkGet(
            items.map((row) => String(row.component_product_id)),
          );
          recipe = items.flatMap((row, index) => {
            const component = products[index];
            return component && !component.deleted_at
              ? [{ product: component, qty_milli: Number(row.qty_milli) }]
              : [];
          });
        }
        const bundles = Math.max(1, Math.floor(qtyMilli / 1000));
        try {
          const next = await mutate((c) =>
            addBundle(c, product, recipe, bundles, money.cost_method),
          );
          const line = next?.lines.find(
            (l) => l.bundle_id === product.id && l.bundle_group,
          );
          if (line) {
            setSelected(String(line.bundle_group));
            setExpanded(String(line.bundle_group));
          }
        } catch (error) {
          if (error instanceof EmptyBundleError)
            toast.push(t('sell.bundle_empty'), 'error');
          else throw error;
        }
      })();
      focusSearch();
      return;
    }
    void mutate((c) =>
      addProduct(c, product, qtyMilli, money.cost_method),
    ).then((next) => {
      // The line just added or merged (new lines go first); show its editor so the
      // cashier can adjust qty/price straight away, while the other lines stay compact.
      const line = next?.lines.find((l) => l.product_id === product.id);
      if (line) {
        setSelected(line.key);
        setExpanded(line.key);
      }
    });
    focusSearch();
  };

  const addRow = (row: SellRow) => {
    // Keep the query: a cashier adds several matching products without retyping.
    add(row.product);
  };

  const unknownBarcode = (code: string) => {
    toast.push(t('sell.unknown_barcode', { code }), 'error', [
      ...(can('catalog.edit')
        ? [
            {
              label: t('sell.add_product'),
              onClick: () =>
                void navigate({
                  to: '/products/new',
                  search: { barcode: code },
                }),
            },
          ]
        : []),
      {
        label: t('sell.quick_sale'),
        onClick: () => {
          setQuickName('');
          setDialog('quick');
        },
      },
    ]);
  };

  /** Clears the search only if it still holds what Enter submitted (a scanner may already be typing the next code). */
  const consumed = (value: string) => setQuery((q) => (q === value ? '' : q));

  const onEnter = async (value: string, rapid: boolean) => {
    const parsed = parseQtyPrefix(value);
    const code = (parsed ? parsed.rest : value).trim();
    const qty = parsed?.qtyMilli;
    if (parsed && !code) {
      setNextQty(parsed.qtyMilli);
      consumed(value);
      return;
    }
    if (!code) {
      takePayment();
      return;
    }
    // Clear a barcode-like scan now, not after the async lookup: the next scan can
    // arrive while `findByCode` is still open, and appending to the old text loses it.
    const scanLike = rapid || /^\d{6,}$/u.test(code);
    if (scanLike) consumed(value);
    // The catalogue snapshot already holds every active barcode and SKU; a scan
    // should not open an IndexedDB transaction while the cashier waits, and while
    // rows are loaded `byCode` is complete (M4).
    const hitByCode =
      byCode.get(code) ??
      (rows === undefined ? await findByCode(getDb(), code) : undefined);
    if (hitByCode) {
      if (!scanLike) consumed(value);
      add(hitByCode, qty);
      return;
    }
    const list = !rows
      ? []
      : deferredTerm.trim() === code
        ? results
        : filterRows(rows, code);
    const pick =
      list.length === 1
        ? list[0]
        : highlight >= 0
          ? list[highlight]
          : undefined;
    if (pick && !rapid) {
      // Keep a typed search so Enter can add another match; a scan still clears below.
      add(pick.product, qty);
      return;
    }
    if (rapid || /^\d{6,}$/u.test(code)) {
      consumed(value);
      unknownBarcode(code);
    }
  };

  const takePayment = async () => {
    if (readOnly) {
      toast.push(t('tenant.readOnly.blocked'), 'error');
      return;
    }
    await cartsSettled();
    const current = (await getDb().carts.get(active)) ?? cart;
    if (current.lines.length === 0) return;
    // A quote-mode cart (new/edit) is not a sale. F8, an empty search Enter and the
    // visible button all route to the quote dialog; only a convert cart may pay.
    if (current.quote && current.quote.mode !== 'convert') {
      openQuoteDialog();
      return;
    }
    const now = cartTotals(current, money);
    // A backdated cart is attributed to the cashier who made the sale; their limits and
    // permissions decide whether an owner/manager override is needed (D-173).
    const seller = current.backdate
      ? await getDb().staff.get(current.backdate.staff_id)
      : staff;
    const sellerCan = (permission: Permission) =>
      Boolean(
        seller &&
          canDo(
            seller.role as Role,
            String(seller.permissions_json ?? '{}'),
            permission,
          ),
      );
    // Every sale — a held bill, an open cart, a reissue or a backdate — is checked
    // against today's catalogue before Pay opens. The attributed seller decides: the
    // Worker rejects a price below the current catalogue without their `catalog.edit`
    // (POS-H2).
    let priceApproval: { key: string; price: number } | null = null;
    if (!sellerCan('catalog.edit')) {
      const db = getDb();
      const productIds = [
        ...new Set(
          current.lines.flatMap((line) =>
            [line.product_id, line.bundle_id].filter(
              (id): id is string => typeof id === 'string' && id !== null,
            ),
          ),
        ),
      ];
      const catalogue = new Map<string, MasterRow>();
      if (master !== undefined) {
        for (const id of productIds) {
          const product = productById.get(id);
          if (product) catalogue.set(id, product);
        }
      } else {
        for (const product of await db.products.bulkGet(productIds))
          if (product) catalogue.set(product.id, product);
      }
      const replaced = current.reissue
        ? await db.sale_lines
            .where('sale_id')
            .equals(current.reissue.sale_id)
            .toArray()
        : [];
      priceApproval =
        belowCataloguePrices(current, catalogue, replaced).find(
          (overrun) =>
            !overrideMatches(current, 'catalog.edit', {
              line: overrun.key,
              price: overrun.price,
            }),
        ) ?? null;
    }
    const manualDiscount = manualDiscountBp(current, now);
    if (manualDiscount > 0 && !sellerCan('sale.discount')) {
      // A revoked permission is not overrideable; only the discount limit is.
      toast.push(t('sell.discount_forbidden'), 'error');
      return;
    }
    const checks = paymentChecks(current, now, {
      maxDiscountBp: Number(seller?.max_discount_bp ?? 0),
      canBelowCost: sellerCan('sale.below_cost'),
      canDiscount: sellerCan('sale.discount'),
    });
    if (priceApproval) {
      const approved = priceApproval;
      setOverride({
        permission: 'catalog.edit',
        onApproved: (by) => {
          void mutate((c) =>
            addOverride(c, {
              permission: 'catalog.edit',
              approved_by: by,
              approved_at: Date.now(),
              bound_line: approved.key,
              bound_price: approved.price,
            }),
          ).then(() => takePayment());
        },
      });
      return;
    }
    const reissueSale = current.reissue
      ? await getDb().sales.get(current.reissue.sale_id)
      : undefined;
    const earlierDay =
      reissueSale !== undefined &&
      String(reissueSale.business_date) !== businessDate(Date.now(), timeZone);
    const voidNeeded =
      current.reissue != null &&
      (earlierDay ? role !== 'owner' : !can('sale.void')) &&
      !overrideMatches(current, 'sale.void');
    const need: OverridePermission | null = checks.belowCost
      ? 'sale.below_cost'
      : checks.discount
        ? 'sale.discount'
        : voidNeeded
          ? 'sale.void'
          : null;
    if (need) {
      setOverride({
        permission: need,
        roles: need === 'sale.void' && earlierDay ? ['owner'] : undefined,
        onApproved: (by) => {
          const bound = cartSignature(current);
          void mutate((c) =>
            addOverride(c, {
              permission: need,
              approved_by: by,
              approved_at: Date.now(),
              bound_cart: bound,
            }),
          ).then(() => takePayment());
        },
      });
      return;
    }
    setDialog('pay');
  };

  const onPriceChange = (line: CartLine, price: number) => {
    const apply = () =>
      void mutate((c) => updateLine(c, line.key, { unit_price: price }));
    if (price < (line.list_price ?? line.unit_price) && !can('catalog.edit')) {
      setOverride({
        permission: 'catalog.edit',
        onApproved: (by) =>
          void mutate((c) =>
            addOverride(updateLine(c, line.key, { unit_price: price }), {
              permission: 'catalog.edit',
              approved_by: by,
              approved_at: Date.now(),
              bound_line: line.key,
              bound_price: price,
            }),
          ),
      });
      return;
    }
    apply();
  };

  const removeLineByKey = (key: string) => {
    const group = cart.lines.find((line) => line.key === key)?.bundle_group;
    void mutate((c) => removeLine(c, key)).then(() => {
      setSelected((current) =>
        current === key || (group && current === group) ? null : current,
      );
      setExpanded((current) =>
        current === key || (group && current === group) ? null : current,
      );
    });
  };

  const resolveBundleProducts = async (
    ids: string[],
  ): Promise<Map<string, MasterRow>> => {
    const out = new Map<string, MasterRow>();
    const missing: string[] = [];
    for (const id of ids) {
      const hit = productById.get(id);
      if (hit) out.set(id, hit);
      else missing.push(id);
    }
    if (missing.length > 0) {
      const fetched = await getDb().products.bulkGet(missing);
      for (const row of fetched) {
        if (row) out.set(row.id, row);
      }
    }
    return out;
  };

  const changeBundleQty = async (group: string, qty: number) => {
    const ids = cart.lines
      .filter((line) => line.bundle_group === group && line.product_id)
      .map((line) => String(line.product_id));
    const products = await resolveBundleProducts(ids);
    await mutate((c) =>
      updateBundleQty(c, group, qty, products, money.cost_method),
    );
    if (qty <= 0) {
      setSelected((current) => (current === group ? null : current));
      setExpanded((current) => (current === group ? null : current));
    }
  };

  const removeBundleByGroup = (group: string) => {
    void mutate((c) => removeBundle(c, group)).then(() => {
      setSelected((current) => (current === group ? null : current));
      setExpanded((current) => (current === group ? null : current));
    });
  };

  const changeBundleDiscount = (
    group: string,
    type: 'amount' | 'percent',
    value: number,
  ) => {
    void (async () => {
      const ids = cart.lines
        .filter((line) => line.bundle_group === group && line.product_id)
        .map((line) => String(line.product_id));
      const products = await resolveBundleProducts(ids);
      await mutate((c) =>
        setBundleDiscount(c, group, type, value, products, money.cost_method),
      );
    })();
  };

  const changeBundlePrice = (group: string, price: number) => {
    const first = cart.lines.find((line) => line.bundle_group === group);
    if (!first || price < 0) return;
    const listPrice = bundleListPriceOf(cart, group);
    const loadProducts = async () => {
      const ids = cart.lines
        .filter((line) => line.bundle_group === group && line.product_id)
        .map((line) => String(line.product_id));
      return resolveBundleProducts(ids);
    };
    const apply = (approved?: { by: string }) =>
      void (async () => {
        const products = await loadProducts();
        await mutate((c) => {
          const priced = updateBundlePrice(
            c,
            group,
            price,
            products,
            money.cost_method,
          );
          return approved
            ? addOverride(priced, {
                permission: 'catalog.edit',
                approved_by: approved.by,
                approved_at: Date.now(),
                bound_line: first.key,
                bound_price: price,
              })
            : priced;
        });
      })();
    const approvedAlready = overrideMatches(cart, 'catalog.edit', {
      line: first.key,
      price,
    });
    if (price < listPrice && !can('catalog.edit') && !approvedAlready) {
      setOverride({
        permission: 'catalog.edit',
        onApproved: (by) => apply({ by }),
      });
      return;
    }
    apply();
  };

  const clearCart = () => {
    void mutate((c) => emptyCart(c.id as CartId));
    setSelected(null);
    setExpanded(null);
    focusSearch();
  };

  const askClear = () => {
    if (cart.lines.length > 0) setDialog('clear');
    else clearCart();
  };

  const customer = useCustomer(cart.customer_id);
  const customerName = customer ? String(customer.customer.name) : '';
  const reissueInvoice = useLiveQuery(
    async () =>
      cart.reissue
        ? String(
            (await getDb().sales.get(cart.reissue.sale_id))?.invoice_no ?? '',
          )
        : '',
    [cart.reissue?.sale_id],
  );
  const backdateStaffName =
    useLiveQuery(
      async () =>
        cart.backdate
          ? String(
              (await getDb().staff.get(cart.backdate.staff_id))?.name ?? '',
            )
          : '',
      [cart.backdate?.staff_id],
    ) ?? '';
  const holdLabel =
    dialog === 'hold'
      ? customerName ||
        t('sell.held_default', {
          time: timeOf(Date.now(), i18n.language, timeZone),
        })
      : '';

  const openQuoteDialog = () => {
    void (async () => {
      if (cart.lines.length === 0) {
        toast.push(t('sell.quote_empty'), 'error');
        return;
      }
      await cartsSettled();
      const db = getDb();
      const current = (await db.carts.get(active)) ?? cart;
      if (current.lines.length === 0) {
        toast.push(t('sell.quote_empty'), 'error');
        return;
      }
      const sellerCan = (permission: Permission) =>
        Boolean(
          staff &&
            canDo(
              staff.role as Role,
              String(staff.permissions_json ?? '{}'),
              permission,
            ),
        );
      const currentTotals = cartTotals(current, money);
      const sellerLimit = Number(staff?.max_discount_bp ?? 0);
      const manualDiscount = manualDiscountBp(current, currentTotals);
      if (manualDiscount > 0 && !sellerCan('sale.discount')) {
        toast.push(t('sell.discount_forbidden'), 'error');
        return;
      }
      if (
        manualDiscount > sellerLimit &&
        !overrideMatches(current, 'sale.discount')
      ) {
        setOverride({
          permission: 'sale.discount',
          onApproved: (by) => {
            const bound = cartSignature(current);
            void mutate((c) =>
              addOverride(c, {
                permission: 'sale.discount',
                approved_by: by,
                approved_at: Date.now(),
                bound_cart: bound,
              }),
            ).then(() => openQuoteDialog());
          },
        });
        return;
      }
      if (!sellerCan('catalog.edit')) {
        const productIds = [
          ...new Set(
            current.lines.flatMap((line) =>
              [line.product_id, line.bundle_id].filter(
                (id): id is string => typeof id === 'string' && id !== null,
              ),
            ),
          ),
        ];
        const catalogue = new Map<string, MasterRow>();
        for (const product of await db.products.bulkGet(productIds))
          if (product) catalogue.set(product.id, product);
        const overrun = belowCataloguePrices(current, catalogue).find(
          (entry) =>
            !overrideMatches(current, 'catalog.edit', {
              line: entry.key,
              price: entry.price,
            }),
        );
        if (overrun) {
          const approved = overrun;
          setOverride({
            permission: 'catalog.edit',
            onApproved: (by) => {
              void mutate((c) =>
                addOverride(c, {
                  permission: 'catalog.edit',
                  approved_by: by,
                  approved_at: Date.now(),
                  bound_line: approved.key,
                  bound_price: approved.price,
                }),
              ).then(() => openQuoteDialog());
            },
          });
          return;
        }
      }
      setQuoteOpen(true);
    })();
  };

  const onSaveQuote = async (input: { validUntil: string; terms: string }) => {
    if (!staff) return;
    if (readOnly) {
      toast.push(t('tenant.readOnly.blocked'), 'error');
      return;
    }
    if (!quoteGuard.lock()) return;
    const hadQuote = Boolean(cart.quote);
    setQuoteSaving(true);
    try {
      const { saveQuote } = await import('../data/quotes.ts');
      const updated = await mutate((c) => ({
        ...c,
        quote: {
          ...(c.quote ?? {
            quote_id: null,
            quote_no: null,
            mode: 'new' as const,
          }),
          valid_until: input.validUntil,
          terms: input.terms,
        },
      }));
      if (!updated) return;
      const result = await saveQuote(getDb(), {
        cartId: active,
        cart: updated,
        money,
        validUntil: input.validUntil,
        terms: input.terms,
        staffId: staff.id,
      });
      setQuoteOpen(false);
      toast.push(
        t('sell.quote_saved', {
          quote: String(result.quote.quote_no),
        }),
      );
      void navigate({
        to: '/quotations/$id',
        params: { id: String(result.quote.id) },
      });
    } catch (err) {
      const { QuoteError } = await import('../data/quotes.ts');
      if (!hadQuote)
        await mutate((c) => ({ ...c, quote: null })).catch(() => undefined);
      toast.push(
        err instanceof QuoteError && err.code === 'stale'
          ? t('sell.quote_changed')
          : err instanceof QuoteError && err.code === 'customer'
            ? t('sell.quote_customer')
            : t('errors.generic'),
        'error',
      );
    } finally {
      quoteGuard.unlock();
      setQuoteSaving(false);
    }
  };

  const clearQuoteMode = () => {
    const quoteId = cart.quote?.quote_id;
    void mutate((c) => emptyCart(c.id as CartId)).then(() => {
      if (quoteId)
        void navigate({ to: '/quotations/$id', params: { id: quoteId } });
      else focusSearch();
    });
  };

  const cancelQuoteMode = () => {
    if (cart.lines.length > 0) {
      setDialog('cancel-quote');
      return;
    }
    clearQuoteMode();
  };

  const onHold = async (label: string) => {
    await cartsSettled();
    const current = (await getDb().carts.get(active)) ?? cart;
    await holdCart(getDb(), current, { label, staffId: staff?.id ?? '' });
    toast.push(t('sell.held_done', { label }));
    setSelected(null);
    setExpanded(null);
    focusSearch();
  };

  const onResume = async (held: HeldBill, into: CartId | null) => {
    const target = into ?? active;
    try {
      await cartsSettled();
      await resumeHeld(getDb(), held.id, target);
      setActive(target);
      setSelected(null);
      setExpanded(null);
      setDialog(null);
    } catch (err) {
      if (err instanceof CartNotEmptyError)
        toast.push(t('sell.no_free_cart'), 'error');
      else throw err;
    }
  };

  const tab = (id: CartId) => {
    setActive(id);
    setSelected(null);
    setExpanded(null);
  };

  // Stable identities keep the memoized grid and cart from re-rendering on every
  // search keystroke; each wrapper always calls the latest closure.
  const stableOnAdd = useStableCallback(addRow);
  const stableOnTab = useStableCallback(tab);
  const stableOnChangeLine = useStableCallback(
    (key: string, patch: Partial<CartLine>) => {
      void mutate((c) => updateLine(c, key, patch));
    },
  );
  const stableOnRemoveLine = useStableCallback(removeLineByKey);
  const stableOnPriceChange = useStableCallback(onPriceChange);
  const stableOnBundleQty = useStableCallback((group: string, qty: number) => {
    void changeBundleQty(group, qty);
  });
  const stableOnBundlePrice = useStableCallback(changeBundlePrice);
  const stableOnBundleDiscount = useStableCallback(changeBundleDiscount);
  const stableOnRemoveBundle = useStableCallback(removeBundleByGroup);
  const stableOnCustomer = useStableCallback(() => setDialog('customer'));
  const stableOnRemarks = useStableCallback(() => setDialog('remarks'));
  const stableOnBillDiscount = useStableCallback(() => setDialog('discount'));
  const stableOpenHold = useStableCallback(() => setDialog('hold'));
  const stableOnClear = useStableCallback(askClear);
  const stableOnPay = useStableCallback(() => {
    void takePayment();
  });
  const stableOnAddItem = useStableCallback(focusSearch);
  const stableOnHeld = useStableCallback(() => setDialog('held'));
  const stableOpenQuoteDialog = useStableCallback(openQuoteDialog);
  const stableCancelQuoteMode = useStableCallback(cancelQuoteMode);

  // --- hotkeys (screens/05) ---
  const ready = dialog === null && override === null && !quoteOpen;
  useHotkey(
    (e) =>
      e.key === 'F2' ||
      ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f'),
    focusSearch,
    { inFields: true, enabled: ready },
  );
  useHotkey(
    (e) => e.ctrlKey && !e.shiftKey && !e.altKey && /^[123]$/u.test(e.key),
    (e) => {
      flushFocusedField();
      tab(CART_IDS[Number(e.key) - 1] as CartId);
    },
    { inFields: true, enabled: ready },
  );
  useHotkey(fKey('F3'), () => cart.lines.length > 0 && setDialog('discount'), {
    inFields: true,
    enabled: ready,
  });
  useHotkey(
    (e) =>
      e.key === 'F4' ||
      (e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        e.key.toLowerCase() === 'h'),
    () => {
      if (cart.lines.length === 0) return;
      flushFocusedField();
      setDialog('hold');
    },
    {
      inFields: true,
      enabled: ready,
    },
  );
  useHotkey(fKey('F6'), () => setDialog('held'), {
    inFields: true,
    enabled: ready,
  });
  useHotkey(
    fKey('F7'),
    () => {
      setQuickName('');
      setDialog('quick');
    },
    { inFields: true, enabled: ready },
  );
  useHotkey(
    fKey('F9'),
    () => {
      if (readOnly) {
        toast.push(t('tenant.readOnly.blocked'), 'error');
        return;
      }
      if (!can('drawer.open')) {
        toast.push(t('sell.drawer_denied'), 'error');
        return;
      }
      void (async () => {
        const [{ errorCode, openDrawer }, { browserPrintDeps }] =
          await Promise.all([
            import('../print/printService.ts'),
            import('../print/printDeps.ts'),
          ]);
        try {
          await openDrawer(getDb(), browserPrintDeps(), staff?.id ?? null);
          toast.push(t('printer.drawer_opened'), 'info');
        } catch (err) {
          toast.push(t(`print.err_${errorCode(err)}`), 'error');
        }
      })();
    },
    { inFields: true, enabled: ready },
  );
  useHotkey(
    fKey('F8'),
    () => {
      // Commit a quantity typed into an open cart line before the pay screen reads
      // the cart; otherwise the 200 ms commit landed under the dialog.
      flushFocusedField();
      void takePayment();
    },
    {
      inFields: true,
      enabled: ready,
    },
  );
  useHotkey(
    (e) =>
      (e.key === 'n' || e.key === 'N') && !e.ctrlKey && !e.altKey && !e.metaKey,
    () => (cart.lines.length > 0 ? setDialog('clear') : focusSearch()),
    { enabled: ready },
  );
  useHotkey(
    (e) => e.key === 'Escape',
    () => {
      // screens/05: clear the search first, then collapse the expanded line, then
      // ask before clearing a non-empty cart.
      if (query !== '') {
        setQuery('');
        focusSearch();
      } else if (expanded) setExpanded(null);
      else askClear();
    },
    { enabled: ready },
  );
  const selectedLine = cart.lines.find(
    (l) => l.key === selected || l.bundle_group === selected,
  );
  const selectedIsBundle = Boolean(selectedLine?.bundle_group);
  useHotkey(
    (e) => (e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.altKey,
    (e) => {
      // A bundle block moves as one row: its component lines are never selected.
      const keys: string[] = [];
      const seen = new Set<string>();
      for (const line of cart.lines) {
        const key = line.bundle_group ?? line.key;
        if (seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
      }
      // The visual order is reversed by the "newest last" preference.
      if (prefs?.cartOrder === 'newest_last') keys.reverse();
      const idx = keys.indexOf(selected ?? '');
      const next = Math.min(
        keys.length - 1,
        Math.max(0, idx + (e.key === 'ArrowDown' ? 1 : -1)),
      );
      const key = keys[next] ?? null;
      setSelected(key);
      // Keep one active line: the editor follows the ↑/↓ selection.
      setExpanded(key);
    },
    { enabled: ready && cart.lines.length > 0 },
  );
  useHotkey(
    (e) => e.key === '+' || e.key === '-',
    (e) => {
      if (!selectedLine) return;
      if (selectedLine.bundle_group) {
        const group = selectedLine.bundle_group;
        void changeBundleQty(
          group,
          Math.max(0, bundleQtyOf(cart, group) + (e.key === '+' ? 1 : -1)),
        );
        return;
      }
      void mutate((c) =>
        updateLine(c, selectedLine.key, {
          qty_milli: Math.max(
            0,
            selectedLine.qty_milli + (e.key === '+' ? 1000 : -1000),
          ),
        }),
      );
    },
    { enabled: ready && selectedLine !== undefined },
  );
  useHotkey(
    (e) => e.key === 'Delete',
    () => {
      if (selectedIsBundle && selectedLine?.bundle_group)
        removeBundleByGroup(selectedLine.bundle_group);
      else if (selectedLine) removeLineByKey(selectedLine.key);
    },
    { enabled: ready && selectedLine !== undefined },
  );

  if (device && !device.branch_id) {
    return <p className="p-6 text-center">{t('sell.no_branch')}</p>;
  }

  const emptyTabs = CART_IDS.filter(
    (id) => id !== active && carts && isEmptyCart(carts[id]),
  );
  const noProducts = rows !== undefined && rows.length === 0;

  return (
    <div
      className={`fixed inset-x-0 top-[calc(var(--spacing-topbar)_+_var(--bikri-banner-height,0px))] bottom-tabbar flex lg:start-rail lg:top-[var(--bikri-banner-height,0px)] lg:bottom-0 ${sheet ? 'z-40' : ''}`}
    >
      <section
        aria-label={t('sell.find_products')}
        className="flex min-w-0 flex-1 flex-col gap-2 p-3 lg:basis-3/5"
      >
        <h1 className="sr-only">{t('nav.sell')}</h1>
        {cart.quote && cart.lines.length === 0 ? (
          <div
            className="flex items-center gap-2 rounded-control border border-primary bg-primary-subtle px-2 py-0 text-small text-primary-subtle-ink lg:hidden"
            data-testid="quote-mode-banner"
          >
            <p className="min-w-0 flex-1 py-1 font-medium">
              {cart.quote.mode === 'edit' && cart.quote.quote_no
                ? t('sell.quote_editing', { quote: cart.quote.quote_no })
                : cart.quote.mode === 'convert' && cart.quote.quote_no
                  ? t('sell.quote_converting', {
                      quote: cart.quote.quote_no,
                    })
                  : t('sell.quote_new')}
            </p>
            <button
              type="button"
              className="min-h-11 shrink-0 px-2 underline underline-offset-2 any-pointer-fine:min-h-9 any-pointer-coarse:min-h-11!"
              onClick={stableCancelQuoteMode}
            >
              {cart.quote.mode !== 'new' && cart.quote.quote_no
                ? t('sell.quote_cancel_edit')
                : t('sell.quote_discard')}
            </button>
          </div>
        ) : null}
        <search>
          <label htmlFor="sell-search" className="sr-only">
            {t('sell.search_label')}
          </label>
          <div className="flex h-12 items-center gap-2 rounded-control border border-border-strong bg-surface px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 lg:h-12">
            <SearchIcon />
            <input
              id="sell-search"
              ref={searchRef}
              type="search"
              role="combobox"
              aria-expanded={searching}
              aria-controls="sell-results"
              aria-activedescendant={
                highlight >= 0 ? `sell-result-${highlight}` : undefined
              }
              autoComplete="off"
              placeholder={t('sell.search_placeholder')}
              className="bikri-focus-wrapper h-full min-w-0 flex-1 bg-transparent text-body outline-none"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Urdu/IME composition owns Enter and Escape while composing.
                if (composing(e)) return;
                const now = performance.now();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const rapid = isRapidBarcode(
                    stamps.current,
                    now,
                    e.currentTarget.value,
                  );
                  stamps.current = [];
                  const value = e.currentTarget.value;
                  // A scanner types the next code straight away: empty the box now.
                  if (rapid) setQuery('');
                  void onEnter(value, rapid);
                  return;
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  if (!searching) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setHighlight((h) =>
                    Math.min(
                      results.length - 1,
                      Math.max(0, h + (e.key === 'ArrowDown' ? 1 : -1)),
                    ),
                  );
                  return;
                }
                if (e.key === 'Escape' && query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery('');
                  return;
                }
                if (e.key.length === 1) {
                  stamps.current.push(now);
                  if (stamps.current.length > 64) stamps.current.shift();
                }
              }}
            />
            {nextQty ? (
              <span
                className="rounded-full bg-primary-subtle px-2 text-small text-primary-subtle-ink"
                data-testid="next-qty"
              >
                ×{nextQty / 1000}
              </span>
            ) : null}
          </div>
        </search>
        <div
          ref={scrollRef}
          id="sell-results"
          className="bikri-scrollbar min-h-0 flex-1 overflow-y-auto"
        >
          {noProducts ? (
            <div className="flex flex-col items-center gap-3 py-12 text-center">
              <span className="flex size-14 items-center justify-center rounded-full bg-surface-2 text-text-muted">
                <ProductsIcon />
              </span>
              <p className="text-title">{t('sell.no_products')}</p>
              <div className="flex flex-wrap justify-center gap-2">
                {can('catalog.edit') ? (
                  <button
                    type="button"
                    className={buttonPrimary}
                    onClick={() => void navigate({ to: '/products/new' })}
                  >
                    {t('sell.add_product')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={buttonQuiet}
                  onClick={() => setDialog('quick')}
                >
                  {t('sell.quick_sale')}
                </button>
                {import.meta.env.DEV ? (
                  <button
                    type="button"
                    className={buttonQuiet}
                    onClick={() => void navigate({ to: '/dev/demo' })}
                  >
                    {t('dev.seed')}
                  </button>
                ) : null}
              </div>
            </div>
          ) : searching && results.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-12 text-center">
              <p>{t('sell.no_match', { query: term.trim() })}</p>
              <button
                type="button"
                className={buttonQuiet}
                onClick={() => {
                  setQuickName(term.trim());
                  setDialog('quick');
                }}
              >
                {t('sell.quick_sale_named', { name: term.trim() })}
              </button>
            </div>
          ) : (
            <ProductGrid
              rows={results}
              highlighted={highlight}
              onAdd={stableOnAdd}
              scrollRef={scrollRef}
              cartQty={cartQty}
            />
          )}
        </div>
        {!sheet ? (
          <div ref={toast.setAnchor} className="relative h-0 -mt-2" />
        ) : null}
        {cart.lines.length > 0 ? (
          <button
            type="button"
            className={`${buttonPrimary} min-h-14 justify-between gap-2 lg:hidden`}
            data-testid="cart-bar"
            aria-expanded={sheet}
            onClick={() => setSheet(true)}
          >
            <span className="min-w-0 truncate">
              {t('sell.view_cart', { count: cartItemCount(cart.lines) })}
            </span>
            <span className="shrink-0">
              <MoneyText paisa={totals.total} />
            </span>
          </button>
        ) : null}
      </section>
      <aside
        aria-label={t('sell.cart')}
        className={`flex-col border-divider bg-surface p-2 lg:flex lg:basis-2/5 lg:border-s ${sheet ? 'fixed inset-0 z-40 flex' : 'hidden'}`}
      >
        {sheet ? (
          <button
            type="button"
            className={`${buttonQuiet} mb-2 lg:hidden`}
            onClick={() => setSheet(false)}
          >
            {t('sell.back_to_products')}
          </button>
        ) : null}
        {cart.reissue ? (
          <div
            data-testid="reissue-banner"
            className="mb-2 rounded-control border border-warning bg-warning-subtle p-2 text-small text-warning-subtle-ink"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {t('sell.reissue_of', { invoice: reissueInvoice ?? '' })}
              </span>
              <button
                type="button"
                className="inline-flex min-h-11 items-center underline"
                onClick={() => {
                  const saleId = cart.reissue?.sale_id;
                  void mutate((c) => emptyCart(c.id as CartId)).then(() => {
                    if (saleId)
                      void navigate({
                        to: '/sales/$id',
                        params: { id: saleId },
                      });
                  });
                }}
              >
                {t('sell.reissue_cancel')}
              </button>
            </div>
            <p>{t('sell.reissue_hint')}</p>
          </div>
        ) : null}
        {carts ? (
          <CartPanel
            toastAnchor={sheet ? toast.setAnchor : undefined}
            carts={carts}
            active={active}
            onTab={stableOnTab}
            cart={cart}
            totals={totals}
            money={money}
            stock={stock}
            selected={selected}
            onSelect={setSelected}
            expanded={expanded}
            onExpand={setExpanded}
            onChangeLine={stableOnChangeLine}
            onRemoveLine={stableOnRemoveLine}
            onPriceChange={stableOnPriceChange}
            onBundleQty={stableOnBundleQty}
            onBundlePrice={stableOnBundlePrice}
            onBundleDiscount={stableOnBundleDiscount}
            onRemoveBundle={stableOnRemoveBundle}
            showCost={money.show_cost_on_till && can('cost.view')}
            onCustomer={stableOnCustomer}
            onRemarks={stableOnRemarks}
            onBillDiscount={stableOnBillDiscount}
            onHold={stableOpenHold}
            onClear={stableOnClear}
            quote={cart.quote ?? null}
            onSaveQuote={stableOpenQuoteDialog}
            onCancelQuote={stableCancelQuoteMode}
            onPay={stableOnPay}
            onAddItem={stableOnAddItem}
            onHeld={stableOnHeld}
            heldCount={heldCount}
            backdate={cart.backdate ?? null}
            backdateStaffName={backdateStaffName}
            onCancelBackdate={stableOnClear}
            cartOrder={prefs?.cartOrder ?? 'newest_first'}
            priceReset={priceReset}
            customer={customer}
          />
        ) : null}
      </aside>

      {quoteOpen ? (
        <Suspense fallback={null}>
          <QuoteDialog
            open
            onOpenChange={setQuoteOpen}
            cart={cart}
            total={totals.total}
            itemCount={cartItemCount(cart.lines)}
            customerName={customerName ?? ''}
            defaultValidUntil={cart.quote?.valid_until ?? quoteDefaultDate}
            minDate={today}
            maxDate={quoteMaxDate}
            defaultTerms={cart.quote?.terms ?? ''}
            editing={cart.quote?.mode === 'edit'}
            saving={quoteSaving}
            hotkeysBlocked={dialog !== null}
            onSave={(input) => void onSaveQuote(input)}
            onCustomer={() => {
              setDialog('customer');
            }}
          />
        </Suspense>
      ) : null}
      {dialog === 'quick' ? (
        <QuickSaleDialog
          open
          onOpenChange={(o) => setDialog(o ? 'quick' : null)}
          initialName={quickName}
          onAdd={(input) => {
            void mutate((c) => addQuickSale(c, input)).then((next) => {
              const line = next?.lines[0];
              if (line) {
                setSelected(line.key);
                setExpanded(line.key);
              }
            });
            setQuery('');
            setTimeout(focusSearch, 0);
          }}
        />
      ) : null}
      {dialog === 'discount' ? (
        <BillDiscountDialog
          open
          onOpenChange={(o) => setDialog(o ? 'discount' : null)}
          current={cart.bill_discount}
          onSave={(d) => void mutate((c) => ({ ...c, bill_discount: d }))}
        />
      ) : null}
      {dialog === 'remarks' ? (
        <RemarksDialog
          open
          onOpenChange={(o) => setDialog(o ? 'remarks' : null)}
          current={cart.note}
          onSave={(note) => void mutate((c) => ({ ...c, note }))}
        />
      ) : null}
      {dialog === 'hold' ? (
        <HoldDialog
          open
          onOpenChange={(o) => setDialog(o ? 'hold' : null)}
          defaultLabel={holdLabel}
          onHold={(l) => void onHold(l)}
        />
      ) : null}
      {dialog === 'held' ? (
        <HeldBillsDialog
          open
          onOpenChange={(o) => setDialog(o ? 'held' : null)}
          money={money}
          activeEmpty={isEmptyCart(cart)}
          emptyTabs={emptyTabs}
          timeZone={timeZone}
          onResume={(h, into) => void onResume(h, into)}
          onDelete={(h) => void deleteHeld(getDb(), h.id)}
        />
      ) : null}
      {dialog === 'customer' ? (
        <CustomerDialog
          open
          onOpenChange={(o) => setDialog(o ? 'customer' : null)}
          onPick={(id) => void mutate((c) => ({ ...c, customer_id: id }))}
          actor={staff?.id ?? null}
          canCreate={can('party.edit') && !readOnly}
        />
      ) : null}
      {dialog === 'clear' ? (
        <ConfirmDialog
          open
          onOpenChange={(o) => setDialog(o ? 'clear' : null)}
          title={t('sell.clear_title')}
          body={t('sell.clear_body', { count: cartItemCount(cart.lines) })}
          confirmLabel={t('sell.clear')}
          onConfirm={() => {
            setDialog(null);
            clearCart();
          }}
        />
      ) : null}
      {dialog === 'cancel-quote' ? (
        <ConfirmDialog
          open
          onOpenChange={(o) => setDialog(o ? 'cancel-quote' : null)}
          title={t('sell.quote_cancel_title')}
          body={t('sell.quote_cancel_body')}
          confirmLabel={t('sell.quote_cancel_confirm')}
          onConfirm={() => {
            setDialog(null);
            clearQuoteMode();
          }}
        />
      ) : null}
      {dialog === 'pay' ? (
        <PayDialog
          open
          onOpenChange={(o) => {
            setDialog(o ? 'pay' : null);
            if (!o) setTimeout(focusSearch, 0);
          }}
          cartId={active}
          cart={cart}
          totals={totals}
          money={money}
          customer={customer}
          timeZone={timeZone}
          requestOverride={(permission, onApproved) =>
            setOverride({ permission, onApproved })
          }
          onScan={(code) => {
            setDialog(null);
            setTimeout(() => {
              focusSearch();
              void onEnter(code, true);
            }, 0);
          }}
          onOpenBill={(bill) => {
            setDialog(null);
            void navigate({ to: '/sales/$id', params: { id: bill } });
          }}
        />
      ) : null}
      {override !== null ? (
        <SellOverrideDialog
          override={override}
          sellerId={cart.backdate?.staff_id ?? staff?.id ?? null}
          manualDiscountBpValue={manualDiscountBp(cart, totals)}
          body={t(`sell.override_${override.permission.replace('.', '_')}`)}
          onClose={() => {
            setOverride(null);
            // The dialog was cancelled (or approved): drop a typed-but-rejected price
            // from the line's inline field.
            setPriceReset((value) => value + 1);
          }}
        />
      ) : null}
    </div>
  );
}

function SellOverrideDialog({
  override,
  sellerId,
  manualDiscountBpValue,
  body,
  onClose,
}: {
  override: OverrideRequest;
  sellerId: string | null;
  manualDiscountBpValue: number;
  body: string;
  onClose: () => void;
}) {
  const allStaff = useLiveQuery(() => getDb().staff.toArray(), []) ?? [];
  const profiles = useMemo(
    () =>
      saleApprovers(allStaff, {
        permission: override.permission,
        roles: override.roles,
        sellerId,
        manualDiscountBp: manualDiscountBpValue,
      }).map((s) => ({
        id: s.id,
        label: String(s.name),
      })),
    [
      allStaff,
      manualDiscountBpValue,
      override.permission,
      override.roles,
      sellerId,
    ],
  );
  const verify = async (pin: string, profileId: string) => {
    const s = allStaff.find((x) => x.id === profileId);
    if (!s) return false;
    const { verifyPinWithLockout } = await import('../data/pinLock.ts');
    const result = await verifyPinWithLockout(getDb(), s.id, pin);
    const ok = result.kind === 'ok';
    if (ok) {
      const request = override;
      setTimeout(() => request.onApproved(s.id), 0);
    }
    return ok;
  };
  return (
    <OverrideDialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      body={body}
      profiles={profiles}
      verify={verify}
    />
  );
}

/**
 * A stable function identity whose body always reads the latest closure. Passing
 * these to a memoized child avoids re-rendering it for every search keystroke while
 * keeping the handler's state (cart, dialogs, permissions) fresh.
 */
function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: Args) => ref.current(...args), []);
}
