import {
  generateSku,
  isWeakPin,
  normaliseNumericText,
  parsePkPhone,
  parseQtyToMilli,
} from '@bikri/core';
import { useNavigate } from '@tanstack/react-router';
import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { BikriMark } from '../components/BikriMark.tsx';
import {
  buttonPrimary,
  buttonQuiet,
  fieldClass,
} from '../components/classes.ts';
import {
  type CropArea,
  ImageCropDialog,
} from '../components/ImageCropDialog.tsx';
import { CheckIcon } from '../components/icons.tsx';
import { MoneyInput } from '../components/MoneyInput.tsx';
import { PhoneInput } from '../components/PhoneInput.tsx';
import { ShopIllustration } from '../components/ShopIllustration.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { tenantInfo } from '../data/localTenant.ts';
import {
  BUSINESS_TYPES,
  type BusinessType,
  DEFAULT_FOOTER,
  finishSetup,
  loadSetupDraft,
  ROUND_OPTIONS,
  SetupAlreadyDoneError,
  type SetupDraft,
  type SetupInput,
  SHOP_GOVT_ID_MAX,
  saveSetupDraft,
} from '../data/setup.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { isLocale, setLanguage } from '../i18n/i18n.ts';
import { composing, dialogOpen } from '../lib/hotkeys.ts';
import {
  isValidLogoFile,
  type ProcessedLogo,
  processLogo,
} from '../lib/logo.ts';
import { useSession } from '../state/session.ts';
import { PinBoxes } from './PinBoxes.tsx';

const ReceiptPreview = lazy(() =>
  import('../print/ReceiptPreview.tsx').then((m) => ({
    default: m.ReceiptPreview,
  })),
);

type Step = 0 | 1 | 2 | 3 | 4;
type Errors = Record<string, string>;
type ProductDraft = {
  name: string;
  sku: string;
  barcode: string;
  cost: number;
  price: number;
  opening: string;
};

const EMPTY_SHOP: SetupInput['shop'] = {
  name: '',
  business_type: 'electronics',
  phone: '',
  address: '',
  city: '',
  ntn: '',
  strn: '',
};
const EMPTY_RECEIPT: SetupInput['receipt'] = {
  header: '',
  footer: DEFAULT_FOOTER,
  tax_rate_bp: 0,
  inclusive: false,
  round_total_to: 100,
};
const LANGS = [
  ['en', 'shell.lang_en'],
  ['ur', 'shell.lang_ur'],
  ['roman-ur', 'shell.lang_roman_ur'],
] as const;

/** Parses "17" / "17.5" / "۱۷" into basis points, or null when outside 0–25 or > 2 decimals. */
export function parseTaxPercent(text: string): number | null {
  const clean = normaliseNumericText(text).trim();
  if (clean === '') return 0;
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(clean)) return null;
  const [whole = '0', frac = ''] = clean.split('.');
  const bp = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return bp <= 2500 ? bp : null;
}

/**
 * `kv.setup_draft` deliberately never stores the PIN, so a reload can only resume up to
 * the owner/PIN step. Restoring a later step let Finish run with an empty PIN (UI-C1).
 */
export function resumeStep(step: number): Step {
  if (!Number.isFinite(step)) return 0;
  return Math.min(Math.max(Math.trunc(step), 0), 2) as Step;
}

