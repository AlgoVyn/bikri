import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
  tableHeadClass,
} from '../components/classes.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { SearchIcon, UdhaarIcon } from '../components/icons.tsx';
import { ListPager } from '../components/ListPager.tsx';
import { ListSurface } from '../components/ListSurface.tsx';
import { Metric } from '../components/Metric.tsx';
import { MoneyText, useDisplayMoney } from '../components/MoneyText.tsx';
import { PageActions } from '../components/PageActions.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { SortDirectionButton, SortHeader } from '../components/SortHeader.tsx';
import { searchInputClass, searchWrapperClass } from '../components/search.ts';
import { customerContactName } from '../data/customers.ts';
import { getDb } from '../data/db.ts';
import {
  type CustomerFilter,
  type CustomerSort,
  customersCsv,
  defaultCustomerSortDirection,
  filterCustomerList,
  loadCustomerMonthPayments,
  loadCustomerRows,
  refreshPromises,
} from '../data/udhaar.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { downloadText } from '../lib/download.ts';
import { plainKey, useHotkey } from '../lib/hotkeys.ts';
import { rememberListScroll } from '../lib/listScroll.ts';
import { type SortDirection, toggleSortDirection } from '../lib/sort.ts';
import {
  ageLabel,
  balanceLabel,
  balanceTone,
  dateText,
  limitPercent,
} from '../lib/udhaarFormat.ts';
import { useSearchHotkey } from '../lib/useSearchHotkey.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useListFilters } from '../state/listFilters.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { CustomerDialog } from './CustomerDialog.tsx';

const selectClass =
  'h-11 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-text';

const PAGE = 50;

const CUSTOMER_GRID =
  'grid grid-cols-2 items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,1fr)] sm:gap-3';

