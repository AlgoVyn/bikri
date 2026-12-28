import type { Permission } from '@bikri/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
} from '../components/classes.ts';
import {
  ChevronRightIcon,
  CloseIcon,
  CountIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  ProductsIcon,
  QuoteIcon,
  SalesIcon,
  SellIcon,
  StoreIcon,
} from '../components/icons.tsx';
import { Metric } from '../components/Metric.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { PrivacyProvider, usePrivacyActive } from '../components/privacy.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import { getDb } from '../data/db.ts';
import {
  type AttentionItem,
  addSampleProducts,
  attentionItems,
  recentBills,
} from '../data/home.ts';
import { defaultBranch, deviceInfo } from '../data/localTenant.ts';
import { hasConfiguredPrinter, type PrinterKv } from '../data/printerConfig.ts';
import { expectedCash, summary } from '../data/reports.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { onLocalWrite } from '../data/write.ts';
import { formatBusinessDate, formatTimestamp } from '../lib/date';
import { paymentLabelKey } from '../lib/i18nKeys.ts';
import { qtyText } from '../lib/reportFormat.ts';
import { NAV } from '../shell/nav.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { billVisible } from '../state/reportScope.ts';
import { useSession } from '../state/session.ts';
import { onPullTables } from '../sync/pullEvents.ts';

type HomeData = {
  branchName: string;
  products: number;
  printer: boolean;
  salesCount: number;
  today: Awaited<ReturnType<typeof summary>>;
  recent: Awaited<ReturnType<typeof recentBills>>;
};

type QuickTile = {
  to: string;
  label: string;
  desc: string;
  keys: string;
  Icon: () => React.JSX.Element;
  perm: Permission | null;
  /** Any of these permissions is enough, matching the rail (`permAny`). */
  permAny?: readonly Permission[];
};

const QUICK_DESC: Record<string, string> = {
  '/products': 'home.desc_products',
  '/sales': 'home.desc_sales',
  '/quotations': 'home.desc_quotations',
  '/udhaar': 'home.desc_udhaar',
  '/suppliers': 'home.desc_suppliers',
  '/expenses': 'home.desc_expenses',
  '/reports': 'home.desc_reports',
  '/settings': 'home.desc_settings',
};

/** Home groups its actions by the job the cashier is doing (screens/04). */
const RUN_ROUTES = new Set(['/sales', '/quotations', '/udhaar']);
const TODAY_HIDDEN_KEY = 'bikri.home_today_hidden';

