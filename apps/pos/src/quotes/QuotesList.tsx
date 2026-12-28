import { formatQtyFromMilli } from '@bikri/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  memo,
  useDeferredValue,
  useEffect,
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
import { DateRangeControls } from '../components/DateRangeControls.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { FilterIcon, QuoteIcon, SearchIcon } from '../components/icons.tsx';
import { ListPager } from '../components/ListPager.tsx';
import { ListSurface } from '../components/ListSurface.tsx';
import { Metric } from '../components/Metric.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { PageActions } from '../components/PageActions.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { PageLoading } from '../components/PageLoading.tsx';
import { SalesTabs } from '../components/SalesTabs.tsx';
import { SortDirectionButton, SortHeader } from '../components/SortHeader.tsx';
import { searchInputClass, searchWrapperClass } from '../components/search.ts';
import { useToast } from '../components/Toast.tsx';
import { addDays, isBusinessDate } from '../data/backdate.ts';
import { rowsAnyOfChunked } from '../data/bulk.ts';
import { CART_IDS, findFreeCart } from '../data/cart.ts';
import { getDb } from '../data/db.ts';
import {
  loadQuoteLineDiscounts,
  type QuoteDisplayStatus,
  quoteStatus,
  quotesCsv,
  startNewQuote,
} from '../data/quotes.ts';
import { clampReportRange } from '../data/reportRange.ts';
import { rangeFor } from '../data/salesHistory.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import {
  useShopTimeZone,
  useShopTimeZoneReady,
} from '../data/useShopTimeZone.ts';
import { formatBusinessDate } from '../lib/date.ts';
import { readDateFilter, rememberDateFilter } from '../lib/dateFilter.ts';
import { downloadText } from '../lib/download.ts';
import { interactiveTarget, plainKey, useHotkey } from '../lib/hotkeys.ts';
import { rememberListScroll } from '../lib/listScroll.ts';
import { useSearchHotkey } from '../lib/useSearchHotkey.ts';
import { useSellStore } from '../sell/sellStore.ts';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { type QuoteSort, useListFilters } from '../state/listFilters.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { quoteVisible, seesAllDates } from '../state/reportScope.ts';

const PRESETS = [
  { id: 'today', key: 'office.sales.range_today' },
  { id: 'yesterday', key: 'office.sales.range_yesterday' },
  { id: '7d', key: 'office.sales.range_7d' },
  { id: '30d', key: 'office.sales.range_30d' },
  { id: 'month', key: 'office.sales.range_month' },
  { id: 'custom', key: 'office.sales.range_custom' },
] as const;

const STATUS_FILTERS: Array<'' | QuoteDisplayStatus> = [
  '',
  'open',
  'converted',
  'expired',
  'cancelled',
];

const PRESET_IDS = PRESETS.map((option) => option.id);
const QUOTE_COLLATOR = new Intl.Collator(undefined, { numeric: true });
const PAGE = 50;

const selectClass =
  'h-11 w-full min-w-0 rounded-control border border-border-strong bg-surface px-2 text-text';

/** Same three-column phone / six-column desktop shape as the Bills list. */
const QUOTE_GRID_FULL =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-2 py-2 pe-3 lg:grid-cols-[7.5rem_minmax(0,1.2fr)_minmax(0,1.1fr)_3.5rem_6rem_7rem]';
const QUOTE_GRID_EMBEDDED =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-2 py-2 pe-3 lg:grid-cols-[7.5rem_minmax(0,1.4fr)_6rem_6.5rem]';

type QuoteRow = {
  id: string;
  quote_no: string;
  business_date: string;
  valid_until: string;
  customer_name: string;
  customer_phone: string;
  items_qty_milli: number;
  total: number;
  status: string;
  staff_id: string;
  device_id: string;
  branch_id: string;
  converted_at: number | null;
  cancelled_at: number | null;
};

function statusTone(display: QuoteDisplayStatus): string {
  if (display === 'open') return 'bg-primary-subtle text-primary-subtle-ink';
  if (display === 'converted')
    return 'bg-success-subtle text-success-subtle-ink';
  if (display === 'expired') return 'bg-warning-subtle text-warning-subtle-ink';
  return 'bg-danger-subtle text-danger-subtle-ink';
}

