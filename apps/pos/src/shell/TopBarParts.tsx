import { Link } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import {
  ChevronRightIcon,
  GlobeIcon,
  InfoIcon,
  LockIcon,
  PrinterIcon,
  SearchIcon,
  SettingsIcon,
} from '../components/icons.tsx';
import { KeyBadge } from '../components/KeyBadge.tsx';
import { LANGUAGES, LanguageMenu } from '../components/LanguageSelect.tsx';
import { Modal } from '../components/Modal.tsx';
import { getDb } from '../data/db.ts';
import { tenantInfo } from '../data/localTenant.ts';
import { unresolvedFailedCount } from '../data/printJobs.ts';
import { hasConfiguredPrinter, type PrinterKv } from '../data/receipt.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { isLocale } from '../i18n/i18n.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useSession } from '../state/session.ts';
import { useSyncState } from '../sync/state.ts';

/** The shop's own name (shop row, else the tenant's display name). */
export function useShopName(): string | null {
  return (
    useLiveQuery(
      () =>
        safeDbQuery(async () => {
          const db = getDb();
          const candidate =
            (await db.shop.get('shop')) ??
            (await db.shop.toCollection().first());
          const shop = candidate && !candidate.deleted_at ? candidate : null;
          if (shop?.name) return String(shop.name);
          return (await tenantInfo(db))?.display_name ?? null;
        }, null),
      [],
    ) ?? null
  );
}

/** This till's device name, for the account menu's "where am I?" line. */
export function useDeviceName(): string | null {
  return (
    useLiveQuery(
      () =>
        safeDbQuery(async () => {
          const row = await getDb().kv.get('device');
          const name = (row?.value as { name?: unknown } | undefined)?.name;
          return name ? String(name) : null;
        }, null),
      [],
    ) ?? null
  );
}

