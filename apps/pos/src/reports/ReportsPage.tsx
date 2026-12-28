import { businessDate, lastMonthRange, mulDivRound } from '@bikri/core';
import type { MasterRow } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { pageClass } from '../components/classes.ts';
import { DateRangeControls } from '../components/DateRangeControls.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import { ReportsIcon } from '../components/icons.tsx';
import { ListPager } from '../components/ListPager.tsx';
import { Metric } from '../components/Metric.tsx';
import { MoneyText, useDisplayMoney } from '../components/MoneyText.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { PageLoading } from '../components/PageLoading';
import { PrivacyValue } from '../components/privacy.tsx';
import { ScrollStrip } from '../components/ScrollStrip.tsx';
import { useToast } from '../components/Toast.tsx';
import { isBusinessDate } from '../data/dates.ts';
import { getDb } from '../data/db.ts';
import {
  type ReportBundle,
  type ReportDetailSection,
  type ReportOptions,
  reportBundle,
  type SlowMover,
  slowMoversReport,
} from '../data/reportBundle.ts';
import { type ReportTab, reportCsv } from '../data/reportCsv.ts';
import {
  firstBusinessDay,
  LONG_RANGE_DAYS,
  spanDays,
} from '../data/reportRange.ts';
import type { ReportRange } from '../data/reports.ts';
import { setReportViewerActive } from '../data/reportWarm.ts';
import { rangeFor } from '../data/salesHistory.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import {
  useShopTimeZone,
  useShopTimeZoneReady,
} from '../data/useShopTimeZone.ts';
import { readDateFilter, rememberDateFilter } from '../lib/dateFilter.ts';
import { downloadBlob, downloadText } from '../lib/download.ts';
import {
  bucketLabel,
  categoryName,
  groupName,
  longDate,
  percentText,
  qtyText,
} from '../lib/reportFormat.ts';
import { shareImage } from '../print/shareImage.ts';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useListFilters } from '../state/listFilters.ts';
import { DailyChart, HourlyChart, PaymentMixBar } from './charts.tsx';
import {
  REPORT_DOMAIN_READS,
  type ReportDomain,
  type ReportDomainVersions,
  reportBundleDomains,
  reportVersionsKey,
} from './reportDomains.ts';
import type { ReportFileMeta } from './reportFile.ts';

type Preset =
  | 'today'
  | 'yesterday'
  | '7d'
  | '30d'
  | 'month'
  | 'last_month'
  | 'custom';

const PRESETS: { id: Preset; key: string }[] = [
  { id: 'today', key: 'office.reports.range_today' },
  { id: 'yesterday', key: 'office.reports.range_yesterday' },
  { id: '7d', key: 'office.reports.range_7d' },
  { id: '30d', key: 'office.reports.range_30d' },
  { id: 'month', key: 'office.reports.range_month' },
  { id: 'last_month', key: 'office.reports.range_last_month' },
  { id: 'custom', key: 'office.reports.range_custom' },
];

const REPORT_PRESET_IDS: Preset[] = [
  'today',
  'yesterday',
  '7d',
  '30d',
  'month',
  'last_month',
  'custom',
];

const TABS: { id: ReportTab; key: string }[] = [
  { id: 'summary', key: 'office.reports.tab_summary' },
  { id: 'products', key: 'office.reports.tab_products' },
  { id: 'stock', key: 'office.reports.tab_stock' },
  { id: 'udhaar', key: 'office.reports.tab_udhaar' },
  { id: 'staff', key: 'office.reports.tab_staff' },
  { id: 'day_closes', key: 'office.reports.tab_day_closes' },
  { id: 'expenses', key: 'office.reports.tab_expenses' },
];

const field =
  'h-11 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-text';

function useDomainVersion(
  key: ReportDomain,
  enabled: boolean,
  deps: readonly unknown[],
  versions: { current: Record<ReportDomain, number> },
): number {
  return (
    useLiveQuery(async () => {
      if (!enabled) return 0;
      const db = getDb();
      // Dexie liveQuery tracks only this domain's tables, so unrelated writes
      // (e.g. a stock receipt while viewing Sales summary) keep the cached bundle.
      await Promise.all(REPORT_DOMAIN_READS[key].map((read) => read(db)));
      versions.current[key] += 1;
      return versions.current[key];
    }, [key, enabled, ...deps]) ?? 0
  );
}

/** Range chips and custom date fields, kept visible even when the range is invalid. */
function ReportRangeControls({
  limited,
  preset,
  onPreset,
  custom,
  onCustom,
  today,
  first,
  rangeLabel,
  mobileExtras,
  hasExtraFilter,
}: {
  limited: boolean;
  preset: Preset;
  onPreset: (preset: Preset) => void;
  custom: { from: string; to: string };
  onCustom: (custom: { from: string; to: string }) => void;
  today: string;
  first?: string | null;
  rangeLabel?: ReactNode;
  mobileExtras?: ReactNode;
  hasExtraFilter?: boolean;
}) {
  return (
    <DateRangeControls
      compactOnPhone
      mobileExtras={mobileExtras}
      hasExtraFilter={hasExtraFilter}
      presets={
        limited ? PRESETS.filter((item) => item.id === 'today') : PRESETS
      }
      preset={preset}
      onPreset={onPreset}
      custom={custom}
      onCustom={onCustom}
      fromLabel="office.reports.from"
      toLabel="office.reports.to"
      fromMin={first ?? undefined}
      fromMax={today}
      toMin={first && custom.from < first ? first : custom.from}
      toMax={today}
      showCustom={preset === 'custom' && !limited}
      trailing={rangeLabel}
    />
  );
}

/** Reports for one range, computed on the device (screens/16). */
export function ReportsPage() {
  const ready = useShopTimeZoneReady();
  return ready ? <ReportsPageContent /> : <PageLoading compact />;
}

