import { businessDate } from '@bikri/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  memo,
  useCallback,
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
import {
  FilterIcon,
  PrinterIcon,
  SalesIcon,
  SearchIcon,
} from '../components/icons.tsx';
import { ListPager } from '../components/ListPager.tsx';
import { ListSurface } from '../components/ListSurface.tsx';
import { Metric } from '../components/Metric.tsx';
import { MoneyText, useDisplayMoney } from '../components/MoneyText.tsx';
import { PageActions } from '../components/PageActions.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { PageLoading } from '../components/PageLoading.tsx';
import { SalesTabs } from '../components/SalesTabs.tsx';
import { SortDirectionButton, SortHeader } from '../components/SortHeader.tsx';
import { searchInputClass, searchWrapperClass } from '../components/search.ts';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { type PrinterKv, printerKind } from '../data/printerConfig.ts';
import { queueSalePrint } from '../data/printJobs.ts';
import {
  clampReportRange,
  firstBusinessDay,
  LONG_RANGE_DAYS,
  spanDays,
} from '../data/reportRange.ts';
import {
  defaultSaleSortDirection,
  filterSalesHistory,
  loadSalesHistory,
  loadSalesLineText,
  type MethodFilter,
  pageOf,
  rangeFor,
  type SaleListRow,
  type SaleSort,
  type SaleStatus,
  type SalesDay,
  type SalesFilter,
  type SalesPreset,
  type SalesSummary,
  salesFilterOptions,
} from '../data/salesHistory.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import {
  useShopTimeZone,
  useShopTimeZoneReady,
} from '../data/useShopTimeZone.ts';
import { readDateFilter, rememberDateFilter } from '../lib/dateFilter.ts';
import { downloadText } from '../lib/download.ts';
import { rememberListScroll } from '../lib/listScroll.ts';
import {
  dayHeading,
  methodLabel,
  qtyText,
  statusLabel,
  statusTone,
  timeText,
} from '../lib/salesFormat.ts';
import { toggleSortDirection } from '../lib/sort.ts';
import { useSearchHotkey } from '../lib/useSearchHotkey.ts';
import { useSellStore } from '../sell/sellStore.ts';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useListFilters } from '../state/listFilters.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { cashierTodayOnly, quoteVisible } from '../state/reportScope.ts';
import { BackdateDialog } from './BackdateDialog.tsx';
import {
  exportSalesCsv,
  type SalesCsvExportHandle,
  SalesExportTimeoutError,
} from './salesCsvExport.ts';
import type {
  SalesExportProgress,
  SalesWorkerResponse,
} from './salesWorker.ts';

const PAGE = 50;

const SALES_PRESETS: SalesPreset[] = [
  'today',
  'yesterday',
  '7d',
  '30d',
  'month',
  'custom',
];
const SALE_GRID_FULL =
  'grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[4rem_minmax(0,1.2fr)_minmax(0,1.4fr)_3.5rem_6rem_minmax(0,1.4fr)_7.5rem]';
/** The master–detail pane is ~500 px: keep the four columns that matter, not seven. */
const SALE_GRID_EMBEDDED =
  'grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[4rem_minmax(0,1.5fr)_5.5rem_6.5rem]';

const PRESETS: { id: SalesPreset; key: string }[] = [
  { id: 'today', key: 'office.sales.range_today' },
  { id: 'yesterday', key: 'office.sales.range_yesterday' },
  { id: '7d', key: 'office.sales.range_7d' },
  { id: '30d', key: 'office.sales.range_30d' },
  { id: 'month', key: 'office.sales.range_month' },
  { id: 'custom', key: 'office.sales.range_custom' },
];

const selectClass =
  'h-11 w-full min-w-0 rounded-control border border-border-strong bg-surface px-2 text-text';

const METHOD_FILTERS: MethodFilter[] = [
  'cash',
  'card',
  'bank_wallet',
  'udhaar',
  'split',
];

const STATUSES: SaleStatus[] = ['paid', 'part_refunded', 'refunded', 'void'];

type SalesListProps = {
  bill?: string;
  embedded?: boolean;
  detailOpen?: boolean;
  selectedId?: string;
};

/** Sales history (screens/10). */
export function SalesList(props: SalesListProps) {
  // Seed the saved date filter only after the shop timezone is known.
  const ready = useShopTimeZoneReady();
  return ready ? <SalesListContent {...props} /> : <PageLoading compact />;
}

