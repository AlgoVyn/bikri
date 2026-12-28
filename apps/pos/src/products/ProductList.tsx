import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import type { TFunction } from 'i18next';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
  tableHeadClass,
} from '../components/classes.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { FilterIcon, ProductsIcon, SearchIcon } from '../components/icons.tsx';
import { ListSurface } from '../components/ListSurface.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import {
  type PageActionItem,
  PageActions,
} from '../components/PageActions.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { ProductThumb } from '../components/ProductThumb.tsx';
import { usePrivacyActive } from '../components/privacy.tsx';
import { SortDirectionButton, SortHeader } from '../components/SortHeader.tsx';
import { searchInputClass, searchWrapperClass } from '../components/search.ts';
import { useToast } from '../components/Toast.tsx';
import {
  defaultProductSortDirection,
  filterAndSortProducts,
  listCategoryOptions,
  type ProductListRow,
  type ProductSort,
  productsCsv,
  type StockFilter,
} from '../data/catalog.ts';
import { getDb } from '../data/db.ts';
import { useShopRow } from '../data/shop.tsx';
import { categoryName } from '../lib/category.ts';
import { downloadText } from '../lib/download.ts';
import { plainKey, useHotkey } from '../lib/hotkeys.ts';
import { rememberListScroll } from '../lib/listScroll.ts';
import { isLatinName, marginText, qtyWithUnit } from '../lib/productFormat.ts';
import type { SortDirection } from '../lib/sort.ts';
import { useSearchHotkey } from '../lib/useSearchHotkey.ts';
import {
  getCachedCostMethod,
  getWarmCatalogue,
  setCachedCostMethod,
  useCatalogueRows,
  useSold30,
} from '../state/catalogue.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import {
  defaultProductsFilters,
  useListFilters,
} from '../state/listFilters.ts';
import { useReadOnly } from '../state/readOnly.ts';

const LabelsDialog = lazy(() =>
  import('../labels/LabelsDialog.tsx').then((module) => ({
    default: module.LabelsDialog,
  })),
);

const ROW_PX = 56;
const OVERSCAN = 8;
const EMPTY_SOLD = new Map<string, number>();

const selectClass =
  'h-11 rounded-control border border-border-strong bg-surface px-2 text-text';

