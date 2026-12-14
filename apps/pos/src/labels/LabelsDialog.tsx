import type { MasterRow } from '@bikri/db';
import {
  barcodeLabelSvg,
  LABEL_SIZES,
  LabelError,
  type LabelSizeId,
} from '@bikri/printer';
import { useLiveQuery } from 'dexie-react-hooks';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { Modal } from '../components/Modal.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { QtyInput } from '../components/QtyInput.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import { addProductBarcode, generateBarcode } from '../data/catalog.ts';
import { getDb } from '../data/db.ts';
import { getKv } from '../data/kv.ts';
import { ReadOnlyError } from '../data/write.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { escapeLabelHtml } from '../lib/labelEscape.ts';
import { printLabelHtml } from '../lib/labelPrint.ts';
import { formatShopMoney } from '../lib/money';
import type { LabelSettings } from '../settings/LabelsPage.ts';
import { useCatalogueMaster } from '../state/catalogue.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';

export type LabelSeed = { productId: string; copies: number };

const DEFAULT: LabelSettings = {
  size: '50x25',
  showShop: false,
  showPrice: true,
  dpi: 203,
  start: 0,
};

/** Print labels through the browser dialog (screens/20, T-052). */
export function LabelsDialog({
  open,
  onOpenChange,
  initial,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: LabelSeed[];
}) {
  return (
    <AreaStrings area="office">
      <LabelsDialogContent
        open={open}
        onOpenChange={onOpenChange}
        initial={initial}
      />
    </AreaStrings>
  );
}

