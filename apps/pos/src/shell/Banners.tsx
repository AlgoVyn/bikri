import { useLiveQuery } from 'dexie-react-hooks';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { InfoIcon, LockIcon } from '../components/icons.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { getKv, setKv } from '../data/kv.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { formatTimestamp } from '../lib/date.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';

type TenantStatus = { status: string; since?: number; learned_at?: number };
type Support = { until: number; reason: string };

/**
 * Read-only (13 §7.2) and support-access (13 §7.5) banners on every screen.
 * `belowTopbar` pads the banner below the fixed mobile top bar without including that
 * padding in `--bikri-banner-height`, so fixed screens can offset to the banner's edge.
 */
export function Banners({ belowTopbar = false }: { belowTopbar?: boolean }) {
  const { t, i18n } = useTranslation();
  const timeZone = useShopTimeZone();
  const { staff, role } = useCurrentStaff();
  const toast = useToast();
  const bannerRef = useRef<HTMLDivElement>(null);
  const state = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const db = getDb();
        return {
          status: await getKv<TenantStatus | null>(db, 'tenant_status', null),
          support: await getKv<Support | null>(db, 'support', null),
          canEnd:
            role === 'owner' &&
            Boolean(
              (await getKv<{ is_admin?: boolean } | null>(db, 'device', null))
                ?.is_admin,
            ) &&
            Boolean(await getKv<string | null>(db, 'device_token', null)),
        };
      }, null),
    [role],
  );
  const endSupport = async () => {
    if (!staff) return;
    const db = getDb();
    try {
      const { shopRequest } = await import('../sync/shopApi.ts');
      const res = await shopRequest<{ ended: boolean }>(
        db,
        String(staff.id),
        '/support-access/end',
        {
          method: 'POST',
          json: {},
        },
      );
      if (res.ended) {
        await setKv(db, 'support', null);
        toast.push(t('tenant.support.ended'));
      }
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };
  const readOnly = state?.status?.status === 'read_only';
  const support =
    state?.support && state.support.until > Date.now() ? state.support : null;
  const hasBanner = readOnly || support !== null;
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (!hasBanner) {
      root.style.removeProperty('--bikri-banner-height');
      return;
    }
    let lastHeight = -1;
    const update = () => {
      const height = Math.round(
        bannerRef.current?.getBoundingClientRect().height ?? 0,
      );
      if (height === lastHeight) return;
      lastHeight = height;
      root.style.setProperty('--bikri-banner-height', `${height}px`);
    };
    update();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => update());
    if (bannerRef.current) observer?.observe(bannerRef.current);
    return () => {
      observer?.disconnect();
      root.style.removeProperty('--bikri-banner-height');
    };
  }, [hasBanner]);
  if (!hasBanner) return null;
  const time = support
    ? formatTimestamp(support.until, i18n.language, timeZone, 'datetime')
    : '';
  const content = (
    <div ref={bannerRef} className="flex flex-col">
      {readOnly ? (
        <p
          role="alert"
          data-testid="banner-read-only"
          className="flex min-h-11 items-center gap-2 bg-warning-subtle px-4 py-2 text-small text-warning-subtle-ink"
        >
          <span aria-hidden="true" className="shrink-0">
            <LockIcon />
          </span>
          {t('tenant.readOnly.banner')}
        </p>
      ) : null}
      {support ? (
        <p
          role="status"
          data-testid="banner-support"
          className="flex min-h-11 items-center gap-2 bg-info-subtle px-4 py-2 text-small text-info-subtle-ink"
        >
          <span aria-hidden="true" className="shrink-0">
            <InfoIcon />
          </span>
          {t('tenant.support.banner', { time, reason: support.reason })}
          {state?.canEnd ? (
            <button
              type="button"
              className="ms-2 inline-flex min-h-11 items-center underline"
              onClick={() => void endSupport()}
            >
              {t('tenant.support.end_now')}
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
  return (
    <div className={belowTopbar ? 'max-lg:pt-topbar' : undefined}>
      {content}
    </div>
  );
}
