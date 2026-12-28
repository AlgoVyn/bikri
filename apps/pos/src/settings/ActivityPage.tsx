import { businessDate } from '@bikri/core';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonQuiet } from '../components/classes.ts';
import { DateField } from '../components/DateField.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { ClockIcon } from '../components/icons.tsx';
import { ListPager } from '../components/ListPager.tsx';
import { getDb } from '../data/db.ts';
import { clampReportRange } from '../data/reportRange.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import {
  AUDIT_ACTIONS,
  type AuditFilters,
  auditCsv,
  filterAuditRows,
  loadAuditRows,
} from '../data/settings.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { downloadText } from '../lib/download.ts';
import { addDays, longDate, timeText } from '../lib/reportFormat.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import {
  defaultActivityFilters,
  useListFilters,
} from '../state/listFilters.ts';
import { SettingsGuard } from './Guard.tsx';
import { SettingsPageLayout } from './Layout.tsx';

const field =
  'h-11 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-text';

const PAGE = 100;

/** Activity viewer over audit_log (screens/17). */
export function ActivityPage() {
  return (
    <AreaStrings area="office">
      <SettingsGuard permission="settings.shop">
        <ActivityContent />
      </SettingsGuard>
    </AreaStrings>
  );
}

function ActivityContent() {
  const { t, i18n } = useTranslation();
  const { can } = useCurrentStaff();
  const timeZone = useShopTimeZone();
  // The shop's business date, not the device's Karachi date (13 §3).
  const today = businessDate(Date.now(), timeZone);
  const stored = useListFilters((s) => s.activity);
  const setActivity = useListFilters((s) => s.setActivity);
  const defaultFrom = addDays(today, -29);
  const rawTo = stored.to ?? today;
  let rawFrom = stored.from ?? defaultFrom;
  if (rawFrom > rawTo) rawFrom = rawTo;
  // Activity queries the indexed audit range, not per-day buckets, so it does not
  // need to be clamped to the shop's first business day; clamping there reset pagination
  // and showed a false active filter for shops younger than 30 days.
  const clamped = clampReportRange(
    { from: rawFrom, to: rawTo },
    null,
    today,
  ).range;
  const from = clamped.from;
  const to = clamped.to;
  const page = stored.page;
  const filters: AuditFilters = useMemo(
    () => ({
      from,
      to,
      action: stored.action || undefined,
      staffId: stored.staffId || undefined,
      deviceId: stored.deviceId || undefined,
    }),
    [from, to, stored.action, stored.staffId, stored.deviceId],
  );
  const options = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const db = getDb();
        const staff = (await db.staff.toArray()).filter(
          (row) => !row.deleted_at,
        );
        const devices = await db.devices.toArray();
        return {
          staff: staff.sort((a, b) =>
            String(a.name).localeCompare(String(b.name)),
          ),
          devices: devices.sort((a, b) =>
            String(a.name).localeCompare(String(b.name)),
          ),
        };
      }, undefined),
    [],
  );
  useEffect(() => {
    if (!options) return;
    const patch: { staffId?: string; deviceId?: string } = {};
    if (stored.staffId && !options.staff.some((s) => s.id === stored.staffId)) {
      patch.staffId = '';
    }
    if (
      stored.deviceId &&
      !options.devices.some((d) => d.id === stored.deviceId)
    ) {
      patch.deviceId = '';
    }
    if (patch.staffId !== undefined || patch.deviceId !== undefined) {
      setActivity(patch);
    }
  }, [options, stored.staffId, stored.deviceId, setActivity]);
  const auditRows = useLiveQuery(
    () =>
      safeDbQuery(
        () => loadAuditRows(getDb(), filters.from, filters.to),
        undefined,
      ),
    [filters.from, filters.to],
  );
  const rows = useMemo(
    () => (auditRows ? filterAuditRows(auditRows, filters) : undefined),
    [auditRows, filters],
  );
  const update = (patch: Partial<AuditFilters>) =>
    setActivity({
      ...('from' in patch ? { from: patch.from ?? null } : {}),
      ...('to' in patch ? { to: patch.to ?? null } : {}),
      ...('action' in patch ? { action: patch.action ?? '' } : {}),
      ...('staffId' in patch ? { staffId: patch.staffId ?? '' } : {}),
      ...('deviceId' in patch ? { deviceId: patch.deviceId ?? '' } : {}),
    });
  const setPage = (next: number) => setActivity({ page: next });
  const activityFilterKey = JSON.stringify([
    from,
    to,
    stored.action,
    stored.staffId,
    stored.deviceId,
  ]);
  const prevActivityFilterKey = useRef(activityFilterKey);
  useEffect(() => {
    if (prevActivityFilterKey.current === activityFilterKey) return;
    prevActivityFilterKey.current = activityFilterKey;
    setActivity({ page: 0 });
  }, [activityFilterKey, setActivity]);
  const pageCount = Math.max(1, Math.ceil((rows?.length ?? 0) / PAGE));
  useEffect(() => {
    if (rows !== undefined && page > pageCount - 1) {
      setActivity({ page: Math.max(0, pageCount - 1) });
    }
  }, [rows, page, pageCount, setActivity]);
  const [expanded, setExpanded] = useState(false);
  const filterCount = [
    filters.action,
    filters.staffId,
    filters.deviceId,
    rawFrom !== defaultFrom || rawTo !== today,
  ].filter(Boolean).length;
  const pageRows = rows?.slice(page * PAGE, (page + 1) * PAGE) ?? [];
  return (
    <SettingsPageLayout title={t('office.activity.title')} icon={<ClockIcon />}>
      <div className="rounded-card border border-divider bg-surface">
        <div className="border-b border-divider p-3">
          <div className="flex flex-col gap-2 md:hidden">
            <span className="text-small text-text-muted">
              {longDate(from, i18n.language)} – {longDate(to, i18n.language)}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                className={`${buttonQuiet} flex-1`}
                type="button"
                aria-expanded={expanded}
                aria-controls="activity-filters"
                onClick={() => setExpanded(!expanded)}
              >
                {t('common.filters')}
                {filterCount ? ` (${filterCount})` : null}
              </button>
              {can('export.data') ? (
                <button
                  type="button"
                  className={`${buttonQuiet} flex-1`}
                  disabled={!rows || rows.length === 0}
                  onClick={() =>
                    rows &&
                    downloadText('bikri-activity.csv', auditCsv(rows, timeZone))
                  }
                >
                  {t('office.activity.export_csv')}
                </button>
              ) : null}
            </div>
          </div>
          <div
            id="activity-filters"
            className={`grid gap-2 sm:grid-cols-2 lg:grid-cols-5 ${expanded ? 'max-md:mt-2' : 'max-md:hidden'}`}
          >
            <DateField
              label={t('office.activity.from')}
              value={rawFrom}
              max={rawTo}
              onChange={(value) => {
                if (value) update({ from: value });
              }}
            />
            <DateField
              label={t('office.activity.to')}
              value={rawTo}
              min={rawFrom}
              max={today}
              onChange={(value) => {
                if (value) update({ to: value });
              }}
            />
            <label className="flex flex-col gap-1 text-small">
              {t('office.activity.action')}
              <select
                className={field}
                value={filters.action ?? ''}
                onChange={(event) =>
                  update({ action: event.target.value || undefined })
                }
              >
                <option value="">{t('office.activity.all_actions')}</option>
                {AUDIT_ACTIONS.map((action) => (
                  <option key={action} value={action}>
                    {t(`office.activity.action_${action}`, {
                      defaultValue: action,
                    })}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.activity.staff')}
              <select
                className={field}
                value={filters.staffId ?? ''}
                onChange={(event) =>
                  update({ staffId: event.target.value || undefined })
                }
              >
                <option value="">{t('office.activity.all_staff')}</option>
                {options?.staff.map((row) => (
                  <option key={row.id} value={row.id}>
                    {String(row.name)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.activity.device')}
              <select
                className={field}
                value={filters.deviceId ?? ''}
                onChange={(event) =>
                  update({ deviceId: event.target.value || undefined })
                }
              >
                <option value="">{t('office.activity.all_devices')}</option>
                {options?.devices.map((row) => (
                  <option key={row.id} value={row.id}>
                    {String(row.name ?? row.code ?? '')}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {can('export.data') ? (
            <div className="mt-2 hidden justify-end md:flex">
              <button
                type="button"
                className={buttonQuiet}
                disabled={!rows || rows.length === 0}
                onClick={() =>
                  rows &&
                  downloadText('bikri-activity.csv', auditCsv(rows, timeZone))
                }
              >
                {t('office.activity.export_csv')}
              </button>
            </div>
          ) : null}
        </div>
        {rows && rows.length === 0 ? (
          <EmptyState
            variant="plain"
            icon={<ClockIcon />}
            message={t('office.activity.empty')}
            actionLabel={t('common.clear_filters')}
            onAction={() => setActivity(defaultActivityFilters())}
          />
        ) : null}
        {rows && rows.length > 0 ? (
          <section
            className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            aria-label={t('office.activity.title')}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a horizontally scrollable region must be keyboard reachable (axe scrollable-region-focusable)
            tabIndex={0}
          >
            <table className="w-full border-collapse text-small md:min-w-[44rem]">
              <thead className="max-md:sr-only">
                <tr className="border-b border-divider bg-table-head text-text-muted">
                  <th className="px-3 py-2 text-start">
                    {t('office.activity.time')}
                  </th>
                  <th className="px-3 py-2 text-start">
                    {t('office.activity.staff')}
                  </th>
                  <th className="px-3 py-2 text-start">
                    {t('office.activity.device')}
                  </th>
                  <th className="px-3 py-2 text-start">
                    {t('office.activity.action')}
                  </th>
                  <th className="px-3 py-2 text-start">
                    {t('office.activity.summary')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((entry) => (
                  <tr
                    key={String(entry.row.id)}
                    className="border-b border-divider last:border-0 max-md:flex max-md:flex-wrap max-md:gap-x-3 max-md:gap-y-1 max-md:p-3 max-md:wrap-anywhere"
                  >
                    <td className="md:px-3 md:py-2 md:whitespace-nowrap max-md:w-full max-md:text-caption max-md:text-text-muted">
                      {longDate(
                        businessDate(Number(entry.row.created_at), timeZone),
                        i18n.language,
                      )}{' '}
                      {timeText(
                        Number(entry.row.created_at),
                        i18n.language,
                        timeZone,
                      )}
                    </td>
                    <td className="md:px-3 md:py-2 max-md:text-caption max-md:text-text-muted">
                      {entry.staffName || String(entry.row.staff_id ?? '—')}
                    </td>
                    <td className="md:px-3 md:py-2 max-md:text-caption max-md:text-text-muted">
                      {entry.deviceName || String(entry.row.device_id ?? '—')}
                    </td>
                    <td className="md:px-3 md:py-2 max-md:-order-2 max-md:w-full max-md:font-semibold">
                      {t(`office.activity.action_${String(entry.row.action)}`, {
                        defaultValue: String(entry.row.action),
                      })}
                    </td>
                    <td className="md:max-w-[40ch] md:px-3 md:py-2 md:text-text-muted wrap-anywhere max-md:-order-1 max-md:w-full">
                      {entry.summary}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}
        {rows && rows.length > 0 ? (
          <ListPager page={page} pageCount={pageCount} onPage={setPage} />
        ) : null}
      </div>
    </SettingsPageLayout>
  );
}
