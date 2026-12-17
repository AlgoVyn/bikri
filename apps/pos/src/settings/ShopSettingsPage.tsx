import { parsePercentToBp } from '@bikri/core';
import { Link } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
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
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import { getDb } from '../data/db.ts';
import { getKv } from '../data/kv.ts';
import { defaultBranch } from '../data/localTenant.ts';
import { type PrinterKv, receiptPaper } from '../data/receipt.ts';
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
  ditheredPreview,
  isValidLogoFile,
  LogoError,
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
          // `kv.logo_bitmap` stores the printer bitmap, not the upload's PNG/hash.
          logo: await getKv<LogoData['bitmap'] | null>(db, 'logo_bitmap', null),
          printer: await getKv<PrinterKv | null>(db, 'printer', null),
        };
      }, undefined),
    [],
  );
  const [form, setForm] = useState<ShopSettings>(() => shopSettings(undefined));
  const [taxText, setTaxText] = useState('0');
  const [branch, setBranch] = useState<BranchSettings>({
    name: '',
    bill_prefix: '',
    address: '',
    phone: '',
  });
  /** A newly chosen logo, saved by the section's Save button with the shop fields. */
  const [logoDraft, setLogoDraft] = useState<LogoData | null>(null);
  /** The logo currently shown: the saved bitmap or the draft's bitmap. */
  const [logoBitmap, setLogoBitmap] = useState<LogoData['bitmap'] | null>(null);
  /** Save the logo (new or removed) with the next section Save. */
  const [logoDirty, setLogoDirty] = useState(false);
  /** A chosen file is still being resized/dithered; Save must wait for it. */
  const [logoProcessing, setLogoProcessing] = useState(false);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  /** A typed phone that cannot be parsed must block Save, not erase the saved one. */
  const [phoneValid, setPhoneValid] = useState(true);
  const [branchPhoneValid, setBranchPhoneValid] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const loaded = useRef(false);
  const cachedLogoPreview = useRef<{
    bitmap: LogoData['bitmap'];
    previewUrl: string;
  } | null>(null);

  useEffect(() => {
    if (!data?.shop || loaded.current) return;
    loaded.current = true;
    const settings = shopSettings(data.shop);
    setForm(settings);
    setTaxText(String(settings.tax_rate_bp / 100));
    if (data.branch) {
      setBranch({
        name: String(data.branch.name ?? ''),
        bill_prefix: String(data.branch.bill_prefix ?? ''),
        address: String(data.branch.address ?? ''),
        phone: String(data.branch.phone ?? ''),
      });
      setBranchPhoneValid(true);
    }
    if (data.logo) setLogoBitmap(data.logo);
  }, [data]);

  // A logo restored from the synced shop row / R2 file by the background repair
  // should appear here without reopening the screen. Local unsaved edits win.
  useEffect(() => {
    if (!data || logoDirty) return;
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
    try {
      const previewUrl = ditheredPreview(logoBitmap);
      cachedLogoPreview.current = { bitmap: logoBitmap, previewUrl };
      setLogoUrl(previewUrl);
    } catch {
      setLogoUrl(null);
    }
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
    }),
    [form],
  );

  const shopGuard = useSubmitGuard();
  const branchGuard = useSubmitGuard();
  const saveShop = async () => {
    if (!phoneValid) {
      toast.push(t('errors.phone_invalid'), 'error');
      return;
    }
    if (!shopGuard.lock()) return;
    setSaving(true);
    try {
      const db = getDb();
      await updateShopSettings(db, form, staff?.id ?? null);
      // The logo belongs to the shop section, so its Save also persists a chosen or
      // removed logo; there is no separate Save logo action (screens/17).
      if (logoDirty) {
        await updateShopLogo(db, logoDraft, staff?.id ?? null);
        setLogoDraft(null);
        setLogoDirty(false);
      }
      toast.push(t('office.settings.saved'));
    } catch (err) {
      toast.push(
        err instanceof SettingsError
          ? t(`office.settings.error_${err.code}`)
          : t('errors.generic'),
        'error',
      );
    } finally {
      shopGuard.unlock();
      setSaving(false);
    }
  };
  const saveBranch = async () => {
    if (!branchPhoneValid) {
      toast.push(t('errors.phone_invalid'), 'error');
      return;
    }
    if (!data?.branch || !branchGuard.lock()) return;
    try {
      await updateBranchSettings(
        getDb(),
        String(data.branch.id),
        branch,
        staff?.id ?? null,
      );
      toast.push(t('office.settings.branch_saved'));
    } catch (err) {
      toast.push(
        err instanceof SettingsError
          ? t(`office.settings.error_${err.code}`)
          : t('errors.generic'),
        'error',
      );
    } finally {
      branchGuard.unlock();
    }
  };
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
    try {
      const processed = await processLogo(file, crop);
      cachedLogoPreview.current = {
        bitmap: processed.bitmap,
        previewUrl: processed.previewUrl,
      };
      setLogoDraft({
        png: processed.png,
        sha256: processed.sha256,
        bitmap: processed.bitmap,
      });
      setLogoBitmap(processed.bitmap);
      setLogoDirty(true);
    } catch (err) {
      toast.push(
        err instanceof LogoError ? t('setup.errors.logo') : t('errors.generic'),
        'error',
      );
    } finally {
      setLogoProcessing(false);
    }
  };
  const removeLogo = () => {
    setLogoDraft(null);
    setLogoBitmap(null);
    setLogoDirty(true);
  };

  if (!data) return <PageLoading compact />;
  const previewPaper = receiptPaper(data.printer);

  return (
    <SettingsPageLayout title={t('office.settings.title')} icon={<StoreIcon />}>
      <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
        <h2 className="text-title font-semibold">{t('setup.shop_title')}</h2>
        <label className="flex flex-col gap-1 text-small">
          {t('setup.shop_name')}
          <input
            className={fieldClass}
            maxLength={60}
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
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
              setForm({
                ...form,
                business_type: event.target.value,
              })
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
                onClick={() => setForm({ ...form, business_type: type })}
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
            value={form.phone}
            onChange={(phone) => setForm({ ...form, phone: phone ?? '' })}
            onValidityChange={setPhoneValid}
          />
          <label className="flex flex-col gap-1 text-small">
            {t('setup.city')}
            <input
              className={fieldClass}
              maxLength={40}
              value={form.city}
              onChange={(event) =>
                setForm({ ...form, city: event.target.value })
              }
            />
          </label>
        </div>
        <label className="flex flex-col gap-1 text-small">
          {t('setup.address')}
          <input
            className={fieldClass}
            maxLength={120}
            value={form.address}
            onChange={(event) =>
              setForm({ ...form, address: event.target.value })
            }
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
                setForm({
                  ...form,
                  ntn: event.target.value.slice(0, SHOP_GOVT_ID_MAX),
                })
              }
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
                setForm({
                  ...form,
                  strn: event.target.value.slice(0, SHOP_GOVT_ID_MAX),
                })
              }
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
              onClick={removeLogo}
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
        <button
          type="button"
          className={`${buttonPrimary} self-start`}
          disabled={saving || readOnly || logoProcessing || !phoneValid}
          onClick={() => void saveShop()}
        >
          {t('office.settings.save')}
        </button>
      </section>

      <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
        <h2 className="text-title font-semibold">{t('setup.receipt_title')}</h2>
        <label className="flex flex-col gap-1 text-small">
          {t('setup.header')}
          <textarea
            className={textareaClass}
            maxLength={120}
            value={form.receipt_header}
            onChange={(event) =>
              setForm({ ...form, receipt_header: event.target.value })
            }
          />
        </label>
        <label className="flex flex-col gap-1 text-small">
          {t('setup.footer')}
          <textarea
            className={textareaClass}
            maxLength={160}
            value={form.receipt_footer}
            onChange={(event) =>
              setForm({ ...form, receipt_footer: event.target.value })
            }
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
                const text = event.target.value;
                setTaxText(text);
                const bp = parsePercentToBp(text);
                if (bp !== null)
                  setForm({
                    ...form,
                    tax_rate_bp: Math.max(0, Math.min(5000, bp)),
                  });
              }}
              onBlur={() => {
                // Empty means "no tax" (screens/17), not a silent revert to the old rate.
                if (taxText.trim() === '') {
                  setTaxText('0');
                  setForm({ ...form, tax_rate_bp: 0 });
                  return;
                }
                setTaxText(String(form.tax_rate_bp / 100));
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
                setForm({ ...form, tax_label: event.target.value })
              }
            />
          </label>
          <label className="flex flex-col gap-1 text-small">
            {t('office.settings.round_total')}
            <select
              className={fieldClass}
              value={form.round_total_to}
              onChange={(event) =>
                setForm({
                  ...form,
                  round_total_to: Number(event.target.value) as
                    | 1
                    | 100
                    | 500
                    | 1000,
                })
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
                setForm({
                  ...form,
                  refund_rounding: event.target.value as
                    | 'nearest'
                    | 'down'
                    | 'none',
                })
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
                setForm({
                  ...form,
                  receipt_language: event.target.value as 'app' | 'en' | 'ur',
                })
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
                setForm({
                  ...form,
                  number_grouping: event.target.value as 'intl' | 'lakh',
                })
              }
            >
              <option value="intl">{t('office.settings.grouping_intl')}</option>
              <option value="lakh">{t('office.settings.grouping_lakh')}</option>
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
                setForm({
                  ...form,
                  tax_mode: event.target.checked ? 'inclusive' : 'exclusive',
                })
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
                setForm({
                  ...form,
                  show_logo_on_receipt: event.target.checked,
                })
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
                setForm({
                  ...form,
                  show_shop_name_on_receipt: event.target.checked,
                })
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
                setForm({
                  ...form,
                  show_cashier_on_receipt: event.target.checked,
                })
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
                setForm({ ...form, show_payment_details: event.target.checked })
              }
            />
            {t('office.settings.show_payment_details')}
          </label>
          <label className="flex min-h-11 items-center gap-3 text-small">
            <input
              type="checkbox"
              className="size-5 shrink-0"
              checked={form.show_you_saved}
              onChange={(event) =>
                setForm({ ...form, show_you_saved: event.target.checked })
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
                setForm({ ...form, print_warranty: event.target.checked })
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
        <button
          type="button"
          className={`${buttonQuiet} self-start`}
          disabled={saving || readOnly || logoProcessing || !phoneValid}
          onClick={() => void saveShop()}
        >
          {t('office.settings.save')}
        </button>
      </section>

      {data.branch ? (
        <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4">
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
                  setBranch({ ...branch, name: event.target.value })
                }
              />
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('office.settings.bill_prefix')}
              <input
                className={fieldClass}
                maxLength={6}
                value={branch.bill_prefix}
                onChange={(event) =>
                  setBranch({
                    ...branch,
                    bill_prefix: event.target.value.toUpperCase(),
                  })
                }
              />
            </label>
            <label className="flex flex-col gap-1 text-small">
              {t('setup.address')}
              <input
                className={fieldClass}
                value={branch.address}
                onChange={(event) =>
                  setBranch({ ...branch, address: event.target.value })
                }
              />
            </label>
            <PhoneInput
              label={t('setup.phone')}
              showWhatsApp={false}
              value={branch.phone}
              onChange={(phone) => setBranch({ ...branch, phone: phone ?? '' })}
              onValidityChange={setBranchPhoneValid}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={buttonQuiet}
              disabled={readOnly || !branchPhoneValid}
              onClick={() => void saveBranch()}
            >
              {t('office.settings.save')}
            </button>
            <button
              type="button"
              className={buttonQuiet}
              disabled
              title={t('office.settings.add_branch_soon')}
            >
              {t('office.settings.add_branch')}
            </button>
          </div>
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