function ReportsPageContent() {
  const desktopControls = useMediaQuery('(min-width: 768px)');
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { role, can, support } = useCurrentStaff();
  const limited = role === 'cashier' && !support;
  const cost = can('cost.view');
  const exportable = can('export.data');
  const timeZone = useShopTimeZone();
  const [stored] = useState(() =>
    readDateFilter(
      'reports',
      limited ? (['today'] as Preset[]) : REPORT_PRESET_IDS,
      'today',
      businessDate(Date.now(), timeZone),
    ),
  );
  const [preset, setPreset] = useState<Preset>(stored.preset);
  const [custom, setCustom] = useState({
    from: stored.from,
    to: stored.to,
  });
  const { deviceId, tab: rawTab } = useListFilters((s) => s.reports);
  const setReports = useListFilters((s) => s.setReports);
  const tab = TABS.some((item) => item.id === rawTab) ? rawTab : 'summary';
  const setDeviceId = (next: string) => setReports({ deviceId: next });
  const setTab = (next: ReportTab) => setReports({ tab: next });
  const [slowMovers, setSlowMovers] = useState<SlowMover[] | null>(null);
  const workerRef = useRef<Worker | null>(null);
  // 'starting' must not fall back to the main thread: that computed the whole bundle
  // on the counter and then again in the worker, doubling the first Reports visit.
  const [workerState, setWorkerState] = useState<
    'starting' | 'ready' | 'unavailable'
  >('starting');
  const requestId = useRef(0);
  const workerFailures = useRef(new Map<number, (error: Error) => void>());
  const firstRequest = useRef(true);
  const lastRequestKey = useRef('');
  const lastRequestIdentity = useRef('');
  const firstDay = useLiveQuery(() => firstBusinessDay(getDb()), []);
  // Rerun the live query when the business date passes midnight on an idle screen.
  const { today: businessToday } = useBusinessDates(timeZone);

  useEffect(() => {
    if (!limited) rememberDateFilter('reports', preset, custom.from, custom.to);
  }, [preset, custom.from, custom.to, limited]);

  // Keep the selected tab visible when the strip is scrollable (phone) or when
  // the viewport shrinks after a desktop selection. Only the strip scrolls:
  // scrollIntoView would also move the page when the keyboard/orientation
  // resizes the viewport.
  useEffect(() => {
    const scrollActive = () => {
      const active = document.getElementById(`report-tab-${tab}`);
      const strip = active?.closest<HTMLElement>('.scroll-strip');
      if (!active || !strip) return;
      const tabRect = active.getBoundingClientRect();
      const stripRect = strip.getBoundingClientRect();
      const left = tabRect.left - stripRect.left;
      const right = tabRect.right - stripRect.right;
      if (left >= 0 && right <= 0) return;
      strip.scrollLeft += left < 0 ? left : right;
    };
    scrollActive();
    window.addEventListener('resize', scrollActive);
    return () => window.removeEventListener('resize', scrollActive);
  }, [tab]);

  useEffect(() => {
    setReportViewerActive(true);
    let worker: Worker;
    try {
      worker = new Worker(new URL('../dbWorker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      setReportViewerActive(false);
      // A browser without module workers falls back to the main thread below.
      setWorkerState('unavailable');
      return undefined;
    }
    const fail = (message: string) => {
      for (const reject of workerFailures.current.values())
        reject(new Error(message));
      workerFailures.current.clear();
      worker.terminate();
      workerRef.current = null;
      setWorkerState('unavailable');
    };
    const onError = (event: ErrorEvent) => {
      event.preventDefault();
      fail(event.message || 'report worker failed');
    };
    const onMessageError = () => fail('report worker message failed');
    worker.addEventListener('error', onError);
    worker.addEventListener('messageerror', onMessageError);
    workerRef.current = worker;
    setWorkerState('ready');
    return () => {
      setReportViewerActive(false);
      worker.removeEventListener('error', onError);
      worker.removeEventListener('messageerror', onMessageError);
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  // Domain-scoped probes: only writes to the tables a tab actually reads bump its
  // worker cache version (a stock receipt no longer wipes the Sales summary cache).
  const domainVersionRefs = useRef<Record<ReportDomain, number>>({
    sales: 0,
    stock: 0,
    udhaar: 0,
    dayClose: 0,
    expense: 0,
    meta: 0,
  });
  const domainDeps = [workerState, limited, timeZone, businessToday];
  const domainReady = workerState !== 'starting';
  const salesVersion = useDomainVersion(
    'sales',
    domainReady,
    domainDeps,
    domainVersionRefs,
  );
  const stockVersion = useDomainVersion(
    'stock',
    domainReady,
    domainDeps,
    domainVersionRefs,
  );
  const udhaarVersion = useDomainVersion(
    'udhaar',
    domainReady,
    domainDeps,
    domainVersionRefs,
  );
  const dayCloseVersion = useDomainVersion(
    'dayClose',
    domainReady,
    domainDeps,
    domainVersionRefs,
  );
  const expenseVersion = useDomainVersion(
    'expense',
    domainReady,
    domainDeps,
    domainVersionRefs,
  );
  const metaVersion = useDomainVersion(
    'meta',
    domainReady,
    domainDeps,
    domainVersionRefs,
  );
  const detailSection: ReportDetailSection | null =
    tab === 'summary' ? null : tab;
  const detailKey = detailSection ?? 'summary';
  const needsDetail = detailSection !== null;
  const domainVersions: ReportDomainVersions = {
    sales: salesVersion,
    stock: stockVersion,
    udhaar: udhaarVersion,
    dayClose: dayCloseVersion,
    expense: expenseVersion,
    meta: metaVersion,
  };
  const requiredDomains = reportBundleDomains(
    detailSection === null ? null : [detailSection],
  );
  const versionsReady = requiredDomains.every(
    (domain) => domainVersions[domain] > 0,
  );
  // Include only the active tab's data domains: an unrelated domain resolving or
  // changing must not issue another worker request for this tab.
  const dataVersion = `${detailKey}|${reportVersionsKey(domainVersions, requiredDomains)}`;
  const slowVersion = reportVersionsKey(domainVersions, ['sales', 'stock']);
  const data = useLiveQuery(async () => {
    if (workerState === 'starting' || !versionsReady) return undefined;
    const db = getDb();
    const now = Date.now();
    const today = businessDate(now, timeZone);
    const selected = limited ? 'today' : preset;
    // A cleared native date input emits ""; it must not reach Date.parse.
    if (
      selected === 'custom' &&
      (!isBusinessDate(custom.from) ||
        !isBusinessDate(custom.to) ||
        custom.from > custom.to)
    )
      return null;
    const range = reportRange(selected, now, timeZone, custom);
    const reportRangeValue: ReportRange = {
      ...range,
      deviceId: deviceId || undefined,
    };
    // The summary loads first and each tab asks only for its own detail section.
    // Products asks for slow movers separately so a tab click never clones the whole bundle.
    const options: ReportOptions = {
      now,
      today,
      timeZone,
      slowMovers: false,
      summaryOnly: !needsDetail,
      ...(detailSection === null ? {} : { detail: [detailSection] }),
    };
    const identityKey = JSON.stringify({
      from: range.from,
      to: range.to,
      deviceId,
      detail: detailKey,
    });
    const requestKey = JSON.stringify({
      from: range.from,
      to: range.to,
      deviceId,
      dataVersion,
      detail: detailKey,
    });
    const sameRequest = lastRequestKey.current === requestKey;
    // Coalesce a burst of invalidations (a pull page, a sale, a settings write) before
    // asking the worker. Explicit range/device/tab changes ask immediately; data-version
    // bursts with the same identity wait briefly.
    if (
      !firstRequest.current &&
      !sameRequest &&
      lastRequestIdentity.current === identityKey
    )
      await new Promise((resolve) => setTimeout(resolve, 250));
    firstRequest.current = false;
    lastRequestKey.current = requestKey;
    lastRequestIdentity.current = identityKey;
    const worker = workerRef.current;
    let bundle: ReportBundle | null;
    const onMainThread = (): Promise<ReportBundle> =>
      reportBundle(db, reportRangeValue, options);
    if (worker === null || workerState === 'unavailable') {
      bundle = await onMainThread();
    } else {
      requestId.current += 1;
      const id = requestId.current;
      try {
        bundle = await new Promise<ReportBundle | null>((resolve, reject) => {
          const onMessage = (event: MessageEvent) => {
            const payload = event.data as {
              id?: number;
              bundle?: ReportBundle;
              error?: string;
              superseded?: boolean;
            };
            if (payload.id !== id) return;
            worker.removeEventListener('message', onMessage);
            workerFailures.current.delete(id);
            if (payload.superseded === true) resolve(null);
            else if (payload.error !== undefined)
              reject(new Error(payload.error));
            else if (payload.bundle !== undefined) resolve(payload.bundle);
            else reject(new Error('empty report'));
          };
          workerFailures.current.set(id, reject);
          worker.addEventListener('message', onMessage);
          worker.postMessage({
            kind: 'report',
            id,
            tenantId: db.tenantId,
            range: reportRangeValue,
            options,
            versions: domainVersions,
          });
        });
      } catch {
        // A worker that failed to load or crashed must not leave Reports on the
        // loading spinner; recompute this range on the main thread instead.
        bundle = await onMainThread();
      } finally {
        workerFailures.current.delete(id);
      }
    }
    if (bundle === null) return undefined;
    const devices = (await db.devices.toArray())
      .filter((device) => !device.deleted_at)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const shop = await db.shop.get('shop');
    return {
      bundle,
      today,
      timeZone,
      devices,
      shopName: String(shop?.name ?? ''),
      range: reportRangeValue,
      summaryOnly: !needsDetail,
      detail: detailKey,
    };
  }, [
    preset,
    custom.from,
    custom.to,
    deviceId,
    limited,
    workerState,
    timeZone,
    businessToday,
    dataVersion,
    needsDetail,
    detailSection,
  ]);

  useEffect(() => {
    if (
      data &&
      deviceId !== '' &&
      !data.devices.some((device) => device.id === deviceId)
    ) {
      setReports({ deviceId: '' });
    }
  }, [data, deviceId, setReports]);

  // Products is the only tab that needs the expensive slow-mover scan. Ask for just
  // that list, so switching tabs never structured-clones the whole report bundle.
  // `slowMoversReport` is shop-wide and range/device independent (`H8`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: slowVersion is the invalidation trigger
  useEffect(() => {
    setSlowMovers(null);
  }, [slowVersion]);

  // Include the data detail key so a tab switch asks for slow movers only after its
  // own bundle has arrived.
  // biome-ignore lint/correctness/useExhaustiveDependencies: slowVersion is the invalidation trigger; domainVersions is a per-render snapshot whose sales/stock values slowVersion encodes.
  useEffect(() => {
    if (
      tab !== 'products' ||
      slowMovers !== null ||
      !data ||
      data.summaryOnly ||
      data.detail !== 'products'
    )
      return;
    let alive = true;
    const fallback = () =>
      slowMoversReport(getDb(), businessDate(Date.now(), timeZone)).then(
        (items) => {
          if (alive) setSlowMovers(items);
        },
      );
    const worker = workerRef.current;
    if (worker === null || workerState === 'unavailable') {
      void fallback().catch(() => undefined);
      return () => {
        alive = false;
      };
    }
    // `data` can still describe the previous range for a render after the date
    // controls change; do not ask for slow movers with a stale range.
    const selected = limited ? 'today' : preset;
    if (
      selected === 'custom' &&
      (!isBusinessDate(custom.from) ||
        !isBusinessDate(custom.to) ||
        custom.from > custom.to)
    )
      return;
    const activeRange = reportRange(selected, Date.now(), timeZone, custom);
    if (
      data.range.from !== activeRange.from ||
      data.range.to !== activeRange.to
    )
      return;
    const id = ++requestId.current;
    const onMessage = (
      event: MessageEvent<{
        id: number;
        slowMovers?: SlowMover[];
        superseded?: boolean;
      }>,
    ) => {
      if (event.data.id !== id) return;
      worker.removeEventListener('message', onMessage);
      if (event.data.superseded === true) return;
      if (event.data.slowMovers !== undefined) {
        if (alive) setSlowMovers(event.data.slowMovers);
      } else {
        void fallback().catch(() => undefined);
      }
    };
    worker.addEventListener('message', onMessage);
    worker.postMessage({
      kind: 'report',
      id,
      tenantId: getDb().tenantId,
      range: data.range,
      options: {
        now: Date.now(),
        today: businessDate(Date.now(), timeZone),
        timeZone,
        slowMoversOnly: true,
      },
      versions: domainVersions,
    });
    return () => {
      alive = false;
      worker.removeEventListener('message', onMessage);
    };
  }, [
    tab,
    slowMovers,
    data,
    workerState,
    timeZone,
    slowVersion,
    limited,
    preset,
    custom,
  ]);

  if (!can('report.view'))
    return (
      <p className="p-6 text-center text-text-muted">
        {t('office.reports.no_permission')}
      </p>
    );

  if (data === undefined) return <PageLoading compact />;
  if (
    data !== null &&
    needsDetail &&
    (data.summaryOnly || data.detail !== detailKey)
  )
    return <PageLoading compact />;
  if (data === null)
    return (
      <div className={pageClass('standard')} data-testid="reports-page">
        <PageHeader
          icon={<ReportsIcon />}
          title={t('office.reports.title')}
          subtitle={t('office.reports.subtitle')}
          hideTitleOnPhone
        />
        <ReportRangeControls
          limited={limited}
          preset={preset}
          onPreset={setPreset}
          custom={custom}
          onCustom={setCustom}
          today={businessDate(Date.now(), timeZone)}
          first={firstDay}
        />
        <p
          role="alert"
          className="mt-2 rounded-card bg-warning-subtle p-3 text-warning-subtle-ink"
        >
          {t('office.reports.range_invalid')}
        </p>
      </div>
    );

  const bundle = data.bundle;
  const longRange =
    (preset === 'custom' ? spanDays(custom.from, custom.to) : 0) >
      LONG_RANGE_DAYS ||
    spanDays(bundle.range.from, bundle.range.to) > LONG_RANGE_DAYS;
  const lang = i18n.language;
  const meta: ReportFileMeta = {
    shopName: data.shopName,
    from: bundle.range.from,
    to: bundle.range.to,
    generatedAt: Date.now(),
    lang,
    timeZone: data.timeZone,
    showProfit: cost,
    bundle,
    labels: {
      title: t('office.reports.title'),
      range: t('office.reports.pdf_range'),
      generated: t('office.reports.pdf_generated'),
      grossSold: t('office.reports.gross_sales'),
      refunded: t('office.reports.refunds'),
      sold: t('office.reports.net_sales'),
      bills: t('office.reports.bills'),
      avgBill: t('office.reports.avg_bill'),
      grossProfit: t('office.reports.gross_profit'),
      expenses: t('office.reports.expenses'),
      netProfit: t('office.reports.net_profit'),
      margin: t('office.reports.margin'),
      tax: t('office.reports.tax_collected'),
      paymentMix: t('office.reports.payment_mix'),
      chartProfit: t('office.reports.chart_profit'),
      udhaarGiven: t('office.reports.udhaar_given'),
      udhaarReceived: t('office.reports.udhaar_received'),
      methods: {
        cash: t('payment.cash'),
        card: t('payment.card'),
        bank_wallet: t('payment.bank_wallet'),
        udhaar: t('payment.udhaar'),
      },
    },
  };
  const exportCurrent = () => {
    try {
      const csv = reportCsv(tab, bundle, {
        includeCost: cost,
        showExpected: can('dayclose.view_expected'),
        uncategorizedLabel: t('office.reports.uncategorized'),
      });
      downloadText(
        `bikri-report-${tab}-${bundle.range.from}-${bundle.range.to}.csv`,
        csv,
      );
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };
  const exportPdf = async () => {
    try {
      downloadBlob(
        `bikri-report-${bundle.range.from}-${bundle.range.to}.pdf`,
        await (await import('./reportFile.ts')).reportPdf(meta),
      );
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };
  const share = async () => {
    try {
      const { reportPng } = await import('./reportFile.ts');
      const png = await reportPng(meta);
      const file = new File(
        [png],
        `bikri-report-${bundle.range.from}-${bundle.range.to}.png`,
        { type: 'image/png' },
      );
      if (
        (await shareImage(file, { title: t('office.reports.title') })) ===
        'downloaded'
      )
        toast.push(t('done.image_saved'));
    } catch (err) {
      if ((err as Error).name !== 'AbortError')
        toast.push(t('done.share_failed'), 'error');
    }
  };

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const current = TABS.findIndex((item) => item.id === tab);
    // RTL Urdu lays the strip out right-to-left, so ArrowRight moves to the
    // previous tab and ArrowLeft to the next (the reverse of LTR).
    const rtl = document.documentElement.dir === 'rtl';
    let next = current;
    if (event.key === 'ArrowDown') next = (current + 1) % TABS.length;
    else if (event.key === 'ArrowUp')
      next = (current - 1 + TABS.length) % TABS.length;
    else if (event.key === 'ArrowRight')
      next = (current + (rtl ? -1 : 1) + TABS.length) % TABS.length;
    else if (event.key === 'ArrowLeft')
      next = (current + (rtl ? 1 : -1) + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TABS.length - 1;
    else return;
    event.preventDefault();
    const target = TABS[next];
    if (target) {
      setTab(target.id);
      document.getElementById(`report-tab-${target.id}`)?.focus();
    }
  };

  const desktopActions = (
    <>
      <label className="flex items-center gap-1 text-small">
        <span className="text-text-muted">{t('office.reports.device')}</span>
        <select
          className={field}
          value={deviceId}
          onChange={(event) => setDeviceId(event.target.value)}
        >
          <option value="">{t('office.reports.all_devices')}</option>
          {data.devices.map((device) => (
            <option key={device.id} value={device.id}>
              {String(device.name ?? device.code ?? '')}
            </option>
          ))}
        </select>
      </label>
      {exportable ? (
        <ExportMenu
          onCsv={exportCurrent}
          onPdf={() => void exportPdf()}
          onShare={() => void share()}
        />
      ) : null}
    </>
  );

  const mobileActions = (
    <div className="flex w-full items-center gap-2">
      <span id="mobile-report-section" className="sr-only">
        {t('office.reports.section')}
      </span>
      <select
        className={`${field} min-w-0 flex-1`}
        value={tab}
        aria-labelledby="mobile-report-section"
        data-testid="report-section-select"
        onChange={(event) => setTab(event.target.value as ReportTab)}
      >
        {TABS.map((item) => (
          <option key={item.id} value={item.id}>
            {t(item.key)}
          </option>
        ))}
      </select>
      {exportable ? (
        <ExportMenu
          onCsv={exportCurrent}
          onPdf={() => void exportPdf()}
          onShare={() => void share()}
        />
      ) : null}
    </div>
  );

  const mobileDeviceFilter = (
    <label className="flex w-full flex-col gap-1 text-small">
      <span className="text-text-muted">{t('office.reports.device')}</span>
      <select
        className={`${field} w-full`}
        value={deviceId}
        onChange={(event) => setDeviceId(event.target.value)}
      >
        <option value="">{t('office.reports.all_devices')}</option>
        {data.devices.map((device) => (
          <option key={device.id} value={device.id}>
            {String(device.name ?? device.code ?? '')}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className={pageClass('standard')} data-testid="reports-page">
      <PageHeader
        icon={<ReportsIcon />}
        title={t('office.reports.title')}
        subtitle={t('office.reports.subtitle')}
        hideTitleOnPhone
        actions={desktopControls ? desktopActions : mobileActions}
      />

      <ReportRangeControls
        limited={limited}
        preset={preset}
        onPreset={setPreset}
        custom={custom}
        onCustom={setCustom}
        today={data.today}
        first={firstDay}
        mobileExtras={desktopControls ? undefined : mobileDeviceFilter}
        hasExtraFilter={deviceId !== ''}
        rangeLabel={
          <span
            className="text-small text-text-muted"
            data-testid="report-range"
          >
            {bundle.range.from === bundle.range.to ? (
              longDate(bundle.range.from, lang)
            ) : (
              <>
                {longDate(bundle.range.from, lang)} –{' '}
                {longDate(bundle.range.to, lang)}
              </>
            )}
          </span>
        }
      />
      {longRange ? (
        <p className="text-small text-text-muted">
          {t('office.reports.range_long')}
        </p>
      ) : null}

      <ScrollStrip
        activeTab={tab}
        className="max-md:hidden"
        role="tablist"
        aria-label={t('office.reports.title')}
        aria-orientation="horizontal"
        onKeyDown={onTabKeyDown}
      >
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`report-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={
              tab === item.id ? `report-panel-${item.id}` : undefined
            }
            tabIndex={tab === item.id ? 0 : -1}
            data-testid={`report-tab-${item.id}`}
            className="inline-flex min-h-11 items-center rounded-control px-3 aria-selected:bg-primary-subtle aria-selected:text-primary-subtle-ink aria-selected:underline underline-offset-4"
            onClick={() => setTab(item.id)}
          >
            {t(item.key)}
          </button>
        ))}
      </ScrollStrip>

      <section
        role={desktopControls ? 'tabpanel' : 'region'}
        id={`report-panel-${tab}`}
        aria-labelledby={
          desktopControls ? `report-tab-${tab}` : 'mobile-report-section'
        }
        className="flex flex-col gap-3"
      >
        {tab === 'summary' ? (
          <SummaryTab bundle={bundle} cost={cost} lang={lang} />
        ) : null}
        {tab === 'products' ? (
          <ProductsTab
            bundle={bundle}
            cost={cost}
            lang={lang}
            slowMovers={slowMovers}
            slowMoversReady={slowMovers !== null}
          />
        ) : null}
        {tab === 'stock' ? (
          <StockTab bundle={bundle} cost={cost} lang={lang} />
        ) : null}
        {tab === 'udhaar' ? <UdhaarTab bundle={bundle} lang={lang} /> : null}
        {tab === 'staff' ? <StaffTab bundle={bundle} /> : null}
        {tab === 'day_closes' ? (
          <DayCloseTab
            bundle={bundle}
            lang={lang}
            showExpected={can('dayclose.view_expected')}
          />
        ) : null}
        {tab === 'expenses' ? (
          <ExpensesTab bundle={bundle} lang={lang} />
        ) : null}
      </section>
    </div>
  );
}

function reportRange(
  preset: Preset,
  now: number,
  timeZone: string,
  custom: { from: string; to: string },
): { from: string; to: string } {
  if (preset === 'last_month')
    return lastMonthRange(businessDate(now, timeZone));
  if (preset === 'custom') return custom;
  return rangeFor(preset, now, timeZone);
}

function NoRows({ message }: { message: string }) {
  return (
    <p className="rounded-card border border-divider bg-surface p-4 text-center text-small text-text-muted">
      {message}
    </p>
  );
}

const REPORT_PAGE = 50;

function ReportTable<T>({
  title,
  headers,
  rows,
  empty,
  testId,
  rowKeys,
  highlightLast,
  renderRow,
}: {
  title: string;
  headers: readonly string[];
  rows: readonly T[];
  empty: string;
  testId?: string;
  rowKeys?: readonly string[];
  /** Put the net result beside the record name on phones. */
  highlightLast?: boolean;
  /** Build cells only for the visible page instead of mapping the whole table. */
  renderRow?: (row: T) => ReactNode[];
}) {
  const [page, setPage] = useState(0);
  // The rows array is rebuilt on each render; reset only when the row count changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: length is the stable signal
  useEffect(() => setPage(0), [rows.length]);
  const pageCount = Math.max(1, Math.ceil(rows.length / REPORT_PAGE));
  const pageRows = rows.slice(page * REPORT_PAGE, (page + 1) * REPORT_PAGE);
  return (
    <section className="flex flex-col gap-2" data-testid={testId}>
      <h2 className="text-title font-semibold">{title}</h2>
      {rows.length === 0 ? (
        <NoRows message={empty} />
      ) : (
        <div className="overflow-x-auto rounded-card border border-divider bg-surface">
          <table className="w-full border-collapse text-small md:min-w-[36rem]">
            <thead className="max-md:sr-only">
              <tr className="border-b border-divider bg-table-head text-start text-text-muted">
                {headers.map((header) => (
                  <th
                    key={header}
                    scope="col"
                    className="px-3 py-2 text-start font-medium"
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageRows.map((row, index) => {
                const cells = renderRow ? renderRow(row) : (row as ReactNode[]);
                return (
                  <tr
                    key={
                      rowKeys?.[page * REPORT_PAGE + index] ?? String(cells[0])
                    }
                    className="border-b border-divider last:border-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:p-3"
                  >
                    {cells.map((cell, cellIndex) => (
                      <td
                        key={headers[cellIndex]}
                        className={`text-start md:px-3 md:py-2 max-md:flex max-md:flex-wrap max-md:justify-between max-md:gap-x-2 max-md:wrap-anywhere max-md:first:-order-2 max-md:first:font-semibold ${highlightLast ? 'max-md:last:-order-1 max-md:last:font-semibold' : ''}`}
                      >
                        {cellIndex > 0 ? (
                          <span
                            aria-hidden="true"
                            className="text-text-muted md:hidden"
                          >
                            {headers[cellIndex]}
                          </span>
                        ) : null}
                        {cell}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <ListPager page={page} pageCount={pageCount} onPage={setPage} />
    </section>
  );
}

/** A report KPI: the amount is the loudest thing in the card (review M7). */
function KpiCard({
  label,
  value,
  testId,
  valueClassName = 'text-h2 lg:text-title xl:text-total',
}: {
  label: string;
  value: ReactNode;
  testId?: string;
  /** The figure size; a long amount steps down so it never leaves the card. */
  valueClassName?: string;
}) {
  return (
    <li
      className="min-w-0 rounded-card border border-divider bg-surface p-3 shadow-card"
      data-testid={testId}
    >
      <p className="text-small text-text-muted">{label}</p>
      <p className={`mt-0.5 font-semibold tabular-nums ${valueClassName}`}>
        {value}
      </p>
    </li>
  );
}

function SummaryTab({
  bundle,
  cost,
  lang,
}: {
  bundle: ReportBundle;
  cost: boolean;
  lang: string;
}) {
  const { t } = useTranslation();
  const money = useDisplayMoney();
  const summary = bundle.summary;
  const activeHours = summary.hourly.filter((point) => point.sold !== 0);
  const singleHour = activeHours.length === 1 ? activeHours[0] : undefined;
  const singleDay = bundle.range.from === bundle.range.to;
  const activeDays = summary.daily.filter(
    (point) => point.sold !== 0 || point.grossProfit !== 0,
  ).length;
  const hasActivity =
    summary.bills > 0 ||
    summary.refundCount > 0 ||
    summary.expenses !== 0 ||
    summary.sold !== 0 ||
    summary.udhaarGiven !== 0 ||
    summary.udhaarReceived !== 0 ||
    summary.paymentMix.card !== 0 ||
    summary.paymentMix.bank_wallet !== 0;
  // The KPI row shares one figure size. A long amount (large range, paisa) steps down
  // so it cannot leave the card; `money()` already applies grouping and privacy masking.
  const kpiTextLength = Math.max(
    money(summary.sold).length,
    money(summary.grossProfit).length,
    money(summary.avgBill).length,
    money(summary.expenses).length,
    String(summary.bills).length,
  );
  const kpiSize =
    kpiTextLength > 19
      ? 'text-small lg:text-body xl:text-h2'
      : kpiTextLength > 16
        ? 'text-body lg:text-h2 xl:text-title'
        : 'text-h2 lg:text-title xl:text-total';
  const hasRefunds = summary.refundCount > 0 || summary.refunded !== 0;
  const secondaryCount =
    (hasRefunds ? 2 : 0) +
    (cost ? 3 : 0) +
    (bundle.taxEnabled || summary.tax !== 0 ? 1 : 0);
  const secondaryGrid =
    secondaryCount >= 6
      ? 'grid-cols-2 sm:grid-cols-3'
      : secondaryCount === 5
        ? 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-5'
        : secondaryCount === 4
          ? 'grid-cols-2 lg:grid-cols-4'
          : secondaryCount === 3
            ? 'grid-cols-2 lg:grid-cols-3'
            : secondaryCount === 2
              ? 'grid-cols-2'
              : 'grid-cols-1';
  return (
    <>
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={t('office.reports.net_sales')}
          testId="report-sold"
          value={<MoneyText paisa={summary.sold} />}
          valueClassName={kpiSize}
        />
        {cost ? (
          <KpiCard
            label={t('office.reports.gross_profit')}
            testId="report-profit"
            value={<MoneyText paisa={summary.grossProfit} />}
            valueClassName={kpiSize}
          />
        ) : (
          <KpiCard
            label={t('office.reports.avg_bill')}
            value={<MoneyText paisa={summary.avgBill} />}
            valueClassName={kpiSize}
          />
        )}
        <KpiCard
          label={t('office.reports.bills')}
          testId="report-bills"
          value={summary.bills}
          valueClassName={kpiSize}
        />
        <KpiCard
          label={t('office.reports.expenses')}
          value={<MoneyText paisa={summary.expenses} />}
          valueClassName={kpiSize}
        />
      </ul>

      {secondaryCount > 0 ? (
        <div className={`grid gap-x-6 gap-y-3 ${secondaryGrid}`}>
          {hasRefunds ? (
            <>
              <Metric
                testId="report-gross-sales"
                label={t('office.reports.gross_sales')}
                value={<MoneyText paisa={summary.grossSold} />}
                valueClassName="max-sm:text-body"
              />
              <Metric
                testId="report-refunds"
                label={`${t('office.reports.refunds')} (${summary.refundCount})`}
                value={<MoneyText paisa={summary.refunded} />}
                valueClassName="max-sm:text-body"
              />
            </>
          ) : null}
          {cost ? (
            <>
              <Metric
                label={t('office.reports.avg_bill')}
                value={<MoneyText paisa={summary.avgBill} />}
                valueClassName="max-sm:text-body"
              />
              <Metric
                label={t('office.reports.net_profit')}
                value={<MoneyText paisa={summary.netProfit} />}
                valueClassName="max-sm:text-body"
              />
              <Metric
                label={t('office.reports.margin')}
                value={
                  <PrivacyValue mask="••%">
                    {percentText(summary.marginBp)}
                  </PrivacyValue>
                }
                valueClassName="max-sm:text-body"
              />
            </>
          ) : null}
          {bundle.taxEnabled || summary.tax !== 0 ? (
            <Metric
              label={t('office.reports.tax_collected')}
              value={<MoneyText paisa={summary.tax} />}
              valueClassName="max-sm:text-body"
            />
          ) : null}
        </div>
      ) : null}

      {summary.refundExcessMilli > 0 ? (
        <p
          role="status"
          data-testid="report-refund-excess"
          className="text-small text-warning"
        >
          {t('office.reports.refund_excess', {
            qty: qtyText(summary.refundExcessMilli),
          })}
        </p>
      ) : null}

      {!hasActivity ? (
        <EmptyState
          icon={<ReportsIcon />}
          message={t('office.reports.no_data')}
        />
      ) : (
        <>
          {singleDay && activeHours.length >= 3 ? (
            <section
              data-testid="report-chart"
              className="rounded-card border border-divider bg-surface p-3"
            >
              <h2 className="mb-2 text-title font-semibold">
                {t('office.reports.hourly_chart')}
              </h2>
              <HourlyChart points={summary.hourly} t={t} />
            </section>
          ) : singleDay && singleHour ? (
            <p
              data-testid="report-chart"
              className="text-small text-text-muted"
            >
              {t('office.reports.hourly_single')} ·{' '}
              <span className="tabular-nums">
                {`${String(singleHour.hour).padStart(2, '0')}:00`}
              </span>{' '}
              · <MoneyText paisa={singleHour.sold} />
            </p>
          ) : !singleDay && activeDays > 1 ? (
            <section
              data-testid="report-chart"
              className="rounded-card border border-divider bg-surface p-3"
            >
              <h2 className="mb-2 text-title font-semibold">
                {t('office.reports.daily_chart')}
              </h2>
              <DailyChart
                points={summary.daily}
                showProfit={cost}
                lang={lang}
                t={t}
              />
            </section>
          ) : !singleDay ? (
            <p className="text-small text-text-muted">
              {t('office.reports.not_enough_days')}
            </p>
          ) : null}

          <div className="grid gap-3 lg:grid-cols-2">
            <section className="rounded-card border border-divider bg-surface p-3">
              <h2 className="mb-2 text-title font-semibold">
                {t('office.reports.payment_mix')}
              </h2>
              <PaymentMixBar mix={summary.paymentMix} t={t} />
            </section>
            <section className="rounded-card border border-divider bg-surface p-3">
              <h2 className="mb-2 text-title font-semibold">
                {t('office.reports.udhaar')}
              </h2>
              <dl className="grid grid-cols-1 gap-3 text-small sm:grid-cols-2">
                <div>
                  <dt className="text-text-muted">
                    {t('office.reports.udhaar_given')}
                  </dt>
                  <dd className="text-h2 font-semibold lg:text-title">
                    <MoneyText paisa={summary.udhaarGiven} />
                  </dd>
                </div>
                <div>
                  <dt className="text-text-muted">
                    {t('office.reports.udhaar_received')}
                  </dt>
                  <dd className="text-h2 font-semibold lg:text-title">
                    <MoneyText paisa={summary.udhaarReceived} />
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        </>
      )}
    </>
  );
}

function productName(product: MasterRow, lang: string): string {
  return lang === 'ur' && String(product.name_ur ?? '').trim() !== ''
    ? String(product.name_ur)
    : String(product.name_en);
}

function ProductsTab({
  bundle,
  cost,
  lang,
  slowMovers,
  slowMoversReady,
}: {
  bundle: ReportBundle;
  cost: boolean;
  lang: string;
  slowMovers: SlowMover[] | null;
  slowMoversReady: boolean;
}) {
  const { t } = useTranslation();
  const products = bundle.products;
  const name = (row: { name: string; nameUr?: string }) =>
    groupName({ name: row.name, nameUr: row.nameUr ?? '' }, lang);
  return (
    <>
      <ReportTable
        title={t('office.reports.best_qty')}
        testId="report-best-qty"
        headers={[
          t('office.reports.product'),
          t('office.reports.qty'),
          t('office.reports.revenue'),
        ]}
        rows={products.bestByQty}
        rowKeys={products.bestByQty.map(
          (row) => row.productId ?? `missing:${row.key}`,
        )}
        renderRow={(row) => [
          name(row),
          qtyText(row.qtyMilli, row.unit),
          <MoneyText key="revenue" paisa={row.revenue} />,
        ]}
        empty={t('office.reports.no_products')}
      />
      <ReportTable
        title={t('office.reports.best_revenue')}
        headers={[
          t('office.reports.product'),
          t('office.reports.qty'),
          t('office.reports.revenue'),
        ]}
        rows={products.bestByRevenue}
        rowKeys={products.bestByRevenue.map(
          (row) => row.productId ?? `missing:${row.key}`,
        )}
        renderRow={(row) => [
          name(row),
          qtyText(row.qtyMilli, row.unit),
          <MoneyText key="revenue" paisa={row.revenue} />,
        ]}
        empty={t('office.reports.no_products')}
      />
      {cost ? (
        <ReportTable
          title={t('office.reports.profit_by_product')}
          headers={[
            t('office.reports.product'),
            t('office.reports.revenue'),
            t('office.reports.cost'),
            t('office.reports.profit'),
            t('office.reports.margin'),
          ]}
          rowKeys={products.bestByProfit.map(
            (row) => row.productId ?? `missing:${row.key}`,
          )}
          rows={products.bestByProfit}
          renderRow={(row) => [
            name(row),
            <MoneyText key="revenue" paisa={row.revenue} />,
            <MoneyText key="cost" paisa={row.cost} />,
            <MoneyText key="profit" paisa={row.profit} />,
            row.revenue > 0 ? (
              <PrivacyValue key="margin" mask="••%">
                {percentText(mulDivRound(row.profit, 10000, row.revenue))}
              </PrivacyValue>
            ) : (
              '—'
            ),
          ]}
          empty={t('office.reports.no_products')}
        />
      ) : null}
      <ReportTable
        title={t('office.reports.by_category')}
        headers={[
          t('office.reports.category'),
          t('office.reports.qty'),
          t('office.reports.revenue'),
        ]}
        rows={products.categories}
        rowKeys={products.categories.map((row) => row.key)}
        renderRow={(row) => [
          row.key === 'none'
            ? t('office.reports.uncategorized')
            : groupName(row, lang),
          qtyText(row.qtyMilli),
          <MoneyText key="revenue" paisa={row.revenue} />,
        ]}
        empty={t('office.reports.no_products')}
      />
      <ReportTable
        title={t('office.reports.by_brand')}
        headers={[
          t('office.reports.brand'),
          t('office.reports.qty'),
          t('office.reports.revenue'),
        ]}
        rows={products.brands}
        rowKeys={products.brands.map((row) => `brand:${row.key}`)}
        renderRow={(row) => [
          row.key === '' ? t('office.reports.no_brand') : row.name,
          qtyText(row.qtyMilli),
          <MoneyText key="revenue" paisa={row.revenue} />,
        ]}
        empty={t('office.reports.no_products')}
      />
      <ReportTable
        title={t('office.reports.slow_movers')}
        testId="report-slow-movers"
        headers={[
          t('office.reports.product'),
          t('office.reports.on_hand'),
          t('office.reports.last_sale'),
        ]}
        rows={slowMovers ?? []}
        renderRow={(row) => [
          productName(row.product, lang),
          qtyText(row.onHand, String(row.product.unit ?? 'pc')),
          row.lastSale
            ? longDate(row.lastSale, lang)
            : t('office.reports.never_sold'),
        ]}
        rowKeys={(slowMovers ?? []).map((row) => String(row.product.id))}
        empty={
          slowMoversReady
            ? t('office.reports.no_slow_movers')
            : t('office.loading')
        }
      />
    </>
  );
}

function StockTab({
  bundle,
  cost,
  lang,
}: {
  bundle: ReportBundle;
  cost: boolean;
  lang: string;
}) {
  const { t } = useTranslation();
  const stock = bundle.stock;
  const statusLabel = (status: string) => t(`office.reports.status_${status}`);
  return (
    <>
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cost ? (
          <li>
            <Metric
              label={t('office.reports.stock_value')}
              value={<MoneyText paisa={stock.value} />}
            />
          </li>
        ) : null}
        <li>
          <Metric
            label={t('office.reports.low_stock')}
            value={stock.lowStock.length}
          />
        </li>
        <li>
          <Metric
            label={t('office.reports.out_of_stock')}
            value={stock.outOfStock.length}
          />
        </li>
        <li>
          <Metric
            label={t('office.reports.negative_stock')}
            value={stock.negativeStock.length}
          />
        </li>
      </ul>

      <ReportTable
        title={t('office.reports.needs_attention')}
        testId="report-stock-attention"
        headers={[
          t('office.reports.product'),
          t('office.reports.on_hand'),
          t('office.reports.min_stock'),
          t('office.reports.status'),
          ...(cost ? [t('office.reports.stock_value')] : []),
        ]}
        rows={stock.attention}
        renderRow={(row) => [
          productName(row.product, lang),
          qtyText(row.onHand, String(row.product.unit ?? 'pc')),
          qtyText(
            Number(row.product.min_stock_milli ?? 0),
            String(row.product.unit ?? 'pc'),
          ),
          statusLabel(row.status),
          ...(cost ? [<MoneyText key="value" paisa={row.value} />] : []),
        ]}
        rowKeys={stock.attention.map((row) => String(row.product.id))}
        empty={t('office.reports.no_stock_issues')}
      />

      <ReportTable
        title={t('office.reports.movement_summary')}
        headers={[
          t('office.reports.reason'),
          t('office.reports.movements'),
          t('office.reports.in_qty'),
          t('office.reports.out_qty'),
          t('office.reports.net_qty'),
        ]}
        rows={stock.movements}
        renderRow={(row) => [
          t(`stock.reason.${row.reason}`),
          row.count,
          qtyText(row.inQty),
          qtyText(row.outQty),
          qtyText(row.netQty),
        ]}
        rowKeys={stock.movements.map((row) => row.reason)}
        empty={t('office.reports.no_movements')}
      />

      <section className="flex flex-col gap-2">
        <h2 className="text-title font-semibold">
          {t('office.reports.supplier_returns')}
        </h2>
        <ul
          className={`grid grid-cols-1 gap-3 ${cost ? 'sm:grid-cols-3' : ''}`}
        >
          <li>
            <Metric
              label={t('office.reports.returns_count')}
              value={stock.supplierReturns.count}
            />
          </li>
          {cost ? (
            <>
              <li>
                <Metric
                  label={t('office.reports.returns_credit')}
                  value={<MoneyText paisa={stock.supplierReturns.credit} />}
                />
              </li>
              <li>
                <Metric
                  label={t('office.reports.returns_difference')}
                  value={<MoneyText paisa={stock.supplierReturns.difference} />}
                />
              </li>
            </>
          ) : null}
        </ul>
        <p className="text-small text-text-muted">
          {t('office.reports.returns_hint')}
        </p>
        {stock.supplierReturns.rows.length > 0 ? (
          <ReportTable
            title={t('office.reports.supplier_returns')}
            headers={[
              t('office.reports.date'),
              t('office.reports.supplier'),
              ...(cost
                ? [
                    t('office.reports.credit'),
                    t('office.reports.returns_difference'),
                  ]
                : []),
            ]}
            rowKeys={stock.supplierReturns.rows.map(
              (row, index) => `${row.date}-${row.supplierId}-${index}`,
            )}
            rows={stock.supplierReturns.rows}
            renderRow={(row) => [
              longDate(row.date, lang),
              row.supplierName,
              ...(cost
                ? [
                    <MoneyText key="credit" paisa={row.total} />,
                    <MoneyText key="difference" paisa={row.difference} />,
                  ]
                : []),
            ]}
            empty={t('office.reports.no_returns')}
          />
        ) : null}
      </section>
    </>
  );
}

function UdhaarTab({ bundle, lang }: { bundle: ReportBundle; lang: string }) {
  const { t } = useTranslation();
  const udhaar = bundle.udhaar;
  return (
    <>
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <li>
          <Metric
            label={t('office.reports.total_owed')}
            testId="report-udhaar-total"
            value={<MoneyText paisa={udhaar.totalOwed} />}
          />
        </li>
        <li>
          <Metric
            label={t('office.reports.customers_owing')}
            value={udhaar.count}
          />
        </li>
      </ul>
      <p className="text-small text-text-muted">
        {t('office.reports.udhaar_range_note')}
      </p>
      <ReportTable
        title={t('office.reports.aging')}
        headers={[
          t('office.reports.bucket'),
          t('office.reports.customers'),
          t('office.reports.balance'),
        ]}
        rowKeys={udhaar.buckets.map((bucket) => bucket.key)}
        rows={udhaar.buckets}
        renderRow={(bucket) => [
          bucketLabel(t, bucket.key),
          bucket.count,
          <MoneyText key="balance" paisa={bucket.total} />,
        ]}
        empty={t('office.reports.no_udhaar')}
      />
      <ReportTable
        title={t('office.reports.top_debtors')}
        testId="report-top-debtors"
        headers={[
          t('office.reports.customer'),
          t('office.reports.phone'),
          t('office.reports.balance'),
          t('office.reports.age_days'),
          t('office.reports.promise_date'),
        ]}
        rowKeys={udhaar.top.map((row) => String(row.customer.id))}
        rows={udhaar.top}
        renderRow={(row) => [
          String(row.customer.name),
          <span key="phone" dir="ltr">
            {String(row.customer.phone ?? '')}
          </span>,
          <MoneyText key="balance" paisa={row.balance} />,
          row.ageDays,
          row.promiseDate ? longDate(row.promiseDate, lang) : '—',
        ]}
        empty={t('office.reports.no_udhaar')}
      />
    </>
  );
}

function StaffTab({ bundle }: { bundle: ReportBundle }) {
  const { t } = useTranslation();
  return (
    <ReportTable
      title={t('office.reports.tab_staff')}
      testId="report-staff"
      highlightLast
      headers={[
        t('office.reports.cashier'),
        t('office.reports.bills'),
        t('office.reports.gross_sales'),
        t('office.reports.discounts'),
        t('office.reports.refunds'),
        t('office.reports.refunded_amount'),
        t('office.reports.voids'),
        t('office.reports.voided_amount'),
        t('office.reports.net_sales'),
      ]}
      rowKeys={bundle.staff.map((row) => row.staffId)}
      rows={bundle.staff}
      renderRow={(row) => [
        row.name,
        row.bills,
        <MoneyText key="sold" paisa={row.sold} />,
        <MoneyText key="discounts" paisa={row.discounts} />,
        row.refunds,
        <MoneyText key="refunded" paisa={row.refunded} />,
        row.voids,
        <MoneyText key="voided" paisa={row.voided} />,
        <MoneyText key="net" paisa={row.netSold} />,
      ]}
      empty={t('office.reports.no_staff')}
    />
  );
}

function DayCloseTab({
  bundle,
  lang,
  showExpected,
}: {
  bundle: ReportBundle;
  lang: string;
  /** `dayclose.view_expected`: without it the cash figures stay hidden (05 §6). */
  showExpected: boolean;
}) {
  const { t } = useTranslation();
  const closes = bundle.dayCloses;
  return (
    <>
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <li>
          <Metric
            label={t('office.reports.closes')}
            value={closes.rows.length}
          />
        </li>
        {showExpected ? (
          <>
            <li>
              <Metric
                label={t('office.reports.expected')}
                value={<MoneyText paisa={closes.expected} />}
              />
            </li>
            <li>
              <Metric
                label={t('office.reports.counted')}
                value={<MoneyText paisa={closes.counted} />}
              />
            </li>
            <li>
              <Metric
                label={t('office.reports.shorts')}
                value={
                  <span>
                    {closes.shortCount} ·{' '}
                    <MoneyText paisa={closes.shortTotal} />
                  </span>
                }
              />
            </li>
            <li>
              <Metric
                label={t('office.reports.overs')}
                value={
                  <span>
                    {closes.overCount} · <MoneyText paisa={closes.overTotal} />
                  </span>
                }
              />
            </li>
          </>
        ) : null}
      </ul>
      <ReportTable
        title={t('office.reports.tab_day_closes')}
        testId="report-day-closes"
        headers={[
          t('office.reports.date'),
          t('office.reports.device'),
          t('office.reports.cashier'),
          ...(showExpected
            ? [
                t('office.reports.expected'),
                t('office.reports.counted'),
                t('office.reports.difference'),
              ]
            : []),
          t('office.reports.note'),
        ]}
        rowKeys={closes.rows.map((row) => String(row.close.id))}
        rows={closes.rows}
        renderRow={(row) => [
          longDate(String(row.close.business_date), lang),
          row.deviceName,
          row.staffName,
          ...(showExpected
            ? [
                <MoneyText
                  key="expected"
                  paisa={Number(row.close.expected_cash)}
                />,
                <MoneyText
                  key="counted"
                  paisa={Number(row.close.counted_cash)}
                />,
                <span
                  key="difference"
                  className={
                    Number(row.close.difference) === 0
                      ? 'text-success-subtle-ink'
                      : Number(row.close.difference) < 0
                        ? 'text-danger'
                        : 'text-warning-subtle-ink'
                  }
                >
                  <MoneyText paisa={Number(row.close.difference)} />
                </span>,
              ]
            : []),
          String(row.close.note ?? '') || '—',
        ]}
        empty={t('office.reports.no_closes')}
      />
    </>
  );
}

function ExpensesTab({ bundle, lang }: { bundle: ReportBundle; lang: string }) {
  const { t } = useTranslation();
  return (
    <>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <li>
          <Metric
            label={t('office.reports.total_expenses')}
            testId="report-expenses-total"
            value={<MoneyText paisa={bundle.expenses.total} />}
          />
        </li>
      </ul>
      <ReportTable
        title={t('office.reports.expenses_by_category')}
        testId="report-expenses"
        headers={[
          t('office.reports.category'),
          t('office.reports.amount'),
          t('office.reports.share'),
        ]}
        rowKeys={bundle.expenses.rows.map((row) =>
          String(row.category?.id ?? 'none'),
        )}
        rows={bundle.expenses.rows}
        renderRow={(row) => [
          row.category
            ? categoryName(row.category, lang)
            : t('office.reports.uncategorized'),
          <MoneyText key="amount" paisa={row.amount} />,
          <PrivacyValue key="share" mask="••%">
            {percentText(row.shareBp)}
          </PrivacyValue>,
        ]}
        empty={t('office.reports.no_expenses')}
      />
      <ReportTable
        title={t('office.reports.expense_details')}
        testId="report-expense-entries"
        headers={[
          t('office.reports.date'),
          t('office.reports.category'),
          t('office.reports.payee'),
          t('office.reports.note'),
          t('office.reports.amount'),
        ]}
        rowKeys={bundle.expenses.entries.map((entry) => entry.id)}
        rows={bundle.expenses.entries}
        renderRow={(entry) => [
          longDate(entry.date, lang),
          entry.category
            ? categoryName(entry.category, lang)
            : t('office.reports.uncategorized'),
          entry.payee || '—',
          entry.note || '—',
          <MoneyText key="amount" paisa={entry.amount} />,
        ]}
        empty={t('office.reports.no_expenses')}
      />
    </>
  );
}
