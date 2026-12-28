import { parsePercentToBp } from '@bikri/core';
import { Link } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonQuiet,
  fieldClass,
  monoFieldClass,
  textareaClass,
} from '../components/classes.ts';
import {
  type CropArea,
  ImageCropDialog,
} from '../components/ImageCropDialog.tsx';
import { StoreIcon } from '../components/icons.tsx';
import { PageLoading } from '../components/PageLoading';
import { PhoneInput } from '../components/PhoneInput.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { getKv } from '../data/kv.ts';
import { defaultBranch } from '../data/localTenant.ts';
import { shopLogoBitmap } from '../data/logoBitmap.ts';
import type { PrinterKv } from '../data/printerConfig.ts';
import { receiptPaper } from '../data/printerConfig.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import {
  type BranchSettings,
  BUSINESS_TYPES,
  SettingsError,
  type ShopSettings,
  shopSettings,
  updateBranchSettings,
  updateShopLogo,
  updateShopSettings,
} from '../data/settings.ts';
import { type LogoData, SHOP_GOVT_ID_MAX } from '../data/setup.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import {
  isValidLogoFile,
  LogoError,
  logoPreviewUrl,
  processLogo,
} from '../lib/logo.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';

const ReceiptPreview = lazy(() =>
  import('../print/ReceiptPreview.tsx').then((m) => ({
    default: m.ReceiptPreview,
  })),
);

import { useReadOnly } from '../state/readOnly.ts';
import { SettingsGuard } from './Guard.tsx';
import { SettingsPageLayout } from './Layout.tsx';

/** How long typed text waits before auto-saving, so a word is one write/audit row. */
const SAVE_DELAY_MS = 400;

const PHONE_PATTERN = /^\+?[0-9 -]{7,20}$/u;
const BILL_PREFIX_PATTERN = /^[A-Z]{2,6}$/u;

/** Drop invalid fields from a shop patch and return the first validation problem. */
function cleanShopPatch(input: Partial<ShopSettings>): {
  patch: Partial<ShopSettings>;
  error: SettingsError['code'] | null;
} {
  const patch = { ...input };
  let error: SettingsError['code'] | null = null;
  if (patch.name !== undefined && patch.name.trim() === '') {
    delete patch.name;
    error = 'name';
  }
  if (
    patch.phone !== undefined &&
    patch.phone.trim() !== '' &&
    !PHONE_PATTERN.test(patch.phone.trim())
  ) {
    delete patch.phone;
    error = 'phone';
  }
  if (
    patch.tax_rate_bp !== undefined &&
    (!Number.isInteger(patch.tax_rate_bp) ||
      patch.tax_rate_bp < 0 ||
      patch.tax_rate_bp > 5000)
  ) {
    delete patch.tax_rate_bp;
    error = 'tax';
  }
  return { patch, error };
}

function branchFieldError(
  key: keyof BranchSettings,
  value: string,
): SettingsError['code'] | null {
  if (key === 'name' && value.trim() === '') return 'name';
  if (key === 'bill_prefix' && !BILL_PREFIX_PATTERN.test(value.trim()))
    return 'prefix';
  return null;
}

function branchSettingsError(
  snapshot: BranchSettings,
): SettingsError['code'] | null {
  return (
    branchFieldError('name', snapshot.name) ??
    branchFieldError('bill_prefix', snapshot.bill_prefix)
  );
}

/** Shop profile, receipt/tax and the single v1 branch (screens/17). */
export function ShopSettingsPage() {
  return (
    <AreaStrings area="office">
      <SettingsGuard permission="settings.shop">
        <ShopForm />
      </SettingsGuard>
    </AreaStrings>
  );
}

