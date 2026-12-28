import { Link, useLocation } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { type ReactNode, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { buttonDangerQuiet } from '../components/classes.ts';
import {
  ChevronRightIcon,
  ClockIcon,
  CloudIcon,
  DeviceIcon,
  DisplayIcon,
  InfoIcon,
  PrinterIcon,
  SearchIcon,
  SettingsIcon,
  StoreIcon,
  TagIcon,
  UsersIcon,
} from '../components/icons.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { searchInputClass, searchWrapperClass } from '../components/search.ts';
import { getDb } from '../data/db.ts';
import { deviceInfo, tenantInfo } from '../data/localTenant.ts';
import { hasConfiguredPrinter, type PrinterKv } from '../data/printerConfig.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { useOnline } from '../shell/useOnline.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { readOutboxCounts } from '../sync/outbox.ts';

const rowLink = 'flex min-h-14 items-center gap-3 p-3';

/** The shared Settings index: groups, this-device card and leave action. */
export function SettingsNav({
  activePath,
  headingLevel = 'h1',
  titleSize,
  onLeavingChange,
}: {
  activePath?: string;
  headingLevel?: 'h1' | 'h2';
  titleSize?: 'h1' | 'h2' | 'title';
  onLeavingChange?: (leaving: boolean) => void;
}) {
  return (
    <AreaStrings area="office">
      <SettingsNavContent
        activePath={activePath}
        headingLevel={headingLevel}
        titleSize={titleSize}
        onLeavingChange={onLeavingChange}
      />
    </AreaStrings>
  );
}

function SettingsNavContent({
  activePath,
  headingLevel,
  titleSize,
  onLeavingChange,
}: {
  activePath?: string;
  headingLevel: 'h1' | 'h2';
  titleSize?: 'h1' | 'h2' | 'title';
  onLeavingChange?: (leaving: boolean) => void;
}) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const { role, can, support } = useCurrentStaff();
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [storageBytes, setStorageBytes] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    void (navigator.storage?.estimate?.() ?? Promise.resolve(null))
      .then((estimate) => {
        if (alive) setStorageBytes(estimate?.usage ?? null);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const infoRow = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const db = getDb();
        const [device, tenant, enrolled, counts, failed, lastSync, printer] =
          await Promise.all([
            deviceInfo(db),
            tenantInfo(db),
            db.kv.get('device_token').then((row) => Boolean(row?.value)),
            readOutboxCounts(db),
            db.outbox.where('status').equals('failed').count(),
            db.kv_runtime
              .get('last_sync_at')
              .then((row) => Number(row?.value ?? 0)),
            db.kv
              .get('printer')
              .then((row) =>
                hasConfiguredPrinter(row?.value as PrinterKv | null),
              ),
          ]);
        return {
          device,
          tenant,
          enrolled,
          pending: counts.pending + counts.sending,
          failed,
          lastSync,
          printer,
        };
      }, undefined),
    [],
  );
  const info = infoRow === undefined ? undefined : { ...infoRow, storageBytes };
  const owner = role === 'owner';
  const [confirmLeave, setConfirmLeave] = useState(false);
  const leave = async () => {
    setLeaveError(null);
    onLeavingChange?.(true);
    const db = getDb();
    const { leaveShop, PendingFilesError, UnsyncedOpsError } = await import(
      '../data/enrol.ts'
    );
    try {
      await leaveShop(db);
      window.location.assign(`${import.meta.env.BASE_URL || '/'}enrol`);
    } catch (e) {
      onLeavingChange?.(false);
      setLeaveError(
        e instanceof UnsyncedOpsError
          ? t('enrol.leave_blocked', { count: e.count })
          : e instanceof PendingFilesError
            ? t('enrol.leave_files_blocked', { count: e.count })
            : String(e),
      );
    }
  };
  const q = query.trim().toLowerCase();
  const match = (title: string, hint: string) =>
    !q || `${title} ${hint}`.toLowerCase().includes(q);
  const rows = [
    {
      group: 'shop',
      to: '/settings/shop',
      icon: <StoreIcon />,
      title: t('office.settings.nav_shop'),
      hint: t('office.settings.nav_shop_hint'),
      show: can('settings.shop'),
    },
    {
      group: 'shop',
      to: '/settings/cashiers',
      icon: <UsersIcon />,
      title: t('office.settings.nav_cashiers'),
      hint: t('office.settings.nav_cashiers_hint'),
      show: can('settings.staff'),
    },
    {
      group: 'shop',
      to: '/settings/activity',
      icon: <ClockIcon />,
      title: t('office.settings.nav_activity'),
      hint: t('office.settings.nav_activity_hint'),
      show: can('settings.shop'),
    },
    {
      group: 'device',
      to: '/settings/printer',
      icon: <PrinterIcon />,
      title: t('printer.title'),
      hint: t('office.settings.nav_printer_hint'),
      show: true,
    },
    {
      group: 'device',
      to: '/settings/labels',
      icon: <TagIcon />,
      title: t('office.settings.nav_labels'),
      hint: t('office.settings.nav_labels_hint'),
      show: can('catalog.edit'),
    },
    {
      group: 'device',
      to: '/settings/display',
      icon: <DisplayIcon />,
      title: t('office.settings.nav_display'),
      hint: t('office.settings.nav_display_hint'),
      show: can('settings.device'),
    },
    {
      group: 'data',
      to: '/settings/sync',
      icon: <CloudIcon />,
      title: t('syncpage.title'),
      hint: t('office.settings.nav_sync_hint'),
      show: true,
    },
    {
      group: 'data',
      to: '/settings/devices',
      icon: <DeviceIcon />,
      title: t('devices.title'),
      hint: t('office.settings.nav_devices_hint'),
      show:
        support || Boolean(owner && info?.device?.is_admin && info.enrolled),
    },
    {
      group: 'data',
      to: '/settings/backup',
      icon: <CloudIcon />,
      title: t('office.backup.title'),
      hint: t('office.backup.nav_hint'),
      show: can('export.data') && owner,
    },
    {
      group: 'data',
      to: '/settings/about',
      icon: <InfoIcon />,
      title: t('office.settings.nav_about'),
      hint: t('office.settings.nav_about_hint'),
      show: true,
    },
  ].filter((row) => row.show && match(row.title, row.hint));
  const groups = [
    { id: 'shop', label: t('office.settings.nav_group_shop') },
    { id: 'device', label: t('office.settings.nav_group_device') },
    { id: 'data', label: t('office.settings.nav_group_data') },
  ]
    .map((group) => ({
      ...group,
      rows: rows.filter((row) => row.group === group.id),
    }))
    .filter((group) => group.rows.length > 0);
  const online = useOnline();

  return (
    <div data-testid="settings-index" className="flex flex-col gap-5">
      <PageHeader
        icon={<SettingsIcon />}
        title={t('nav.settings')}
        subtitle={t('office.settings.subtitle')}
        headingLevel={headingLevel}
        titleSize={titleSize}
        hideTitleOnPhone
      />
      <section
        aria-labelledby="data-safety"
        className="rounded-card border border-divider bg-surface p-3"
      >
        <h2 id="data-safety" className="text-title font-semibold">
          {t('office.settings.health_title')}
        </h2>
        <dl className="mt-2 grid grid-cols-2 gap-2 text-small">
          <div>
            <dt className="text-text-muted">
              {t('office.settings.health_sync')}
            </dt>
            <dd className="font-medium">
              {!info
                ? '—'
                : !info.enrolled
                  ? t('office.settings.health_local_only')
                  : info.failed
                    ? t('shell.sync_failed_ops', { count: info.failed })
                    : info.pending
                      ? t('office.settings.health_pending', {
                          count: info.pending,
                        })
                      : !online
                        ? t('office.settings.health_offline')
                        : info.lastSync
                          ? t('office.settings.health_up_to_date')
                          : t('shell.sync_waiting')}
              <span className="block text-caption font-normal text-text-muted">
                {t('office.settings.health_last_sync')}:{' '}
                {info?.lastSync
                  ? t('shell.sync_ago', {
                      minutes: Math.max(
                        0,
                        Math.round((Date.now() - info.lastSync) / 60_000),
                      ),
                    })
                  : t('shell.sync_never')}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">
              {t('office.settings.health_storage')}
            </dt>
            <dd className="font-medium">
              {info?.storageBytes ? (
                <bdi dir="ltr">
                  {t('office.settings.health_storage_value', {
                    mb: Math.max(1, Math.round(info.storageBytes / 1_048_576)),
                  })}
                </bdi>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">
              {t('office.settings.health_backup')}
            </dt>
            <dd className="font-medium">
              {owner && can('export.data') ? (
                <Link
                  to="/settings/backup"
                  className="inline-flex min-h-11 items-center text-primary underline underline-offset-2"
                >
                  {!info
                    ? '—'
                    : t(
                        info.enrolled
                          ? 'office.settings.health_backup_value'
                          : 'office.settings.health_backup_local',
                      )}
                </Link>
              ) : !info ? (
                '—'
              ) : (
                t(
                  info.enrolled
                    ? 'office.settings.health_backup_value'
                    : 'office.settings.health_backup_local',
                )
              )}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">
              {t('office.settings.health_printer')}
            </dt>
            <dd className="font-medium">
              <Link
                to="/settings/printer"
                className="inline-flex min-h-11 items-center text-primary underline underline-offset-2"
              >
                {info?.printer
                  ? t('shell.printer_ready')
                  : t('shell.printer_none')}
              </Link>
            </dd>
          </div>
        </dl>
      </section>

      <label className={searchWrapperClass}>
        <SearchIcon />
        <span className="sr-only">{t('office.settings.health_search')}</span>
        <input
          type="search"
          className={searchInputClass}
          placeholder={t('office.settings.health_search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      <nav aria-label={t('nav.settings')} className="flex flex-col gap-4">
        {groups.map((group) => (
          <section key={group.id}>
            <h2 className="mb-1 px-1 text-small font-semibold text-text-muted">
              {group.label}
            </h2>
            <ul className="flex flex-col divide-y divide-divider overflow-hidden rounded-card border border-divider bg-surface">
              {group.rows.map((row) => (
                <SettingsRow
                  key={row.to}
                  to={row.to}
                  icon={row.icon}
                  title={row.title}
                  hint={row.hint}
                  pathname={pathname}
                  activePath={activePath}
                />
              ))}
            </ul>
          </section>
        ))}
        {groups.length === 0 ? (
          <p className="px-1 text-small text-text-muted">
            {t('office.settings.health_no_results')}
          </p>
        ) : null}
      </nav>
      {info?.device ? (
        <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-3">
          <div className="flex items-start gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-2 text-text-muted">
              <DeviceIcon />
            </span>
            <div className="min-w-0">
              <h2 className="font-medium">
                {t('office.settings.nav_this_device')}
              </h2>
              <p
                className="text-small text-text-muted"
                data-testid="this-device"
              >
                {info.tenant?.display_name ?? ''} · {info.device.name} ·{' '}
                {info.device.code} ·{' '}
                {info.device.is_admin
                  ? t('office.settings.nav_admin_device')
                  : t('office.settings.nav_till_device')}
              </p>
            </div>
          </div>
          {owner && info.enrolled ? (
            <>
              <p className="text-small">
                {t('office.settings.nav_leave_hint')}
              </p>
              <button
                type="button"
                className={`${buttonDangerQuiet} self-start`}
                onClick={() => setConfirmLeave(true)}
              >
                {t('office.settings.nav_leave')}
              </button>
              {leaveError ? (
                <p role="alert" className="text-danger text-small">
                  {leaveError}
                </p>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
      <ConfirmDialog
        open={confirmLeave}
        onOpenChange={setConfirmLeave}
        title={t('enrol.leave')}
        body={t('enrol.leave_confirm', {
          shop: info?.tenant?.display_name ?? '',
        })}
        confirmLabel={t('office.settings.nav_leave')}
        onConfirm={() => void leave()}
      />
    </div>
  );
}

function SettingsRow({
  to,
  icon,
  title,
  hint,
  active,
  pathname,
  activePath,
}: {
  to: string;
  icon: ReactNode;
  title: string;
  hint: string;
  active?: boolean;
  pathname: string;
  activePath?: string;
}) {
  const target = to.replace(/\/+$/u, '');
  const current =
    active ??
    (pathname.replace(/\/+$/u, '') === target ||
      activePath?.replace(/\/+$/u, '') === target);
  return (
    <li>
      <Link
        to={to}
        aria-current={current ? 'page' : undefined}
        className={`${rowLink} ${
          current
            ? 'bg-primary-subtle text-primary-subtle-ink'
            : 'hover:bg-surface-2'
        }`}
      >
        <span
          className={`flex size-9 shrink-0 items-center justify-center rounded-control ${
            current
              ? 'bg-surface text-primary-subtle-ink'
              : 'bg-surface-2 text-text-muted'
          }`}
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{title}</span>
          <span className="block text-small text-text-muted">{hint}</span>
        </span>
        <ChevronRightIcon className="size-4 text-text-muted rtl:rotate-180" />
      </Link>
    </li>
  );
}