const QuoteListItem = memo(function QuoteListItem({
  quote,
  display,
  current,
  embedded,
  onFocus,
}: {
  quote: QuoteRow;
  display: QuoteDisplayStatus;
  current: boolean;
  embedded: boolean;
  onFocus: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <li className="relative border-b border-divider last:border-b-0">
      <Link
        to="/quotations/$id"
        params={{ id: quote.id }}
        resetScroll={false}
        data-testid="quote-row"
        aria-current={current ? 'page' : undefined}
        onClick={rememberListScroll}
        onFocus={() => onFocus(quote.id)}
        className={`${embedded ? QUOTE_GRID_EMBEDDED : QUOTE_GRID_FULL} min-h-11 transition-colors duration-150 hover:bg-surface-2 ${
          current
            ? 'border-s-2 border-s-primary bg-primary-subtle'
            : 'border-s-2 border-s-transparent'
        }`}
      >
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-sans text-small font-semibold">
              {quote.quote_no}
            </span>
            <span
              className={`shrink-0 rounded-full px-1.5 text-caption font-medium lg:hidden ${statusTone(display)} ${current ? 'ring-1 ring-inset ring-primary/50' : ''}`}
            >
              {t(`office.quotations.status_${display}`)}
            </span>
          </span>
          <span className="block truncate text-small text-text-muted lg:hidden">
            {quote.customer_name || t('sell.walk_in')}
          </span>
        </span>
        <span className="hidden min-w-0 lg:block">
          <span className="block truncate">
            {quote.customer_name || t('sell.walk_in')}
          </span>
          {quote.customer_phone ? (
            <span className="block truncate text-small text-text-muted">
              {quote.customer_phone}
            </span>
          ) : null}
        </span>
        {embedded ? null : (
          <>
            <span className="hidden whitespace-nowrap text-small text-text-muted lg:block">
              <bdi dir="ltr">
                {formatBusinessDate(quote.valid_until, i18n.language)}
              </bdi>
            </span>
            <span className="hidden text-small text-text-muted lg:block">
              {t('office.quotations.items', {
                count: Number(
                  formatQtyFromMilli(Number(quote.items_qty_milli), ''),
                ),
              })}
            </span>
          </>
        )}
        <span className="text-start font-medium">
          <MoneyText paisa={quote.total} />
        </span>
        <span
          className={`hidden whitespace-nowrap justify-self-start rounded-full px-2 text-small font-medium lg:block ${statusTone(display)} ${current ? 'ring-1 ring-inset ring-primary/50' : ''}`}
        >
          {t(`office.quotations.status_${display}`)}
        </span>
      </Link>
    </li>
  );
});

export function QuotesList(props: {
  embedded?: boolean;
  detailOpen?: boolean;
  selectedId?: string;
}) {
  const ready = useShopTimeZoneReady();
  return ready ? <QuotesListContent {...props} /> : <PageLoading compact />;
}