function ShopForm() {
  const { t } = useTranslation();
  const toast = useToast();
  const { staff } = useCurrentStaff();
  const readOnly = useReadOnly();
  const data = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const db = getDb();
        return {
          shop: await db.shop.get('shop'),
          branch: await defaultBranch(db),
          // `kv.logo_bitmap` stores the colour/legacy bitmap; lazily upgrade from cache.
          logo: await shopLogoBitmap(db),
          printer: await getKv<PrinterKv | null>(db, 'printer', null),
        };
      }, undefined),
    [],
  );
  const [form, setForm] = useState<ShopSettings>(() => shopSettings(undefined));
  const formRef = useRef<ShopSettings>(form);
  const [taxText, setTaxText] = useState('0');
  const [branch, setBranch] = useState<BranchSettings>({
    name: '',
    bill_prefix: '',
    address: '',
    phone: '',
  });
  const branchRef = useRef<BranchSettings>(branch);
  const branchIdRef = useRef<string | null>(null);
  /** The logo currently shown: the saved bitmap or a freshly processed draft. */
  const [logoBitmap, setLogoBitmap] = useState<LogoData['bitmap'] | null>(null);
  /** A logo change is in flight; a background shop update must not overwrite it. */
  const [logoDirty, setLogoDirty] = useState(false);
  /** A chosen file is still being resized/dithered. */
  const [logoProcessing, setLogoProcessing] = useState(false);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const loaded = useRef(false);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const staffIdRef = useRef(staff?.id ?? null);
  staffIdRef.current = staff?.id ?? null;
  const mountedRef = useRef(true);
  const shopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingShop = useRef<Partial<ShopSettings>>({});
  const branchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Per-field dirty patch retained until acknowledged; untouched fields take live values. */
  const pendingBranch = useRef<Partial<BranchSettings>>({});
  const cachedLogoPreview = useRef<{
    bitmap: LogoData['bitmap'];
    previewUrl: string;
  } | null>(null);

  useEffect(() => {
    if (!data?.shop || loaded.current) return;
    loaded.current = true;
    const settings = shopSettings(data.shop);
    formRef.current = settings;
    setForm(settings);
    setTaxText(String(settings.tax_rate_bp / 100));
    if (data.logo) setLogoBitmap(data.logo);
  }, [data]);

  // Merge pulled/background branch changes into untouched fields while keeping any
  // field the user is currently editing (R11).
  useEffect(() => {
    if (!data?.branch) return;
    branchIdRef.current = String(data.branch.id);
    const live: BranchSettings = {
      name: String(data.branch.name ?? ''),
      bill_prefix: String(data.branch.bill_prefix ?? ''),
      address: String(data.branch.address ?? ''),
      phone: String(data.branch.phone ?? ''),
    };
    const next = { ...branchRef.current };
    for (const key of ['name', 'bill_prefix', 'address', 'phone'] as const) {
      if (pendingBranch.current[key] === undefined) next[key] = live[key];
    }
    if (JSON.stringify(next) !== JSON.stringify(branchRef.current)) {
      branchRef.current = next;
      setBranch(next);
    }
  }, [data?.branch]);

  /** The synced logo key an in-flight logo save is waiting to see in `data`. */
  const pendingLogoKey = useRef<string | null | undefined>(undefined);
  // A logo restored from the synced shop row / R2 file by the background repair
  // should appear here without reopening the screen. A local save wins until its key
  // arrives so the preview does not flash back to the previous logo.
  useEffect(() => {
    if (!data || logoDirty) return;
    if (pendingLogoKey.current !== undefined) {
      const pending = pendingLogoKey.current;
      const keyMatches =
        String(data.shop?.logo_key ?? '') === String(pending ?? '');
      const logoMatches =
        pending === null ? data.logo === null : data.logo !== null;
      if (!keyMatches || !logoMatches) return;
      pendingLogoKey.current = undefined;
    }
    setLogoBitmap(data.logo ?? null);
  }, [data, logoDirty]);

  useEffect(() => {
    if (!logoBitmap) {
      setLogoUrl(null);
      return;
    }
    if (cachedLogoPreview.current?.bitmap === logoBitmap) {
      setLogoUrl(cachedLogoPreview.current.previewUrl);
      return;
    }
    let alive = true;
    void (async () => {
      try {
        const previewUrl = await logoPreviewUrl(logoBitmap);
        if (!alive) return;
        cachedLogoPreview.current = { bitmap: logoBitmap, previewUrl };
        setLogoUrl(previewUrl);
      } catch {
        if (alive) setLogoUrl(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [logoBitmap]);

  const preview = useMemo(
    () => ({
      name: form.name,
      address: form.address,
      phone: form.phone,
      header: form.receipt_header,
      footer: form.receipt_footer,
      tax_rate_bp: form.tax_rate_bp,
      inclusive: form.tax_mode === 'inclusive',
      tax_label: form.tax_label,
      receipt_language: form.receipt_language,
      show_shop_name_on_receipt: form.show_shop_name_on_receipt,
      show_logo_on_receipt: form.show_logo_on_receipt,
      show_bundle_items: form.show_bundle_items,
      show_you_saved: form.show_you_saved,
      print_warranty: form.print_warranty,
    }),
    [form],
  );

  const persistShop = async (
    input: Partial<ShopSettings>,
    showErrors: boolean,
  ) => {
    if (readOnlyRef.current) return;
    const { patch, error } = cleanShopPatch(input);
    if (error !== null && showErrors)
      toast.push(t(`office.settings.error_${error}`), 'error');
    if (Object.keys(patch).length === 0) return;
    try {
      await updateShopSettings(getDb(), patch, staffIdRef.current);
      // A zero tax rate turns inclusive mode off on the stored row; keep the local
      // form/preview in step unless the user has already typed a newer rate.
      if (
        patch.tax_rate_bp === 0 &&
        formRef.current.tax_rate_bp === 0 &&
        formRef.current.tax_mode !== 'exclusive'
      ) {
        const next = { ...formRef.current, tax_mode: 'exclusive' as const };
        formRef.current = next;
        setForm(next);
      }
    } catch (err) {
      toast.push(
        err instanceof SettingsError
          ? t(`office.settings.error_${err.code}`)
          : t('errors.generic'),
        'error',
      );
    }
  };
  const flushShop = (showErrors = false) => {
    if (shopTimer.current !== null) {
      clearTimeout(shopTimer.current);
      shopTimer.current = null;
    }
    const patch = pendingShop.current;
    pendingShop.current = {};
    if (Object.keys(patch).length > 0) {
      void persistShop(patch, showErrors);
      return;
    }
    // A debounced attempt may already have dropped an invalid field; report it on
    // blur instead of silently leaving the stale stored value.
    if (showErrors) {
      const { error } = cleanShopPatch(formRef.current);
      if (error !== null)
        toast.push(t(`office.settings.error_${error}`), 'error');
    }
  };
  const changeShop = (patch: Partial<ShopSettings>, immediate = false) => {
    if (readOnlyRef.current) return;
    const next = { ...formRef.current, ...patch };
    formRef.current = next;
    setForm(next);
    if (immediate) {
      if (shopTimer.current !== null) {
        clearTimeout(shopTimer.current);
        shopTimer.current = null;
      }
      const combined = { ...pendingShop.current, ...patch };
      pendingShop.current = {};
      void persistShop(combined, true);
      return;
    }
    pendingShop.current = { ...pendingShop.current, ...patch };
    if (shopTimer.current !== null) clearTimeout(shopTimer.current);
    shopTimer.current = setTimeout(() => {
      shopTimer.current = null;
      const pending = pendingShop.current;
      pendingShop.current = {};
      if (Object.keys(pending).length > 0) void persistShop(pending, false);
    }, SAVE_DELAY_MS);
  };
  const persistBranch = async (patch: Partial<BranchSettings>) => {
    const branchId = branchIdRef.current;
    if (readOnlyRef.current || branchId === null) return;
    const saved = { ...patch };
    if (Object.keys(saved).length === 0) return;
    try {
      const updated = await updateBranchSettings(
        getDb(),
        branchId,
        saved,
        staffIdRef.current,
      );
      // Clear only the values the completed save acknowledged. A newer local
      // value or a still-invalid field stays pending and protected from live pulls.
      const next = { ...branchRef.current };
      let changed = false;
      for (const key of Object.keys(saved) as (keyof BranchSettings)[]) {
        const value = saved[key];
        if (value === undefined) continue;
        if (pendingBranch.current[key] !== value) continue;
        delete pendingBranch.current[key];
        const live = String(updated[key] ?? value);
        if (next[key] !== live) {
          next[key] = live;
          changed = true;
        }
      }
      if (changed) {
        branchRef.current = next;
        if (mountedRef.current) setBranch(next);
      }
    } catch (err) {
      // Keep the pending fields untouched so a later edit or blur retries; never
      // overwrite a newer value typed while this request was in flight.
      toast.push(
        err instanceof SettingsError
          ? t(`office.settings.error_${err.code}`)
          : t('errors.generic'),
        'error',
      );
    }
  };
  const flushBranch = (showErrors = false) => {
    if (branchTimer.current !== null) {
      clearTimeout(branchTimer.current);
      branchTimer.current = null;
    }
    const pending = pendingBranch.current;
    if (Object.keys(pending).length === 0) {
      if (!showErrors) return;
      // The debounce may already have rejected an invalid branch value; surface it
      // when the field loses focus.
      const error = branchSettingsError(branchRef.current);
      if (error !== null)
        toast.push(t(`office.settings.error_${error}`), 'error');
      return;
    }
    const validPatch: Partial<BranchSettings> = {};
    let firstError: SettingsError['code'] | null = null;
    for (const key of ['name', 'bill_prefix', 'address', 'phone'] as const) {
      const value = pending[key];
      if (value === undefined) continue;
      const error = branchFieldError(key, value);
      if (error !== null) {
        firstError ??= error;
        continue;
      }
      validPatch[key] = value;
    }
    if (showErrors && firstError !== null)
      toast.push(t(`office.settings.error_${firstError}`), 'error');
    if (Object.keys(validPatch).length > 0) void persistBranch(validPatch);
  };
  const changeBranch = (patch: Partial<BranchSettings>) => {
    if (readOnlyRef.current) return;
    const next = { ...branchRef.current, ...patch };
    branchRef.current = next;
    setBranch(next);
    pendingBranch.current = { ...pendingBranch.current, ...patch };
    if (branchTimer.current !== null) clearTimeout(branchTimer.current);
    branchTimer.current = setTimeout(() => {
      branchTimer.current = null;
      flushBranch(false);
    }, SAVE_DELAY_MS);
  };
  // Flush a final typed edit when leaving the page (e.g., a reload or Back).
  // biome-ignore lint/correctness/useExhaustiveDependencies: unmount-only flush
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (shopTimer.current !== null) {
        clearTimeout(shopTimer.current);
        shopTimer.current = null;
        const patch = pendingShop.current;
        pendingShop.current = {};
        if (Object.keys(patch).length > 0) void persistShop(patch, false);
      }
      if (Object.keys(pendingBranch.current).length > 0) flushBranch(false);
    };
  }, []);

  const chooseLogo = (file: File) => {
    if (!isValidLogoFile(file)) {
      toast.push(t('setup.errors.logo'), 'error');
      return;
    }
    setLogoFile(file);
  };
  const applyLogo = async (file: File, crop: CropArea) => {
    setLogoFile(null);
    setLogoProcessing(true);
    const previous = logoBitmap;
    try {
      const processed = await processLogo(file, crop);
      cachedLogoPreview.current = {
        bitmap: processed.bitmap,
        previewUrl: processed.previewUrl,
      };
      const draft: LogoData = {
        png: processed.png,
        sha256: processed.sha256,
        bitmap: processed.bitmap,
      };
      pendingLogoKey.current = `shop/logo-${processed.sha256}.png`;
      setLogoBitmap(processed.bitmap);
      setLogoDirty(true);
      await updateShopLogo(getDb(), draft, staffIdRef.current);
      setLogoDirty(false);
    } catch (err) {
      pendingLogoKey.current = undefined;
      setLogoBitmap(previous);
      setLogoDirty(false);
      toast.push(
        err instanceof LogoError ? t('setup.errors.logo') : t('errors.generic'),
        'error',
      );
    } finally {
      setLogoProcessing(false);
    }
  };
  const removeLogo = async () => {
    if (readOnlyRef.current || logoProcessing) return;
    const previous = logoBitmap;
    pendingLogoKey.current = null;
    setLogoBitmap(null);
    setLogoDirty(true);
    try {
      await updateShopLogo(getDb(), null, staffIdRef.current);
    } catch {
      pendingLogoKey.current = undefined;
      setLogoBitmap(previous);
      toast.push(t('errors.generic'), 'error');
    } finally {
      setLogoDirty(false);
    }
  };

  if (!data) return <PageLoading compact />;
  const previewPaper = receiptPaper(data.printer);

  return (
    <SettingsPageLayout title={t('office.settings.title')} icon={<StoreIcon />}>
      <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
        <fieldset disabled={readOnly} className="contents">
          <h2 className="text-title font-semibold">{t('setup.shop_title')}</h2>
          <label className="flex flex-col gap-1 text-small">
            {t('setup.shop_name')}
            <input
              className={fieldClass}
              maxLength={60}
              value={form.name}
              onChange={(event) => changeShop({ name: event.target.value })}
              onBlur={() => flushShop(true)}
            />
          </label>
          <fieldset>
            <legend className="mb-1 text-small">
              {t('setup.business_type')}
            </legend>
            <select
              className={`${fieldClass} sm:hidden`}
              aria-label={t('setup.business_type')}
              value={form.business_type}
              onChange={(event) =>
                changeShop({ business_type: event.target.value }, true)
              }
            >
              {BUSINESS_TYPES.map((type) => (
                <option key={type} value={type}>
                  {t(`setup.biz.${type}`)}
                </option>
              ))}
            </select>
            <div className="hidden flex-wrap gap-2 sm:flex">
              {BUSINESS_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  aria-pressed={form.business_type === type}
                  className={`${buttonQuiet} px-3 aria-pressed:border-primary aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
                  onClick={() => changeShop({ business_type: type }, true)}
                >
                  {t(`setup.biz.${type}`)}
                </button>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-2 sm:grid-cols-2">
            <PhoneInput
              label={t('setup.phone')}
              showWhatsApp={false}
              disabled={readOnly}
              value={form.phone}
              onChange={(phone) => changeShop({ phone: phone ?? '' })}
              onBlur={() => flushShop(true)}
            />
            <label className="flex flex-col gap-1 text-small">
              {t('setup.city')}
              <input
                className={fieldClass}
                maxLength={40}
                value={form.city}
                onChange={(event) => changeShop({ city: event.target.value })}
                onBlur={() => flushShop(true)}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-small">
            {t('setup.address')}
            <input
              className={fieldClass}
              maxLength={120}
              value={form.address}
              onChange={(event) => changeShop({ address: event.target.value })}
              onBlur={() => flushShop(true)}
            />
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-small">
              {t('setup.ntn')}
              <input
                dir="ltr"
                inputMode="numeric"
                className={monoFieldClass}
                maxLength={SHOP_GOVT_ID_MAX}
                value={form.ntn}
                onChange={(event) =>
                  changeShop({
                    ntn: event.target.value.slice(0, SHOP_GOVT_ID_MAX),
                  })
                }
                onBlur={() => flushShop(true)}
              />
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('setup.strn')}
              <input
                dir="ltr"
                inputMode="numeric"
                className={monoFieldClass}
                maxLength={SHOP_GOVT_ID_MAX}
                value={form.strn}
                onChange={(event) =>
                  changeShop({
                    strn: event.target.value.slice(0, SHOP_GOVT_ID_MAX),
                  })
                }
                onBlur={() => flushShop(true)}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/svg+xml"
              aria-label={t('office.settings.logo')}
              data-testid="logo-input"
              disabled={readOnly || logoProcessing}
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) chooseLogo(file);
                event.target.value = '';
              }}
            />
            <button
              type="button"
              className={buttonQuiet}
              disabled={readOnly || logoProcessing}
              onClick={() => fileRef.current?.click()}
            >
              {t('setup.logo_choose')}
            </button>
            {logoUrl ? (
              <button
                type="button"
                className={buttonQuiet}
                disabled={readOnly || logoProcessing}
                onClick={() => void removeLogo()}
              >
                {t('setup.logo_remove')}
              </button>
            ) : null}
            {logoUrl ? (
              <img
                src={logoUrl}
                alt={t('setup.logo_preview')}
                data-testid="logo-preview"
                className="h-10 w-auto object-contain"
              />
            ) : null}
          </div>
        </fieldset>
      </section>

      <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
        <fieldset disabled={readOnly} className="contents">
          <h2 className="text-title font-semibold">
            {t('setup.receipt_title')}
          </h2>
          <label className="flex flex-col gap-1 text-small">
            {t('setup.header')}
            <textarea
              className={textareaClass}
              maxLength={120}
              value={form.receipt_header}
              onChange={(event) =>
                changeShop({ receipt_header: event.target.value })
              }
              onBlur={() => flushShop(true)}
            />
          </label>
          <label className="flex flex-col gap-1 text-small">
            {t('setup.footer')}
            <textarea
              className={textareaClass}
              maxLength={160}
              value={form.receipt_footer}
              onChange={(event) =>
                changeShop({ receipt_footer: event.target.value })
              }
              onBlur={() => flushShop(true)}
            />
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-small">
              {t('setup.tax')}
              <input
                type="text"
                inputMode="decimal"
                className={fieldClass}
                value={taxText}
                onChange={(event) => {
                  if (readOnlyRef.current) return;
                  const text = event.target.value;
                  setTaxText(text);
                  const bp = parsePercentToBp(text);
                  if (bp !== null)
                    changeShop({
                      tax_rate_bp: Math.max(0, Math.min(5000, bp)),
                    });
                }}
                onBlur={() => {
                  if (readOnlyRef.current) return;
                  // Empty means "no tax" (screens/17), not a silent revert to the old rate.
                  if (taxText.trim() === '') {
                    setTaxText('0');
                    changeShop({ tax_rate_bp: 0 }, true);
                    return;
                  }
                  setTaxText(String(formRef.current.tax_rate_bp / 100));
                  flushShop(true);
                }}
              />
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.settings.tax_label')}
              <input
                className={fieldClass}
                maxLength={30}
                value={form.tax_label}
                onChange={(event) =>
                  changeShop({ tax_label: event.target.value })
                }
                onBlur={() => flushShop(true)}
              />
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.settings.round_total')}
              <select
                className={fieldClass}
                value={form.round_total_to}
                onChange={(event) =>
                  changeShop(
                    {
                      round_total_to: Number(event.target.value) as
                        | 1
                        | 100
                        | 500
                        | 1000,
                    },
                    true,
                  )
                }
              >
                <option value={1}>{t('setup.round_none')}</option>
                <option value={100}>{t('setup.round_rs', { n: 1 })}</option>
                <option value={500}>{t('setup.round_rs', { n: 5 })}</option>
                <option value={1000}>{t('setup.round_rs', { n: 10 })}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.settings.refund_rounding')}
              <select
                className={fieldClass}
                value={form.refund_rounding}
                onChange={(event) =>
                  changeShop(
                    {
                      refund_rounding: event.target.value as
                        | 'nearest'
                        | 'down'
                        | 'none',
                    },
                    true,
                  )
                }
              >
                <option value="nearest">
                  {t('office.settings.round_nearest')}
                </option>
                <option value="down">{t('office.settings.round_down')}</option>
                <option value="none">{t('office.settings.round_exact')}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.settings.receipt_language')}
              <select
                className={fieldClass}
                value={form.receipt_language}
                onChange={(event) =>
                  changeShop(
                    {
                      receipt_language: event.target.value as
                        | 'app'
                        | 'en'
                        | 'ur',
                    },
                    true,
                  )
                }
              >
                <option value="app">{t('office.settings.lang_app')}</option>
                <option value="en">{t('office.settings.lang_en')}</option>
                <option value="ur">{t('office.settings.lang_ur')}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.settings.number_grouping')}
              <select
                className={fieldClass}
                value={form.number_grouping}
                onChange={(event) =>
                  changeShop(
                    {
                      number_grouping: event.target.value as 'intl' | 'lakh',
                    },
                    true,
                  )
                }
              >
                <option value="intl">
                  {t('office.settings.grouping_intl')}
                </option>
                <option value="lakh">
                  {t('office.settings.grouping_lakh')}
                </option>
              </select>
            </label>
          </div>
          {form.tax_rate_bp > 0 ? (
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.tax_mode === 'inclusive'}
                onChange={(event) =>
                  changeShop(
                    {
                      tax_mode: event.target.checked
                        ? 'inclusive'
                        : 'exclusive',
                    },
                    true,
                  )
                }
              />
              {t('setup.inclusive')}
            </label>
          ) : (
            <p className="text-small text-text-muted">
              {t('office.settings.tax_off_hint')}
            </p>
          )}
          <p className="text-small text-text-muted">
            {t('office.settings.applies_new')}
          </p>
          <div className="grid gap-1 sm:grid-cols-2">
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.show_logo_on_receipt}
                onChange={(event) =>
                  changeShop(
                    { show_logo_on_receipt: event.target.checked },
                    true,
                  )
                }
              />
              {t('office.settings.show_logo')}
            </label>
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.show_shop_name_on_receipt}
                onChange={(event) =>
                  changeShop(
                    { show_shop_name_on_receipt: event.target.checked },
                    true,
                  )
                }
              />
              {t('office.settings.show_shop_name')}
            </label>
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.show_cashier_on_receipt}
                onChange={(event) =>
                  changeShop(
                    { show_cashier_on_receipt: event.target.checked },
                    true,
                  )
                }
              />
              {t('office.settings.show_cashier')}
            </label>
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.show_payment_details}
                onChange={(event) =>
                  changeShop(
                    { show_payment_details: event.target.checked },
                    true,
                  )
                }
              />
              {t('office.settings.show_payment_details')}
            </label>
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.show_bundle_items}
                onChange={(event) =>
                  changeShop({ show_bundle_items: event.target.checked }, true)
                }
              />
              {t('office.settings.show_bundle_items')}
            </label>
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.show_you_saved}
                onChange={(event) =>
                  changeShop({ show_you_saved: event.target.checked }, true)
                }
              />
              {t('office.settings.show_you_saved')}
            </label>
            <label className="flex min-h-11 items-center gap-3 text-small">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={form.print_warranty}
                onChange={(event) =>
                  changeShop({ print_warranty: event.target.checked }, true)
                }
              />
              {t('office.settings.print_warranty')}
            </label>
          </div>
          <Suspense fallback={null}>
            <ReceiptPreview
              shop={preview}
              logoUrl={logoUrl}
              paperMm={previewPaper.paperMm}
              charsPerLine={previewPaper.charsPerLine}
            />
          </Suspense>
        </fieldset>
      </section>

      {data.branch ? (
        <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
          <fieldset disabled={readOnly} className="contents">
            <h2 className="text-title font-semibold">
              {t('office.settings.branch')}
            </h2>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-small">
                {t('office.settings.branch_name')}
                <input
                  className={fieldClass}
                  value={branch.name}
                  onChange={(event) =>
                    changeBranch({ name: event.target.value })
                  }
                  onBlur={() => flushBranch(true)}
                />
              </label>
              <label className="flex flex-col gap-1 text-small">
                {t('office.settings.bill_prefix')}
                <input
                  className={fieldClass}
                  maxLength={6}
                  value={branch.bill_prefix}
                  onChange={(event) =>
                    changeBranch({
                      bill_prefix: event.target.value.toUpperCase(),
                    })
                  }
                  onBlur={() => flushBranch(true)}
                />
              </label>
              <label className="flex flex-col gap-1 text-small">
                {t('setup.address')}
                <input
                  className={fieldClass}
                  value={branch.address}
                  onChange={(event) =>
                    changeBranch({ address: event.target.value })
                  }
                  onBlur={() => flushBranch(true)}
                />
              </label>
              <PhoneInput
                label={t('setup.phone')}
                showWhatsApp={false}
                disabled={readOnly}
                value={branch.phone}
                onChange={(phone) => changeBranch({ phone: phone ?? '' })}
                onBlur={() => flushBranch(true)}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={buttonQuiet}
                disabled
                title={t('office.settings.add_branch_soon')}
              >
                {t('office.settings.add_branch')}
              </button>
            </div>
          </fieldset>
        </section>
      ) : null}

      <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
        <h2 className="text-title font-semibold">
          {t('office.settings.categories')}
        </h2>
        <p className="text-small text-text-muted">
          {t('office.settings.categories_hint')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Link to="/products" className={buttonQuiet}>
            {t('office.settings.open_products')}
          </Link>
          <Link to="/expenses" className={buttonQuiet}>
            {t('office.settings.open_expenses')}
          </Link>
        </div>
      </section>

      <ImageCropDialog
        kind="logo"
        open={logoFile !== null}
        file={logoFile}
        onClose={() => setLogoFile(null)}
        onConfirm={(crop) => {
          if (logoFile) void applyLogo(logoFile, crop);
        }}
      />
    </SettingsPageLayout>
  );
}
