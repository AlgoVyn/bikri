import { businessDate, computePurchase, isQtyUnit, newId } from '@bikri/core';
import type { MasterRow } from '@bikri/db';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
} from '../components/classes.ts';
import { DateField } from '../components/DateField.tsx';
import { draftQty } from '../components/draftQty.ts';
import { CloseIcon, SuppliersIcon } from '../components/icons.tsx';
import { MoneyInput } from '../components/MoneyInput.tsx';
import { MoneyText, useDisplayMoney } from '../components/MoneyText.tsx';
import { PageLoading } from '../components/PageLoading';
import { QtyInput } from '../components/QtyInput.tsx';
import { SubpageHeader } from '../components/SubpageHeader.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import { ledgerContext } from '../data/catalog.ts';
import { getDb } from '../data/db.ts';
import { DeliveryError, saveDelivery } from '../data/purchases.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import { supplierBalance } from '../data/suppliers.ts';
import { ReadOnlyError } from '../data/write.ts';
import { composing } from '../lib/hotkeys.ts';
import { paymentLabelKey, unitLabelKey } from '../lib/i18nKeys.ts';
import { isLatinName } from '../lib/productFormat.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';

type Line = {
  key: string;
  product: MasterRow;
  /** Null while the field is empty; it is not saved until positive (UI-H4). */
  qtyMilli: number | null;
  unitCost: number;
  updatePrice: boolean;
  price: number;
};

const field =
  'h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-text';