function Field({
  id,
  label,
  error,
  required = false,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  /** Shows a visible required mark (screens/01: name, phone and address are required). */
  required?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-small text-text">
        {label}
        {required ? (
          <span className="text-danger">
            <span aria-hidden="true"> *</span>
            <span className="sr-only"> ({t('common.required')})</span>
          </span>
        ) : null}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-small text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SetupWizardContent() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const unlock = useSession((s) => s.unlock);
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const cardRef = useRef<HTMLFormElement>(null);

  const [loaded, setLoaded] = useState(false);
  const [step, setStep] = useState<Step>(0);
  const [shop, setShop] = useState(EMPTY_SHOP);
  const [ownerName, setOwnerName] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [receipt, setReceipt] = useState(EMPTY_RECEIPT);
  const [taxText, setTaxText] = useState('0');
  const [logo, setLogo] = useState<ProcessedLogo | null>(null);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [showMore, setShowMore] = useState(false);
  const [product, setProduct] = useState<ProductDraft | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [phoneValid, setPhoneValid] = useState(true);
  const [busy, setBusy] = useState(false);
  const applyLogo = async (file: File, crop: CropArea) => {
    setLogoFile(null);
    try {
      setLogo(await processLogo(file, crop));
      setErrors((value) => {
        const { logo: _drop, ...rest } = value;
        return rest;
      });
    } catch {
      setErrors((value) => ({ ...value, logo: t('setup.errors.logo') }));
    }
  };

  useEffect(() => {
    const db = getDb();
    void (async () => {
      const draft = await loadSetupDraft(db);
      if (draft) {
        setStep(resumeStep(draft.step));
        setShop(draft.shop);
        setOwnerName(draft.owner.name);
        setReceipt(draft.receipt);
        setTaxText(String(draft.receipt.tax_rate_bp / 100));
      } else {
        const tenant = await tenantInfo(db);
        if (tenant) setShop((s) => ({ ...s, name: tenant.display_name }));
      }
      setLoaded(true);
    })();
  }, []);

  useEffect(() => {
    if (!loaded) return;
    const draft: SetupDraft = {
      step,
      shop,
      owner: { name: ownerName },
      receipt,
    };
    void saveSetupDraft(getDb(), draft);
  }, [loaded, step, shop, ownerName, receipt]);

  const focusFirstError = (found: Errors) => {
    requestAnimationFrame(() => {
      const first = Object.keys(found)[0];
      if (first) document.getElementById(id(first))?.focus();
    });
  };

  const validate = (s: Step): Errors => {
    const e: Errors = {};
    if (s === 1) {
      const name = shop.name.trim();
      if (name.length < 2 || name.length > 60)
        e.shop_name = t('setup.errors.shop_name');
      if (!phoneValid || !parsePkPhone(shop.phone, 'any'))
        e.phone = t('errors.phone_invalid');
      const address = shop.address.trim();
      if (address.length < 5 || address.length > 120)
        e.address = t('setup.errors.address');
      if (shop.city.trim().length > 40) e.city = t('setup.errors.too_long');
    }
    if (s === 2) {
      const name = ownerName.trim();
      if (name.length < 2 || name.length > 40)
        e.owner_name = t('setup.errors.owner_name');
      if (!/^\d{4}$/.test(pin) || isWeakPin(pin))
        e.pin = t('setup.errors.pin_weak');
      else if (pin2 !== pin) e.pin2 = t('setup.errors.pin_mismatch');
    }
    if (s === 3) {
      if (parseTaxPercent(taxText) === null) e.tax = t('setup.errors.tax');
      if (receipt.header.length > 120 || receipt.header.split('\n').length > 3)
        e.header = t('setup.errors.too_long');
      if (receipt.footer.length > 160 || receipt.footer.split('\n').length > 3)
        e.footer = t('setup.errors.too_long');
    }
    if (s === 4 && product) {
      if (product.name.trim() === '')
        e.product_name = t('setup.errors.product_name');
      else if (
        product.opening.trim() !== '' &&
        parseQtyToMilli(product.opening, 'pc') === null
      )
        e.opening = t('setup.errors.opening');
    }
    return e;
  };

  const goTo = (next: Step) => {
    setErrors({});
    // No header pre-fill: the receipt already prints the shop name and address above the
    // header, so pre-filling them printed the address twice (D-102).
    setStep(next);
  };

  const finishGuard = useRef(false);
  const finish = async (
    withProduct: boolean,
    then: '/' | '/products/import' = '/',
  ) => {
    // Revalidate every prior step: a draft restore can land here with fields that were
    // never checked (or an empty PIN), and finishSetup would commit an unusable shop.
    const checked: Step[] = withProduct ? [1, 2, 3, 4] : [1, 2, 3];
    for (const s of checked) {
      const found = validate(s);
      if (Object.keys(found).length === 0) continue;
      setErrors(found);
      setStep(s);
      return focusFirstError(found);
    }
    setErrors({});
    // Enter and a click on Finish can land in the same tick; lock before awaiting.
    if (finishGuard.current) return;
    finishGuard.current = true;
    setBusy(true);
    useSession.getState().setAfterSetup(then);
    try {
      const input: SetupInput = {
        shop,
        owner: { name: ownerName, pin },
        receipt,
        product:
          withProduct && product
            ? {
                name_en: product.name,
                sku: product.sku || generateSku(product.name),
                barcodes: product.barcode ? [product.barcode] : [],
                cost: product.cost,
                price: product.price,
                opening_milli: parseQtyToMilli(product.opening, 'pc') ?? 0,
              }
            : null,
      };
      const { owner } = await finishSetup(getDb(), input, { logo });
      unlock({ staff_id: owner.id, role: 'owner', unlocked_at: Date.now() });
      if (!navigator.onLine) toast.push(t('setup.saved_offline'));
      useSession.getState().setJustSetUp(true);
      await navigate({ to: then });
    } catch (error) {
      if (error instanceof SetupAlreadyDoneError) {
        toast.push(t('setup.already_done'));
        await navigate({ to: '/' });
        return;
      }
      // Never rethrow from a `void finish(...)` handler: the wizard would stop
      // silently and the owner would not know the shop was not saved.
      toast.push(t('errors.generic'), 'error');
    } finally {
      finishGuard.current = false;
      setBusy(false);
    }
  };

  const next = () => {
    if (step === 0) return goTo(1);
    const found = validate(step);
    setErrors(found);
    if (Object.keys(found).length > 0) return focusFirstError(found);
    if (step === 4) return void finish(product !== null);
    goTo((step + 1) as Step);
  };
  const back = () => {
    if (step > 1) goTo((step - 1) as Step);
  };

  const keyRef = useRef({ next, back });
  keyRef.current = { next, back };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (composing(event)) return;
      if (event.defaultPrevented || dialogOpen()) return;
      if (
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        /^Digit[123]$/.test(event.code)
      ) {
        const lang = LANGS[Number(event.code.slice(-1)) - 1]?.[0];
        if (lang) {
          event.preventDefault();
          void setLanguage(lang);
        }
        return;
      }
      if (event.key === 'Escape') keyRef.current.back();
      // Enter = Next when focus is outside the form's fields (inside them the form submits itself).
      const target = event.target as HTMLElement | null;
      if (event.key === 'Enter' && (!target || target === document.body)) {
        event.preventDefault();
        keyRef.current.next();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    next();
  };

  if (!loaded) return null;
  const language = isLocale(i18n.language) ? i18n.language : 'en';
  const err = (k: string) => errors[k];
  const described = (k: string) =>
    errors[k]
      ? { 'aria-invalid': true as const, 'aria-describedby': `${id(k)}-error` }
      : {};

  return (
    <main className="flex min-h-dvh items-center justify-center bg-bg px-3 py-6 text-text">
      <div
        className={`grid w-full max-w-[896px] gap-6 lg:grid-cols-[20rem_minmax(0,1fr)] lg:items-stretch ${step === 0 ? '' : 'lg:min-h-[calc(100dvh-3rem)]'}`}
      >
        <aside className="hidden flex-col justify-between gap-8 rounded-card bg-rail p-6 text-rail-ink shadow-card lg:flex">
          <div>
            <div className="flex items-center gap-2">
              <BikriMark className="size-10" tone="reversed" />
              <span className="text-h2 font-semibold tracking-wordmark">
                {t('common.app_name')}
              </span>
            </div>
            <p className="mt-6 text-title font-semibold">
              {t('setup.brand_title')}
            </p>
            <ul className="mt-4 flex flex-col gap-3 text-small text-rail-muted">
              {[
                t('setup.brand_offline'),
                t('setup.brand_private'),
                t('setup.brand_fast'),
              ].map((line) => (
                <li key={line} className="flex gap-2">
                  <span
                    aria-hidden="true"
                    className="mt-1.5 size-1.5 shrink-0 rounded-full bg-rail-active"
                  />
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          </div>
          <ShopIllustration className="h-24 w-full text-rail-muted opacity-80" />
        </aside>
        <form
          ref={cardRef}
          noValidate
          onSubmit={onSubmit}
          className="w-full rounded-card border border-divider bg-surface p-5 shadow-card"
        >
          <header className="mb-4 flex items-center gap-2.5">
            <BikriMark className="size-8 lg:hidden" />
            <span className="text-h2 font-semibold tracking-wordmark lg:hidden">
              {t('common.app_name')}
            </span>
            {step > 0 ? (
              <span className="text-small text-text-muted" aria-live="polite">
                {t('setup.step_of', { n: step })}
              </span>
            ) : null}
            {step > 0 ? (
              <label className="ms-auto">
                <span className="sr-only">{t('shell.language')}</span>
                <select
                  className="h-11 rounded-control border border-border-strong bg-surface px-2"
                  value={language}
                  onChange={(e) => {
                    if (isLocale(e.target.value))
                      void setLanguage(e.target.value);
                  }}
                >
                  {LANGS.map(([code, key]) => (
                    <option key={code} value={code}>
                      {t(key)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </header>

          {step > 0 ? (
            <div className="mb-4 flex gap-1" aria-hidden="true">
              {[1, 2, 3, 4].map((n) => (
                <span
                  key={n}
                  className={`h-1.5 flex-1 rounded-full ${n <= step ? 'bg-primary' : 'bg-surface-2'}`}
                />
              ))}
            </div>
          ) : null}

          {step === 0 ? (
            <section className="flex flex-col gap-4">
              <h1 className="text-h1 font-semibold">{t('setup.welcome')}</h1>
              <p className="text-text-muted">{t('setup.welcome_hint')}</p>
              <div className="grid gap-2 sm:grid-cols-3">
                {LANGS.map(([code, key]) => (
                  <button
                    key={code}
                    type="button"
                    aria-pressed={language === code}
                    className={`${buttonQuiet} inline-flex min-h-16 items-center justify-center gap-2 text-h2 aria-pressed:border-primary aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
                    onClick={() => void setLanguage(code)}
                  >
                    {language === code ? (
                      <CheckIcon className="size-4 shrink-0" />
                    ) : null}
                    {t(key)}
                  </button>
                ))}
              </div>
              {import.meta.env.DEV ? (
                <button
                  type="button"
                  className="min-h-11 self-start text-small text-text-muted underline underline-offset-2"
                  onClick={() => void navigate({ to: '/dev/demo' })}
                >
                  {t('dev.seed')}
                </button>
              ) : null}
              <button type="submit" className={buttonPrimary}>
                {t('setup.start')}
              </button>
            </section>
          ) : null}

          {step === 1 ? (
            <section className="flex flex-col gap-3">
              <h1 className="text-h1 font-semibold">{t('setup.shop_title')}</h1>
              <Field
                id={id('shop_name')}
                label={t('setup.shop_name')}
                error={err('shop_name')}
                required
              >
                <input
                  id={id('shop_name')}
                  className={fieldClass}
                  value={shop.name}
                  maxLength={60}
                  required
                  onChange={(e) => setShop({ ...shop, name: e.target.value })}
                  {...described('shop_name')}
                />
              </Field>
              <fieldset>
                <legend className="mb-1 text-small">
                  {t('setup.business_type')}
                </legend>
                <div className="flex flex-wrap gap-2">
                  {BUSINESS_TYPES.map((type) => (
                    <button
                      key={type}
                      type="button"
                      aria-pressed={shop.business_type === type}
                      className="min-h-11 rounded-control border border-border-strong px-3 aria-pressed:border-primary aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink"
                      onClick={() =>
                        setShop({
                          ...shop,
                          business_type: type as BusinessType,
                        })
                      }
                    >
                      {t(`setup.biz.${type}`)}
                    </button>
                  ))}
                </div>
              </fieldset>
              <p className="text-small text-text-muted">
                {t('setup.currency')}: PKR (Rs)
              </p>
              <div>
                <PhoneInput
                  id={id('phone')}
                  label={t('setup.phone')}
                  required
                  kind="any"
                  value={shop.phone}
                  onChange={(e164) => setShop({ ...shop, phone: e164 ?? '' })}
                  onValidityChange={setPhoneValid}
                />
                {err('phone') ? (
                  <p
                    id={`${id('phone')}-error`}
                    className="mt-1 text-small text-danger"
                  >
                    {err('phone')}
                  </p>
                ) : null}
              </div>
              <Field
                id={id('address')}
                label={t('setup.address')}
                error={err('address')}
                required
              >
                <textarea
                  id={id('address')}
                  rows={2}
                  maxLength={120}
                  className={`${fieldClass} h-auto py-2 font-sans`}
                  value={shop.address}
                  required
                  onChange={(e) =>
                    setShop({ ...shop, address: e.target.value })
                  }
                  {...described('address')}
                />
              </Field>
              <Field
                id={id('city')}
                label={t('setup.city')}
                error={err('city')}
              >
                <input
                  id={id('city')}
                  className={fieldClass}
                  maxLength={40}
                  value={shop.city}
                  onChange={(e) => setShop({ ...shop, city: e.target.value })}
                />
              </Field>
              <button
                type="button"
                aria-expanded={showMore}
                className="inline-flex min-h-11 min-w-11 items-center justify-center self-start text-small text-primary"
                onClick={() => setShowMore(!showMore)}
              >
                {t('setup.more')}
              </button>
              {showMore ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field id={id('ntn')} label={t('setup.ntn')}>
                    <input
                      id={id('ntn')}
                      className={fieldClass}
                      maxLength={SHOP_GOVT_ID_MAX}
                      value={shop.ntn}
                      onChange={(e) =>
                        setShop({
                          ...shop,
                          ntn: e.target.value.slice(0, SHOP_GOVT_ID_MAX),
                        })
                      }
                    />
                  </Field>
                  <Field id={id('strn')} label={t('setup.strn')}>
                    <input
                      id={id('strn')}
                      className={fieldClass}
                      maxLength={SHOP_GOVT_ID_MAX}
                      value={shop.strn}
                      onChange={(e) =>
                        setShop({
                          ...shop,
                          strn: e.target.value.slice(0, SHOP_GOVT_ID_MAX),
                        })
                      }
                    />
                  </Field>
                </div>
              ) : null}
            </section>
          ) : null}

          {step === 2 ? (
            <section className="flex flex-col gap-3">
              <h1 className="text-h1 font-semibold">
                {t('setup.owner_title')}
              </h1>
              <Field
                id={id('owner_name')}
                label={t('setup.owner_name')}
                error={err('owner_name')}
              >
                <input
                  id={id('owner_name')}
                  className={fieldClass}
                  maxLength={40}
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  {...described('owner_name')}
                />
              </Field>
              <PinBoxes
                idPrefix={id('pin')}
                label={t('setup.pin')}
                value={pin}
                onChange={setPin}
                error={err('pin')}
              />
              <PinBoxes
                idPrefix={id('pin2')}
                label={t('setup.pin_confirm')}
                value={pin2}
                onChange={setPin2}
                error={err('pin2')}
              />
              <p className="text-small text-text-muted">
                {t('setup.pin_hint')}
              </p>
            </section>
          ) : null}

          {step === 3 ? (
            <section className="grid gap-4 md:grid-cols-[1fr_340px]">
              <div className="flex flex-col gap-3">
                <h1 className="text-h1 font-semibold">
                  {t('setup.receipt_title')}
                </h1>
                <div>
                  <span className="mb-1 block text-small">
                    {t('setup.logo')}
                  </span>
                  <div className="flex items-center gap-2">
                    <label className={buttonQuiet}>
                      {t('setup.logo_choose')}
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/svg+xml"
                        className="sr-only"
                        data-testid="logo-input"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            if (!isValidLogoFile(file)) {
                              setErrors((value) => ({
                                ...value,
                                logo: t('setup.errors.logo'),
                              }));
                            } else {
                              setErrors((value) => {
                                const { logo: _drop, ...rest } = value;
                                return rest;
                              });
                              setLogoFile(file);
                            }
                          }
                          e.target.value = '';
                        }}
                      />
                    </label>
                    {logo ? (
                      <button
                        type="button"
                        className="inline-flex min-h-11 items-center text-small text-primary"
                        onClick={() => setLogo(null)}
                      >
                        {t('setup.logo_remove')}
                      </button>
                    ) : null}
                  </div>
                  {err('logo') ? (
                    <p className="mt-1 text-small text-danger">{err('logo')}</p>
                  ) : null}
                </div>
                <Field
                  id={id('header')}
                  label={t('setup.header')}
                  error={err('header')}
                >
                  <textarea
                    id={id('header')}
                    rows={3}
                    maxLength={120}
                    className={`${fieldClass} h-auto py-2 font-sans`}
                    value={receipt.header}
                    onChange={(e) =>
                      setReceipt({ ...receipt, header: e.target.value })
                    }
                  />
                </Field>
                <Field
                  id={id('footer')}
                  label={t('setup.footer')}
                  error={err('footer')}
                >
                  <textarea
                    id={id('footer')}
                    rows={3}
                    maxLength={160}
                    className={`${fieldClass} h-auto py-2 font-sans`}
                    value={receipt.footer}
                    onChange={(e) =>
                      setReceipt({ ...receipt, footer: e.target.value })
                    }
                  />
                </Field>
                <Field id={id('tax')} label={t('setup.tax')} error={err('tax')}>
                  <input
                    id={id('tax')}
                    inputMode="decimal"
                    className={fieldClass}
                    value={taxText}
                    aria-describedby={`${id('tax')}-hint`}
                    onChange={(e) => {
                      setTaxText(e.target.value);
                      const bp = parseTaxPercent(e.target.value);
                      if (bp !== null)
                        setReceipt({
                          ...receipt,
                          tax_rate_bp: bp,
                          inclusive: bp > 0 && receipt.inclusive,
                        });
                    }}
                  />
                  <p
                    id={`${id('tax')}-hint`}
                    className="mt-1 text-small text-text-muted"
                  >
                    {t('setup.tax_hint')}
                  </p>
                </Field>
                {receipt.tax_rate_bp > 0 ? (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-checked={receipt.inclusive}
                      className="mt-1 h-5 w-5"
                      checked={receipt.inclusive}
                      onChange={(e) =>
                        setReceipt({ ...receipt, inclusive: e.target.checked })
                      }
                    />
                    <span>
                      {t('setup.inclusive')}
                      <span className="block text-small text-text-muted">
                        {t('setup.inclusive_hint')}
                      </span>
                    </span>
                  </label>
                ) : null}
                <Field id={id('round')} label={t('setup.round')}>
                  <select
                    id={id('round')}
                    className={fieldClass}
                    value={receipt.round_total_to}
                    onChange={(e) =>
                      setReceipt({
                        ...receipt,
                        round_total_to: Number(
                          e.target.value,
                        ) as SetupInput['receipt']['round_total_to'],
                      })
                    }
                  >
                    {ROUND_OPTIONS.map((v) => (
                      <option key={v} value={v}>
                        {v === 1
                          ? t('setup.round_none')
                          : v === 100
                            ? t('setup.round_rupee')
                            : t('setup.round_rs', { n: v / 100 })}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <Suspense fallback={null}>
                <ReceiptPreview
                  logoUrl={logo?.previewUrl ?? null}
                  shop={{
                    ...shop,
                    header: receipt.header,
                    footer: receipt.footer,
                    tax_rate_bp: receipt.tax_rate_bp,
                    inclusive: receipt.inclusive,
                  }}
                />
              </Suspense>
            </section>
          ) : null}

          {step === 4 ? (
            <section className="flex flex-col gap-3">
              <h1 className="text-h1 font-semibold">
                {t('setup.products_title')}
              </h1>
              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  aria-pressed={product !== null}
                  className={`${buttonQuiet} min-h-16 aria-pressed:border-primary`}
                  onClick={() =>
                    setProduct(
                      product ?? {
                        name: '',
                        sku: '',
                        barcode: '',
                        cost: 0,
                        price: 0,
                        opening: '',
                      },
                    )
                  }
                >
                  {t('setup.add_one')}
                </button>
                <button
                  type="button"
                  className={`${buttonQuiet} min-h-16 flex-col`}
                  disabled={busy}
                  onClick={() => void finish(false, '/products/import')}
                >
                  {t('setup.import')}
                  <span className="text-small text-text-muted">
                    {t('setup.import_hint')}
                  </span>
                </button>
              </div>
              {product ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <Field
                      id={id('product_name')}
                      label={t('setup.product_name')}
                      error={err('product_name')}
                    >
                      <input
                        id={id('product_name')}
                        className={fieldClass}
                        maxLength={80}
                        value={product.name}
                        onChange={(e) =>
                          setProduct({ ...product, name: e.target.value })
                        }
                        {...described('product_name')}
                      />
                    </Field>
                  </div>
                  <Field id={id('barcode')} label={t('setup.barcode')}>
                    <input
                      id={id('barcode')}
                      className={fieldClass}
                      value={product.barcode}
                      onChange={(e) =>
                        setProduct({ ...product, barcode: e.target.value })
                      }
                    />
                  </Field>
                  <Field id={id('sku')} label={t('setup.sku')}>
                    <div className="flex gap-2">
                      <input
                        id={id('sku')}
                        className={fieldClass}
                        value={product.sku}
                        onChange={(e) =>
                          setProduct({ ...product, sku: e.target.value })
                        }
                      />
                      <button
                        type="button"
                        className={buttonQuiet}
                        onClick={() =>
                          setProduct({
                            ...product,
                            sku: generateSku(product.name),
                          })
                        }
                      >
                        {t('setup.generate')}
                      </button>
                    </div>
                  </Field>
                  <MoneyInput
                    label={t('setup.cost')}
                    value={product.cost}
                    onChange={(v) => setProduct({ ...product, cost: v ?? 0 })}
                  />
                  <MoneyInput
                    label={t('setup.price')}
                    value={product.price}
                    onChange={(v) => setProduct({ ...product, price: v ?? 0 })}
                  />
                  <Field
                    id={id('opening')}
                    label={t('setup.opening_stock')}
                    error={err('opening')}
                  >
                    <input
                      id={id('opening')}
                      inputMode="decimal"
                      className={fieldClass}
                      value={product.opening}
                      onChange={(e) =>
                        setProduct({ ...product, opening: e.target.value })
                      }
                    />
                  </Field>
                </div>
              ) : null}
            </section>
          ) : null}

          {step > 0 ? (
            <footer className="mt-5 flex items-center gap-2">
              {step > 1 ? (
                <button type="button" className={buttonQuiet} onClick={back}>
                  {t('setup.back')}
                </button>
              ) : null}
              {step === 4 ? (
                <button
                  type="button"
                  className="ms-auto min-h-11 px-3 text-primary"
                  disabled={busy}
                  onClick={() => void finish(false)}
                >
                  {t('setup.skip')}
                </button>
              ) : null}
              <button
                type="submit"
                className={`${buttonPrimary} ${step === 4 ? '' : 'ms-auto'}`}
                disabled={busy}
              >
                {step === 4 ? t('setup.finish') : t('setup.next')}
              </button>
            </footer>
          ) : null}
        </form>
      </div>
      <ImageCropDialog
        kind="logo"
        open={logoFile !== null}
        file={logoFile}
        onClose={() => setLogoFile(null)}
        onConfirm={(crop) => {
          if (logoFile) void applyLogo(logoFile, crop);
        }}
      />
    </main>
  );
}

export function SetupWizard() {
  return (
    <AreaStrings area="office">
      <SetupWizardContent />
    </AreaStrings>
  );
}