function QuotesListContent({
  embedded = false,
  detailOpen = false,
  selectedId: routeSelectedId,
}: {
  embedded?: boolean;
  detailOpen?: boolean;
  selectedId?: string;
}) {
  const { t } = useTranslation();
  const mdUp = useMediaQuery('(min-width: 768px)');
  const showPrimaryInline = useMediaQuery('(min-width: 380px)');
  const navigate = useNavigate();
  const toast = useToast();
  const { can, role, support, branchId } = useCurrentStaff();
  const readOnly = useReadOnly();
  const canQuote = can('sale.create');
  const setActive = useSellStore((s) => s.setActive);
  const timeZone = useShopTimeZone();
  const { today } = useBusinessDates(timeZone);
  const { query, status, sort, direction, page } = useListFilters(
    (s) => s.quotes,
  );
  const setQuotes = useListFilters((s) => s.setQuotes);
  const deferredQuery = useDeferredValue(query);
  const setQuery = (next: string) => setQuotes({ query: next });
  const searchRef = useRef<HTMLInputElement>(null);
  const setStatus = (next: '' | QuoteDisplayStatus) =>
    setQuotes({ status: next });
  const setSort = (next: QuoteSort) => setQuotes({ sort: next });
  const setDirection = (
    next: 'asc' | 'desc' | ((current: 'asc' | 'desc') => 'asc' | 'desc'),
  ) => {
    const resolved =
      typeof next === 'function'
        ? next(useListFilters.getState().quotes.direction)
        : next;
    setQuotes({ direction: resolved });
  };
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [stored] = useState(() =>
    readDateFilter('quotations', PRESET_IDS, 'today', today),
  );
  const [preset, setPreset] = useState<(typeof PRESETS)[number]['id']>(
    stored.preset,
  );
  const [custom, setCustom] = useState({
    from: stored.from,
    to: stored.to,
  });
  const [selected, setSelected] = useState<string | null>(
    routeSelectedId ?? null,
  );
  useEffect(() => {
    setSelected(routeSelectedId ?? null);
  }, [routeSelectedId]);
  const setPage = (next: number) => setQuotes({ page: next });
  // The internal selection moves with the arrow keys even while a route detail is
  // open; the route id only seeds it, so Enter opens the highlighted quote.
  const selectedId = selected ?? routeSelectedId ?? null;
  const limited = !seesAllDates(role, support, can('report.view'));
  const activeFilters =
    (status ? 1 : 0) + (sort === 'date' && direction === 'desc' ? 0 : 1);
  const rawRange = useMemo(() => {
    void today;
    return rangeFor(preset, Date.now(), timeZone, custom);
  }, [preset, custom, timeZone, today]);
  const range = clampReportRange(rawRange, null, today).range;
  const rangeError =
    preset === 'custom' &&
    (!isBusinessDate(custom.from) ||
      !isBusinessDate(custom.to) ||
      custom.from > custom.to);
  useEffect(() => {
    if (!limited)
      rememberDateFilter('quotations', preset, custom.from, custom.to);
  }, [preset, custom.from, custom.to, limited]);
  const runPreset = (next: (typeof PRESETS)[number]['id']) => {
    setPreset(next);
    if (next !== 'custom') setCustom({ from: today, to: today });
  };

  const searchActive = deferredQuery.trim() !== '';
  const data = useLiveQuery(async () => {
    const empty = {
      quotes: [] as QuoteRow[],
      search: new Map<string, string>(),
      staff: new Map<string, string>(),
      devices: new Map<string, string>(),
    };
    if (rangeError) return empty;
    const db = getDb();
    let quotes: QuoteRow[];
    if (limited) {
      // A cashier can convert an open quote from any date, and sees converted or
      // cancelled history from today only. The terminal ranges are filtered in memory
      // by `quoteVisible` because `converted_at`/`cancelled_at` are timestamps; the
      // ±2-day window covers every shop time zone around the business date.
      const todayRange = rangeFor('today', Date.now(), timeZone);
      const dayMs = 86_400_000;
      const from = Date.parse(`${todayRange.from}T00:00:00Z`) - 2 * dayMs;
      const to = Date.parse(`${todayRange.to}T00:00:00Z`) + 2 * dayMs;
      const open = (await db.quotations
        .where('[status+valid_until]')
        .between(['open', ''], ['open', '\uffff'], true, true)
        .toArray()) as unknown as QuoteRow[];
      const converted = (await db.quotations
        .where('[status+converted_at]')
        .between(['converted', from], ['converted', to], true, true)
        .toArray()) as unknown as QuoteRow[];
      const cancelled = (await db.quotations
        .where('[status+cancelled_at]')
        .between(['cancelled', from], ['cancelled', to], true, true)
        .toArray()) as unknown as QuoteRow[];
      const seen = new Set<string>();
      quotes = [];
      for (const quote of [...open, ...converted, ...cancelled]) {
        if (seen.has(quote.id)) continue;
        seen.add(quote.id);
        quotes.push(quote);
      }
    } else {
      quotes = (await db.quotations
        .where('business_date')
        .between(range.from, range.to, true, true)
        .toArray()) as unknown as QuoteRow[];
    }
    quotes = quotes.filter((quote) =>
      quoteVisible({
        role,
        support,
        canViewReports: can('report.view'),
        canQuote,
        status: String(quote.status),
        businessDate: String(quote.business_date),
        branchId,
        quoteBranchId: String(quote.branch_id ?? ''),
        today,
        timeZone,
        convertedAt: Number(quote.converted_at ?? 0) || null,
        cancelledAt: Number(quote.cancelled_at ?? 0) || null,
      }),
    );
    const search = new Map<string, string>();
    // Precompute once per data change; the filter used to build and lowercase a new
    // array for every quote and line on every keystroke (H10).
    for (const quote of quotes) {
      search.set(
        String(quote.id),
        [quote.quote_no, quote.customer_name, quote.customer_phone]
          .map((value) => String(value ?? '').toLowerCase())
          .join(' '),
      );
    }
    // Line snapshots are only a search aid; do not read them for an empty search.
    if (searchActive && quotes.length > 0) {
      // Chunked anyOf: a long quote list must not fall back to scanning every
      // quotation line in the shop (M7).
      const lines = await rowsAnyOfChunked(
        db.quotation_lines,
        'quote_id',
        quotes.map((quote) => quote.id),
      );
      for (const line of lines) {
        if (line.deleted_at !== null && line.deleted_at !== undefined) continue;
        const quoteId = String(line.quote_id);
        const current = search.get(quoteId) ?? '';
        const extra = [
          String(line.name_snapshot ?? ''),
          typeof line.bundle_name === 'string' ? line.bundle_name : '',
        ]
          .filter((value) => value !== '')
          .map((value) => value.toLowerCase())
          .join(' ');
        search.set(quoteId, extra === '' ? current : `${current} ${extra}`);
      }
    }
    return { quotes, search };
  }, [
    range.from,
    range.to,
    today,
    limited,
    role,
    support,
    branchId,
    canQuote,
    timeZone,
    rangeError,
    searchActive,
  ]);

  // Counts are independent of the quotation rows: a completed bill must not reload
  // every quote or its line snapshots.
  const billCount =
    useLiveQuery(async () => {
      if (rangeError) return 0;
      const db = getDb();
      return limited
        ? db.sales
            .where('business_date')
            .equals(today)
            .filter(
              (sale) =>
                branchId === null || String(sale.branch_id) === branchId,
            )
            .count()
        : db.sales
            .where('business_date')
            .between(range.from, range.to, true, true)
            .count();
    }, [range.from, range.to, rangeError, limited, today, branchId]) ?? 0;

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = deferredQuery.trim().toLowerCase();
    const filtered = data.quotes.filter((quote) => {
      const display = quoteStatus(quote, today);
      if (status && display !== status) return false;
      if (!needle) return true;
      return (data.search.get(String(quote.id)) ?? '').includes(needle);
    });
    return filtered.sort((a, b) => {
      const dir = direction === 'asc' ? 1 : -1;
      if (sort === 'total') return (a.total - b.total) * dir;
      if (sort === 'validity')
        return QUOTE_COLLATOR.compare(a.valid_until, b.valid_until) * dir;
      return (
        (QUOTE_COLLATOR.compare(a.business_date, b.business_date) ||
          QUOTE_COLLATOR.compare(a.quote_no, b.quote_no)) * dir
      );
    });
  }, [data, deferredQuery, status, sort, direction, today]);

  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE));
  const quotesFilterKey = JSON.stringify([
    range.from,
    range.to,
    deferredQuery,
    status,
    sort,
    direction,
  ]);
  const prevQuotesFilterKey = useRef(quotesFilterKey);
  useEffect(() => {
    if (prevQuotesFilterKey.current === quotesFilterKey) return;
    prevQuotesFilterKey.current = quotesFilterKey;
    setQuotes({ page: 0 });
  }, [quotesFilterKey, setQuotes]);
  useEffect(() => {
    if (data && page > pageCount - 1) {
      setQuotes({ page: Math.max(0, pageCount - 1) });
    }
  }, [data, page, pageCount, setQuotes]);
  const pageRows = rows.slice(page * PAGE, (page + 1) * PAGE);

  const summary = useMemo(() => {
    if (!data)
      return {
        open: 0,
        openValue: 0,
        expiring: 0,
        converted: 0,
        convertedValue: 0,
      };
    const expiringBy = addDays(today, 7);
    return data.quotes.reduce(
      (out, quote) => {
        const display = quoteStatus(quote, today);
        if (display === 'open') {
          out.open += 1;
          out.openValue += quote.total;
          if (quote.valid_until <= expiringBy) out.expiring += 1;
        }
        if (display === 'converted') {
          out.converted += 1;
          out.convertedValue += quote.total;
        }
        return out;
      },
      { open: 0, openValue: 0, expiring: 0, converted: 0, convertedValue: 0 },
    );
  }, [data, today]);

  const clearFilters = () => {
    setQuotes({
      query: '',
      status: '',
      sort: 'date',
      direction: 'desc',
      page: 0,
    });
  };

  useHotkey(
    (event) =>
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'n',
    () => void newQuote(),
    { enabled: !readOnly && canQuote },
  );
  useSearchHotkey(searchRef);
  const moveSelection = (delta: number) => {
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row.id === selectedId);
    const next = Math.max(
      0,
      Math.min(rows.length - 1, index === -1 ? 0 : index + delta),
    );
    setSelected(rows[next]?.id ?? null);
  };
  useHotkey(plainKey('arrowdown'), () => moveSelection(1));
  useHotkey(plainKey('arrowup'), () => moveSelection(-1));
  useHotkey(
    (event) =>
      event.key === 'Enter' &&
      selectedId !== null &&
      !interactiveTarget(event.target),
    () => {
      if (selectedId)
        void navigate({
          to: '/quotations/$id',
          params: { id: selectedId },
        });
    },
  );

  const exportCsv = async () => {
    if (!data) return;
    const db = getDb();
    const hasBundles = (await db.bundle_items.count()) > 0;
    const [staffRows, deviceRows, lineDiscounts] = await Promise.all([
      db.staff.toArray(),
      db.devices.toArray(),
      hasBundles
        ? loadQuoteLineDiscounts(
            db,
            rows.map((row) => String(row.id)),
          )
        : Promise.resolve(undefined),
    ]);
    const staffMap = new Map(
      staffRows.map((row) => [row.id, String(row.name)]),
    );
    const devicesMap = new Map(
      deviceRows.map((row) => [
        row.id,
        String(row.name ?? row.device_code ?? ''),
      ]),
    );
    downloadText(
      'bikri-quotations.csv',
      quotesCsv(rows, staffMap, devicesMap, today, lineDiscounts),
    );
  };

  const newQuote = async () => {
    if (readOnly) {
      toast.push(t('tenant.readOnly.blocked'), 'error');
      return;
    }
    if (!canQuote) {
      toast.push(t('office.quotations.forbidden'), 'error');
      return;
    }
    try {
      const db = getDb();
      const carts = await db.carts.bulkGet([...CART_IDS]);
      const free = findFreeCart(carts);
      if (free === null) {
        toast.push(t('office.quotations.no_free_cart'), 'error');
        return;
      }
      await startNewQuote(db, free);
      setActive(free);
      void navigate({ to: '/sell' });
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };

  if (!data) return <PageLoading compact />;

  const hasActions = (!readOnly && canQuote) || can('export.data');
  const inlineMobileActions = !mdUp && !limited;
  const quoteActions = hasActions ? (
    <PageActions
      inline={inlineMobileActions}
      primary={
        showPrimaryInline && !readOnly && canQuote ? (
          <button
            type="button"
            className={`${detailOpen ? buttonQuiet : buttonPrimary} whitespace-nowrap px-3 md:px-4`}
            data-testid="new-quote"
            onClick={() => void newQuote()}
          >
            {t('office.quotations.new')}
          </button>
        ) : undefined
      }
      secondary={
        can('export.data') ? (
          <button
            type="button"
            className={buttonQuiet}
            data-testid="export-quotes"
            disabled={rows.length === 0}
            onClick={exportCsv}
          >
            {t('office.quotations.export_csv')}
          </button>
        ) : null
      }
      more={[
        ...(!showPrimaryInline && !readOnly && canQuote
          ? [
              {
                label: t('office.quotations.new'),
                mobileOnly: true,
                testId: 'new-quote',
                onSelect: () => void newQuote(),
              },
            ]
          : []),
        ...(can('export.data')
          ? [
              {
                label: t('office.quotations.export_csv'),
                mobileOnly: true,
                disabled: rows.length === 0,
                onSelect: exportCsv,
              },
            ]
          : []),
      ]}
    />
  ) : null;

  return (
    <div
      className={
        embedded ? 'flex min-w-0 flex-col gap-3' : pageClass('standard')
      }
    >
      <PageHeader
        icon={<QuoteIcon />}
        title={t('office.quotations.title')}
        subtitle={t('office.quotations.subtitle')}
        headingLevel={detailOpen ? 'h2' : 'h1'}
        hideTitleOnPhone
        actions={
          <SalesTabs
            active="quotations"
            billCount={billCount}
            quotationCount={data.quotes.length}
          />
        }
      />

      <div
        className={
          embedded
            ? 'flex flex-col gap-3'
            : 'flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between'
        }
      >
        {quoteActions && !inlineMobileActions ? (
          <div className={`order-1 shrink-0 ${embedded ? '' : 'xl:order-2'}`}>
            {quoteActions}
          </div>
        ) : null}

        <div
          className={`order-2 flex min-w-0 flex-1 flex-col gap-2 ${embedded ? '' : 'xl:order-1'}`}
        >
          {rangeError ? (
            <p role="alert" className="text-small text-danger">
              {t('office.sales.range_invalid')}
            </p>
          ) : null}

          {limited ? (
            <p className="rounded-control bg-surface-2 px-3 py-2 text-small text-text-muted">
              {t('office.quotations.cashier_limited')}
            </p>
          ) : (
            <DateRangeControls
              compactOnPhone
              compactToggle
              summaryBelowOnPhone
              mobileRowEnd={inlineMobileActions ? quoteActions : undefined}
              summaryRange={rangeError ? null : range}
              presets={PRESETS}
              preset={preset}
              onPreset={runPreset}
              custom={custom}
              onCustom={setCustom}
              fromLabel="office.sales.from"
              toLabel="office.sales.to"
              fromMax={custom.to}
              toMin={custom.from}
              toMax={today}
            />
          )}
        </div>
      </div>

      <ListSurface
        toolbar={
          <search className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col lg:flex-[2_1_14rem]">
              <span className="mb-1 text-small">
                {t('office.quotations.search')}
              </span>
              <span className={searchWrapperClass}>
                <SearchIcon />
                <input
                  ref={searchRef}
                  type="search"
                  autoComplete="off"
                  className={searchInputClass}
                  value={query}
                  placeholder={t('office.quotations.search_placeholder')}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </span>
            </label>
            <button
              type="button"
              className={`${buttonQuiet} relative size-11 shrink-0 px-0 lg:hidden`}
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
                  ? 'grid w-full grid-cols-1 gap-2 border-t border-divider pt-3 sm:grid-cols-2 lg:contents'
                  : 'hidden lg:contents'
              }
            >
              <label className="flex min-w-0 flex-col lg:flex-[0_1_8rem]">
                <span className="mb-1 text-small">
                  {t('office.quotations.status')}
                </span>
                <select
                  className={selectClass}
                  value={status}
                  onChange={(event) =>
                    setStatus(event.target.value as '' | QuoteDisplayStatus)
                  }
                >
                  {STATUS_FILTERS.map((value) => (
                    <option key={value || 'all'} value={value}>
                      {t(
                        value
                          ? `office.quotations.status_${value}`
                          : 'office.quotations.all_statuses',
                      )}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex min-w-0 flex-col lg:flex-[0_1_10rem]">
                <span className="mb-1 text-small">
                  {t('office.sales.sort')}
                </span>
                <div className="flex gap-1">
                  <select
                    aria-label={t('office.sales.sort')}
                    className={`${selectClass} min-w-0 flex-1`}
                    value={sort}
                    onChange={(event) => {
                      const next = event.target.value as QuoteSort;
                      setSort(next);
                      setDirection(next === 'validity' ? 'asc' : 'desc');
                    }}
                  >
                    <option value="date">
                      {t('office.quotations.col_quote')}
                    </option>
                    <option value="total">
                      {t('office.quotations.col_total')}
                    </option>
                    <option value="validity">
                      {t('office.quotations.col_validity')}
                    </option>
                  </select>
                  <SortDirectionButton
                    direction={direction}
                    onToggle={() =>
                      setDirection((value) =>
                        value === 'asc' ? 'desc' : 'asc',
                      )
                    }
                    testId="quotes-sort-direction"
                  />
                </div>
              </div>
            </div>
          </search>
        }
      >
        {data.quotes.length > 0 ? (
          <div
            data-testid="quotes-summary"
            className={`grid gap-3 border-b border-divider px-3 py-3 ${
              embedded ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4'
            }`}
          >
            <Metric
              label={t('office.quotations.open_quotes')}
              value={summary.open}
            />
            <Metric
              label={t('office.quotations.open_value')}
              value={<MoneyText paisa={summary.openValue} />}
            />
            <Metric
              label={t('office.quotations.converted')}
              value={summary.converted}
              hint={
                <p className="text-small text-text-muted">
                  <MoneyText paisa={summary.convertedValue} />
                </p>
              }
            />
            <Metric
              label={t('office.quotations.expiring_soon')}
              value={summary.expiring}
              valueClassName={summary.expiring > 0 ? 'text-warning' : ''}
            />
          </div>
        ) : null}

        {rows.length === 0 ? (
          <EmptyState
            icon={<QuoteIcon />}
            message={
              data.quotes.length === 0
                ? t('office.quotations.empty')
                : t('office.quotations.no_match')
            }
            variant="plain"
            actions={
              data.quotes.length === 0 && canQuote && !readOnly ? (
                <p className="text-small text-text-muted">
                  {t('office.quotations.empty_hint')}
                </p>
              ) : undefined
            }
            actionLabel={
              data.quotes.length > 0 ? t('common.clear_filters') : undefined
            }
            onAction={data.quotes.length > 0 ? clearFilters : undefined}
          />
        ) : (
          <ul aria-label={t('office.quotations.list_label')}>
            <li
              data-testid="quotes-list-header"
              data-list-sticky=""
              className={`${embedded ? QUOTE_GRID_EMBEDDED : QUOTE_GRID_FULL} ${tableHeadClass} sticky top-0 z-10 hidden border-b border-divider py-2 lg:grid`}
            >
              <SortHeader
                label={t('office.quotations.col_quote')}
                active={sort === 'date'}
                direction={direction}
                onClick={() => {
                  if (sort === 'date')
                    setDirection((value) => (value === 'asc' ? 'desc' : 'asc'));
                  else {
                    setSort('date');
                    setDirection('desc');
                  }
                }}
              />
              <span>{t('office.sales.col_customer')}</span>
              {embedded ? null : (
                <>
                  <SortHeader
                    label={t('office.quotations.col_validity')}
                    active={sort === 'validity'}
                    direction={direction}
                    onClick={() => {
                      if (sort === 'validity')
                        setDirection((value) =>
                          value === 'asc' ? 'desc' : 'asc',
                        );
                      else {
                        setSort('validity');
                        setDirection('asc');
                      }
                    }}
                  />
                  <span>{t('office.sales.col_items')}</span>
                </>
              )}
              <SortHeader
                label={t('office.quotations.col_total')}
                active={sort === 'total'}
                direction={direction}
                onClick={() => {
                  if (sort === 'total')
                    setDirection((value) => (value === 'asc' ? 'desc' : 'asc'));
                  else {
                    setSort('total');
                    setDirection('desc');
                  }
                }}
              />
              <span>{t('office.quotations.status')}</span>
            </li>
            {pageRows.map((quote) => (
              <QuoteListItem
                key={quote.id}
                quote={quote}
                display={quoteStatus(quote, today)}
                current={selectedId === quote.id}
                embedded={embedded}
                onFocus={setSelected}
              />
            ))}
          </ul>
        )}
        {rows.length > PAGE ? (
          <ListPager page={page} pageCount={pageCount} onPage={setPage} />
        ) : null}
      </ListSurface>
    </div>
  );
}