/** Record a delivery / purchase (screens/13). */
export function DeliveryPage({ supplierId }: { supplierId: string }) {
  const { t } = useTranslation();
  const money = useDisplayMoney();
  const navigate = useNavigate();
  const toast = useToast();
  const { staff, can } = useCurrentStaff();
  const [lines, setLines] = useState<Line[]>([]);
  const [query, setQuery] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  const [otherCharges, setOtherCharges] = useState<number | null>(null);
  const [paidNow, setPaidNow] = useState<number | null>(null);
  const [paidMethod, setPaidMethod] = useState<'cash' | 'bank_wallet' | 'card'>(
    'cash',
  );
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const saveGuard = useSubmitGuard();
  const purchaseId = useState(() => newId())[0];

  const data = useLiveQuery(async () => {
    const db = getDb();
    const supplier = await db.suppliers.get(supplierId);
    if (!supplier || supplier.deleted_at) return null;
    const tz = await shopTimeZone(db);
    const today = businessDate(Date.now(), tz);
    const products = (await db.products.toArray()).filter(
      (p) => !p.deleted_at && p.kind !== 'bundle',
    );
    const barcodes = await db.product_barcodes.toArray();
    return {
      supplier,
      tz,
      today,
      products,
      barcodes,
      balance: await supplierBalance(db, supplierId),
    };
  }, [supplierId]);

  const [date, setDate] = useState('');
  const today = data?.today ?? businessDate(Date.now());
  const chosenDate = date || today;
  const minDate = (() => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 30);
    return d.toISOString().slice(0, 10);
  })();

  const searchIndex = useMemo(() => {
    if (!data) return null;
    const text = new Map(
      data.products.map((product) => [
        product.id,
        `${String(product.name_en)}\u0000${String(product.sku)}`.toLowerCase(),
      ]),
    );
    const barcode = new Map<string, string>();
    for (const row of data.barcodes) {
      if (!row.deleted_at)
        barcode.set(String(row.barcode), String(row.product_id));
    }
    return { text, barcode };
  }, [data]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !data || !searchIndex) return [];
    const barcodeProduct = searchIndex.barcode.get(q);
    return data.products
      .filter(
        (p) =>
          p.id === barcodeProduct ||
          (searchIndex.text.get(p.id)?.includes(q) ?? false),
      )
      .slice(0, 8);
  }, [query, data, searchIndex]);

  const add = (product: MasterRow) => {
    setLines((current) => [
      {
        key: newId(),
        product,
        qtyMilli: 1000,
        unitCost: Number(product.last_cost || product.avg_cost || 0),
        updatePrice: false,
        price: Number(product.price ?? 0),
      },
      // Newest first, like the Sell cart: the line the user just picked sits directly
      // under the search box, so its qty/cost fields never require scrolling past a
      // long delivery list.
      ...current,
    ]);
    setQuery('');
  };

  const valid = lines.filter(
    (line): line is Line & { qtyMilli: number } =>
      draftQty(line.qtyMilli) > 0 && line.unitCost >= 0,
  );
  const purchase =
    valid.length > 0
      ? computePurchase(
          valid.map((line) => ({
            qty_milli: draftQty(line.qtyMilli),
            unit_cost: line.unitCost,
          })),
          otherCharges ?? 0,
        )
      : null;
  const total = purchase?.total ?? 0;
  const paid = paidNow ?? 0;

  const save = async () => {
    if (!data || pending || valid.length === 0 || !saveGuard.lock()) return;
    setPending(true);
    try {
      const db = getDb();
      const ctx = await ledgerContext(db, staff?.id ?? '');
      await saveDelivery(
        db,
        {
          purchaseId,
          supplierId,
          invoiceNo,
          date: chosenDate,
          lines: valid.map((line) => ({
            productId: line.product.id,
            qtyMilli: line.qtyMilli,
            unitCost: line.unitCost,
            updatePrice: line.updatePrice ? line.price : null,
          })),
          otherCharges: otherCharges ?? 0,
          paidNow: paid,
          paidMethod: paid > 0 ? paidMethod : null,
          note,
        },
        ctx,
        { today, canEditPrice: can('catalog.edit') },
      );
      const after = await supplierBalance(db, supplierId);
      const labelRows = valid.map((line) => {
        const unit = String(line.product.unit ?? 'pc');
        const whole = ['pc', 'pair', 'set', 'box', 'pack', 'dozen'].includes(
          unit,
        );
        return {
          productId: line.product.id,
          copies: whole ? Math.max(1, Math.floor(line.qtyMilli / 1000)) : 1,
        };
      });
      try {
        sessionStorage.setItem(
          'bikri.label_seed',
          JSON.stringify({
            rows: labelRows,
            returnTo: `/suppliers/${supplierId}`,
          }),
        );
      } catch {
        // The delivery is committed; a blocked storage quota must not look like
        // a failed save or invite a duplicate.
      }
      toast.push(
        t('office.suppliers.delivery_saved', {
          count: valid.length,
          total: money(total).replaceAll(' ', '\u00a0'),
          balance: money(after).replaceAll(' ', '\u00a0'),
        }),
        'info',
        [
          {
            label: t('office.suppliers.print_labels'),
            onClick: () => void navigate({ to: '/labels' }),
          },
        ],
      );
      void navigate({
        to: '/suppliers/$supplierId',
        params: { supplierId },
      });
    } catch (err) {
      if (err instanceof ReadOnlyError)
        toast.push(t('tenant.readOnly.blocked'), 'error');
      else if (err instanceof DeliveryError)
        toast.push(t(`office.suppliers.delivery_error_${err.code}`), 'error');
      else toast.push(t('errors.generic'), 'error');
    } finally {
      saveGuard.unlock();
      setPending(false);
    }
  };

  if (data === null)
    return (
      <p className="p-6 text-center text-text-muted">
        {t('office.suppliers.not_found')}
      </p>
    );
  if (!data) return <PageLoading compact />;

  return (
    <div className={pageClass('standard', 'gap-3', 'save-bar')}>
      <SubpageHeader
        backTo="/suppliers/$supplierId"
        backParams={{ supplierId }}
        backLabel={t('office.suppliers.back')}
        icon={<SuppliersIcon />}
        title={t('office.suppliers.delivery_title')}
        subtitle={`${String(data.supplier.name)} · ${money(data.balance)}`}
      />

      <section className="grid gap-2 rounded-card border border-divider bg-surface p-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-small">
          {t('office.suppliers.supplier_invoice')}
          <input
            className={field}
            maxLength={30}
            value={invoiceNo}
            onChange={(e) => setInvoiceNo(e.target.value)}
          />
          <span className="text-caption text-text-muted">
            {t('office.suppliers.auto_invoice_hint')}
          </span>
        </label>
        <DateField
          label={t('office.suppliers.delivery_date')}
          value={chosenDate}
          min={minDate}
          max={today}
          onChange={setDate}
        />
      </section>

      <div className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-small font-medium">
            {t('office.suppliers.lines')}
          </p>
          <p
            className="rounded-full bg-surface-2 px-2 text-small font-medium text-text"
            data-testid="delivery-line-count"
            aria-live="polite"
          >
            {t('office.suppliers.lines_count', { count: lines.length })}
          </p>
        </div>
        <search className="flex flex-col gap-1">
          <label className="flex min-w-0 flex-col">
            <span className="mb-1 text-small">
              {t('office.suppliers.add_product')}
            </span>
            <input
              className={field}
              placeholder={t('office.suppliers.search_product')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (composing(e)) return;
                if (e.key === 'Enter' && matches[0]) {
                  e.preventDefault();
                  add(matches[0]);
                }
              }}
            />
          </label>
          {matches.length > 0 ? (
            <ul className="flex flex-col rounded-control border border-divider">
              {matches.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-start text-small hover:bg-surface-2"
                    onClick={() => add(p)}
                  >
                    <span
                      className={`data-name font-medium ${isLatinName(String(p.name_en)) ? 'ltr-name' : ''}`}
                      title={String(p.name_en)}
                    >
                      {String(p.name_en)}
                    </span>
                    <span className="text-text-muted">{String(p.sku)}</span>
                    {can('cost.view') ? (
                      <span className="ms-auto">
                        <MoneyText
                          paisa={Number(p.last_cost || p.avg_cost || 0)}
                        />
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </search>

        {lines.length === 0 ? (
          <p className="text-small text-text-muted">
            {t('office.suppliers.no_lines')}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {lines.map((line, index) => {
              const validAt = valid.findIndex((row) => row.key === line.key);
              const lineResult =
                validAt >= 0 ? purchase?.lines[validAt] : undefined;
              const rawUnit = String(line.product.unit);
              const unit = isQtyUnit(rawUnit) ? rawUnit : 'pc';
              return (
                <li
                  key={line.key}
                  data-testid="delivery-line"
                  className="rounded-card border border-divider bg-surface p-3"
                >
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="break-words font-medium">
                        {String(line.product.name_en)}
                      </p>
                      <p className="text-small text-text-muted">
                        {t(unitLabelKey(unit))} ·{' '}
                        {t('office.suppliers.line_total')}:{' '}
                        <MoneyText paisa={lineResult?.line_total ?? 0} />
                      </p>
                    </div>
                    <button
                      type="button"
                      className="flex size-11 shrink-0 items-center justify-center rounded-control text-text-muted hover:bg-surface-2 hover:text-danger"
                      aria-label={`${t('office.suppliers.remove')} ${String(line.product.name_en)}`}
                      title={`${t('office.suppliers.remove')} ${String(line.product.name_en)}`}
                      onClick={() =>
                        setLines((current) =>
                          current.filter((_, i) => i !== index),
                        )
                      }
                    >
                      <CloseIcon className="size-5" />
                    </button>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                    <div
                      className="col-span-2 sm:col-span-1"
                      data-testid="delivery-line-qty"
                    >
                      <QtyInput
                        label={t('office.suppliers.qty')}
                        unit={unit}
                        value={line.qtyMilli}
                        onChange={(milli) =>
                          setLines((current) =>
                            current.map((l, i) =>
                              i === index ? { ...l, qtyMilli: milli } : l,
                            ),
                          )
                        }
                      />
                    </div>
                    <MoneyInput
                      label={t('office.suppliers.unit_cost')}
                      value={line.unitCost}
                      onChange={(paisa) =>
                        setLines((current) =>
                          current.map((l, i) =>
                            i === index ? { ...l, unitCost: paisa ?? 0 } : l,
                          ),
                        )
                      }
                    />
                    <div className="col-span-2 flex flex-col gap-2 sm:col-span-1">
                      {can('catalog.edit') ? (
                        <>
                          <label className="flex min-h-11 items-center gap-2 text-small">
                            <input
                              type="checkbox"
                              className="size-5"
                              checked={line.updatePrice}
                              onChange={(e) =>
                                setLines((current) =>
                                  current.map((l, i) =>
                                    i === index
                                      ? { ...l, updatePrice: e.target.checked }
                                      : l,
                                  ),
                                )
                              }
                            />
                            {t('office.suppliers.update_price')}
                          </label>
                          {line.updatePrice ? (
                            <MoneyInput
                              label={t('office.suppliers.price')}
                              value={line.price}
                              onChange={(paisa) =>
                                setLines((current) =>
                                  current.map((l, i) =>
                                    i === index
                                      ? { ...l, price: paisa ?? 0 }
                                      : l,
                                  ),
                                )
                              }
                            />
                          ) : (
                            <p className="text-small text-text-muted">
                              {t('office.suppliers.price')}:{' '}
                              <MoneyText
                                paisa={Number(line.product.price ?? 0)}
                              />
                            </p>
                          )}
                        </>
                      ) : (
                        <p className="text-small text-text-muted">
                          {t('office.suppliers.price')}:{' '}
                          <MoneyText paisa={Number(line.product.price ?? 0)} />
                        </p>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="w-full sm:w-64">
            <MoneyInput
              label={t('office.suppliers.other_charges')}
              value={otherCharges}
              onChange={setOtherCharges}
            />
          </div>
          <p className="text-small">
            {t('office.suppliers.total')}:{' '}
            <span className="text-title font-semibold">
              <MoneyText paisa={total} />
            </span>
          </p>
        </div>
      </div>

      <section className="grid gap-2 rounded-card border border-divider bg-surface p-3 sm:grid-cols-2">
        <MoneyInput
          label={t('office.suppliers.paid_now')}
          value={paidNow}
          onChange={setPaidNow}
        />
        <fieldset>
          <legend className="mb-1 text-small">
            {t('office.suppliers.method')}
          </legend>
          <div className="flex flex-wrap gap-2">
            {(['cash', 'bank_wallet', 'card'] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={paidMethod === m}
                className={`${buttonQuiet} px-3 aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
                onClick={() => setPaidMethod(m)}
              >
                {t(paymentLabelKey(m))}
              </button>
            ))}
          </div>
        </fieldset>
        <label className="flex flex-col gap-1 text-small sm:col-span-2">
          {t('office.suppliers.note')}
          <input
            className={field}
            maxLength={200}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      </section>

      {paid > total ? (
        <p className="text-small text-danger">
          {t('office.suppliers.delivery_error_paid')}
        </p>
      ) : null}

      <div className="fixed inset-x-0 bottom-tabbar z-20 border-t border-divider bg-surface px-4 py-2 shadow-topbar lg:bottom-0 lg:start-rail">
        <div className="mx-auto flex w-full max-w-[1152px] flex-wrap justify-end gap-2">
          <Link
            to="/suppliers/$supplierId"
            params={{ supplierId }}
            className={buttonQuiet}
          >
            {t('common.cancel')}
          </Link>
          <button
            type="button"
            className={buttonPrimary}
            disabled={valid.length === 0 || pending || paid > total}
            onClick={() => void save()}
          >
            {t('office.suppliers.save_delivery')}
          </button>
        </div>
      </div>
    </div>
  );
}