function readTodayHidden(): boolean {
  try {
    return localStorage.getItem(TODAY_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

/** Stores whose change can add or clear an attention row. */
const ATTENTION_TABLES = new Set([
  'products',
  'stock_levels',
  'promises',
  'customers',
  'party_balances',
  'print_jobs',
  'sync_conflicts',
  'held_bills',
  'sales',
  'day_closes',
  'devices',
  'kv',
  'outbox',
]);

/** Kinds recomputed by a changed store, so a partial refresh keeps the other rows. */
const ATTENTION_KINDS: Record<string, AttentionItem['kind'][]> = {
  products: ['low_stock'],
  stock_levels: ['low_stock'],
  promises: ['promises_due'],
  customers: ['over_limit'],
  party_balances: ['over_limit'],
  print_jobs: ['failed_prints'],
  sync_conflicts: ['conflicts'],
  held_bills: ['held_expiring'],
  sales: ['day_not_closed', 'post_close_sales'],
  day_closes: ['day_not_closed', 'post_close_sales'],
  devices: ['day_not_closed', 'post_close_sales'],
  kv: ['sync_stale', 'sync_pending_old', 'clock_wrong'],
  outbox: ['sync_stale', 'sync_pending_old', 'clock_wrong'],
};

const ATTENTION_ORDER: AttentionItem['kind'][] = [
  'sync_stale',
  'sync_pending_old',
  'clock_wrong',
  'low_stock',
  'promises_due',
  'over_limit',
  'failed_prints',
  'conflicts',
  'held_expiring',
  'day_not_closed',
  'post_close_sales',
];

function mergeAttention(
  previous: AttentionItem[],
  changed: AttentionItem[],
  tables: ReadonlySet<string>,
): AttentionItem[] {
  const affected = new Set<AttentionItem['kind']>();
  for (const table of tables) {
    for (const kind of ATTENTION_KINDS[table] ?? []) affected.add(kind);
  }
  const merged = [
    ...previous.filter((item) => !affected.has(item.kind)),
    ...changed,
  ];
  return merged.sort(
    (a, b) => ATTENTION_ORDER.indexOf(a.kind) - ATTENTION_ORDER.indexOf(b.kind),
  );
}

/** Stores that can change the expected cash in this device's drawer. */
const CASH_TABLES = new Set([
  'payments',
  'cash_moves',
  'expenses',
  'day_closes',
  'devices',
]);

const ATTENTION_LINK: Record<string, string> = {
  low_stock: '/products',
  promises_due: '/udhaar/chase',
  over_limit: '/udhaar',
  failed_prints: '/settings',
  conflicts: '/settings/sync',
  sync_stale: '/settings/sync',
  sync_pending_old: '/settings/sync',
  clock_wrong: '/settings/sync',
  day_not_closed: '/day-close',
  post_close_sales: '/day-close',
  held_expiring: '/sell',
};

const ATTENTION_SEARCH: Record<string, Record<string, string> | undefined> = {
  low_stock: { stock: 'low' },
  over_limit: { filter: 'over_limit' },
};

/** Home (screens/04). */
export function HomePage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const justSetUp = useSession((s) => s.justSetUp);
  const setJustSetUp = useSession((s) => s.setJustSetUp);
  const { staff, role, can, support, branchId } = useCurrentStaff();
  const readOnly = useReadOnly();
  const canViewReports = can('report.view');
  const attentionAllowed = (kind: string): boolean => {
    if (kind === 'low_stock') return !readOnly;
    if (kind === 'promises_due' || kind === 'over_limit')
      return can('payment.receive');
    if (kind === 'day_not_closed' || kind === 'post_close_sales')
      return can('dayclose.create') && !readOnly;
    if (kind === 'held_expiring') return can('sale.create') && !readOnly;
    return true;
  };
  const sampleGuard = useSubmitGuard();
  const toast = useToast();
  const [samplePending, setSamplePending] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    try {
      return localStorage.getItem('bikri.onboarding_dismissed') === '1';
    } catch {
      return false;
    }
  });
  const [todayHidden, setTodayHidden] = useState(readTodayHidden);
  const toggleTodayHidden = () =>
    setTodayHidden((hidden) => {
      const next = !hidden;
      try {
        localStorage.setItem(TODAY_HIDDEN_KEY, next ? '1' : '0');
      } catch {
        // Storage can be disabled; the current session still hides the amounts.
      }
      return next;
    });
  const timeZone = useShopTimeZone();
  const { today, yesterday, now } = useBusinessDates(timeZone);

  const productsCount = useLiveQuery(async () => {
    const db = getDb();
    return (
      (await db.products.count()) -
      (await db.products.where('deleted_at').above(0).count())
    );
  }, []);
  const printerConfigured = useLiveQuery(async () => {
    const row = await getDb().kv.get('printer');
    return hasConfiguredPrinter((row?.value ?? null) as PrinterKv | null);
  }, []);

  const data = useLiveQuery(async (): Promise<HomeData> => {
    const db = getDb();
    const [branch, totalSales, voidSales, todaySummary, bills] =
      await Promise.all([
        defaultBranch(db),
        db.sales.count(),
        db.sales.where('status').equals('void').count(),
        summary(db, { from: today, to: today }),
        recentBills(db),
      ]);
    return {
      branchName: String(branch?.name ?? ''),
      products: 0,
      printer: false,
      // Native counts: `noneOf` on the status index falls back to one cursor request
      // per bill and is quadratic on a busy shop (D-228). The checklist only needs
      // whether a non-void bill exists, so subtract the native void count.
      salesCount: totalSales - voidSales,
      today: todaySummary,
      recent: bills.filter(({ sale }) =>
        billVisible(
          role,
          support,
          can('report.view'),
          String(sale.business_date) === today,
          branchId === null || String(sale.branch_id) === branchId,
        ),
      ),
    };
  }, [today, yesterday, role, support, branchId, can]);
  const hasProducts = productsCount ?? data?.products;
  const hasPrinter = printerConfigured ?? false;

  // Expected cash reads every payment/cash move/expense since the last close, so it
  // is not part of the main live query: a sale re-renders Home but does not re-read a
  // year of cash rows. It refreshes on a short debounce and once a minute.
  const [cash, setCash] = useState(0);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const db = getDb();
        const device = await deviceInfo(db);
        const value = await expectedCash(db, device?.id ?? '');
        if (alive) setCash(value);
      } catch {
        // The cash card is advisory; keep the last value on a read error.
      }
    };
    const queue = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void load(), 1_500);
    };
    void load();
    const stop = onLocalWrite((_count, tables) => {
      if (tables.some((table) => CASH_TABLES.has(table))) queue();
    });
    const every = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void load();
    }, 60_000);
    const onVisibility = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(every);
      if (timer) clearTimeout(timer);
    };
  }, []);

  // The attention list needs products, stock levels, promises, balances and sync state,
  // not just today's report. Keeping it in the main live query made every sale re-read
  // the whole catalogue; refreshing it separately still updates after a local write or a
  // pull, and the minute interval covers printer state and a long-idle till.
  const [attention, setAttention] = useState<AttentionItem[]>([]);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pendingTables: Set<string> | null = null;
    const load = async (changed?: ReadonlySet<string>) => {
      try {
        const db = getDb();
        const device = await deviceInfo(db);
        const items = await attentionItems(
          db,
          {
            today,
            yesterday,
            deviceId: device?.id ?? '',
            isOwner: role === 'owner',
            timeZone,
          },
          changed,
        );
        if (alive)
          setAttention((previous) =>
            changed === undefined
              ? items
              : mergeAttention(previous, items, changed),
          );
      } catch {
        // An attention row is advisory; a failed read must not break Home.
      }
    };
    const queue = (tables: readonly string[]) => {
      pendingTables = new Set([...(pendingTables ?? []), ...tables]);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const changed = pendingTables ?? undefined;
        pendingTables = null;
        void load(changed);
      }, 250);
    };
    void load();
    const stop = onLocalWrite((_count, tables) => {
      if (tables.some((table) => ATTENTION_TABLES.has(table))) queue(tables);
    });
    // Pulls notify the exact changed tables from sync/pullEvents (snapshot/recovery
    // passes null for a full refresh), so this setup effect no longer tears down on
    // every non-empty pull.
    const stopPull = onPullTables((tables) => {
      if (tables === null) {
        void load();
        return;
      }
      const changed = [...tables].filter((table) =>
        ATTENTION_TABLES.has(table),
      );
      if (changed.length > 0) queue(changed);
    });
    const every = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void load();
    }, 60_000);
    const onVisibility = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      stop();
      stopPull();
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(every);
      if (timer) clearTimeout(timer);
    };
  }, [today, yesterday, role, timeZone]);

  const dateText = formatTimestamp(now, i18n.language, timeZone, 'weekdayLong');
  const timeText = (at: number) =>
    formatTimestamp(at, i18n.language, timeZone, 'time');

  const loadSamples = async () => {
    if (!staff || readOnly || !sampleGuard.lock()) return;
    setSamplePending(true);
    try {
      const count = await addSampleProducts(getDb(), staff.id);
      toast.push(t('home.samples_loaded', { count }));
    } catch {
      toast.push(t('errors.generic'), 'error');
    } finally {
      sampleGuard.unlock();
      setSamplePending(false);
    }
  };

  const tiles: QuickTile[] = [
    {
      to: '/quotations',
      label: 'home.quotations',
      desc: 'home.desc_quotations',
      keys: '',
      Icon: QuoteIcon,
      perm: 'sale.create' as const,
    },
    ...NAV.slice(2, 3)
      .filter((item) => !item.hideInNav)
      .map((item) => ({
        to: item.to,
        label: item.label,
        desc: QUICK_DESC[item.to] ?? 'home.quick_actions',
        keys: item.keys,
        Icon: item.Icon,
        perm: item.perm,
        ...(item.permAny ? { permAny: item.permAny } : {}),
      })),
    {
      to: '/stock/count',
      label: 'home.stock_count',
      desc: 'home.desc_count',
      keys: '',
      Icon: CountIcon,
      perm: 'stock.adjust' as const,
    },
    ...NAV.slice(3)
      .filter((item) => !item.hideInNav)
      .map((item) => ({
        to: item.to,
        label: item.label,
        desc: QUICK_DESC[item.to] ?? 'home.quick_actions',
        keys: item.keys,
        Icon: item.Icon,
        perm: item.perm,
        ...(item.permAny ? { permAny: item.permAny } : {}),
      })),
  ].filter((tile) =>
    !readOnly || tile.to !== '/stock/count'
      ? tile.permAny !== undefined
        ? tile.permAny.some((permission) => can(permission))
        : tile.perm === null || can(tile.perm)
      : false,
  );

  const runTiles = tiles.filter((tile) => RUN_ROUTES.has(tile.to));
  const manageTiles = tiles.filter((tile) => !RUN_ROUTES.has(tile.to));
  // Filter before the length guard: a hidden row must not leave an empty section.
  const visibleAttention = attention.filter((item) =>
    attentionAllowed(item.kind),
  );

  return (
    <div className={pageClass('standard', 'gap-6')}>
      <header className="relative overflow-hidden rounded-card border border-divider bg-surface px-4 py-3 shadow-card sm:px-5">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -end-14 -top-24 size-56 rounded-full bg-primary-subtle/70"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-24 end-24 size-44 rounded-full border border-accent/30"
        />
        <div className="relative flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h1 className="text-title font-semibold tracking-tight">
              {t('home.welcome', { name: String(staff?.name ?? '') })}
            </h1>
            <p className="text-small text-text-muted">{dateText}</p>
          </div>
          {data?.branchName ? (
            <span className="inline-flex min-h-9 max-w-full items-center gap-2 rounded-full border border-divider bg-surface-2 px-3 text-small font-medium text-text">
              <span aria-hidden="true" className="shrink-0 text-primary">
                <StoreIcon />
              </span>
              <span className="truncate">{data.branchName}</span>
            </span>
          ) : null}
        </div>
      </header>

      {justSetUp ? (
        <section
          className="rounded-card border border-divider bg-surface p-4 shadow-card"
          aria-labelledby="ready-heading"
        >
          <h2 id="ready-heading" className="text-title font-semibold">
            {t('setup.ready')}
          </h2>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className={buttonPrimary}
              onClick={() => {
                setJustSetUp(false);
                void navigate({ to: '/sell' });
              }}
            >
              {t('setup.start_selling')}
            </button>
            <button
              type="button"
              className={buttonQuiet}
              onClick={() => {
                setJustSetUp(false);
                void navigate({ to: '/settings' });
              }}
            >
              {t('setup.setup_printer')}
            </button>
          </div>
        </section>
      ) : null}

      {data &&
      role === 'owner' &&
      !readOnly &&
      (hasProducts ?? 0) > 0 &&
      !onboardingDismissed &&
      !((hasProducts ?? 0) > 0 && hasPrinter && data.salesCount > 0) ? (
        <GettingStarted
          products={hasProducts ?? 0}
          printer={hasPrinter}
          hasSale={data.salesCount > 0}
          onDismiss={() => {
            try {
              localStorage.setItem('bikri.onboarding_dismissed', '1');
            } catch {
              // Storage may be disabled.
            }
            setOnboardingDismissed(true);
          }}
        />
      ) : null}

      {hasProducts === 0 ? (
        <div className="flex flex-col gap-6">
          <section
            className="rounded-card border border-divider bg-surface p-4 shadow-card"
            aria-labelledby="first-heading"
          >
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-control bg-primary-subtle text-primary-subtle-ink">
                <ProductsIcon />
              </span>
              <div className="min-w-0">
                <h2 id="first-heading" className="text-title font-semibold">
                  {t('home.first_products')}
                </h2>
                <p className="mt-1 text-text-muted">{t('home.no_products')}</p>
              </div>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {can('catalog.edit') && !readOnly ? (
                <>
                  <Link to="/products/new" className={buttonPrimary}>
                    {t('home.add_product')}
                  </Link>
                  <Link to="/products/import" className={buttonQuiet}>
                    {t('home.import')}
                  </Link>
                  <Link to="/products/suggested" className={buttonQuiet}>
                    {t('home.suggested')}
                  </Link>
                  <button
                    type="button"
                    className="min-h-11 self-center text-small font-medium text-primary underline"
                    disabled={samplePending || readOnly}
                    onClick={() => void loadSamples()}
                  >
                    {t('home.load_samples')}
                  </button>
                </>
              ) : null}
            </div>
          </section>
          <div className="flex flex-col gap-6">
            <QuickActions tiles={runTiles} label="home.run_till" columns={3} />
            <QuickActions tiles={manageTiles} label="home.manage" />
          </div>
          <RecentBillsCard data={data} timeText={timeText} />
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          <div className="contents lg:col-start-1 lg:flex lg:flex-col lg:gap-6">
            {readOnly ? (
              <section
                aria-labelledby="read-only-heading"
                className="order-1 flex flex-col gap-3 rounded-card border border-divider bg-surface p-4 text-text shadow-card"
              >
                <div className="flex items-start gap-3">
                  <span
                    aria-hidden="true"
                    className="flex size-12 shrink-0 items-center justify-center rounded-control bg-warning/15"
                  >
                    <LockIcon />
                  </span>
                  <div className="min-w-0">
                    <h2
                      id="read-only-heading"
                      className="text-title font-semibold"
                    >
                      {t('home.read_only_title')}
                    </h2>
                    <p className="mt-0.5 text-small">
                      {t('home.read_only_hint')}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {canViewReports ? (
                    <Link to="/reports" className={buttonPrimary}>
                      {t('nav.reports')}
                    </Link>
                  ) : null}
                  {can('export.data') && role === 'owner' ? (
                    <Link to="/settings/backup" className={buttonQuiet}>
                      {t('home.export_data')}
                    </Link>
                  ) : null}
                </div>
              </section>
            ) : null}

            <div className="order-2">
              {data ? (
                <RegisterCard
                  data={data}
                  cash={cash}
                  showCash={can('dayclose.view_expected')}
                  canClose={can('dayclose.create') && !readOnly}
                  today={today}
                  timeZone={timeZone}
                  hidden={todayHidden}
                  onToggleHidden={toggleTodayHidden}
                />
              ) : null}
            </div>

            <div className="order-3 flex flex-col gap-6">
              <QuickActions
                tiles={runTiles}
                label="home.run_till"
                columns={3}
              />
              <QuickActions tiles={manageTiles} label="home.manage" />
            </div>

            {data && visibleAttention.length > 0 ? (
              <section aria-labelledby="attention-heading" className="order-5">
                <h2
                  id="attention-heading"
                  className="mb-2 text-small font-semibold text-text-muted"
                >
                  {t('home.attention')}
                </h2>
                <ul className="flex flex-col divide-y divide-divider overflow-hidden rounded-card border border-divider bg-surface shadow-card">
                  {visibleAttention.map((item) => (
                    <li key={item.kind}>
                      <Link
                        to={ATTENTION_LINK[item.kind] ?? '/'}
                        search={ATTENTION_SEARCH[item.kind]}
                        className={`flex min-h-12 items-center gap-3 px-4 py-3 text-small font-medium transition-colors duration-150 hover:bg-surface-2 ${attentionTone(item)}`}
                        data-testid={`attn-${item.kind}`}
                      >
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full bg-current"
                        />
                        <span className="min-w-0 flex-1">
                          {attentionText(t, i18n.language, timeZone, item)}
                        </span>
                        <ChevronRightIcon className="size-4 text-base text-text-muted rtl:rotate-180" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>

          <aside className="contents lg:col-start-2 lg:flex lg:flex-col lg:gap-4">
            {readOnly || !can('sale.create') ? null : (
              <Link
                to="/sell"
                className="group relative order-1 flex min-h-24 items-center gap-4 overflow-hidden rounded-card border border-rail-border bg-rail p-4 text-rail-ink shadow-card transition-[filter,box-shadow] duration-150 hover:brightness-105 hover:shadow-card-hover active:brightness-95"
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -end-8 -top-12 size-40 rounded-full bg-rail-hover"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -bottom-16 end-16 size-32 rounded-full bg-accent/10"
                />
                <span className="relative flex size-12 shrink-0 items-center justify-center rounded-control bg-accent text-accent-ink">
                  <SellIcon />
                </span>
                <span className="relative min-w-0 flex-1">
                  <span className="block text-title font-semibold text-rail-ink">
                    {t('home.new_sale')}
                  </span>
                  <span className="block text-small text-rail-muted">
                    {t('home.new_sale_hint')}
                  </span>
                </span>
                <ChevronRightIcon className="size-4 relative text-title text-rail-active transition-transform duration-150 group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
              </Link>
            )}
            <div className="order-4">
              <RecentBillsCard data={data} timeText={timeText} />
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

const SECTION_LABEL = 'text-small font-semibold text-text-muted';

function GettingStarted({
  products,
  printer,
  hasSale,
  onDismiss,
}: {
  products: number;
  printer: boolean;
  hasSale: boolean;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const steps = [
    {
      done: products > 0,
      to: '/products/new' as const,
      title: t('home.step_products'),
      hint: t('home.step_products_hint'),
    },
    {
      done: printer,
      to: '/settings/printer' as const,
      title: t('home.step_printer'),
      hint: t('home.step_printer_hint'),
    },
    {
      done: hasSale,
      to: '/sell' as const,
      title: t('home.step_sale'),
      hint: t('home.step_sale_hint'),
    },
  ];
  const done = steps.filter((step) => step.done).length;
  const pending = steps
    .map((step, index) => ({ ...step, number: index + 1 }))
    .filter((step) => !step.done);

  if (pending.length === 0) return null;

  const progress = (done / steps.length) * 100;

  // Once the catalogue exists, the remaining setup is one optional step. A full
  // checklist card would outweigh the New sale hero; keep it as a compact strip.
  const step = pending[0];
  if (!step) return null;
  return (
    <section
      aria-labelledby="getting-started"
      data-testid="getting-started"
      className="rounded-card border border-divider bg-surface p-3 shadow-card"
    >
      <div className="flex items-center gap-2">
        <h2 id="getting-started" className="me-auto text-title font-semibold">
          {t('home.get_started')}
        </h2>
        <span className="text-small text-text-muted tabular-nums">
          {t('home.steps_progress', { done, total: steps.length })}
        </span>
        <button
          type="button"
          className="flex size-11 items-center justify-center rounded-control text-text-muted hover:bg-surface-2"
          aria-label={t('common.dismiss')}
          onClick={onDismiss}
        >
          <CloseIcon className="size-5 text-title leading-none" />
        </button>
      </div>
      <Link
        to={step.to}
        className="mt-2 flex min-h-11 items-center gap-3 rounded-control px-1 hover:bg-surface-2"
      >
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-small font-semibold text-text-muted"
        >
          {step.number}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-medium">{step.title}</p>
          <p className="text-small text-text-muted">{step.hint}</p>
        </div>
        <ChevronRightIcon className="size-4 text-title leading-none text-text-muted rtl:rotate-180" />
      </Link>
      <div
        role="progressbar"
        aria-label={t('home.steps_progress', {
          done,
          total: steps.length,
        })}
        aria-valuemin={0}
        aria-valuemax={steps.length}
        aria-valuenow={done}
        className="mt-2 h-1 overflow-hidden rounded-full bg-surface-2"
      >
        <div
          className="h-full rounded-full bg-success transition-[width] duration-200"
          style={{ width: `${progress}%` }}
        />
      </div>
    </section>
  );
}

function QuickActions({
  tiles,
  label,
  columns = 3,
}: {
  tiles: readonly QuickTile[];
  label: string;
  columns?: 2 | 3;
}) {
  const { t } = useTranslation();
  const grid =
    columns === 2
      ? 'grid gap-2 sm:grid-cols-2 xl:grid-cols-2'
      : 'grid gap-2 sm:grid-cols-2 xl:grid-cols-3';
  return (
    <section aria-labelledby={`${label}-heading`}>
      <h2 id={`${label}-heading`} className={`mb-2 ${SECTION_LABEL}`}>
        {t(label)}
      </h2>
      <ul className={grid}>
        {tiles.map((tile) => (
          <li key={tile.to + tile.label}>
            <Link
              to={tile.to}
              title={tile.keys ? `${t(tile.label)} (${tile.keys})` : undefined}
              className="group flex min-h-20 items-start gap-3 rounded-card border border-divider bg-surface p-3 text-start shadow-card transition-colors duration-150 hover:border-border-strong hover:bg-surface-2 hover:shadow-card-hover"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-control bg-primary-subtle text-primary-subtle-ink">
                <tile.Icon />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium">
                  {t(tile.label)}
                </span>
                <span className="mt-0.5 block text-small text-text-muted">
                  {t(tile.desc)}
                </span>
              </span>
              <ChevronRightIcon className="size-4 text-title text-text-muted rtl:rotate-180" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RegisterCard({
  data,
  cash,
  showCash,
  canClose,
  today,
  timeZone,
  hidden,
  onToggleHidden,
}: {
  data: HomeData;
  cash: number;
  showCash: boolean;
  canClose: boolean;
  today: string;
  timeZone: string;
  hidden: boolean;
  onToggleHidden: () => void;
}) {
  const { t, i18n } = useTranslation();
  const globalPrivacy = usePrivacyActive();
  const [creditOpen, setCreditOpen] = useState(false);
  const hasRefunds = data.today.refundCount > 0 || data.today.refunded > 0;
  const privacyActive = globalPrivacy || hidden;
  const lastSale = data.recent[0]?.sale;
  const lastWhen = lastSale
    ? formatTimestamp(
        Number(lastSale.created_at),
        i18n.language,
        timeZone,
        String(lastSale.business_date) === today ? 'time' : 'datetimeShort',
      )
    : null;
  const metrics = [
    {
      id: 'udhaar_given',
      label: t('home.udhaar_given'),
      value: <MoneyText paisa={data.today.udhaarGiven} />,
      testId: 'today-udhaar-given',
    },
    {
      id: 'udhaar_received',
      label: t('home.udhaar_received'),
      value: <MoneyText paisa={data.today.udhaarReceived} />,
      testId: 'today-udhaar-received',
    },
  ];
  return (
    <section
      aria-labelledby="register-heading"
      className="rounded-card border border-divider bg-surface p-4 shadow-card"
    >
      <div className="flex items-center gap-2">
        <h2 id="register-heading" className="text-title font-semibold">
          {t('home.todays_register')}
        </h2>
        <button
          type="button"
          data-testid="today-privacy-toggle"
          aria-label={hidden ? t('privacy.show') : t('privacy.hide')}
          aria-pressed={hidden}
          title={hidden ? t('privacy.show') : t('privacy.hide')}
          onClick={onToggleHidden}
          className="relative flex size-11 shrink-0 items-center justify-center rounded-control text-text-muted transition-colors duration-150 before:absolute before:-inset-1.5 before:content-[''] hover:bg-surface-2 hover:text-text aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink"
        >
          {hidden ? (
            <EyeOffIcon className="size-5" />
          ) : (
            <EyeIcon className="size-5" />
          )}
        </button>
        {lastWhen ? (
          <p className="ms-auto min-w-0 truncate text-small text-text-muted">
            {t('home.last_bill_label')}{' '}
            <bdi dir="ltr" className="tabular-nums">
              {lastWhen}
            </bdi>
          </p>
        ) : null}
      </div>
      <PrivacyProvider active={privacyActive}>
        <div className="mt-2 sm:mt-4" data-testid="today-sold">
          <div className="grid grid-cols-2 gap-x-2 gap-y-3 sm:grid-cols-3 sm:items-start sm:gap-x-6">
            <div className="@container min-w-0" data-testid="today-gross-sales">
              <p className="text-small text-text-muted">
                {t('home.sold_today')}
              </p>
              <div className="mt-1 flex flex-wrap items-end gap-x-3 gap-y-2">
                <p className="text-title font-semibold tabular-nums leading-none sm:text-figure">
                  <MoneyText paisa={data.today.grossSold} fit />
                </p>
                {data.today.bills > 0 ? (
                  <span className="inline-flex rounded-full bg-surface-2 px-2.5 py-1 text-small font-medium text-text-muted">
                    {t('home.bills_count', { count: data.today.bills })}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="@container min-w-0" data-testid="today-refunds">
              <p className="text-small text-text-muted">
                {t('home.refunds_today')}
              </p>
              <div className="mt-1 flex flex-wrap items-end gap-x-3 gap-y-2">
                <p
                  className={`text-title font-semibold tabular-nums leading-none sm:text-figure ${hasRefunds ? '' : 'text-text-muted'}`}
                >
                  <MoneyText paisa={data.today.refunded} fit />
                </p>
                {data.today.refundCount > 0 ? (
                  <span className="inline-flex rounded-full bg-surface-2 px-2.5 py-1 text-small font-medium text-text-muted">
                    {t('home.refunds_count', { count: data.today.refundCount })}
                  </span>
                ) : null}
              </div>
            </div>
            <div
              className="@container col-span-2 min-w-0 sm:col-span-1"
              data-testid="today-net-sales"
            >
              <p className="text-small text-text-muted">
                {t('home.net_sales')}
              </p>
              <div className="mt-1 flex flex-wrap items-end gap-x-3 gap-y-2">
                <p className="text-title font-semibold tabular-nums leading-none sm:text-figure">
                  <MoneyText paisa={data.today.sold} fit />
                </p>
              </div>
            </div>
          </div>
          {data.today.refundExcessMilli > 0 ? (
            <p
              role="status"
              data-testid="today-refund-excess"
              className="mt-2 text-small text-warning"
            >
              {t('home.refund_excess', {
                qty: qtyText(data.today.refundExcessMilli),
              })}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          className="mt-2 flex min-h-11 items-center gap-2 text-small font-medium text-primary sm:hidden"
          aria-expanded={creditOpen}
          onClick={() => setCreditOpen((value) => !value)}
        >
          <span>{t('home.credit_details')}</span>
          <ChevronRightIcon
            className={`size-4 ${creditOpen ? 'rotate-90' : 'rtl:rotate-180'}`}
          />
        </button>
        <div
          className={`${creditOpen ? 'grid' : 'hidden sm:grid'} grid-cols-2 gap-x-6 gap-y-3 border-t border-divider pt-3 sm:mt-4 sm:grid-cols-[1fr_1fr_auto]`}
        >
          {metrics.map((metric) => (
            <Metric
              key={metric.id}
              label={metric.label}
              value={metric.value}
              testId={metric.testId}
            />
          ))}
          <div
            className="col-span-2 flex items-baseline justify-between gap-3 sm:col-span-1 sm:block"
            data-testid="today-credit-bills"
          >
            <p className="text-small text-text-muted">
              {t('home.credit_bills')}
            </p>
            <p className="text-h2 font-semibold tabular-nums">
              {data.today.creditBills}
            </p>
          </div>
        </div>
        {showCash || canClose ? (
          <div className="-mx-4 -mb-4 mt-2 rounded-b-card bg-surface-2 px-4 pb-4 pt-3">
            {showCash ? (
              <div
                className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1"
                data-testid="today-cash"
              >
                <div className="min-w-0">
                  <p className="text-small text-text-muted">
                    {t('home.cash_drawer')}
                  </p>
                  <p className="mt-0.5 text-caption text-text-muted">
                    {t('home.cash_hint')}
                  </p>
                </div>
                <p className="text-title font-semibold tabular-nums">
                  <MoneyText paisa={cash} />
                </p>
              </div>
            ) : null}
            {canClose ? (
              <Link
                to="/day-close"
                className={`-mx-4 -mb-4 flex min-h-11 items-center justify-between rounded-b-card px-4 text-small font-medium text-primary transition-colors duration-150 hover:bg-surface ${
                  showCash ? 'mt-2' : ''
                }`}
              >
                <span>{t('home.day_close')}</span>
                <ChevronRightIcon className="size-4 rtl:rotate-180" />
              </Link>
            ) : null}
          </div>
        ) : null}
      </PrivacyProvider>
    </section>
  );
}

function RecentBillsCard({
  data,
  timeText,
}: {
  data: HomeData | undefined;
  timeText: (at: number) => string;
}) {
  const { t } = useTranslation();
  const recent = data?.recent ?? [];
  return (
    <section
      aria-labelledby="recent-heading"
      className="overflow-hidden rounded-card border border-divider bg-surface shadow-card"
    >
      <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
        <h2 id="recent-heading" className="me-auto text-title font-semibold">
          {t('home.recent_bills')}
        </h2>
        <Link
          to="/sales"
          className="-mx-1 inline-flex min-h-11 items-center px-1 text-small font-medium text-primary hover:underline"
        >
          {t('home.view_all')}
        </Link>
      </div>
      {data?.recent.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-surface-2 text-text-muted">
            <SalesIcon />
          </span>
          <p className="text-small text-text-muted">{t('home.no_bills')}</p>
        </div>
      ) : null}
      {recent.length > 0 ? (
        <ul className="divide-y divide-divider">
          {recent.map(({ sale, methods }) => (
            <li key={sale.id}>
              <Link
                to="/sales/$id"
                params={{ id: sale.id }}
                className="flex flex-col gap-1 px-4 py-3 transition-colors duration-150 hover:bg-surface-2"
              >
                <span className="flex items-center justify-between gap-2">
                  <bdi
                    dir="ltr"
                    className="font-sans tabular-nums text-small font-medium"
                  >
                    {String(sale.invoice_no)}
                  </bdi>
                  <span className="text-body font-semibold">
                    <MoneyText paisa={Number(sale.total)} />
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-2 text-small text-text-muted">
                  <bdi dir="ltr">{timeText(Number(sale.created_at))}</bdi>
                  {methods.map((m) => (
                    <span
                      key={m}
                      className="rounded-full bg-surface-2 px-2 py-0.5"
                    >
                      {t(paymentLabelKey(m))}
                    </span>
                  ))}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function attentionKey(kind: string): string {
  return kind === 'promises_due' ? 'promises' : kind;
}

function attentionTone(item: AttentionItem): string {
  if (item.kind === 'sync_stale')
    return item.severe ? 'text-danger' : 'text-warning';
  if (item.kind === 'clock_wrong' || item.kind === 'sync_pending_old')
    return 'text-warning';
  return '';
}

function attentionText(
  t: (key: string, opts?: Record<string, unknown>) => string,
  lang: string,
  timeZone: string,
  item: AttentionItem,
): string {
  switch (item.kind) {
    case 'day_not_closed': {
      const dates = item.dates
        .map((date) => formatBusinessDate(date, lang, timeZone, 'dateShort'))
        .join(', ');
      return item.dates.length === 1
        ? t('home.attn_day_not_closed', { date: dates })
        : t('home.attn_day_not_closed_many', {
            count: item.dates.length,
            dates,
          });
    }
    case 'post_close_sales': {
      const dates = item.dates
        .map((date) => formatBusinessDate(date, lang, timeZone, 'dateShort'))
        .join(', ');
      return t('home.attn_post_close_sales', { dates });
    }
    case 'sync_stale':
      return item.severe
        ? t('home.attn_sync_stale_severe', {
            days: Math.max(30 - item.days, 0),
          })
        : t('home.attn_sync_stale', { days: item.days });
    case 'sync_pending_old':
      return t('home.attn_sync_pending_old', {
        time: formatTimestamp(item.since, lang, timeZone, 'datetime'),
      });
    case 'clock_wrong':
      return t('home.attn_clock_wrong');
    default:
      return t(`home.attn_${attentionKey(item.kind)}`, { count: item.count });
  }
}
