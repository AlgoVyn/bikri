import { API_BASE, BASE_PATH } from '@bikri/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BikriMark } from '../components/BikriMark.tsx';
import {
  buttonPrimary,
  fieldClass,
  textareaClass,
} from '../components/classes.ts';
import { StoreIcon } from '../components/icons.tsx';
import { LanguageSelect } from '../components/LanguageSelect.tsx';
import { PhoneInput } from '../components/PhoneInput.tsx';
import { useToast } from '../components/Toast.tsx';
import { AreaStrings } from '../i18n/areas.tsx';

type FormState = {
  shop_name: string;
  owner_name: string;
  email: string;
  phone: string;
  city: string;
  business_type: string;
  note: string;
  website: string;
};

const EMPTY: FormState = {
  shop_name: '',
  owner_name: '',
  email: '',
  phone: '',
  city: '',
  business_type: 'mobile',
  note: '',
  website: '',
};

export function RequestShopPage() {
  return (
    <AreaStrings area="public">
      <RequestShop />
    </AreaStrings>
  );
}

function RequestShop() {
  const { t } = useTranslation();
  const toast = useToast();
  const [form, setForm] = useState<FormState>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [phoneValid, setPhoneValid] = useState(true);

  const set = (key: keyof FormState, value: string) =>
    setForm((current) => ({ ...current, [key]: value }));

  const submit = async () => {
    if (busy) return;
    if (!phoneValid) {
      toast.push(t('errors.phone_invalid'), 'error');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`${API_BASE}/public/shop-requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(form),
      });
      if (response.status === 202) {
        setSent(true);
        return;
      }
      toast.push(
        response.status === 429
          ? t('register.error_rate')
          : t('register.error_generic'),
        'error',
      );
    } catch {
      toast.push(t('register.error_generic'), 'error');
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-5 p-4 py-10">
        <Brand />
        <section
          data-testid="register-success"
          className="rounded-card border border-divider bg-surface p-5 shadow-card"
        >
          <h1 className="text-h1 font-semibold">
            {t('register.success_title')}
          </h1>
          <p className="mt-2 text-text-muted">{t('register.success_body')}</p>
        </section>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-5 p-4 py-10">
      <Brand />
      <form
        className="flex flex-col gap-4 rounded-card border border-divider bg-surface p-5 shadow-card"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <h1 className="text-h1 font-semibold">{t('register.title')}</h1>
          <p className="mt-2 text-text-muted">{t('register.subtitle')}</p>
          <details className="mt-2 rounded-control bg-surface-2 p-3 text-small text-text-muted">
            <summary className="cursor-pointer font-medium text-text">
              {t('register.intro_title')}
            </summary>
            <p className="mt-2">{t('register.intro')}</p>
          </details>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-small sm:col-span-2">
            <span>
              {t('register.shop_name')}{' '}
              <span aria-hidden="true" className="text-danger">
                *
              </span>
            </span>
            <input
              data-testid="register-shop-name"
              className={fieldClass}
              required
              maxLength={60}
              value={form.shop_name}
              onChange={(event) => set('shop_name', event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-small">
            <span>
              {t('register.owner_name')}{' '}
              <span aria-hidden="true" className="text-danger">
                *
              </span>
            </span>
            <input
              data-testid="register-owner-name"
              className={fieldClass}
              required
              maxLength={60}
              value={form.owner_name}
              onChange={(event) => set('owner_name', event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-small">
            <span>
              {t('register.email')}{' '}
              <span aria-hidden="true" className="text-danger">
                *
              </span>
            </span>
            <input
              data-testid="register-email"
              className={fieldClass}
              dir="ltr"
              type="email"
              required
              maxLength={254}
              autoComplete="email"
              value={form.email}
              onChange={(event) => set('email', event.target.value)}
            />
          </label>
          <PhoneInput
            label={t('register.phone')}
            kind="any"
            testId="register-phone"
            showWhatsApp={false}
            value={form.phone}
            onChange={(phone) => set('phone', phone ?? '')}
            onValidityChange={setPhoneValid}
          />
          <label className="flex flex-col gap-1 text-small">
            <span>{t('register.city')}</span>
            <input
              data-testid="register-city"
              className={fieldClass}
              maxLength={60}
              value={form.city}
              onChange={(event) => set('city', event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-small sm:col-span-2">
            <span>{t('register.business_type')}</span>
            <select
              data-testid="register-business-type"
              className={fieldClass}
              value={form.business_type}
              onChange={(event) => set('business_type', event.target.value)}
            >
              <option value="mobile">{t('register.business_mobile')}</option>
              <option value="grocery">{t('register.business_grocery')}</option>
              <option value="other">{t('register.business_other')}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-small sm:col-span-2">
            <span>{t('register.note')}</span>
            <textarea
              data-testid="register-note"
              className={`${textareaClass} min-h-24 resize-y`}
              maxLength={500}
              value={form.note}
              onChange={(event) => set('note', event.target.value)}
            />
          </label>
        </div>
        <label className="sr-only" aria-hidden="true">
          Website
          <input
            tabIndex={-1}
            autoComplete="off"
            value={form.website}
            onChange={(event) => set('website', event.target.value)}
          />
        </label>
        <p className="text-small text-text-muted">{t('register.privacy')}</p>
        <div className="sticky bottom-0 z-10 -mx-5 border-t border-divider bg-surface px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="submit"
            data-testid="register-submit"
            className={`${buttonPrimary} w-full`}
            disabled={busy || !phoneValid}
          >
            {busy ? t('register.submitting') : t('register.submit')}
          </button>
        </div>
      </form>
      <p className="text-center text-small text-text-muted">
        {t('register.already_have_code')}{' '}
        <a
          className="inline-flex min-h-11 items-center text-primary underline underline-offset-2"
          href={`${BASE_PATH}/enrol`}
        >
          {t('register.connect_device')}
        </a>
      </p>
    </main>
  );
}

function Brand() {
  const { t } = useTranslation();
  return (
    <header className="flex items-center gap-3">
      <BikriMark className="size-10" />
      <div className="min-w-0 flex-1">
        <p className="text-h2 font-semibold tracking-wordmark">
          {t('common.app_name')}
        </p>
        <p className="flex items-center gap-1.5 text-small text-text-muted">
          <StoreIcon /> {t('register.brand')}
        </p>
      </div>
      <LanguageSelect />
    </header>
  );
}