function SalesListContent({
  bill,
  embedded = false,
  detailOpen = false,
  selectedId,
}: SalesListProps) {
  const { t, i18n } = useTranslation();
  const mdUp = useMediaQuery('(min-width: 768px)');
  const showPrimaryInline = useMediaQuery('(min-width: 380px)');
  const money = useDisplayMoney();
  const navigate = useNavigate();
  const { can, role, support, branchId } = useCurrentStaff();
  const limited = !can('report.view') || cashierTodayOnly(role, support);
  const timeZone = useShopTimeZone();
  const { today, yesterday } = useBusinessDates(timeZone);
  const [stored] = useState(() =>
    readDateFilter('sales', SALES_PRESETS, 'today', today),
  );
  const [preset, setPreset] = useState<SalesPreset>(stored.preset);
  const [custom, setCustom] = useState({
    from: stored.from,
    to: stored.to,
  });
  const { query, method, status, staffId, deviceId, sort, direction, page } =
    useListFilters((s) => s.sales);
  const setSales = useListFilters((s) => s.setSales);
  const deferredQuery = useDeferredValue(query);
  const setQuery = (next: string) => setSales({ query: next });
  const setMethod = (next: MethodFilter | '') => setSales({ method: next });
  const setStatus = (next: SaleStatus | '') => setSales({ status: next });
  const setStaffId = (next: string) => setSales({ staffId: next });
  const setDeviceId = (next: string) => setSales({ deviceId: next });
  const setPage = (next: number) => setSales({ page: next });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const listTop = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const readOnly = useReadOnly();
  const setActive = useSellStore((s) => s.setActive);
  const [backdateOpen, setBackdateOpen] = useState(false);
  const printer =
    useLiveQuery(
      async () =>
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      [],
    ) ?? null;
  const activeFilters =
    [method, status, staffId, deviceId].filter(Boolean).length +
    (sort === 'time' && direction === 'desc' ? 0 : 1);
  useSearchHotkey(searchRef);
  const applySort = (next: SaleSort) => {
    if (next === sort) {
      setSales({
        direction: toggleSortDirection(
          useListFilters.getState().sales.direction,
        ),
      });
      return;
    }
    setSales({
      sort: next,
      direction: defaultSaleSortDirection(next),
    });
  };
  const changeSort = (next: SaleSort) => {
    setSales({
      sort: next,
      direction: defaultSaleSortDirection(next),
    });
  };
  const toggleDirection = () => {
    setSales({
      direction: toggleSortDirection(useListFilters.getState().sales.direction),
    });
  };

  useEffect(() => {
    if (bill) void navigate({ to: '/sales/$id', params: { id: bill } });
  }, [bill, navigate]);

  useEffect(() => {
    if (!limited) rememberDateFilter('sales', preset, custom.from, custom.to);
  }, [preset, custom.from, custom.to, limited]);

  const customDays = spanDays(custom.from, custom.to);
  const rangeError = preset === 'custom' && customDays < 1;

  const firstDay = useLiveQuery(() => firstBusinessDay(getDb()), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `today` changes at midnight and must rebuild the range
  const rawRange = useMemo(
    () =>
      limited
        ? rangeFor('today', Date.now(), timeZone)
        : rangeFor(preset, Date.now(), timeZone, custom),
    [limited, preset, custom.from, custom.to, timeZone, today],
  );
  // A mistyped year must not load every sale the shop ever wrote (review M4).
  const resolvedRange = useMemo(
    () => clampReportRange(rawRange, firstDay ?? null, today),
    [rawRange, firstDay, today],
  );
  const range = resolvedRange.range;
  const longRange =
    resolvedRange.long || (preset === 'custom' && customDays > LONG_RANGE_DAYS);
  // The full range is loaded and filtered in a worker; the page only receives one page
  // of rows plus the summary. These probes are the live-query dependency for writes.
  const dataVersionRef = useRef(0);
  const rawDataVersion =
    useLiveQuery(async () => {
      if (rangeError) return 0;
      const db = getDb();
      await Promise.all([
        db.sales.toCollection().first(),
        db.sale_lines.toCollection().first(),
        db.payments.toCollection().first(),
        db.refunds.toCollection().first(),
        db.print_jobs
          .where('[status+created_at]')
          .between(['failed', 0], ['failed', Number.MAX_SAFE_INTEGER])
          .first(),
        db.customers.toCollection().first(),
        db.staff.toCollection().first(),
        db.devices.toCollection().first(),
        db.kv.get('device'),
      ]);
      // A clock can return the same millisecond twice; a counter is strictly increasing.
      dataVersionRef.current += 1;
      return dataVersionRef.current;
    }, [rangeError]) ?? 0;
  // Debounce live invalidations after initial load so multi-page pulls don't evict the
  // worker's 50k-row cache mid-sync (`C4`).
  const [dataVersion, setDataVersion] = useState(0);
  useEffect(() => {
    if (rawDataVersion === 0) {
      setDataVersion(0);
      return;
    }
    if (dataVersion === 0) {
      setDataVersion(rawDataVersion);
      return;
    }
    const timer = setTimeout(() => setDataVersion(rawDataVersion), 250);
    return () => clearTimeout(timer);
  }, [rawDataVersion, dataVersion]);
  const quotationCount =
    useLiveQuery(async () => {
      if (rangeError || !can('sale.create')) return 0;
      const db = getDb();
      const visible = (quote: Record<string, unknown>) =>
        quoteVisible({
          role,
          support,
          canViewReports: can('report.view'),
          canQuote: true,
          status: String(quote.status),
          businessDate: String(quote.business_date),
          branchId,
          quoteBranchId: String(quote.branch_id ?? ''),
          today,
          timeZone,
          convertedAt: Number(quote.converted_at ?? 0) || null,
          cancelledAt: Number(quote.cancelled_at ?? 0) || null,
        });
      if (limited) {
        const todayRange = rangeFor('today', Date.now(), timeZone);
        const dayMs = 86_400_000;
        const from = Date.parse(`${todayRange.from}T00:00:00Z`) - 2 * dayMs;
        const to = Date.parse(`${todayRange.to}T00:00:00Z`) + 2 * dayMs;
        const open = await db.quotations
          .where('[status+valid_until]')
          .between(['open', ''], ['open', '\uffff'], true, true)
          .filter(visible)
          .count();
        const converted = await db.quotations
          .where('[status+converted_at]')
          .between(['converted', from], ['converted', to], true, true)
          .filter(visible)
          .count();
        const cancelled = await db.quotations
          .where('[status+cancelled_at]')
          .between(['cancelled', from], ['cancelled', to], true, true)
          .filter(visible)
          .count();
        return open + converted + cancelled;
      }
      // `!limited` implies `seesAllDates`, so `quoteVisible` is true for every row in
      // this branch; the visibility cursor was pure deserialization (M9).
      return db.quotations
        .where('business_date')
        .between(range.from, range.to, true, true)
        .count();
    }, [
      range.from,
      range.to,
      rangeError,
      limited,
      role,
      support,
      branchId,
      today,
      timeZone,
    ]) ?? 0;
  const [pageData, setPageData] = useState<{
    summary: SalesSummary;
    days: SalesDay[];
    pageCount: number;
    rowCount: number;
  } | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestId = useRef(0);
  const exportBusy = useRef(false);
  const activeExport = useRef<SalesCsvExportHandle | null>(null);
  const exportCsvRef = useRef<(() => Promise<void>) | null>(null);
  const mounted = useRef(true);
  const [exportProgress, setExportProgress] =
    useState<SalesExportProgress | null>(null);
  const [workerFailed, setWorkerFailed] = useState(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeExport.current?.cancel();
      activeExport.current = null;
    };
  }, []);

  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../dbWorker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      // A browser without module workers uses the main-thread fallback below.
      setWorkerFailed(true);
      return;
    }
    const fail = () => {
      setWorkerFailed(true);
      worker.terminate();
      workerRef.current = null;
    };
    worker.addEventListener('error', fail);
    worker.addEventListener('messageerror', fail);
    workerRef.current = worker;
    return () => {
      worker.removeEventListener('error', fail);
      worker.removeEventListener('messageerror', fail);
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (rangeError || dataVersion === 0) {
      setPageData(null);
      return;
    }
    const filter: SalesFilter = {
      ...range,
      query: deferredQuery,
      method: method || null,
      status: status || null,
      staffId: staffId || null,
      deviceId: deviceId || null,
      branchId: limited ? branchId : null,
      sort,
      direction,
    };
    if (workerFailed) {
      // The worker failed to load or crashed: compute the same page on the main thread
      // instead of leaving `/sales` on its loading skeleton forever.
      let alive = true;
      void (async () => {
        const db = getDb();
        const history = await loadSalesHistory(db, range);
        const query = deferredQuery.trim();
        const lineText =
          query === '' ? undefined : await loadSalesLineText(db, range);
        const filtered = filterSalesHistory(history, filter, lineText);
        const pages = pageOf(filtered.days, PAGE);
        if (!alive) return;
        setPageData({
          summary: filtered.summary,
          days: pages[page] ?? [],
          pageCount: Math.max(1, pages.length),
          rowCount: filtered.rows.length,
        });
      })().catch(() => {
        if (alive) setPageData(null);
      });
      return () => {
        alive = false;
      };
    }
    const worker = workerRef.current;
    if (!worker) {
      setPageData(null);
      return;
    }
    const id = ++requestId.current;
    const onMessage = (event: MessageEvent<SalesWorkerResponse>) => {
      if (event.data.id !== id) return;
      worker.removeEventListener('message', onMessage);
      if (event.data.error !== undefined || event.data.summary === undefined) {
        // A worker that returns an error is no better than one that crashed; switch
        // to the main-thread path rather than showing a permanent spinner. Terminate
        // it so its Dexie connection is not held until unmount.
        worker.terminate();
        workerRef.current = null;
        setWorkerFailed(true);
        return;
      }
      setPageData({
        summary: event.data.summary,
        days: event.data.days ?? [],
        pageCount: event.data.pageCount ?? 1,
        rowCount: event.data.rowCount ?? 0,
      });
    };
    worker.addEventListener('message', onMessage);
    worker.postMessage({
      kind: 'sales',
      id,
      tenantId: getDb().tenantId,
      range: { from: range.from, to: range.to },
      filter,
      page,
      pageSize: PAGE,
      version: dataVersion,
    });
    return () => worker.removeEventListener('message', onMessage);
  }, [
    dataVersion,
    workerFailed,
    range,
    rangeError,
    deferredQuery,
    method,
    status,
    staffId,
    deviceId,
    sort,
    direction,
    limited,
    branchId,
    page,
  ]);
  const loadedOptions = useLiveQuery(() => salesFilterOptions(getDb()), []);
  const options = loadedOptions ?? {
    staff: [],
    devices: [],
  };
  useEffect(() => {
    if (!loadedOptions) return;
    const patch: { staffId?: string; deviceId?: string } = {};
    if (staffId && !loadedOptions.staff.some((s) => s.id === staffId)) {
      patch.staffId = '';
    }
    if (deviceId && !loadedOptions.devices.some((d) => d.id === deviceId)) {
      patch.deviceId = '';
    }
    if (patch.staffId !== undefined || patch.deviceId !== undefined) {
      setSales(patch);
    }
  }, [loadedOptions, staffId, deviceId, setSales]);

  // A new filter starts again at the first page, without resetting restored state on mount.
  const salesFilterKey = JSON.stringify([
    preset,
    custom.from,
    custom.to,
    query,
    method,
    status,
    staffId,
    deviceId,
    sort,
    direction,
  ]);
  const prevSalesFilterKey = useRef(salesFilterKey);
  useEffect(() => {
    if (prevSalesFilterKey.current === salesFilterKey) return;
    prevSalesFilterKey.current = salesFilterKey;
    setSales({ page: 0 });
  }, [salesFilterKey, setSales]);

  // The worker returns one page, split inside a busy day as well as between days.
  const pageDays = pageData?.days ?? [];
  const pageCount = pageData?.pageCount ?? 1;
  useEffect(() => {
    if (pageData && page > pageData.pageCount - 1)
      setSales({ page: Math.max(0, pageData.pageCount - 1) });
  }, [page, pageData, setSales]);

  const runPreset = (next: SalesPreset) => {
    setPreset(next);
    if (next !== 'custom') setCustom({ from: today, to: today });
  };

  const goToPage = (next: number) => {
    setPage(next);
    listTop.current?.scrollIntoView?.({ block: 'start' });
  };

  const cancelExport = useCallback(() => {
    activeExport.current?.cancel();
  }, []);

  const exportCsv = useCallback(async () => {
    if (exportBusy.current) return;
    exportBusy.current = true;
    setExportProgress({ done: 0, total: 0 });
    try {
      const filter: SalesFilter = {
        ...range,
        query: deferredQuery,
        method: method || null,
        status: status || null,
        staffId: staffId || null,
        deviceId: deviceId || null,
        branchId: limited ? branchId : null,
        sort,
        direction,
      };
      const handle = exportSalesCsv(
        {
          id: ++requestId.current,
          tenantId: getDb().tenantId,
          range: { from: range.from, to: range.to },
          filter,
          version: dataVersion,
          timeZone,
        },
        {
          // A dedicated worker keeps cancellation (terminate) and a slow export from
          // blocking page requests on the shared worker.
          onProgress: (progress) => {
            if (mounted.current) setExportProgress(progress);
          },
        },
      );
      activeExport.current = handle;
      const csv = await handle.promise;
      if (mounted.current) downloadText('bikri-sales.csv', csv);
    } catch (error) {
      if (mounted.current && (error as Error | null)?.name !== 'AbortError') {
        const retry = () => {
          void exportCsvRef.current?.();
        };
        const timeout = error instanceof SalesExportTimeoutError;
        toast.push(
          timeout
            ? t('office.sales.export_timeout')
            : t('office.sales.export_failed'),
          'error',
          [{ label: t('common.retry'), onClick: retry }],
        );
      }
    } finally {
      activeExport.current = null;
      exportBusy.current = false;
      if (mounted.current) setExportProgress(null);
    }
  }, [
    range,
    deferredQuery,
    method,
    status,
    staffId,
    deviceId,
    limited,
    branchId,
    sort,
    direction,
    dataVersion,
    timeZone,
    toast,
    t,
  ]);
  // The error toast can stay open while filters or data change; Retry runs the latest
  // export request instead of the closure from when the failure happened.
  exportCsvRef.current = exportCsv;

  const reprint = useCallback(
    async (saleId: string) => {
      if (printerKind(printer) === 'a4') {
        void navigate({ to: '/sales/$id', params: { id: saleId } });
        return;
      }
      try {
        await queueSalePrint(getDb(), saleId);
        toast.push(t('office.bill.print_queued'));
      } catch {
        toast.push(t('errors.generic'), 'error');
      }
    },
    [navigate, printer, toast, t],
  );

  const canBackdate = !readOnly && can('sale.backdate');
  const canExport = can('export.data');
  const hasActions = canBackdate || canExport;
  const inlineMobileActions = !mdUp && !limited;
  const salesActions = hasActions ? (
    <PageActions
      inline={inlineMobileActions}
      primary={
        showPrimaryInline && canBackdate ? (
          <button
            type="button"
            className={`${detailOpen ? buttonQuiet : buttonPrimary} whitespace-nowrap px-3 md:px-4`}
            data-testid="record-past-sale"
            onClick={() => setBackdateOpen(true)}
          >
            {t('office.sales.record_past')}
          </button>
        ) : undefined
      }
      secondary={
        canExport ? (
          <button
            type="button"
            className={buttonQuiet}
            disabled={
              !pageData || pageData.rowCount === 0 || exportProgress !== null
            }
            aria-busy={exportProgress !== null}
            onClick={() => void exportCsv()}
          >
            {t('office.sales.export_csv')}
          </button>
        ) : null
      }
      more={[
        ...(!showPrimaryInline && canBackdate
          ? [
              {
                label: t('office.sales.record_past'),
                mobileOnly: true,
                testId: 'record-past-sale',
                onSelect: () => setBackdateOpen(true),
              },
            ]
          : []),
        ...(canExport
          ? [
              {
                label: t('office.sales.export_csv'),
                mobileOnly: true,
                disabled:
                  !pageData ||
                  pageData.rowCount === 0 ||
                  exportProgress !== null,
                onSelect: () => void exportCsv(),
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
        icon={<SalesIcon />}
        title={t('nav.sales')}
        subtitle={t('office.sales.subtitle')}
        headingLevel={detailOpen ? 'h2' : 'h1'}
        hideTitleOnPhone
        actions={
          <SalesTabs
            active="bills"
            billCount={pageData?.rowCount}
            quotationCount={quotationCount}
            showQuotations={can('sale.create')}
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
        {salesActions && !inlineMobileActions ? (
          <div className={`order-1 shrink-0 ${embedded ? '' : 'xl:order-2'}`}>
            {salesActions}
          </div>
        ) : null}

        <div
          className={`order-2 flex min-w-0 flex-1 flex-col gap-2 ${embedded ? '' : 'xl:order-1'}`}
        >
          {limited ? (
            <p className="rounded-control bg-surface-2 px-3 py-2 text-small text-text-muted">
              {t('office.sales.cashier_limited')}
            </p>
          ) : (
            <DateRangeControls
              compactOnPhone
              compactToggle
              summaryBelowOnPhone
              mobileRowEnd={inlineMobileActions ? salesActions : undefined}
              summaryRange={rangeError ? null : range}
              presets={PRESETS}
              preset={preset}
              onPreset={runPreset}
              custom={custom}
              onCustom={setCustom}
              fromLabel="office.sales.from"
              toLabel="office.sales.to"
              fromMin={firstDay ?? undefined}
              fromMax={custom.to}
              toMin={
                firstDay && custom.from < firstDay ? firstDay : custom.from
              }
            />
          )}
          {rangeError ? (
            <p role="alert" className="text-small text-danger">
              {t('office.sales.range_invalid')}
            </p>
          ) : null}
          {longRange ? (
            <p className="text-small text-text-muted">
              {t('office.sales.range_long')}
            </p>
          ) : null}
        </div>
      </div>

      {exportProgress !== null ? (
        <div
          role="status"
          data-testid="sales-export-progress"
          className="flex flex-wrap items-center gap-2 rounded-card border border-divider bg-surface px-3 py-2"
        >
          <progress
            className="h-2 min-w-32 flex-1"
            aria-label={t('office.sales.export_csv')}
            max={Math.max(1, exportProgress.total)}
            value={
              exportProgress.total > 0
                ? Math.min(exportProgress.done, exportProgress.total)
                : undefined
            }
          />
          <span className="text-small text-text-muted">
            {exportProgress.total > 0
              ? t('office.sales.export_progress', {
                  done: exportProgress.done,
                  total: exportProgress.total,
                })
              : t('office.sales.export_preparing')}
          </span>
          <button type="button" className={buttonQuiet} onClick={cancelExport}>
            {t('office.sales.export_cancel')}
          </button>
        </div>
      ) : null}

      <div ref={listTop}>
        <ListSurface
          toolbar={
            <search className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-0 flex-1 flex-col lg:flex-[2_1_14rem]">
                <span className="mb-1 text-small">
                  {t('office.sales.search')}
                </span>
                <span className={searchWrapperClass}>
                  <SearchIcon />
                  <input
                    ref={searchRef}
                    type="search"
                    autoComplete="off"
                    className={searchInputClass}
                    placeholder={t('office.sales.search_placeholder')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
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
                    ? 'grid w-full grid-cols-2 gap-2 border-t border-divider pt-3 lg:contents'
                    : 'hidden lg:contents'
                }
              >
                <label className="flex min-w-0 flex-col lg:flex-[0_1_8rem]">
                  <span className="mb-1 text-small">
                    {t('office.sales.filter_method')}
                  </span>
                  <select
                    className={selectClass}
                    value={method}
                    onChange={(e) =>
                      setMethod(e.target.value as MethodFilter | '')
                    }
                  >
                    <option value="">{t('office.sales.all_methods')}</option>
                    {METHOD_FILTERS.map((m) => (
                      <option key={m} value={m}>
                        {m === 'split'
                          ? t('office.sales.method_split')
                          : methodLabel(t, m)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 flex-col lg:flex-[0_1_8rem]">
                  <span className="mb-1 text-small">
                    {t('office.sales.filter_status')}
                  </span>
                  <select
                    className={selectClass}
                    value={status}
                    onChange={(e) =>
                      setStatus(e.target.value as SaleStatus | '')
                    }
                  >
                    <option value="">{t('office.sales.all_statuses')}</option>
                    {STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {statusLabel(t, s)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 flex-col lg:flex-[0_1_8rem]">
                  <span className="mb-1 text-small">
                    {t('office.sales.filter_cashier')}
                  </span>
                  <select
                    className={selectClass}
                    value={staffId}
                    onChange={(e) => setStaffId(e.target.value)}
                  >
                    <option value="">{t('office.sales.all_cashiers')}</option>
                    {options.staff.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 flex-col lg:flex-[0_1_8rem]">
                  <span className="mb-1 text-small">
                    {t('office.sales.filter_device')}
                  </span>
                  <select
                    className={selectClass}
                    value={deviceId}
                    onChange={(e) => setDeviceId(e.target.value)}
                  >
                    <option value="">{t('office.sales.all_devices')}</option>
                    {options.devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="col-span-2 flex min-w-0 flex-col lg:col-span-1 lg:flex-[0_1_10rem]">
                  <span className="mb-1 text-small">
                    {t('office.sales.sort')}
                  </span>
                  <div className="flex gap-1">
                    <select
                      aria-label={t('office.sales.sort')}
                      className={`${selectClass} min-w-0 flex-1`}
                      value={sort}
                      onChange={(e) => changeSort(e.target.value as SaleSort)}
                    >
                      <option value="time">{t('office.sales.col_time')}</option>
                      <option value="invoice">
                        {t('office.sales.col_invoice')}
                      </option>
                      <option value="customer">
                        {t('office.sales.col_customer')}
                      </option>
                      <option value="items">
                        {t('office.sales.col_items')}
                      </option>
                      <option value="total">
                        {t('office.sales.col_total')}
                      </option>
                      <option value="method">
                        {t('office.sales.col_method')}
                      </option>
                      <option value="status">
                        {t('office.sales.col_status')}
                      </option>
                    </select>
                    <SortDirectionButton
                      direction={direction}
                      onToggle={toggleDirection}
                      testId="sales-sort-direction"
                    />
                  </div>
                </div>
              </div>
            </search>
          }
        >
          {pageData && pageData.rowCount > 0 ? (
            <div
              data-testid="sales-summary"
              className={`grid gap-3 border-b border-divider px-3 py-3 ${embedded ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4'}`}
            >
              <Metric
                label={t('office.sales.summary_bills')}
                value={String(pageData.summary.bills)}
              />
              <Metric
                label={t('office.sales.summary_sold')}
                value={<MoneyText paisa={pageData.summary.sold} />}
              />
              <Metric
                label={t('office.sales.summary_refunds')}
                value={<MoneyText paisa={pageData.summary.refunds} />}
              />
              <Metric
                label={t('office.sales.summary_avg')}
                value={<MoneyText paisa={pageData.summary.avgBill} />}
              />
            </div>
          ) : null}

          {pageData && pageData.rowCount === 0 ? (
            <EmptyState
              variant="plain"
              icon={<SalesIcon />}
              message={
                query || method || status || staffId || deviceId
                  ? t('office.sales.no_match')
                  : t('office.sales.empty')
              }
              actionLabel={
                query || method || status || staffId || deviceId
                  ? t('common.clear_filters')
                  : t('home.new_sale')
              }
              onAction={
                query || method || status || staffId || deviceId
                  ? () => {
                      setSales({
                        query: '',
                        method: '',
                        status: '',
                        staffId: '',
                        deviceId: '',
                      });
                    }
                  : () => void navigate({ to: '/sell' })
              }
            />
          ) : null}

          {pageDays.map((day) => (
            <section key={day.date} className="flex flex-col">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-divider bg-surface-2/35 px-3 py-2.5">
                <h2 className="text-title font-semibold">
                  {dayHeading(
                    t,
                    day.date,
                    today,
                    yesterday,
                    i18n.language,
                    timeZone,
                  )}
                </h2>
                <p className="text-small text-text-muted">
                  {t('office.sales.day_total', {
                    bills: day.bills,
                    amount: money(day.total),
                  })}
                </p>
              </div>
              <ul className="flex flex-col">
                <li
                  data-testid="sales-list-header"
                  data-list-sticky=""
                  className={`${embedded ? SALE_GRID_EMBEDDED : SALE_GRID_FULL} ${tableHeadClass} sticky top-topbar z-10 hidden border-b border-divider px-2 py-2 pe-12 lg:top-0 sm:grid`}
                >
                  <SortHeader
                    label={t('office.sales.col_time')}
                    active={sort === 'time'}
                    direction={direction}
                    onClick={() => applySort('time')}
                  />
                  <SortHeader
                    label={t('office.sales.col_invoice')}
                    active={sort === 'invoice'}
                    direction={direction}
                    onClick={() => applySort('invoice')}
                  />
                  {embedded ? null : (
                    <>
                      <SortHeader
                        label={t('office.sales.col_customer')}
                        active={sort === 'customer'}
                        direction={direction}
                        onClick={() => applySort('customer')}
                      />
                      <SortHeader
                        label={t('office.sales.col_items')}
                        active={sort === 'items'}
                        direction={direction}
                        onClick={() => applySort('items')}
                      />
                    </>
                  )}
                  <SortHeader
                    label={t('office.sales.col_total')}
                    active={sort === 'total'}
                    direction={direction}
                    onClick={() => applySort('total')}
                  />
                  {embedded ? null : (
                    <SortHeader
                      label={t('office.sales.col_method')}
                      active={sort === 'method'}
                      direction={direction}
                      onClick={() => applySort('method')}
                    />
                  )}
                  <SortHeader
                    label={t('office.sales.col_status')}
                    active={sort === 'status'}
                    direction={direction}
                    onClick={() => applySort('status')}
                  />
                </li>
                {day.rows.map((row) => (
                  <SaleRow
                    key={row.sale.id}
                    row={row}
                    current={row.sale.id === selectedId}
                    embedded={embedded}
                    timeZone={timeZone}
                    onReprint={reprint}
                  />
                ))}
              </ul>
            </section>
          ))}

          <ListPager page={page} pageCount={pageCount} onPage={goToPage} />
        </ListSurface>
      </div>
      <BackdateDialog
        open={backdateOpen}
        onOpenChange={setBackdateOpen}
        onStarted={(cartId) => {
          setActive(cartId);
          void navigate({ to: '/sell' });
        }}
      />
    </div>
  );
}

const SaleRow = memo(function SaleRow({
  row,
  current,
  embedded,
  timeZone,
  onReprint,
}: {
  row: SaleListRow;
  current: boolean;
  embedded: boolean;
  timeZone: string;
  onReprint: (saleId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const sale = row.sale;
  const status = String(sale.status);
  const late =
    businessDate(Number(sale.created_at), timeZone) !==
    String(sale.business_date);
  return (
    <li className="relative border-b border-divider [contain-intrinsic-size:auto_52px] [content-visibility:auto]">
      <Link
        to="/sales/$id"
        params={{ id: sale.id }}
        resetScroll={false}
        onClick={rememberListScroll}
        aria-current={current ? 'page' : undefined}
        className={`${embedded ? SALE_GRID_EMBEDDED : SALE_GRID_FULL} min-h-11 focus-visible:outline-offset-[-2px] px-2 py-2 pe-12 transition-colors duration-150 hover:bg-surface-2 ${current ? 'border-s-primary bg-primary-subtle' : 'border-s-transparent'}`}
      >
        <span className="tabular-nums text-small text-text-muted">
          <bdi dir="ltr">
            {timeText(Number(sale.created_at), i18n.language, timeZone)}
          </bdi>
        </span>
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate font-sans font-medium">
              {String(sale.invoice_no)}
            </span>
            {late ? (
              <span className="shrink-0 rounded-full bg-warning-subtle px-1.5 text-small text-warning-subtle-ink">
                {t('office.sales.late')}
              </span>
            ) : null}
          </span>
          <span
            className={`block truncate text-small text-text-muted ${
              embedded ? '' : 'sm:hidden'
            }`}
          >
            {row.customerName ?? t('office.sales.walk_in')}
          </span>
        </span>
        {embedded ? null : (
          <>
            <span className="hidden min-w-0 truncate text-text-muted sm:block">
              {row.customerName ?? t('office.sales.walk_in')}
            </span>
            <span className="hidden text-start text-small text-text-muted sm:block">
              {qtyText(Number(sale.items_qty_milli))}
            </span>
          </>
        )}
        <span className="text-start">
          <MoneyText paisa={Number(sale.total)} />
        </span>
        {embedded ? null : (
          <span className="col-span-2 flex flex-wrap gap-1 sm:col-span-1">
            {row.methods.map((m) => (
              <span
                key={m}
                className="rounded-full border border-divider px-2 text-small text-text-muted"
              >
                {methodLabel(t, m)}
              </span>
            ))}
          </span>
        )}
        <span
          className={`justify-self-start whitespace-nowrap rounded-full px-2 text-small font-medium sm:justify-self-start ${statusTone(status)}`}
        >
          {statusLabel(t, status)}
        </span>
      </Link>
      {row.printFailed ? (
        <button
          type="button"
          className="absolute end-1 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-control text-danger"
          title={t('office.sales.print_failed')}
          aria-label={t('office.sales.print_failed')}
          onClick={() => void onReprint(String(sale.id))}
        >
          <PrinterIcon className="size-5" />
        </button>
      ) : null}
    </li>
  );
});