/** Products list (screens/08): search, filters, sort, CSV, virtualised rows. */
export function ProductList({
  embedded = false,
  detailOpen = false,
  selectedId,
  initialStock,
}: {
  embedded?: boolean;
  detailOpen?: boolean;
  selectedId?: string;
  initialStock?: StockFilter;
} = {}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { can, staff } = useCurrentStaff();
  const toast = useToast();
  const readOnly = useReadOnly();
  const searchRef = useRef<HTMLInputElement>(null);
  const { query, categoryId, stock, sort, direction } = useListFilters(
    (s) => s.products,
  );
  const setProducts = useListFilters((s) => s.setProducts);
  const setQuery = (next: string) => setProducts({ query: next });
  const setCategoryId = (next: string) => setProducts({ categoryId: next });
  const setStock = (next: StockFilter) => setProducts({ stock: next });
  useEffect(() => {
    if (!initialStock) return;
    setProducts({ query: '', categoryId: '', stock: initialStock });
    void navigate({ to: '/products', search: {}, replace: true });
  }, [initialStock, setProducts, navigate]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [samplePending, setSamplePending] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [labelsOpen, setLabelsOpen] = useState(false);
  const loadSamples = async () => {
    if (!staff || readOnly || samplePending) return;
    setSamplePending(true);
    try {
      const { addSampleProducts } = await import('../data/home.ts');
      const count = await addSampleProducts(getDb(), staff.id);
      toast.push(t('home.samples_loaded', { count }));
    } catch {
      toast.push(t('errors.generic'), 'error');
    } finally {
      setSamplePending(false);
    }
  };
  const privacy = usePrivacyActive();
  // Cost is masked by MoneyText, but a margin % and the sold-value columns would
  // still reveal it; privacy mode drops the cost/margin columns entirely.
  const showCost = can('cost.view') && !privacy;
  const effectiveSort: ProductSort =
    !showCost && (sort === 'cost' || sort === 'margin') ? 'name' : sort;
  const effectiveDirection: SortDirection =
    effectiveSort === sort ? direction : defaultProductSortDirection('name');
  const activeFilters =
    (categoryId ? 1 : 0) +
    (stock !== 'all' ? 1 : 0) +
    (effectiveSort !== 'name' || effectiveDirection !== 'asc' ? 1 : 0);
  const deferredQuery = useDeferredValue(query);
  const sold = useSold30();
  const { shop } = useShopRow();
  const tenantId = getDb().tenantId;
  const resolvedCostMethod =
    shop?.cost_method === 'last'
      ? 'last'
      : shop?.cost_method === 'avg'
        ? 'avg'
        : undefined;
  useEffect(() => {
    if (resolvedCostMethod !== undefined)
      setCachedCostMethod(tenantId, resolvedCostMethod);
  }, [tenantId, resolvedCostMethod]);
  const costMethod =
    resolvedCostMethod ??
    getCachedCostMethod(tenantId) ??
    getWarmCatalogue(tenantId)?.costMethod ??
    'avg';
  // The hook patches only the rows whose stock changed after a sale; a keystroke
  // then just filters and sorts (D-231).
  const baseRows = useCatalogueRows(sold ?? EMPTY_SOLD, costMethod);
  const sortCache = useRef<{
    input: readonly ProductListRow[];
    output: ProductListRow[];
    query: string;
    categoryId: string;
    stock: StockFilter;
    sort: ProductSort;
    direction: SortDirection;
    language: string;
    costMethod: 'avg' | 'last';
  } | null>(null);
  const rows = useMemo(() => {
    if (baseRows === undefined) return undefined;
    const prev = sortCache.current;
    const filterOpts = {
      query: deferredQuery,
      categoryId: categoryId && categoryId !== '__bundles' ? categoryId : null,
      kind: categoryId === '__bundles' ? ('bundle' as const) : undefined,
      stock,
      sort: effectiveSort,
      direction: effectiveDirection,
      language: i18n.language,
    };
    // Stock-only patches keep product/category references stable; for sort orders
    // that do not read stock, reuse the previous filtered order instead of running
    // Intl.Collator over 1k–5k rows again.
    if (
      prev !== null &&
      prev.input !== baseRows &&
      prev.input.length === baseRows.length &&
      prev.query === deferredQuery &&
      prev.categoryId === categoryId &&
      prev.stock === stock &&
      prev.sort === effectiveSort &&
      prev.direction === effectiveDirection &&
      prev.language === i18n.language &&
      prev.costMethod === costMethod &&
      stock === 'all' &&
      effectiveSort !== 'stock' &&
      effectiveSort !== 'best'
    ) {
      const previousById = new Map(
        prev.input.map((row) => [row.product.id, row]),
      );
      let sameMaster = true;
      for (const row of baseRows) {
        const old = previousById.get(row.product.id);
        if (
          old === undefined ||
          old.product !== row.product ||
          old.category !== row.category ||
          old.barcodes !== row.barcodes
        ) {
          sameMaster = false;
          break;
        }
      }
      if (sameMaster) {
        const byId = new Map(baseRows.map((row) => [row.product.id, row]));
        let missing = false;
        const patched = prev.output.map((row) => {
          const next = byId.get(row.product.id);
          if (next === undefined) {
            missing = true;
            return row;
          }
          return next;
        });
        if (!missing) {
          sortCache.current = {
            ...prev,
            input: baseRows,
            output: patched,
          };
          return patched;
        }
      }
    }
    const next = filterAndSortProducts(baseRows, filterOpts);
    sortCache.current = {
      input: baseRows,
      output: next,
      query: deferredQuery,
      categoryId,
      stock,
      sort: effectiveSort,
      direction: effectiveDirection,
      language: i18n.language,
      costMethod,
    };
    return next;
  }, [
    baseRows,
    deferredQuery,
    categoryId,
    stock,
    effectiveSort,
    effectiveDirection,
    i18n.language,
    costMethod,
  ]);
  const total = baseRows?.length;
  const loadedCategories = useLiveQuery(() => listCategoryOptions(getDb()), []);
  const categories = loadedCategories ?? [];
  useEffect(() => {
    if (
      loadedCategories !== undefined &&
      categoryId !== '' &&
      categoryId !== '__bundles' &&
      !loadedCategories.some((c) => c.id === categoryId)
    ) {
      setProducts({ categoryId: '' });
    }
  }, [loadedCategories, categoryId, setProducts]);
  const canEdit = can('catalog.edit') && !readOnly;
  // Printing labels does not write business data; keep it available in a read-only shop.
  const canLabel = can('catalog.edit') || can('purchase.create');
  const toggle = useCallback((id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const applySort = (next: ProductSort) => {
    if (next === effectiveSort) {
      setProducts({
        sort: effectiveSort,
        direction: effectiveDirection === 'asc' ? 'desc' : 'asc',
      });
      return;
    }
    setProducts({
      sort: next,
      direction: defaultProductSortDirection(next),
    });
  };
  const changeSort = (next: ProductSort) => {
    setProducts({
      sort: next,
      direction: defaultProductSortDirection(next),
    });
  };
  const toggleDirection = () =>
    setProducts({
      sort: effectiveSort,
      direction: effectiveDirection === 'asc' ? 'desc' : 'asc',
    });

  useHotkey(plainKey('n'), () => void navigate({ to: '/products/new' }), {
    enabled: canEdit,
  });
  useSearchHotkey(searchRef);

  const more: PageActionItem[] = [];
  if (canLabel) {
    more.push({
      label: selecting ? t('common.cancel') : t('products.select'),
      onSelect: () => {
        setSelecting((value) => !value);
        setSelected(new Set());
      },
    });
  }
  if (can('export.data')) {
    more.push({
      label: t('products.export_csv'),
      disabled: !rows || rows.length === 0,
      onSelect: () => {
        if (rows)
          downloadText(
            'bikri-products.csv',
            // Export is never masked by Privacy Mode (screens/04), but `cost.view` still gates it.
            productsCsv(rows, can('cost.view')),
          );
      },
    });
  }
  if (canEdit) {
    more.push(
      { label: t('import.button'), to: '/products/import' },
      { label: t('prices.button'), to: '/products/prices' },
      {
        label: t('products.manage_categories'),
        to: '/products/categories',
      },
      { label: t('home.suggested'), to: '/products/suggested' },
    );
  }
  if (can('stock.adjust') && !readOnly) {
    more.push({ label: t('count.title'), to: '/stock/count' });
  }

  const primary =
    canEdit && !selecting && !detailOpen && total !== 0 ? (
      <Link
        to="/products/new"
        className={`${buttonPrimary} gap-2 max-sm:order-first`}
      >
        {t('products.add')}
      </Link>
    ) : undefined;

  return (
    <div
      className={
        embedded ? 'flex min-w-0 flex-col gap-3' : pageClass('standard')
      }
    >
      <PageHeader
        icon={<ProductsIcon />}
        title={t('products.title')}
        subtitle={t('products.subtitle')}
        headingLevel={detailOpen ? 'h2' : 'h1'}
        hideTitleOnPhone
        actions={
          <PageActions
            primary={primary}
            more={more}
            moreLabel={t('products.more_actions')}
          />
        }
      />

      {selecting ? (
        <div className="flex flex-wrap items-center gap-2 rounded-card border border-primary/30 bg-primary-subtle px-3 py-2">
          <span className="me-auto text-small font-medium text-primary-subtle-ink">
            {t('products.selected', { count: selected.size })}
          </span>
          <button
            type="button"
            className={buttonPrimary}
            disabled={selected.size === 0}
            onClick={() => setLabelsOpen(true)}
          >
            {t('products.print_labels', { count: selected.size })}
          </button>
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => {
              setSelecting(false);
              setSelected(new Set());
            }}
          >
            {t('common.cancel')}
          </button>
        </div>
      ) : null}

      {total === 0 ? (
        <EmptyState
          icon={<ProductsIcon />}
          message={t('products.empty')}
          actionLabel={canEdit ? t('products.add') : undefined}
          onAction={
            canEdit ? () => void navigate({ to: '/products/new' }) : undefined
          }
          actions={
            canEdit && !readOnly ? (
              <>
                <Link to="/products/import" className={buttonQuiet}>
                  {t('home.import')}
                </Link>
                <Link to="/products/suggested" className={buttonQuiet}>
                  {t('home.suggested')}
                </Link>
                <button
                  type="button"
                  className="min-h-11 self-center text-small font-medium text-primary underline"
                  disabled={samplePending}
                  onClick={() => void loadSamples()}
                >
                  {t('home.load_samples')}
                </button>
              </>
            ) : undefined
          }
        />
      ) : (
        <ListSurface
          stickyHeader={
            embedded && rows && rows.length > 0 ? (
              <ListHeader
                showCost={showCost}
                embedded={embedded}
                sort={effectiveSort}
                direction={effectiveDirection}
                onSort={applySort}
              />
            ) : undefined
          }
          toolbar={
            <search className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-0 flex-[2_1_14rem] flex-col">
                <span className="mb-1 text-small">{t('products.search')}</span>
                <span className={searchWrapperClass}>
                  <SearchIcon />
                  <input
                    ref={searchRef}
                    type="search"
                    autoComplete="off"
                    className={searchInputClass}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </span>
              </label>
              <button
                type="button"
                className={`${buttonQuiet} relative size-11 gap-2 px-0 ${embedded ? '' : 'lg:hidden'}`}
                aria-label={
                  activeFilters > 0
                    ? `${t('common.filters')} (${activeFilters})`
                    : t('common.filters')
                }
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((open) => !open)}
              >
                <FilterIcon className="size-5" />
                <span className="sr-only">{t('common.filters')}</span>
                {activeFilters > 0 ? (
                  <span className="absolute -end-1 -top-1 flex size-5 items-center justify-center rounded-full bg-primary text-caption text-primary-ink">
                    {activeFilters}
                  </span>
                ) : null}
              </button>
              <div
                className={
                  filtersOpen
                    ? 'contents'
                    : embedded
                      ? 'hidden'
                      : 'hidden lg:contents'
                }
              >
                <label className="flex min-w-0 flex-[1_1_9rem] flex-col">
                  <span className="mb-1 text-small">
                    {t('products.category_filter')}
                  </span>
                  <select
                    className={selectClass}
                    value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                  >
                    <option value="">{t('products.all_categories')}</option>
                    <option value="__bundles">{t('products.bundles')}</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {categoryName(c, i18n.language)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 flex-[1_1_7rem] flex-col">
                  <span className="mb-1 text-small">
                    {t('products.stock_filter')}
                  </span>
                  <select
                    className={selectClass}
                    value={stock}
                    onChange={(e) => setStock(e.target.value as StockFilter)}
                  >
                    <option value="all">{t('products.stock_all')}</option>
                    <option value="low">{t('products.stock_low')}</option>
                    <option value="out">{t('products.stock_out')}</option>
                    <option value="untracked">
                      {t('products.stock_untracked')}
                    </option>
                  </select>
                </label>
                <div className="flex min-w-0 flex-[1_1_11rem] flex-col">
                  <span className="mb-1 text-small">{t('products.sort')}</span>
                  <div className="flex gap-1">
                    <select
                      aria-label={t('products.sort')}
                      className={`${selectClass} min-w-0 flex-1`}
                      value={effectiveSort}
                      onChange={(e) =>
                        changeSort(e.target.value as ProductSort)
                      }
                    >
                      <option value="name">{t('products.sort_name')}</option>
                      <option value="category">
                        {t('products.sort_category')}
                      </option>
                      <option value="price">{t('products.sort_price')}</option>
                      <option value="stock">{t('products.sort_stock')}</option>
                      {showCost ? (
                        <option value="cost">{t('products.sort_cost')}</option>
                      ) : null}
                      {showCost ? (
                        <option value="margin">
                          {t('products.sort_margin')}
                        </option>
                      ) : null}
                      <option value="best">{t('products.sort_best')}</option>
                    </select>
                    <SortDirectionButton
                      direction={effectiveDirection}
                      onToggle={toggleDirection}
                      testId="products-sort-direction"
                    />
                  </div>
                </div>
              </div>
            </search>
          }
          summary={
            rows ? (
              <p className="text-small text-text-muted" aria-live="polite">
                {t('products.count', { count: rows.length })}
              </p>
            ) : undefined
          }
        >
          {rows && rows.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-8">
              <p className="text-text-muted">{t('products.no_match')}</p>
              <button
                type="button"
                className={buttonQuiet}
                onClick={() => {
                  setProducts(defaultProductsFilters());
                }}
              >
                {t('common.clear_filters')}
              </button>
            </div>
          ) : rows ? (
            <>
              {!embedded ? (
                <ListHeader
                  showCost={showCost}
                  embedded={embedded}
                  sort={effectiveSort}
                  direction={effectiveDirection}
                  onSort={applySort}
                />
              ) : null}
              <VirtualRows
                selectedId={selectedId}
                rows={rows}
                showCost={showCost}
                selecting={selecting}
                selected={selected}
                embedded={embedded}
                hasCategories={categories.length > 0}
                onToggle={toggle}
              />
            </>
          ) : null}
        </ListSurface>
      )}

      {labelsOpen ? (
        <Suspense fallback={null}>
          <LabelsDialog
            open={labelsOpen}
            onOpenChange={setLabelsOpen}
            initial={[...selected].map((productId) => ({
              productId,
              copies: 1,
            }))}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

const gridCols = (showCost: boolean, embedded: boolean) => {
  if (embedded) return 'grid-cols-[2.5rem_minmax(0,1fr)_8rem_6rem]';
  return showCost
    ? 'grid-cols-[2.5rem_minmax(0,1fr)_auto] lg:grid-cols-[2.5rem_minmax(0,2.2fr)_minmax(0,1fr)_minmax(118px,1.15fr)_minmax(0,0.8fr)_minmax(118px,1.15fr)_minmax(0,0.75fr)_minmax(0,0.85fr)]'
    : 'grid-cols-[2.5rem_minmax(0,1fr)_auto] lg:grid-cols-[2.5rem_minmax(0,3fr)_minmax(0,1.3fr)_minmax(118px,1fr)_minmax(0,1fr)_minmax(0,0.8fr)]';
};

function ListHeader({
  showCost,
  embedded,
  sort,
  direction,
  onSort,
}: {
  showCost: boolean;
  embedded: boolean;
  sort: ProductSort;
  direction: SortDirection;
  onSort: (sort: ProductSort) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="products-list-header"
      className={`${tableHeadClass} sticky top-0 z-10 hidden gap-3 border-s-2 border-b border-s-transparent border-divider px-3 py-2 lg:grid ${gridCols(showCost, embedded)}`}
    >
      <span />
      <SortHeader
        label={t('products.col_name')}
        active={sort === 'name'}
        direction={direction}
        onClick={() => onSort('name')}
      />
      {embedded ? (
        <>
          <SortHeader
            label={t('products.col_price')}
            active={sort === 'price'}
            direction={direction}
            onClick={() => onSort('price')}
          />
          <SortHeader
            label={t('products.col_stock')}
            active={sort === 'stock'}
            direction={direction}
            onClick={() => onSort('stock')}
          />
        </>
      ) : (
        <>
          <SortHeader
            label={t('products.col_category')}
            active={sort === 'category'}
            direction={direction}
            onClick={() => onSort('category')}
          />
          <SortHeader
            label={t('products.col_price')}
            active={sort === 'price'}
            direction={direction}
            onClick={() => onSort('price')}
          />
          <SortHeader
            label={t('products.col_stock')}
            active={sort === 'stock'}
            direction={direction}
            onClick={() => onSort('stock')}
          />
          {showCost ? (
            <SortHeader
              label={t('products.col_avg_cost')}
              active={sort === 'cost'}
              direction={direction}
              onClick={() => onSort('cost')}
            />
          ) : null}
          {showCost ? (
            <SortHeader
              label={t('products.col_margin')}
              active={sort === 'margin'}
              direction={direction}
              onClick={() => onSort('margin')}
            />
          ) : null}
          <SortHeader
            label={t('products.col_sold')}
            active={sort === 'best'}
            direction={direction}
            onClick={() => onSort('best')}
            secondLine={t('products.col_sold_days')}
          />
        </>
      )}
    </div>
  );
}

/** Virtual list: only rows near the active scroll area are in the DOM (5,000 products). */
function VirtualRows({
  rows,
  showCost,
  selecting,
  selected,
  embedded,
  selectedId,
  hasCategories,
  onToggle,
}: {
  rows: ProductListRow[];
  showCost: boolean;
  selecting: boolean;
  selected: ReadonlySet<string>;
  embedded: boolean;
  selectedId?: string;
  hasCategories: boolean;
  onToggle: (id: string) => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLUListElement>(null);
  const [range, setRange] = useState({ start: 0, end: 40 });
  const rowsLenRef = useRef(rows.length);
  rowsLenRef.current = rows.length;
  const measureRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    void embedded;
    const el = ref.current;
    if (!el) return undefined;
    // The list uses the window in the page-scrolled layout and the master pane in the
    // fixed two-column layout. Re-evaluate on every update so opening a detail does not
    // leave the virtual window listening to the wrong scroll container.
    const pane = el.closest<HTMLElement>('[data-list-scroll]');
    let rafId: number | null = null;
    const measure = () => {
      rafId = null;
      const top = el.getBoundingClientRect().top;
      const active =
        pane && pane.scrollHeight > pane.clientHeight + 1 ? pane : null;
      const paneRect = active?.getBoundingClientRect();
      const viewTop = paneRect ? Math.max(0, paneRect.top) : 0;
      const viewBottom = paneRect
        ? Math.min(window.innerHeight, paneRect.bottom)
        : window.innerHeight;
      const start = Math.max(
        0,
        Math.floor((viewTop - top) / ROW_PX) - OVERSCAN,
      );
      const end = Math.min(
        rowsLenRef.current,
        Math.ceil((viewBottom - top) / ROW_PX) + OVERSCAN,
      );
      setRange((r) =>
        r.start === start && r.end === end
          ? r
          : { start, end: Math.max(end, start) },
      );
    };
    measureRef.current = measure;
    const schedule = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    pane?.addEventListener('scroll', schedule, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(schedule);
    observer?.observe(el);
    if (pane) observer?.observe(pane);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      measureRef.current = null;
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      pane?.removeEventListener('scroll', schedule);
      observer?.disconnect();
    };
  }, [embedded]);
  // Re-measure when the row count changes; `rowsLenRef` was updated in render.
  useEffect(() => {
    void rows.length;
    measureRef.current?.();
  }, [rows.length]);

  const lastSelected = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !selectedId) {
      lastSelected.current = null;
      return;
    }
    if (lastSelected.current === selectedId) return;
    const index = rows.findIndex((row) => row.product.id === selectedId);
    if (index < 0) return;
    lastSelected.current = selectedId;

    const pane = el.closest<HTMLElement>('[data-list-scroll]');
    const active =
      pane && pane.scrollHeight > pane.clientHeight + 1 ? pane : null;
    const paneRect = active?.getBoundingClientRect();
    const stickyHeight =
      active?.querySelector('[data-list-sticky]')?.getBoundingClientRect()
        .height ?? 0;
    const viewTop = paneRect
      ? Math.max(0, Math.min(window.innerHeight, paneRect.top + stickyHeight))
      : 0;
    const viewBottom = paneRect
      ? Math.min(window.innerHeight, paneRect.bottom)
      : window.innerHeight;
    const rowTop = el.getBoundingClientRect().top + index * ROW_PX;
    if (rowTop >= viewTop && rowTop + ROW_PX <= viewBottom) return;

    if (active) {
      active.scrollTop = Math.max(0, active.scrollTop + rowTop - viewTop - 8);
    } else {
      window.scrollTo(0, Math.max(0, window.scrollY + rowTop - 8));
    }
  }, [rows, selectedId]);

  const visible = rows.slice(range.start, range.end);
  return (
    <ul
      className="relative"
      style={{ height: rows.length * ROW_PX }}
      ref={ref}
      aria-label={t('products.title')}
    >
      {visible.map((row, i) => (
        <ProductRow
          key={row.product.id}
          row={row}
          id={row.product.id}
          showCost={showCost}
          index={range.start + i}
          setSize={rows.length}
          selecting={selecting}
          selected={selected.has(row.product.id)}
          current={row.product.id === selectedId}
          embedded={embedded}
          hasCategories={hasCategories}
          onToggle={onToggle}
        />
      ))}
    </ul>
  );
}

function ProductRowDetails({
  p,
  row,
  showCost,
  embedded,
  categoryText,
  stockText,
  stockTone,
  cost,
  untracked,
  margin,
  unit,
  t,
}: {
  p: ProductListRow['product'];
  row: ProductListRow;
  showCost: boolean;
  embedded: boolean;
  categoryText: string;
  stockText: string;
  stockTone: string;
  cost: number;
  untracked: boolean;
  margin: string | null;
  unit: string;
  t: TFunction;
}) {
  return (
    <>
      <span className="min-w-0">
        <span
          className={`data-name ${isLatinName(String(p.name_en)) ? 'ltr-name' : ''} line-clamp-2 font-medium leading-tight! max-lg:text-small`}
          title={String(p.name_en)}
        >
          {String(p.name_en)}
          {p.kind === 'bundle' ? (
            <span className="ms-1.5 inline-block rounded-full bg-surface-2 px-1.5 text-caption font-medium align-middle text-text-muted">
              {t('products.bundle_pill')}
            </span>
          ) : null}
        </span>
        <span className="block truncate text-small leading-tight! text-text-muted max-lg:text-caption">
          {[p.brand, p.sku].filter(Boolean).map(String).join(' · ')}
        </span>
      </span>
      {embedded ? null : (
        <span className="hidden truncate text-text-muted lg:block">
          {categoryText}
        </span>
      )}
      <span className="text-start max-lg:row-start-1 max-lg:col-start-3 lg:@container">
        <MoneyText fit paisa={Number(p.price)} />
        <span
          className={`block whitespace-nowrap text-small ${embedded ? 'hidden' : 'lg:hidden'} ${stockTone}`}
        >
          {stockText}
        </span>
      </span>
      {embedded ? (
        <span className={`whitespace-nowrap text-start ${stockTone}`}>
          {stockText}
        </span>
      ) : (
        <>
          <span
            className={`hidden whitespace-nowrap text-start lg:block ${stockTone}`}
          >
            {stockText}
          </span>
          {showCost ? (
            <span className="@container hidden text-start lg:block">
              {untracked ? '—' : <MoneyText fit paisa={cost} />}
            </span>
          ) : null}
          {showCost ? (
            <span className="hidden text-start lg:block">
              <bdi dir="ltr">{margin ?? '—'}</bdi>
            </span>
          ) : null}
          <span className="hidden text-start lg:block">
            {row.bundle
              ? t('products.bundle_count', {
                  count: Math.round(row.sold30 / 1000),
                })
              : qtyWithUnit(t, row.sold30, unit)}
          </span>
        </>
      )}
    </>
  );
}

const ProductRow = memo(function ProductRow({
  row,
  id,
  showCost,
  index,
  setSize,
  selecting,
  selected,
  current,
  embedded,
  hasCategories,
  onToggle,
}: {
  row: ProductListRow;
  id: string;
  showCost: boolean;
  index: number;
  setSize: number;
  selecting: boolean;
  selected: boolean;
  current: boolean;
  embedded: boolean;
  hasCategories: boolean;
  onToggle: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const p = row.product;
  const category = categoryName(row.category, i18n.language);
  const categoryText =
    category || (hasCategories ? t('form.no_category') : '—');
  const unit = String(p.unit ?? 'pc');
  const stockTone =
    row.stockState === 'out'
      ? 'text-danger'
      : row.stockState === 'low'
        ? 'text-warning'
        : 'text-text';
  const stockText = row.bundle
    ? row.bundle.availability === null
      ? t('products.made_to_order')
      : t('products.bundle_count', { count: row.bundle.availability })
    : row.stockState === 'untracked'
      ? t('products.not_tracked')
      : qtyWithUnit(t, row.onHand, unit);
  const cost = row.bundle ? row.bundle.cost : Number(p.avg_cost ?? 0);
  const untracked = row.stockState === 'untracked' && !row.bundle;
  const margin = marginText(Number(p.price), cost);
  return (
    <li
      className="absolute inset-x-0"
      style={{ top: index * ROW_PX, height: ROW_PX }}
      aria-setsize={setSize}
      aria-posinset={index + 1}
    >
      {selecting ? (
        <button
          type="button"
          aria-pressed={selected}
          onClick={() => onToggle(id)}
          className={`grid h-full w-full items-center gap-x-3 border-s-2 border-b border-s-transparent border-divider px-3 text-start transition-colors duration-150 hover:bg-surface-2 focus-visible:outline-offset-[-2px] ${gridCols(showCost, embedded)}`}
        >
          <span
            aria-hidden="true"
            className={`flex size-5 items-center justify-center rounded border ${selected ? 'border-primary bg-primary text-primary-ink' : 'border-border-strong'}`}
          >
            {selected ? '✓' : ''}
          </span>
          <ProductRowDetails
            p={p}
            row={row}
            showCost={showCost}
            embedded={embedded}
            categoryText={categoryText}
            stockText={stockText}
            stockTone={stockTone}
            cost={cost}
            untracked={untracked}
            margin={margin}
            unit={unit}
            t={t}
          />
        </button>
      ) : (
        <Link
          to="/products/$id"
          params={{ id: p.id }}
          resetScroll={false}
          onClick={rememberListScroll}
          aria-current={current ? 'page' : undefined}
          className={`grid h-full focus-visible:outline-offset-[-2px] items-center gap-x-3 border-s-2 border-b border-divider px-3 transition-colors duration-150 hover:bg-surface-2 ${current ? 'border-s-primary bg-primary-subtle' : 'border-s-transparent'} ${gridCols(showCost, embedded)}`}
        >
          <ProductThumb
            name={String(p.name_en)}
            imageKey={p.image_key}
            color={row.category?.color}
            size="row"
          />
          <ProductRowDetails
            p={p}
            row={row}
            showCost={showCost}
            embedded={embedded}
            categoryText={categoryText}
            stockText={stockText}
            stockTone={stockTone}
            cost={cost}
            untracked={untracked}
            margin={margin}
            unit={unit}
            t={t}
          />
        </Link>
      )}
    </li>
  );
});