/** Customers list (screens/12). */
export function UdhaarList({
  initialFilter,
  embedded = false,
  detailOpen = false,
  selectedId,
}: {
  initialFilter?: CustomerFilter;
  embedded?: boolean;
  detailOpen?: boolean;
  selectedId?: string;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const money = useDisplayMoney();
  const { can, staff } = useCurrentStaff();
  const readOnly = useReadOnly();
  const canEditPromises = can('party.edit');
  const { query, filter, sort, direction, page } = useListFilters(
    (s) => s.udhaar,
  );
  const setUdhaar = useListFilters((s) => s.setUdhaar);
  const setQuery = (next: string) => setUdhaar({ query: next });
  const setFilter = (next: CustomerFilter) => setUdhaar({ filter: next });
  const setDirection = (
    next: SortDirection | ((current: SortDirection) => SortDirection),
  ) => {
    const resolved =
      typeof next === 'function'
        ? next(useListFilters.getState().udhaar.direction)
        : next;
    setUdhaar({ direction: resolved });
  };
  const setPage = (next: number) => setUdhaar({ page: next });
  const deferredQuery = useDeferredValue(query);
  const [newOpen, setNewOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  useEffect(() => {
    if (!initialFilter) return;
    setUdhaar({ query: '', filter: initialFilter, page: 0 });
    void navigate({ to: '/udhaar', search: {}, replace: true });
  }, [initialFilter, setUdhaar, navigate]);

  const timeZone = useShopTimeZone();
  const { today } = useBusinessDates(timeZone);
  useEffect(() => {
    if (!canEditPromises) return;
    void refreshPromises(getDb(), {
      today,
      actor: staff?.id ?? null,
    }).catch(() => undefined);
  }, [canEditPromises, staff?.id, today]);

  // The directory and the month's payments are separate live queries: a cash sale
  // must not make the customer list re-read every balance.
  const rows = useLiveQuery(() => loadCustomerRows(getDb()), []);
  const payments = useLiveQuery(
    () => loadCustomerMonthPayments(getDb(), today),
    [today],
  );
  const receivedThisMonth = useMemo(
    () =>
      (payments ?? []).reduce(
        (sum, payment) => sum + Number(payment.amount ?? 0),
        0,
      ),
    [payments],
  );
  const filtered = useMemo(
    () =>
      rows
        ? filterCustomerList(
            { rows, payments: [] },
            {
              query: deferredQuery,
              filter,
              sort,
              direction,
              today,
            },
          )
        : undefined,
    [rows, deferredQuery, filter, sort, direction, today],
  );
  const data = useMemo(
    () => (filtered ? { ...filtered, receivedThisMonth } : undefined),
    [filtered, receivedThisMonth],
  );

  const searchRef = useRef<HTMLInputElement>(null);
  // A new filter starts from the first page again, without wiping restored page on mount.
  const udhaarFilterKey = JSON.stringify([
    deferredQuery,
    filter,
    sort,
    direction,
  ]);
  const prevUdhaarFilterKey = useRef(udhaarFilterKey);
  useEffect(() => {
    if (prevUdhaarFilterKey.current === udhaarFilterKey) return;
    prevUdhaarFilterKey.current = udhaarFilterKey;
    setUdhaar({ page: 0 });
  }, [udhaarFilterKey, setUdhaar]);
  const pageCount = Math.max(1, Math.ceil((data?.rows.length ?? 0) / PAGE));
  useEffect(() => {
    if (data && page > pageCount - 1) {
      setUdhaar({ page: Math.max(0, pageCount - 1) });
    }
  }, [data, page, pageCount, setUdhaar]);
  const pageRows = data?.rows.slice(page * PAGE, (page + 1) * PAGE) ?? [];

  useHotkey(plainKey('n'), () => setNewOpen(true), {
    enabled: can('party.edit') && !readOnly,
  });
  useSearchHotkey(searchRef);
  const activeFilterCount =
    (filter === 'all' ? 0 : 1) +
    (sort === 'balance' && direction === 'desc' ? 0 : 1);
  const filters: CustomerFilter[] = [
    'all',
    'owes',
    'over_limit',
    'in_credit',
    'promise_due',
  ];
  const sorts: CustomerSort[] = [
    'balance',
    'oldest',
    'name',
    'activity',
    'limit',
    'promise',
  ];
  const applySort = (next: CustomerSort) => {
    if (next === sort) {
      setDirection(toggleSortDirection);
      return;
    }
    setUdhaar({
      sort: next,
      direction: defaultCustomerSortDirection(next),
    });
  };
  const changeSort = (next: CustomerSort) => {
    setUdhaar({
      sort: next,
      direction: defaultCustomerSortDirection(next),
    });
  };
  const exportCsv = () => {
    if (!data) return;
    downloadText('bikri-udhaar.csv', customersCsv(data.rows, timeZone));
  };

  return (
    <div
      className={
        embedded ? 'flex min-w-0 flex-col gap-3' : pageClass('standard')
      }
    >
      <PageHeader
        icon={<UdhaarIcon />}
        title={t('office.udhaar.title')}
        subtitle={t('office.udhaar.subtitle')}
        headingLevel={detailOpen ? 'h2' : 'h1'}
        hideTitleOnPhone
        actions={
          <PageActions
            primary={
              can('party.edit') &&
              !detailOpen &&
              (Boolean(readOnly) || !data || data.rows.length > 0) ? (
                <button
                  type="button"
                  className={`${buttonPrimary} gap-2`}
                  disabled={readOnly}
                  onClick={() => setNewOpen(true)}
                >
                  {t('office.udhaar.new_customer')}
                </button>
              ) : undefined
            }
            secondary={
              <>
                <Link to="/udhaar/chase" className={buttonQuiet}>
                  {t('office.udhaar.chase_list')}
                </Link>
                {can('export.data') ? (
                  <button
                    type="button"
                    className={buttonQuiet}
                    disabled={!data || data.rows.length === 0}
                    onClick={exportCsv}
                  >
                    {t('office.udhaar.export_csv')}
                  </button>
                ) : null}
              </>
            }
            more={[
              {
                label: t('office.udhaar.chase_list'),
                to: '/udhaar/chase',
                mobileOnly: true,
              },
              ...(can('export.data')
                ? [
                    {
                      label: t('office.udhaar.export_csv'),
                      mobileOnly: true,
                      disabled: !data || data.rows.length === 0,
                      onSelect: exportCsv,
                    },
                  ]
                : []),
            ]}
          />
        }
      />

      <ListSurface
        summary={
          data ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Metric
                testId="udhaar-total"
                className="col-span-2 sm:col-span-1"
                label={t('office.udhaar.total_owed')}
                value={<MoneyText paisa={data.totalOwed} />}
              />
              <Metric
                testId="udhaar-owing"
                label={t('office.udhaar.customers_owing')}
                value={String(data.owingCount)}
              />
              <Metric
                label={t('office.udhaar.received_this_month')}
                value={<MoneyText paisa={data.receivedThisMonth} />}
              />
            </div>
          ) : undefined
        }
        toolbar={
          <search className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-0 flex-[2_1_14rem] flex-col">
              <span className="mb-1 text-small">
                {t('office.udhaar.search')}
              </span>
              <span className={searchWrapperClass}>
                <SearchIcon />
                <input
                  ref={searchRef}
                  type="search"
                  autoComplete="off"
                  className={searchInputClass}
                  placeholder={t('office.udhaar.search_placeholder')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </span>
            </label>
            <button
              type="button"
              className={`${buttonQuiet} gap-2 self-end sm:hidden`}
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((open) => !open)}
            >
              {t('common.filters')}
              {activeFilterCount > 0 ? (
                <span className="rounded-full bg-primary px-1.5 text-small text-primary-ink">
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
            <div
              className={
                filtersOpen
                  ? 'flex w-full flex-wrap items-end gap-2'
                  : 'hidden sm:flex sm:flex-wrap sm:items-end sm:gap-2'
              }
            >
              <label className="flex flex-col">
                <span className="mb-1 text-small">
                  {t('office.udhaar.filter')}
                </span>
                <select
                  className={selectClass}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value as CustomerFilter)}
                >
                  {filters.map((value) => (
                    <option key={value} value={value}>
                      {t(`office.udhaar.filter_${value}`)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex flex-col">
                <span className="mb-1 text-small">
                  {t('office.udhaar.sort')}
                </span>
                <div className="flex gap-1">
                  <select
                    aria-label={t('office.udhaar.sort')}
                    className={selectClass}
                    value={sort}
                    onChange={(e) => changeSort(e.target.value as CustomerSort)}
                  >
                    {sorts.map((value) => (
                      <option key={value} value={value}>
                        {t(`office.udhaar.sort_${value}`)}
                      </option>
                    ))}
                  </select>
                  <SortDirectionButton
                    direction={direction}
                    onToggle={() => setDirection(toggleSortDirection)}
                    testId="udhaar-sort-direction"
                  />
                </div>
              </div>
            </div>
          </search>
        }
      >
        {data && data.rows.length === 0 ? (
          <EmptyState
            variant="plain"
            icon={<UdhaarIcon />}
            message={
              query || filter !== 'all'
                ? t('office.udhaar.no_match')
                : t('office.udhaar.no_customers')
            }
            actionLabel={
              query || filter !== 'all'
                ? t('common.clear_filters')
                : can('party.edit') && !readOnly
                  ? t('office.udhaar.new_customer')
                  : undefined
            }
            onAction={
              query || filter !== 'all'
                ? () => {
                    setQuery('');
                    setFilter('all');
                  }
                : can('party.edit') && !readOnly
                  ? () => setNewOpen(true)
                  : undefined
            }
          />
        ) : null}

        {data && data.rows.length > 0 ? (
          <>
            <ul className="flex flex-col divide-y divide-divider">
              <li
                className={`${CUSTOMER_GRID} ${tableHeadClass} sticky top-topbar z-10 hidden border-s-2 border-b border-s-transparent border-divider px-3 py-2 lg:top-0 sm:grid`}
                data-testid="udhaar-list-header"
                data-list-sticky=""
              >
                <SortHeader
                  label={t('office.udhaar.col_customer')}
                  active={sort === 'name'}
                  direction={direction}
                  onClick={() => applySort('name')}
                />
                <SortHeader
                  label={t('office.udhaar.balance')}
                  active={sort === 'balance'}
                  direction={direction}
                  onClick={() => applySort('balance')}
                />
                <SortHeader
                  label={t('office.udhaar.sort_oldest')}
                  active={sort === 'oldest'}
                  direction={direction}
                  onClick={() => applySort('oldest')}
                />
                <SortHeader
                  label={t('office.udhaar.credit_limit')}
                  active={sort === 'limit'}
                  direction={direction}
                  onClick={() => applySort('limit')}
                />
                <SortHeader
                  label={t('office.udhaar.promise')}
                  active={sort === 'promise'}
                  direction={direction}
                  onClick={() => applySort('promise')}
                />
              </li>
              {pageRows.map((row) => {
                const contact = customerContactName(row.customer);
                const percent = limitPercent(
                  row.balance,
                  row.customer.credit_limit === null ||
                    row.customer.credit_limit === undefined
                    ? null
                    : Number(row.customer.credit_limit),
                );
                return (
                  <li key={row.customer.id}>
                    <Link
                      to="/udhaar/$customerId"
                      params={{ customerId: row.customer.id }}
                      resetScroll={false}
                      onClick={rememberListScroll}
                      aria-current={
                        row.customer.id === selectedId ? 'page' : undefined
                      }
                      className={`${CUSTOMER_GRID} min-h-16 border-s-2 px-3 py-2 transition-colors duration-150 focus-visible:outline-offset-[-2px] hover:bg-surface-2 ${row.customer.id === selectedId ? 'border-s-primary bg-primary-subtle' : 'border-s-transparent'}`}
                    >
                      <span className="col-span-2 min-w-0 sm:col-span-1">
                        <span
                          dir="auto"
                          className="line-clamp-2 break-words font-medium"
                        >
                          {String(row.customer.name)}
                        </span>
                        {contact ? (
                          <span
                            dir="auto"
                            className="block truncate text-small text-text-muted"
                          >
                            {contact}
                          </span>
                        ) : null}
                        <span
                          dir="ltr"
                          className="block text-small text-text-muted"
                        >
                          {String(row.customer.phone ?? '')}
                        </span>
                      </span>
                      <span className="min-w-0 text-start">
                        {row.balance === 0 ? (
                          <span className="block whitespace-nowrap font-semibold text-text-muted">
                            {t('office.udhaar.settled')}
                          </span>
                        ) : (
                          <>
                            <span
                              className={`block whitespace-nowrap font-semibold ${balanceTone(row.balance)}`}
                            >
                              {row.balance > 0 ? (
                                <span className="sr-only">
                                  {balanceLabel(t, row.balance, money)}
                                </span>
                              ) : null}
                              <span
                                aria-hidden={row.balance > 0 ? true : undefined}
                              >
                                <MoneyText paisa={row.balance} />
                              </span>
                            </span>
                            {row.balance < 0 ? (
                              <span className="block text-small text-success-subtle-ink">
                                {t('office.udhaar.in_credit_label')}
                              </span>
                            ) : null}
                          </>
                        )}
                      </span>
                      <span className="min-w-0 text-small text-text-muted max-sm:text-start">
                        <span className="sm:hidden">
                          {t('office.udhaar.sort_oldest')} ·{' '}
                        </span>
                        {ageLabel(t, row.oldestUnpaidAt) || '—'}
                      </span>
                      <span className="col-span-2 min-w-0 sm:col-span-1">
                        {percent !== null ? (
                          <>
                            <span
                              className="mb-1 block h-1.5 overflow-hidden rounded-full bg-surface-2"
                              role="img"
                              aria-label={t('office.udhaar.limit_bar', {
                                percent,
                              })}
                            >
                              <span
                                className={`block h-full ${percent >= 100 ? 'bg-danger' : percent >= 80 ? 'bg-warning' : 'bg-primary'}`}
                                style={{ width: `${percent}%` }}
                              />
                            </span>
                            <span className="flex flex-wrap items-center gap-1 text-small text-text-muted">
                              <span className="tabular-nums">{percent}%</span>
                              <span aria-hidden="true">·</span>
                              <MoneyText
                                paisa={Number(row.customer.credit_limit ?? 0)}
                              />
                              {percent >= 100 ? (
                                <span className="text-danger">
                                  · {t('office.udhaar.over_limit')}
                                </span>
                              ) : percent >= 80 ? (
                                <span className="text-warning">
                                  · {t('office.udhaar.near_limit')}
                                </span>
                              ) : null}
                            </span>
                          </>
                        ) : (
                          <span className="text-small text-text-muted">
                            {t('office.udhaar.no_limit')}
                          </span>
                        )}
                      </span>
                      {row.promise ? (
                        <span className="col-span-2 min-w-0 text-small text-text-muted sm:col-span-1">
                          <span
                            className={`inline-flex max-w-full items-center rounded-full px-2 py-0.5 ${
                              String(row.promise.promised_on) <= today
                                ? 'bg-warning-subtle text-warning-subtle-ink'
                                : 'border border-divider'
                            }`}
                          >
                            <span className="truncate">
                              {dateText(
                                String(row.promise.promised_on),
                                i18n.language,
                                timeZone,
                              )}
                            </span>
                          </span>
                        </span>
                      ) : (
                        <span className="hidden text-small text-text-muted sm:block">
                          —
                        </span>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
            <ListPager page={page} pageCount={pageCount} onPage={setPage} />
          </>
        ) : null}
      </ListSurface>

      <CustomerDialog open={newOpen} onOpenChange={setNewOpen} />
    </div>
  );
}
