import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SearchIcon, StoreIcon } from '../components/icons.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { searchInputClass, searchWrapperClass } from '../components/search.ts';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { listTenants, useAdminQuery } from './api.ts';
import {
  adminHref,
  formatCount,
  formatWhen,
  knownStatuses,
  readAdminFilter,
  statusLabelKey,
  writeAdminFilter,
} from './format.ts';
import type { TenantListItem } from './types.ts';
import {
  AdminErrorState,
  MeterBar,
  Panel,
  primaryBtn,
  quietBtn,
  RefreshError,
  StatusBadge,
} from './ui.tsx';

const PAGE_SIZE = 20;

type TenantsFilter = { search: string; status: string; page: number };
const KNOWN_TENANT_STATUSES = new Set<string>(knownStatuses());

function validateTenantsFilter(raw: unknown): TenantsFilter {
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const search = typeof obj.search === 'string' ? obj.search : '';
  const status =
    typeof obj.status === 'string' && KNOWN_TENANT_STATUSES.has(obj.status)
      ? obj.status
      : '';
  const page =
    typeof obj.page === 'number' && Number.isInteger(obj.page) && obj.page >= 1
      ? obj.page
      : 1;
  return { search, status, page };
}

export function TenantsPage() {
  const { t, i18n } = useTranslation();
  const query = useAdminQuery('tenants', listTenants);
  const [filter, setFilter] = useState<TenantsFilter>(() =>
    readAdminFilter('tenants', validateTenantsFilter),
  );
  useEffect(() => {
    writeAdminFilter('tenants', filter);
  }, [filter]);
  const updateFilter = (patch: Partial<TenantsFilter>) =>
    setFilter((prev) => ({ ...prev, ...patch }));
  const { search, status, page } = filter;
  const setSearch = (next: string) => updateFilter({ search: next, page: 1 });
  const setStatus = (next: string) => updateFilter({ status: next, page: 1 });
  const setPage = (next: number) => updateFilter({ page: next });
  const lang = i18n.language;
  const wide = useMediaQuery('(min-width: 768px)');
  if (query.data === null) {
    return query.error !== null ? (
      <AdminErrorState message={query.error} onRetry={query.reload} />
    ) : (
      <p className="sr-only">{t('common.loading')}</p>
    );
  }
  const tenants = query.data.tenants;
  const needle = search.trim().toLowerCase();
  const filtered = tenants.filter((tenant) => {
    if (status !== '' && tenant.status !== status) return false;
    if (needle === '') return true;
    return (
      tenant.display_name.toLowerCase().includes(needle) ||
      tenant.slug.toLowerCase().includes(needle)
    );
  });
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const shown = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const filtering = needle !== '' || status !== '';
  const clear = () => {
    updateFilter({ search: '', status: '', page: 1 });
  };

  return (
    <div className="flex flex-col gap-5">
      <RefreshError message={query.error} />
      <PageHeader
        icon={<StoreIcon />}
        title={t('admin.tenants_title')}
        subtitle={t('admin.tenants_subtitle')}
        actions={
          <a href={adminHref('/admin/tenants/new')} className={primaryBtn}>
            {t('admin.new_shop')}
          </a>
        }
      />

      <Panel bodyClassName="p-0">
        <div className="flex flex-wrap items-end gap-3 border-b border-divider p-3">
          <label className={`${searchWrapperClass} min-w-56 flex-1`}>
            <SearchIcon />
            <span className="sr-only">{t('admin.search_shops')}</span>
            <input
              type="search"
              className={searchInputClass}
              placeholder={t('admin.search_shops_placeholder')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <label className="flex items-center gap-2 text-small">
            <span className="text-text-muted">{t('admin.filter_status')}</span>
            <select
              className="h-11 rounded-control border border-border-strong bg-surface px-2 text-text"
              value={status}
              onChange={(event) => setStatus(event.target.value)}
            >
              <option value="">{t('admin.all_statuses')}</option>
              {knownStatuses().map((item) => (
                <option key={item} value={item}>
                  {t(statusLabelKey(item))}
                </option>
              ))}
            </select>
          </label>
          {filtering ? (
            <button type="button" className={quietBtn} onClick={clear}>
              {t('admin.clear_filters')}
            </button>
          ) : null}
          <p className="ms-auto self-center text-small text-text-muted tabular-nums">
            {t('admin.shops_count', {
              count: formatCount(filtered.length, lang),
            })}
          </p>
        </div>

        {tenants.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-primary-subtle text-primary-subtle-ink">
              <StoreIcon />
            </span>
            <p className="font-medium">{t('admin.empty_tenants')}</p>
            <a href={adminHref('/admin/tenants/new')} className={primaryBtn}>
              {t('admin.new_shop')}
            </a>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <p className="font-medium">{t('admin.no_match')}</p>
            <button type="button" className={quietBtn} onClick={clear}>
              {t('admin.clear_filters')}
            </button>
          </div>
        ) : (
          <>
            {wide ? null : (
              <ul className="flex flex-col divide-y divide-divider">
                {shown.map((tenant) => (
                  <li key={tenant.id}>
                    <a
                      href={adminHref(`/admin/tenants/${tenant.id}`)}
                      className="flex flex-col gap-2 p-4 hover:bg-surface-2/60"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium">
                            {tenant.display_name}
                          </p>
                          <p className="truncate font-mono text-small text-text-muted">
                            {tenant.slug}
                          </p>
                        </div>
                        <StatusBadge status={tenant.status} />
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-small text-text-muted">
                        <span>
                          {t('admin.col_devices')}: {tenant.devices}
                        </span>
                        <span>
                          {t('admin.col_last_seen')}:{' '}
                          {tenant.last_seen_at === null
                            ? t('admin.never')
                            : formatWhen(tenant.last_seen_at, lang)}
                        </span>
                        <span>
                          {t('admin.col_setup')}:{' '}
                          {tenant.setup_completed
                            ? t('admin.setup_done')
                            : t('admin.setup_pending')}
                        </span>
                      </div>
                      <WriteMeter tenant={tenant} lang={lang} />
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {wide ? (
              <div className="relative">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[880px] text-start text-small">
                    <caption className="sr-only">
                      {t('admin.tenants_title')}
                    </caption>
                    <thead className="border-b border-divider bg-surface-2 text-text-muted">
                      <tr>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-medium"
                        >
                          {t('admin.col_name')}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-medium"
                        >
                          {t('admin.col_status')}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-medium"
                        >
                          {t('admin.col_devices')}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-medium"
                        >
                          {t('admin.col_last_seen')}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-medium"
                        >
                          {t('admin.col_setup')}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-medium"
                        >
                          {t('admin.col_writes')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((tenant) => {
                        return (
                          <tr
                            key={tenant.id}
                            className="border-b border-divider last:border-b-0 hover:bg-surface-2/60"
                          >
                            <td className="px-4 py-3">
                              <a
                                href={adminHref(`/admin/tenants/${tenant.id}`)}
                                className="group inline-flex min-h-11 min-w-0 flex-col justify-center"
                              >
                                <span className="truncate font-medium text-text group-hover:text-primary">
                                  {tenant.display_name}
                                </span>
                                <span className="font-mono text-small text-text-muted">
                                  {tenant.slug}
                                </span>
                              </a>
                            </td>
                            <td className="px-4 py-3">
                              <StatusBadge status={tenant.status} />
                            </td>
                            <td className="px-4 py-3 text-start tabular-nums">
                              {formatCount(tenant.devices, lang)}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              {tenant.last_seen_at === null
                                ? t('admin.never')
                                : formatWhen(tenant.last_seen_at, lang)}
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex items-center gap-1.5 ${
                                  tenant.setup_completed
                                    ? 'text-success-subtle-ink'
                                    : 'text-text-muted'
                                }`}
                              >
                                <span
                                  aria-hidden="true"
                                  className={`size-1.5 rounded-full ${
                                    tenant.setup_completed
                                      ? 'bg-success'
                                      : 'bg-border-strong'
                                  }`}
                                />
                                {tenant.setup_completed
                                  ? t('admin.setup_done')
                                  : t('admin.setup_pending')}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              <WriteMeter tenant={tenant} lang={lang} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 end-0 w-10 bg-linear-to-l from-surface to-transparent rtl:bg-linear-to-r lg:hidden"
                />
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider px-4 py-3">
              <p className="text-small text-text-muted tabular-nums">
                {t('admin.page_of', {
                  page: formatCount(current, lang),
                  pages: formatCount(pages, lang),
                })}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={quietBtn}
                  disabled={current <= 1}
                  onClick={() => setPage(current - 1)}
                >
                  {t('admin.prev')}
                </button>
                <button
                  type="button"
                  className={quietBtn}
                  disabled={current >= pages}
                  onClick={() => setPage(current + 1)}
                >
                  {t('admin.next')}
                </button>
              </div>
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}

function WriteMeter({
  tenant,
  lang,
}: {
  tenant: TenantListItem;
  lang: string;
}) {
  const { t } = useTranslation();
  const budget = tenant.daily_write_budget;
  const blocked = budget <= 0;
  const hot = !blocked && tenant.today.rows_written >= budget;
  const warn = !blocked && !hot && tenant.today.rows_written >= 0.8 * budget;
  let tone = 'var(--color-primary)';
  if (blocked) tone = 'var(--color-danger)';
  else if (warn) tone = 'var(--color-warning)';
  else if (hot) tone = 'var(--color-danger)';
  const limit = blocked ? 1 : budget;
  const percent = blocked
    ? 0
    : Math.round((tenant.today.rows_written / limit) * 100);
  const valueText = blocked
    ? t('admin.writes_blocked')
    : t('admin.writes_bar', {
        written: formatCount(tenant.today.rows_written, lang),
        budget: formatCount(budget, lang),
      });
  return (
    <div>
      <MeterBar
        label={valueText}
        valueText={valueText}
        value={blocked ? 1 : tenant.today.rows_written}
        max={limit}
        tone={tone}
        className="max-w-28"
      />
      <p className="mt-1 text-small text-text-muted tabular-nums">
        {blocked ? valueText : `${valueText} · ${percent}%`}
      </p>
    </div>
  );
}