function useOnlineState(): { online: boolean; lastOfflineAt: number } {
  const [state, setState] = useState(() => ({
    online: navigator.onLine,
    lastOfflineAt: 0,
  }));
  useEffect(() => {
    const onOnline = () =>
      setState((prev) => ({ ...prev, online: navigator.onLine }));
    const onOffline = () =>
      setState({ online: navigator.onLine, lastOfflineAt: Date.now() });
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);
  return state;
}

export function useOnline(): boolean {
  return useOnlineState().online;
}

/** A pending op older than this turns the avatar dot amber (review L3). */
export const PENDING_DOT_STALE_MS = 5 * 60_000;

/** Sync state, pending/failed counts and the user-facing label (03 §7). */
export function useSyncStatus() {
  const { t } = useTranslation();
  const { online, lastOfflineAt } = useOnlineState();
  const sync = useSyncState(
    useShallow((state) => ({
      phase: state.phase,
      progress: state.progress,
      error: state.error,
      lastSyncAt: state.lastSyncAt,
    })),
  );
  const counts = useLiveQuery(async () => {
    try {
      const db = getDb();
      const [pending, failed, status, lastSync, oldestPending] =
        await Promise.all([
          db.outbox.where('status').equals('pending').count(),
          db.outbox.where('status').equals('failed').count(),
          db.kv.get('tenant_status'),
          db.kv_runtime.get('last_sync_at'),
          db.outbox
            .where('[status+seq]')
            .between(['pending', 0], ['pending', Number.MAX_SAFE_INTEGER])
            .first(),
        ]);
      return {
        pending,
        failed,
        readOnly:
          (status?.value as { status?: string } | undefined)?.status ===
          'read_only',
        lastSync: (lastSync?.value as number | undefined) ?? null,
        oldestPendingAt: oldestPending?.created_at ?? null,
      };
    } catch {
      // A closing/blocked tenant DB must not surface as an unhandled live-query
      // rejection while the shell unmounts.
      return null;
    }
  }, []);
  if (!counts) return null;

  const effectiveOnline =
    online ||
    (sync.phase !== 'offline' &&
      sync.lastSyncAt !== null &&
      sync.lastSyncAt > lastOfflineAt);

  const effectiveLastSync =
    sync.lastSyncAt !== null
      ? Math.max(sync.lastSyncAt, counts.lastSync ?? 0)
      : counts.lastSync;

  const ago = (at: number | null) =>
    at
      ? t('shell.sync_ago', {
          minutes: Math.max(0, Math.round((Date.now() - at) / 60_000)),
        })
      : t('shell.sync_never');
  let label = t('shell.sync_synced');
  let detail = t('shell.sync_detail_synced', {
    ago: ago(effectiveLastSync),
    count: counts.pending,
  });
  let state = 'synced';
  if (sync.phase === 'downloading') {
    const total = sync.progress?.total ?? 0;
    const done = sync.progress?.done ?? 0;
    state = 'downloading';
    label =
      total > 0
        ? t('shell.sync_downloading', {
            pct: Math.round((done / total) * 100),
          })
        : t('shell.sync_downloading_rows', { rows: done });
    detail = label;
  } else if (sync.phase === 'outdated') {
    state = 'outdated';
    label = t('shell.sync_outdated');
    detail = label;
  } else if (counts.readOnly) {
    state = 'read-only';
    label = t('shell.sync_read_only');
    detail = t('shell.sync_detail_read_only', { count: counts.pending });
  } else if (!effectiveOnline || sync.phase === 'offline') {
    state = 'offline';
    label = t('shell.sync_offline');
    detail = t('shell.sync_detail_offline', { count: counts.pending });
  } else if (sync.phase === 'suspended') {
    state = 'paused';
    label = t('shell.sync_paused');
    detail = t('shell.sync_detail_paused', { count: counts.pending });
  } else if (sync.phase === 'quota') {
    state = 'quota';
    label = t('shell.sync_quota');
    detail = label;
  } else if (counts.failed > 0 || sync.phase === 'error') {
    state = 'error';
    label = t('shell.sync_problem');
    detail = t('shell.sync_detail_error', {
      message:
        sync.error ?? t('shell.sync_failed_ops', { count: counts.failed }),
    });
  } else if (counts.pending > 0) {
    state = 'pending';
    label = t('shell.sync_waiting', { count: counts.pending });
    detail = t('shell.sync_detail_pending', {
      count: counts.pending,
      ago: ago(effectiveLastSync),
    });
  } else if (sync.phase === 'syncing') {
    label = t('shell.sync_syncing');
  }
  const stale =
    counts.pending > 0 &&
    counts.oldestPendingAt !== null &&
    Date.now() - counts.oldestPendingAt > PENDING_DOT_STALE_MS;
  return {
    state,
    label,
    detail,
    pending: counts.pending,
    failed: counts.failed,
    lastSync: counts.lastSync,
    online: effectiveOnline,
    stale,
  };
}

export type SyncStatus = ReturnType<typeof useSyncStatus>;

/** Printer status for the avatar dot and the staff-menu status row (T-020). */
export function usePrinterStatus() {
  const { t } = useTranslation();
  const data = useLiveQuery(
    () =>
      safeDbQuery(
        async () => {
          const db = getDb();
          return {
            printer: (await db.kv.get('printer'))?.value ?? null,
            failed: await unresolvedFailedCount(db),
          };
        },
        { printer: null, failed: 0 },
      ),
    [],
  );
  const printer = data?.printer ?? null;
  const hasPrinter = hasConfiguredPrinter(printer as PrinterKv | null);
  const failed = data?.failed ?? 0;
  const loading = data === undefined;
  const detail = failed
    ? t('shell.printer_failed')
    : hasPrinter
      ? t('shell.printer_ready')
      : t('shell.printer_none');
  const visible = failed ? detail : hasPrinter ? detail : t('shell.printer_no');
  const state = failed ? 'failed' : hasPrinter ? 'ready' : 'none';
  return { loading, printer, failed, detail, visible, state };
}

function syncDotClass(state: string | undefined): string {
  if (state === 'error') return 'bg-danger';
  if (state === 'paused' || state === 'quota' || state === 'pending') {
    return 'bg-warning';
  }
  if (
    state === 'offline' ||
    state === 'read-only' ||
    state === 'outdated' ||
    state === 'downloading'
  ) {
    return 'bg-border-strong';
  }
  return 'bg-success';
}

/** Avatar dot: sync health leads; a missing printer is not a warning by itself. */
export function staffStatusDotClass(
  sync: { state?: string; stale?: boolean } | null,
  printerState: string,
  variant: 'topbar' | 'rail' = 'topbar',
): string {
  const warning = variant === 'rail' ? 'bg-warning-rail' : 'bg-warning';
  const success = variant === 'rail' ? 'bg-success-rail' : 'bg-success';
  // Fresh pending ops are normal (the 5 s debounce); only a stale backlog is amber.
  // The top bar has an info tone; the always-navy rail falls back to the neutral dot.
  const pending = variant === 'rail' ? 'bg-rail-muted' : 'bg-info';
  if (sync?.state === 'error' || printerState === 'failed') return 'bg-danger';
  if (
    sync?.state === 'offline' ||
    sync?.state === 'paused' ||
    sync?.state === 'quota' ||
    (sync?.state === 'pending' && sync.stale)
  )
    return warning;
  if (sync?.state === 'pending') return pending;
  return success;
}

/**
 * The compact offline/stale state in the phone top bar. The desktop rail uses the
 * staff avatar dot instead; the staff menu still spells the state out in words.
 */
export function SyncStatusPill({ sync }: { sync: SyncStatus }) {
  if (!sync) return null;
  const show =
    sync.state === 'offline' ||
    sync.state === 'paused' ||
    sync.state === 'quota' ||
    sync.state === 'error' ||
    sync.state === 'outdated' ||
    (sync.state === 'pending' && sync.stale);
  if (!show) return null;
  return (
    <Link
      to="/settings/sync"
      data-testid="sync-pill"
      data-state={sync.state}
      title={sync.detail}
      className="inline-flex min-h-11 max-w-28 items-center gap-1.5 rounded-full border border-warning/40 bg-warning-subtle px-2 text-caption font-medium text-warning-subtle-ink"
    >
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full bg-current"
      />
      <span className="truncate">{sync.label}</span>
    </Link>
  );
}

/** Account menu: identity, one combined status summary, settings, language and lock. */
export function StaffMenu({
  shopName,
  deviceName,
  sync,
  variant = 'topbar',
}: {
  shopName: string | null;
  deviceName: string | null;
  sync: SyncStatus;
  variant?: 'topbar' | 'rail';
}) {
  const { t, i18n } = useTranslation();
  const { staff, role, support } = useCurrentStaff();
  const lock = useSession((s) => s.lock);
  const printer = usePrinterStatus();
  const [open, setOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [languageOpen, setLanguageOpen] = useState(false);
  const menuId = useId();
  const statusId = useId();
  const statusDescriptionId = useId();
  const languageId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rail = variant === 'rail';

  useEffect(() => {
    if (!open || !rail) return;
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node))
        setOpen(false);
    };
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const inside = ref.current?.contains(document.activeElement) ?? false;
      setOpen(false);
      if (inside) triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onEscape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onEscape);
    };
  }, [open, rail]);

  useEffect(() => {
    if (open) return;
    setStatusOpen(false);
    setLanguageOpen(false);
  }, [open]);

  const name = support ? t('lock.support_profile') : String(staff?.name ?? '');
  const initial = name.slice(0, 1).toUpperCase() || '?';
  const roleLabel = support ? t('shell.role_support') : t(`shell.role_${role}`);
  const identityParts: { key: 'role' | 'shop' | 'device'; value: string }[] = [
    { key: 'role', value: roleLabel },
    { key: 'shop', value: shopName ?? t('common.app_name') },
    ...(deviceName ? [{ key: 'device' as const, value: deviceName }] : []),
  ];
  const identity = identityParts.map((part) => part.value).join(' · ');
  const language = isLocale(i18n.language) ? i18n.language : 'en';
  const languageLabel = t(
    LANGUAGES.find((item) => item.id === language)?.label ?? 'shell.lang_en',
  );
  const dot = staffStatusDotClass(sync, printer.state, variant);
  const summaryDot = staffStatusDotClass(sync, printer.state);
  const statusDetail = [sync?.detail, printer.detail]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  const statusLabel = `${name}. ${t('shell.staff_menu')}. ${sync?.label ?? ''}. ${printer.visible}`;
  const rowClass = `flex w-full items-center gap-2 rounded-control px-2 text-start text-small hover:bg-surface-2 ${
    rail ? 'min-h-11' : 'min-h-12'
  }`;

  const close = () => setOpen(false);
  const closeAndFocus = () => {
    setOpen(false);
    if (rail) triggerRef.current?.focus();
  };

  const body = (
    <div className={rail ? undefined : 'pe-10'}>
      <div className="flex items-center gap-3 pb-3">
        <span
          aria-hidden="true"
          data-initial={initial}
          className="staff-avatar-initial flex size-10 shrink-0 items-center justify-center rounded-full bg-primary-subtle text-small font-semibold text-primary-subtle-ink"
        />
        <div className="min-w-0" data-testid="staff-menu-user">
          <p className="truncate font-medium">{name}</p>
          <p
            className="flex min-w-0 flex-col gap-0.5 text-small text-text-muted"
            data-testid="staff-menu-identity"
            title={identity}
          >
            <span className="flex min-w-0 items-center gap-1">
              <span className="shrink-0" data-identity-part dir="auto">
                {identityParts[0]?.value}
              </span>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 truncate" data-identity-part dir="auto">
                {identityParts[1]?.value}
              </span>
            </span>
            {identityParts[2] ? (
              <span className="min-w-0 truncate" data-identity-part dir="auto">
                {identityParts[2].value}
              </span>
            ) : null}
          </p>
        </div>
      </div>

      <button
        type="button"
        data-testid="account-status"
        aria-expanded={statusOpen}
        aria-controls={statusId}
        aria-describedby={statusDescriptionId}
        title={statusDetail || undefined}
        onClick={() => {
          setStatusOpen((value) => !value);
          if (!statusOpen) setLanguageOpen(false);
        }}
        className={`flex w-full items-center gap-2 rounded-control border border-border bg-surface-2 px-2 text-start text-small hover:bg-surface ${
          rail ? 'min-h-11' : 'min-h-12'
        }`}
      >
        <span
          aria-hidden="true"
          className={`size-2.5 shrink-0 rounded-full ${summaryDot}`}
        />
        <span className="min-w-0 truncate font-medium">
          {sync?.label ?? '—'}
        </span>
        <span aria-hidden="true" className="text-text-muted">
          ·
        </span>
        <span className="flex min-w-0 items-center gap-1 text-text-muted">
          <PrinterIcon className="size-3.5 shrink-0" />
          <span className="truncate">{printer.visible}</span>
        </span>
        <ChevronRightIcon
          className={`ms-auto size-4 shrink-0 text-text-muted transition-transform ${
            statusOpen ? '-rotate-90' : 'rotate-90'
          }`}
        />
      </button>
      <span id={statusDescriptionId} className="sr-only">
        {t('shell.sync')}: {sync?.label ?? '—'}. {t('shell.printer_label')}:{' '}
        {printer.visible}.
      </span>

      {statusOpen ? (
        <div
          id={statusId}
          className="mt-1 flex flex-col gap-0.5 rounded-control border border-divider p-1"
        >
          <Link
            to="/settings/sync"
            data-testid="sync-status"
            data-state={sync?.state}
            title={sync?.detail}
            onClick={close}
            className={rowClass}
          >
            <span
              aria-hidden="true"
              className={`size-2.5 shrink-0 rounded-full ${syncDotClass(sync?.state)}`}
            />
            <span className="font-medium">{t('shell.sync')}</span>
            <span className="ms-auto max-w-36 truncate text-text-muted">
              {sync?.label ?? '—'}
            </span>
          </Link>
          <Link
            to="/settings/printer"
            data-testid="printer-status"
            data-state={printer.state}
            title={printer.detail}
            onClick={close}
            className={rowClass}
          >
            <PrinterIcon className="size-4 shrink-0 text-text-muted" />
            <span className="font-medium">{t('shell.printer_label')}</span>
            <span className="ms-auto max-w-36 truncate text-text-muted">
              {printer.visible}
            </span>
          </Link>
        </div>
      ) : null}

      <div className="mt-2 flex flex-col gap-0.5">
        <Link
          to="/settings"
          data-testid="staff-menu-settings"
          onClick={close}
          className={rowClass}
        >
          <SettingsIcon className="size-4 shrink-0 text-text-muted" />
          <span className="flex-1">{t('nav.settings')}</span>
          <ChevronRightIcon className="size-4 shrink-0 text-text-muted rtl:rotate-180" />
        </Link>

        <button
          type="button"
          data-testid="staff-menu-language"
          aria-expanded={languageOpen}
          aria-controls={languageId}
          onClick={() => {
            setLanguageOpen((value) => !value);
            if (!languageOpen) setStatusOpen(false);
          }}
          className={rowClass}
        >
          <GlobeIcon className="size-4 shrink-0 text-text-muted" />
          <span className="flex-1">{t('shell.language')}</span>
          <span className="text-small text-text-muted">{languageLabel}</span>
          <ChevronRightIcon
            className={`size-4 shrink-0 text-text-muted transition-transform ${
              languageOpen ? 'rotate-90' : 'rtl:rotate-180'
            }`}
          />
        </button>
        {languageOpen ? (
          <div
            id={languageId}
            className="rounded-control border border-divider p-1"
          >
            <LanguageMenu showLegend={false} onPicked={closeAndFocus} />
          </div>
        ) : null}

        <button
          type="button"
          data-testid="staff-menu-search"
          onClick={() => {
            close();
            window.dispatchEvent(new Event('bikri:commands'));
          }}
          className={rowClass}
        >
          <SearchIcon className="size-4 shrink-0 text-text-muted" />
          <span className="flex-1">{t('shell.search_commands')}</span>
          <KeyBadge keys="Ctrl+K" />
        </button>

        <button
          type="button"
          data-testid="staff-menu-help"
          onClick={() => {
            close();
            window.dispatchEvent(new Event('bikri:shortcuts'));
          }}
          className={rowClass}
        >
          <InfoIcon className="size-4 shrink-0 text-text-muted" />
          <span className="flex-1">{t('shell.help_shortcuts')}</span>
          <ChevronRightIcon className="size-4 shrink-0 text-text-muted rtl:rotate-180" />
        </button>
      </div>

      <div className="mt-2 border-t border-divider pt-2">
        <button
          type="button"
          data-testid="staff-menu-lock"
          title={`${t('shell.lock_switch_user')} (Ctrl+L)`}
          className={`${rowClass} font-medium`}
          onClick={() => {
            close();
            lock();
          }}
        >
          <LockIcon className="size-4 shrink-0 text-text-muted" />
          <span className="flex-1">{t('shell.lock_switch_user')}</span>
          {rail ? <KeyBadge keys="Ctrl+L" /> : null}
        </button>
      </div>
    </div>
  );

  return (
    <div ref={ref} className="relative">
      {rail ? (
        <button
          ref={triggerRef}
          type="button"
          data-testid="staff-menu"
          data-sync-state={sync?.state}
          data-sync-stale={sync?.stale ? 'true' : 'false'}
          data-printer-state={printer.state}
          aria-label={statusLabel}
          title={statusLabel}
          aria-expanded={open}
          aria-controls={menuId}
          aria-haspopup="true"
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-14 w-full flex-col items-center justify-center gap-1 px-1 py-1 text-small text-rail-muted transition-colors duration-150 hover:bg-rail-hover hover:text-rail-ink"
        >
          <span
            aria-hidden="true"
            data-initial={initial}
            className="staff-avatar-initial relative flex size-8 items-center justify-center rounded-full bg-primary text-small font-semibold text-primary-ink"
          >
            <span
              className={`absolute -end-0.5 -top-0.5 size-3 rounded-full border-2 border-rail ${dot}`}
            />
          </span>
          <span className="rail-label max-w-full truncate leading-tight">
            {name}
          </span>
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          data-testid="staff-menu"
          data-sync-state={sync?.state}
          data-sync-stale={sync?.stale ? 'true' : 'false'}
          data-printer-state={printer.state}
          aria-label={statusLabel}
          title={statusLabel}
          aria-expanded={open}
          aria-controls={menuId}
          aria-haspopup="true"
          className="flex size-11 items-center justify-center"
          onClick={() => setOpen((value) => !value)}
        >
          <span
            aria-hidden="true"
            data-initial={initial}
            className="staff-avatar-initial relative flex size-9 items-center justify-center rounded-full bg-primary text-small font-semibold text-primary-ink ring-2 ring-primary-subtle"
          >
            <span
              className={`absolute -end-0.5 -top-0.5 size-3 rounded-full border-2 border-surface ${dot}`}
            />
          </span>
        </button>
      )}
      {rail && open ? (
        <div
          id={menuId}
          className="absolute bottom-0 start-full z-50 ms-3 max-h-[calc(100dvh-6rem)] w-80 overflow-y-auto rounded-card border border-divider bg-surface p-3 text-text shadow-modal"
        >
          {body}
        </div>
      ) : null}
      {!rail ? (
        <Modal
          open={open}
          onOpenChange={setOpen}
          title={t('shell.account')}
          hideTitle
          sheet
          sheetAt="lg"
        >
          <div
            id={menuId}
            className="pb-[max(1rem,env(safe-area-inset-bottom))]"
          >
            {body}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
