import { normaliseNumericText } from '@bikri/core';
import { barcodeLabelSvg, LABEL_SIZES } from '@bikri/printer';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { TagIcon } from '../components/icons.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { getKv, setKv } from '../data/kv.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { escapeLabelHtml } from '../lib/labelEscape.ts';
import { formatShopMoney } from '../lib/money.ts';
import { SettingsGuard } from './Guard.tsx';
import { SettingsPageLayout } from './Layout.tsx';

export type LabelSettings = {
  size: '50x25' | '38x25' | '40x30' | 'a4';
  showShop: boolean;
  showPrice: boolean;
  dpi: 203 | 300;
  start: number;
};

const DEFAULT: LabelSettings = {
  size: '50x25',
  showShop: false,
  showPrice: true,
  dpi: 203,
  start: 0,
};

/** Label size/contents for this device (screens/17/20; printing lands with T-052). */
export function LabelsPage() {
  return (
    <AreaStrings area="office">
      <SettingsGuard permission="catalog.edit">
        <LabelsContent />
      </SettingsGuard>
    </AreaStrings>
  );
}

function LabelsContent() {
  const { t } = useTranslation();
  const toast = useToast();
  const shop = useLiveQuery(
    () => safeDbQuery(() => getDb().shop.get('shop'), undefined),
    [],
  );
  const stored = useLiveQuery(
    () =>
      safeDbQuery(
        () => getKv<LabelSettings>(getDb(), 'label', DEFAULT),
        undefined,
      ),
    [],
  );
  const [form, setForm] = useState<LabelSettings>(DEFAULT);
  const [startText, setStartText] = useState(String(DEFAULT.start));
  useEffect(() => {
    if (stored) {
      setForm(stored);
      setStartText(String(stored.start));
    }
  }, [stored]);
  const save = async () => {
    try {
      await setKv(getDb(), 'label', form);
      toast.push(t('office.labels.saved'));
    } catch {
      toast.push(t('errors.generic'), 'error');
    }
  };
  const printTest = async () => {
    try {
      const barcode = 'BIKRI-TEST';
      const svg = barcodeLabelSvg(barcode, LABEL_SIZES[form.size], form.dpi);
      const { printLabelHtml } = await import('../lib/labelPrint.ts');
      await printLabelHtml(
        [
          `<div class="label">
            ${form.showShop ? `<div class="shop" dir="auto">${escapeLabelHtml(String(shop?.name ?? ''))}</div>` : ''}
            <div class="name" dir="auto">${escapeLabelHtml(t('office.labels.print_test'))}</div>
            ${form.showPrice ? `<div class="price">${escapeLabelHtml(formatShopMoney(100_000))}</div>` : ''}
            <div class="bars">${svg.svg}</div>
            <div class="value">${barcode}</div>
          </div>`,
        ],
        form,
      );
    } catch {
      toast.push(t('office.labels.charset'), 'error');
    }
  };
  const field =
    'h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-text';
  return (
    <SettingsPageLayout title={t('office.labels.title')} icon={<TagIcon />}>
      <section className="mx-auto flex w-full max-w-2xl flex-col gap-2 rounded-card border border-divider bg-surface p-4">
        <label className="flex flex-col gap-1 text-small">
          {t('office.labels.size')}
          <select
            className={field}
            value={form.size}
            onChange={(event) =>
              setForm({
                ...form,
                size: event.target.value as LabelSettings['size'],
              })
            }
          >
            <option value="50x25">{t('office.labels.size_50x25')}</option>
            <option value="38x25">{t('office.labels.size_38x25')}</option>
            <option value="40x30">{t('office.labels.size_40x30')}</option>
            <option value="a4">{t('office.labels.size_a4')}</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-small">
          <input
            type="checkbox"
            checked={form.showShop}
            onChange={(event) =>
              setForm({ ...form, showShop: event.target.checked })
            }
          />
          {t('office.labels.show_shop')}
        </label>
        <label className="flex items-center gap-2 text-small">
          <input
            type="checkbox"
            checked={form.showPrice}
            onChange={(event) =>
              setForm({ ...form, showPrice: event.target.checked })
            }
          />
          {t('office.labels.show_price')}
        </label>
        <label className="flex flex-col gap-1 text-small">
          {t('office.labels.dpi')}
          <select
            className={field}
            value={form.dpi}
            onChange={(event) =>
              setForm({ ...form, dpi: Number(event.target.value) as 203 | 300 })
            }
          >
            <option value={203}>203 dpi</option>
            <option value={300}>300 dpi</option>
          </select>
        </label>
        {form.size === 'a4' ? (
          <label className="flex flex-col gap-1 text-small">
            {t('office.labels.start')}
            <input
              type="number"
              min={0}
              max={23}
              className={field}
              value={startText}
              onChange={(event) => {
                const text = normaliseNumericText(event.target.value).replace(
                  /\D/gu,
                  '',
                );
                setStartText(text);
                // Emptying the field must not jump to 0 while it is retyped.
                if (text !== '')
                  setForm({
                    ...form,
                    start: Math.max(0, Math.min(23, Number(text))),
                  });
              }}
              onBlur={() => {
                if (startText === '') {
                  setStartText(String(form.start));
                  return;
                }
                const start = Math.max(0, Math.min(23, Number(startText)));
                setStartText(String(start));
                if (start !== form.start) setForm({ ...form, start });
              }}
            />
          </label>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={buttonPrimary}
            onClick={() => void save()}
          >
            {t('office.labels.save')}
          </button>
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => void printTest()}
          >
            {t('office.labels.print_test')}
          </button>
        </div>
        <p className="text-small text-text-muted">
          {t('office.labels.print_hint')}
        </p>
      </section>
    </SettingsPageLayout>
  );
}