function LabelsDialogContent({
  open,
  onOpenChange,
  initial,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: LabelSeed[];
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { staff, can } = useCurrentStaff();
  const readOnly = useReadOnly();
  const [rows, setRows] = useState<LabelSeed[]>([]);
  const [settings, setSettings] = useState<LabelSettings>(DEFAULT);
  const settingsInitialized = useRef(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [printing, setPrinting] = useState(false);
  // A fresh array literal from the parent must not reset copies while the dialog is
  // open; only a genuinely different seed (or opening it) re-initialises the rows.
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const seedKey = initial
    .map((row) => `${row.productId}:${row.copies}`)
    .join('|');

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-initialise only when the dialog opens or the seed really changes (the parent passes a fresh array)
  useEffect(() => {
    if (!open) return;
    setRows(initialRef.current);
    setQuery('');
    setError(null);
    setPrinting(false);
    settingsInitialized.current = false;
  }, [open, seedKey]);

  // The catalogue master is already in memory for Sell/Products; reusing it avoids
  // a second full products + barcodes read every time the label dialog opens (L7).
  const master = useCatalogueMaster();
  const labelData = useLiveQuery(async () => {
    const db = getDb();
    const shop = await db.shop.get('shop');
    const label = await getKv<LabelSettings>(db, 'label', DEFAULT);
    return {
      shopName: String(shop?.name ?? ''),
      receiptLanguage: String(shop?.receipt_language ?? 'app'),
      label: { ...DEFAULT, ...label },
    };
  }, []);
  const data = useMemo(
    () =>
      master && labelData
        ? {
            products: master.products,
            barcodes: master.barcodes,
            ...labelData,
          }
        : undefined,
    [master, labelData],
  );

  useEffect(() => {
    if (!open || !data?.label || settingsInitialized.current) return;
    // Background syncs replace `data`, but must not reset a mid-edit choice.
    settingsInitialized.current = true;
    setSettings({ ...DEFAULT, ...data.label });
  }, [data?.label, open]);

  const productById = useMemo(
    () =>
      new Map((data?.products ?? []).map((product) => [product.id, product])),
    [data?.products],
  );
  const rowsWithProducts = rows
    .map((row) => ({
      ...row,
      product: productById.get(row.productId) ?? null,
      barcode: data?.barcodes.get(row.productId)?.[0] ?? null,
    }))
    .filter(
      (row): row is typeof row & { product: MasterRow } => row.product !== null,
    );

  const urduLabels =
    data?.receiptLanguage === 'ur' ||
    (data?.receiptLanguage === 'app' && i18n.language === 'ur');
  const labelName = (product: MasterRow): string => {
    const ur = String(product.name_ur ?? '').trim();
    return urduLabels && ur !== '' ? ur : String(product.name_en);
  };

  const chosen = useMemo(
    () => new Set(rows.map((row) => row.productId)),
    [rows],
  );
  // One lowercase haystack per product, no per-keystroke lowercasing of 5,000 rows.
  const searchable = useMemo(
    () =>
      (data?.products ?? []).map((product) => ({
        product,
        hay: `${String(product.name_en)} ${String(product.name_ur ?? '')} ${String(product.sku)}`.toLowerCase(),
      })),
    [data?.products],
  );
  const deferredQuery = useDeferredValue(query);
  const searchMatches = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    if (!q) return [];
    return searchable
      .filter((item) => !chosen.has(item.product.id) && item.hay.includes(q))
      .slice(0, 8)
      .map((item) => item.product);
  }, [deferredQuery, searchable, chosen]);

  const totalCopies = rowsWithProducts.reduce(
    (sum, row) => sum + (row.barcode ? Math.max(0, row.copies) : 0),
    0,
  );
  const first = rowsWithProducts.find(
    (row) => row.copies > 0 && row.barcode !== null,
  );
  const { preview, previewError } = useMemo(() => {
    if (!first?.barcode) return { preview: null, previewError: null };
    try {
      const label = barcodeLabelSvg(
        first.barcode,
        LABEL_SIZES[settings.size],
        settings.dpi,
      );
      return {
        preview: { svg: label.svg, widthMm: label.size.widthMm },
        previewError: null,
      };
    } catch (err) {
      return {
        preview: null,
        previewError:
          err instanceof LabelError && err.code === 'too_long'
            ? t('office.labels.too_long')
            : err instanceof LabelError && err.code === 'empty'
              ? t('office.labels.value_empty')
              : t('office.labels.charset'),
      };
    }
  }, [first?.barcode, settings.size, settings.dpi, t]);

  const generateGuard = useSubmitGuard();
  const generate = async (product: MasterRow) => {
    if (!generateGuard.lock()) return;
    try {
      const code = await generateBarcode(getDb());
      await addProductBarcode(getDb(), product.id, code, staff?.id ?? null);
      toast.push(t('office.labels.generated', { code }));
    } catch (err) {
      toast.push(
        err instanceof ReadOnlyError
          ? t('tenant.readOnly.blocked')
          : t('errors.generic'),
        'error',
      );
    } finally {
      generateGuard.unlock();
    }
  };

  const addRow = (product: MasterRow) => {
    setRows((current) => [...current, { productId: product.id, copies: 1 }]);
    setQuery('');
  };

  const print = async () => {
    if (printing || totalCopies === 0) return;
    if (totalCopies > 1_000) {
      setError(t('office.labels.max_labels'));
      return;
    }
    const labels: string[] = [];
    for (const row of rowsWithProducts) {
      if (row.copies <= 0 || !row.barcode) continue;
      let svg: { svg: string };
      try {
        svg = barcodeLabelSvg(
          row.barcode,
          LABEL_SIZES[settings.size],
          settings.dpi,
        );
      } catch (err) {
        setError(
          err instanceof LabelError && err.code === 'too_long'
            ? t('office.labels.too_long')
            : err instanceof LabelError && err.code === 'empty'
              ? t('office.labels.value_empty')
              : t('office.labels.charset'),
        );
        return;
      }
      for (let index = 0; index < row.copies; index += 1) {
        const product = row.product;
        labels.push(`<div class="label">
          ${settings.showShop ? `<div class="shop" dir="auto">${escapeLabelHtml(data?.shopName ?? '')}</div>` : ''}
          <div class="name" dir="auto">${escapeLabelHtml(labelName(product))}</div>
          ${settings.showPrice ? `<div class="price">${formatShopMoney(Number(product.price ?? 0))}</div>` : ''}
          <div class="bars">${svg.svg}</div>
          <div class="value">${escapeLabelHtml(row.barcode)}</div>
        </div>`);
      }
    }
    if (labels.length === 0) {
      setError(t('office.labels.no_barcode'));
      return;
    }
    setError(null);
    setPrinting(true);
    try {
      await printLabelHtml(labels, settings);
    } finally {
      setPrinting(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('office.labels.dialog_title')}
      wide
    >
      {rowsWithProducts.length === 0 ? (
        <p className="text-small text-text-muted">{t('office.labels.empty')}</p>
      ) : null}
      <ul className="flex flex-col divide-y divide-divider rounded-card border border-divider">
        {rowsWithProducts.map((row) => (
          <li
            key={row.productId}
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 p-2"
          >
            <span className="min-w-0 basis-full wrap-anywhere sm:flex-[1_1_9rem]">
              <span dir="auto" className="block truncate font-medium">
                {labelName(row.product)}
              </span>
              <span className="block text-small text-text-muted">
                {row.barcode ?? t('office.labels.no_barcode')}
              </span>
            </span>
            <span className="justify-self-start sm:justify-self-end">
              {row.barcode ? (
                <MoneyText paisa={Number(row.product.price ?? 0)} />
              ) : can('catalog.edit') && !readOnly ? (
                <button
                  type="button"
                  className={`${buttonQuiet} whitespace-nowrap`}
                  onClick={() => void generate(row.product)}
                >
                  {t('office.labels.generate')}
                </button>
              ) : (
                <span className="text-small text-text-muted">
                  {t('office.labels.ask_manager')}
                </span>
              )}
            </span>
            <div className="ms-auto w-44 max-w-full">
              <QtyInput
                dense
                label={t('office.labels.copies')}
                ariaLabel={`${t('office.labels.copies')} ${labelName(row.product)}`}
                unit="pc"
                value={row.copies * 1000}
                onChange={(value) =>
                  setRows((current) =>
                    current.map((item) =>
                      item.productId === row.productId
                        ? {
                            ...item,
                            copies: Math.max(
                              0,
                              Math.min(500, Math.round((value ?? 0) / 1000)),
                            ),
                          }
                        : item,
                    ),
                  )
                }
              />
            </div>
          </li>
        ))}
      </ul>

      <label className="flex flex-col gap-1 text-small">
        {t('office.labels.search')}
        <input
          className="h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('office.labels.search_placeholder')}
        />
      </label>
      <div className="flex flex-wrap gap-1">
        {searchMatches.map((product) => (
          <button
            key={product.id}
            type="button"
            className={`${buttonQuiet} px-3`}
            onClick={() => addRow(product)}
          >
            {labelName(product)}
          </button>
        ))}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-small">
          {t('office.labels.size')}
          <select
            className="h-11 rounded-control border border-border-strong bg-surface px-2"
            value={settings.size}
            onChange={(event) =>
              setSettings({
                ...settings,
                size: event.target.value as LabelSizeId,
              })
            }
          >
            <option value="50x25">{t('office.labels.size_50x25')}</option>
            <option value="38x25">{t('office.labels.size_38x25')}</option>
            <option value="40x30">{t('office.labels.size_40x30')}</option>
            <option value="a4">{t('office.labels.size_a4')}</option>
          </select>
        </label>
        <label className="flex min-h-11 items-center gap-2 text-small">
          <input
            type="checkbox"
            className="size-5"
            checked={settings.showShop}
            onChange={(event) =>
              setSettings({ ...settings, showShop: event.target.checked })
            }
          />
          {t('office.labels.show_shop')}
        </label>
        <label className="flex min-h-11 items-center gap-2 text-small">
          <input
            type="checkbox"
            className="size-5"
            checked={settings.showPrice}
            onChange={(event) =>
              setSettings({ ...settings, showPrice: event.target.checked })
            }
          />
          {t('office.labels.show_price')}
        </label>
      </div>

      {preview ? (
        <div className="flex flex-col gap-1">
          <p className="text-small text-text-muted">
            {t('office.labels.preview')}
          </p>
          <div
            data-testid="label-preview"
            className="mx-auto w-full overflow-auto rounded-control border border-divider bg-white p-2 text-center text-body text-black"
            style={{ maxWidth: `${Math.min(preview.widthMm * 2, 200)}mm` }}
          >
            {first ? (
              <div className="flex flex-col gap-0.5">
                {settings.showShop ? (
                  <span className="truncate text-caption text-black/70">
                    {data?.shopName}
                  </span>
                ) : null}
                <span
                  className="line-clamp-2 font-medium wrap-anywhere"
                  dir="auto"
                >
                  {labelName(first.product)}
                </span>
                {settings.showPrice ? (
                  <span className="@container font-semibold">
                    <MoneyText fit paisa={Number(first.product.price ?? 0)} />
                  </span>
                ) : null}
              </div>
            ) : null}
            <div
              className="mx-auto max-w-full [&>svg]:max-w-full"
              style={{ width: `${preview.widthMm}mm` }}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: our own SVG
              dangerouslySetInnerHTML={{ __html: preview.svg }}
            />
            <bdi dir="ltr" className="font-mono text-caption wrap-anywhere">
              {first?.barcode}
            </bdi>
          </div>
        </div>
      ) : null}
      {previewError ? (
        <p className="text-small text-danger">{previewError}</p>
      ) : null}
      {error ? <p className="text-small text-danger">{error}</p> : null}
      <p className="text-small text-text-muted">
        {t('office.labels.print_hint')}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          className={buttonQuiet}
          onClick={() => onOpenChange(false)}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={buttonPrimary}
          disabled={totalCopies === 0 || printing}
          onClick={print}
        >
          {t('office.labels.print_n', { count: totalCopies })}
        </button>
      </div>
    </Modal>
  );
}
