import {
  businessDate,
  formatQtyFromMilli,
  isQtyUnit,
  mulDivRound,
  newId,
} from '@bikri/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
} from '../components/classes.ts';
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
import { getKv } from '../data/kv.ts';
import {
  hasConfiguredPrinter,
  type PrinterKv,
  printerKind,
  waNumber,
} from '../data/receipt.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import { queueSupplierReturnPrint } from '../data/supplierReturnReceipt.ts';
import {
  createSupplierReturn,
  SupplierReturnError,
  supplierReturnData,
} from '../data/supplierReturns.ts';
import { supplierBalance } from '../data/suppliers.ts';
import { ReadOnlyError } from '../data/write.ts';
import { isLatinName } from '../lib/productFormat.ts';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { kickDrawerForCash } from '../print/drawer.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';

type Unlinked = {
  key: string;
  productId: string;
  name: string;
  unit: string;
  /** Null while the field is empty; it is not saved until positive (UI-H4). */
  qtyMilli: number | null;
  unitCredit: number;
  trackStock: boolean;
};

const REASONS = ['faulty', 'wrong_item', 'unsold', 'expired', 'other'] as const;
const field =
  'h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-text';

/** Return goods to a supplier (screens/13, 07 §10). */
export function SupplierReturnPage({
  supplierId,
  initialPurchaseId,
}: {
  supplierId: string;
  initialPurchaseId?: string;
}) {
  const { t } = useTranslation();
  const money = useDisplayMoney();
  const navigate = useNavigate();
  const toast = useToast();
  const { staff, can } = useCurrentStaff();
  const [purchaseId, setPurchaseId] = useState(initialPurchaseId ?? '');
  const [linkedQty, setLinkedQty] = useState<Record<string, number>>({});
  const [linkedCredit, setLinkedCredit] = useState<Record<string, number>>({});
  const [unlinked, setUnlinked] = useState<Unlinked[]>([]);
  const [query, setQuery] = useState('');
  const [reasonKey, setReasonKey] =
    useState<(typeof REASONS)[number]>('faulty');
  const [reasonText, setReasonText] = useState('');
  const [refundReceived, setRefundReceived] = useState<number | null>(null);
  const [refundTouched, setRefundTouched] = useState(false);
  const [refundMethod, setRefundMethod] = useState<'cash' | 'bank_wallet'>(
    'cash',
  );
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const saveGuard = useSubmitGuard();
  const [returnId] = useState(() => newId());

  const data = useLiveQuery(async () => {
    const db = getDb();
    const tz = await shopTimeZone(db);
    const today = businessDate(Date.now(), tz);
    const result = await supplierReturnData(db, supplierId, today);
    if (!result) return null;
    const barcodes = await db.product_barcodes.toArray();
    const printer = await getKv<PrinterKv | null>(db, 'printer', null);
    return { ...result, today, tz, barcodes, printer };
  }, [supplierId]);

  const a4 = useA4PrintAction({
    title: t('ui.a4_return_title'),
    onError: (message) => toast.push(message, 'error'),
    onClose: () =>
      void navigate({
        to: '/suppliers/$supplierId',
        params: { supplierId },
      }),
    build: async () => {
      const [{ supplierReturnA4Document }, { a4DocumentPngPages }] =
        await Promise.all([
          import('../print/a4Documents.ts'),
          import('../print/a4Document.ts'),
        ]);
      const doc = await supplierReturnA4Document(getDb(), returnId);
      return doc ? a4DocumentPngPages(doc) : null;
    },
    share: can('export.data')
      ? {
          build: async () => {
            const [{ supplierReturnA4Document }, { a4DocumentPdf }] =
              await Promise.all([
                import('../print/a4Documents.ts'),
                import('../print/a4Document.ts'),
              ]);
            const doc = await supplierReturnA4Document(getDb(), returnId);
            if (!doc) throw new Error('missing supplier return');
            return a4DocumentPdf(doc);
          },
          filename: `supplier-return-${returnId.slice(-8)}.pdf`,
          title: t('ui.a4_return_title'),
          text: `${t('office.suppliers.return_title')} · ${
            data ? String(data.supplier.name) : ''
          }`,
          phone:
            data?.supplier.phone && waNumber(String(data.supplier.phone))
              ? String(data.supplier.phone)
              : null,
          optionLabel: t('ui.send_return'),
          optionHint: t('ui.send_return_hint'),
        }
      : undefined,
  });

  const initializedPurchase = useRef<string | null>(null);
  useEffect(() => {
    if (!purchaseId || !data) return;
    if (data.purchases.some((row) => String(row.purchase.id) === purchaseId))
      return;
    // The delivery is outside the 180-day return window (or belongs to another
    // supplier): never keep an invisible stale link on save.
    setPurchaseId('');
    initializedPurchase.current = null;
    setLinkedQty({});
    setLinkedCredit({});
    setUnlinked([]);
  }, [purchaseId, data]);
  useEffect(() => {
    if (!purchaseId) {
      initializedPurchase.current = null;
      return;
    }
    if (!data || initializedPurchase.current === purchaseId) return;
    const purchase = data.purchases.find(
      (row) => String(row.purchase.id) === purchaseId,
    );
    if (!purchase) return;
    initializedPurchase.current = purchaseId;
    setLinkedQty({});
    setLinkedCredit(
      Object.fromEntries(
        purchase.lines.map((line) => [
          String(line.purchaseLine.id),
          line.landedCost,
        ]),
      ),
    );
    setUnlinked([]);
  }, [purchaseId, data]);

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
        (product) =>
          product.id === barcodeProduct ||
          (searchIndex.text.get(product.id)?.includes(q) ?? false),
      )
      .slice(0, 8);
  }, [query, data, searchIndex]);

  const purchase = data?.purchases.find(
    (row) => String(row.purchase.id) === purchaseId,
  );
  const selected = purchase
    ? purchase.lines
        .filter((line) => (linkedQty[String(line.purchaseLine.id)] ?? 0) > 0)
        .map((line) => {
          const qtyMilli = linkedQty[String(line.purchaseLine.id)] ?? 0;
          const unitCredit =
            linkedCredit[String(line.purchaseLine.id)] ?? line.landedCost;
          return {
            productId: String(line.product.id),
            purchaseLineId: String(line.purchaseLine.id),
            qtyMilli,
            unitCredit,
            lineTotal: mulDivRound(qtyMilli, unitCredit, 1000),
            name: String(line.product.name_en),
            unit: String(line.product.unit ?? 'pc'),
          };
        })
    : [];
  const allLines = [
    ...selected,
    ...unlinked
      .filter((line) => draftQty(line.qtyMilli) > 0)
      .map((line) => ({
        productId: line.productId,
        purchaseLineId: null,
        qtyMilli: draftQty(line.qtyMilli),
        unitCredit: line.unitCredit,
        lineTotal: mulDivRound(draftQty(line.qtyMilli), line.unitCredit, 1000),
        name: line.name,
        unit: line.unit,
      })),
  ];
  const total = allLines.reduce((sum, line) => sum + line.lineTotal, 0);
  const suggested = Math.max(0, total - Math.max(0, data?.balance ?? 0));
  useEffect(() => {
    if (!refundTouched) {
      setRefundReceived(suggested);
      return;
    }
    // Reducing the return can lower (or zero) the suggested refund; a touched value
    // above the new total is no longer valid even though its input may be unmounted.
    setRefundReceived((current) =>
      current !== null && current > suggested ? suggested : current,
    );
  }, [suggested, refundTouched]);
  const reason =
    reasonKey === 'other'
      ? reasonText.trim()
      : t(`office.suppliers.return_reason_${reasonKey}`);
  const canSave =
    data !== null &&
    allLines.length > 0 &&
    reason.length > 0 &&
    reason.length <= 120 &&
    (refundReceived ?? 0) <= total &&
    !pending;

  const addProduct = (productId: string) => {
    const product = data?.products.find((row) => row.id === productId);
    if (!product) return;
    // Newest first, like the delivery dialog: the line just picked sits
    // directly under the search box with its qty field in view.
    setUnlinked((current) => [
      {
        key: newId(),
        productId,
        name: String(product.name_en),
        unit: String(product.unit ?? 'pc'),
        qtyMilli: 1000,
        unitCredit: Number(product.avg_cost || product.last_cost || 0),
        trackStock: product.track_stock === 1,
      },
      ...current,
    ]);
    setQuery('');
  };

  const save = async () => {
    if (!data || !canSave || !saveGuard.lock()) return;
    setPending(true);
    try {
      const db = getDb();
      const ctx = await ledgerContext(db, staff?.id ?? '');
      await createSupplierReturn(
        db,
        {
          returnId,
          supplierId,
          purchaseId: purchaseId || null,
          lines: allLines.map((line) => ({
            productId: line.productId,
            purchaseLineId: line.purchaseLineId,
            qtyMilli: line.qtyMilli,
            unitCredit: line.unitCredit,
          })),
          reason,
          refundReceived: refundReceived ?? 0,
          refundMethod: (refundReceived ?? 0) > 0 ? refundMethod : null,
          note,
        },
        ctx,
        { today: data.today },
      );
      if (
        hasConfiguredPrinter(data.printer) &&
        printerKind(data.printer) !== 'a4' &&
        data.printer?.auto_print !== false
      )
        await queueSupplierReturnPrint(db, returnId).catch(() => undefined);
      if ((refundReceived ?? 0) > 0 && refundMethod === 'cash')
        void kickDrawerForCash(db);
      const after = await supplierBalance(db, supplierId);
      toast.push(
        t('office.suppliers.return_saved', {
          count: allLines.length,
          total: money(total),
          balance: money(after),
        }),
      );
      if (printerKind(data.printer) === 'a4') {
        await a4.start();
        return;
      }
      void navigate({
        to: '/suppliers/$supplierId',
        params: { supplierId },
      });
    } catch (err) {
      toast.push(
        err instanceof ReadOnlyError
          ? t('tenant.readOnly.blocked')
          : err instanceof SupplierReturnError
            ? t(`office.suppliers.return_error_${err.code}`)
            : t('errors.generic'),
        'error',
      );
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
    <div className={`${pageClass('standard')} pb-28`}>
      <SubpageHeader
        backTo="/suppliers/$supplierId"
        backParams={{ supplierId }}
        backLabel={t('office.suppliers.back')}
        icon={<SuppliersIcon />}
        title={t('office.suppliers.return_title')}
        subtitle={
          <>
            {String(data.supplier.name)} · <MoneyText paisa={data.balance} />
          </>
        }
      />

      <label className="flex flex-col gap-1 rounded-card border border-divider bg-surface p-3 text-small">
        {t('office.suppliers.return_linked')}
        <select
          className={field}
          value={purchaseId}
          onChange={(event) => setPurchaseId(event.target.value)}
        >
          <option value="">{t('office.suppliers.return_unlinked')}</option>
          {data.purchases.map((row) => (
            <option
              key={String(row.purchase.id)}
              value={String(row.purchase.id)}
            >
              {String(row.purchase.supplier_invoice_no || row.purchase.id)} ·{' '}
              {String(row.purchase.business_date)}
            </option>
          ))}
        </select>
      </label>

      {purchase ? (
        <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-3">
          <h2 className="text-title font-semibold">
            {t('office.suppliers.return_delivery_lines')}
          </h2>
          <ul className="flex flex-col gap-2">
            {purchase.lines.map((line) => {
              const key = String(line.purchaseLine.id);
              const qty = linkedQty[key] ?? 0;
              const credit = linkedCredit[key] ?? line.landedCost;
              const rawUnit = String(line.product.unit ?? 'pc');
              const unit = isQtyUnit(rawUnit) ? rawUnit : 'pc';
              return (
                <li
                  key={key}
                  className="flex flex-col gap-3 rounded-control border border-divider p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p
                        className={`data-name font-medium ${isLatinName(String(line.product.name_en)) ? 'ltr-name' : ''}`}
                      >
                        {String(line.product.name_en)}
                      </p>
                      <p className="text-small text-text-muted">
                        {t('office.suppliers.received')}{' '}
                        {formatQtyFromMilli(line.received, unit)} ·{' '}
                        {t('office.suppliers.returned')}{' '}
                        {formatQtyFromMilli(line.returned, unit)} ·{' '}
                        {t('office.suppliers.remaining')}{' '}
                        {formatQtyFromMilli(line.remaining, unit)}
                      </p>
                    </div>
                    <div className="shrink-0 text-end">
                      <p className="text-small text-text-muted">
                        {t('office.suppliers.line_total')}
                      </p>
                      <p className="font-medium">
                        <MoneyText paisa={mulDivRound(qty, credit, 1000)} />
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    <div
                      className="col-span-2 sm:col-span-1"
                      data-testid="return-line-qty"
                    >
                      <QtyInput
                        label={t('office.suppliers.return_qty')}
                        ariaLabel={`${t('office.suppliers.return_qty')} ${String(line.product.name_en)}`}
                        unit={unit}
                        value={qty || null}
                        onChange={(value) =>
                          setLinkedQty((current) => ({
                            ...current,
                            [key]: Math.min(value ?? 0, line.remaining),
                          }))
                        }
                      />
                    </div>
                    {can('cost.view') ? (
                      <MoneyInput
                        label={t('office.suppliers.credit_unit')}
                        value={credit}
                        onChange={(value) =>
                          setLinkedCredit((current) => ({
                            ...current,
                            [key]: value ?? 0,
                          }))
                        }
                      />
                    ) : null}
                  </div>
                  {line.remaining === 0 ? (
                    <p className="text-small text-text-muted">
                      {t('office.suppliers.return_none_left')}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : (
        <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-3">
          <label className="flex flex-col gap-1 text-small">
            {t('office.suppliers.add_product')}
            <input
              className={field}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('office.suppliers.search_product')}
            />
          </label>
          {matches.map((product) => (
            <button
              key={product.id}
              type="button"
              className={`${buttonQuiet} justify-start`}
              onClick={() => addProduct(product.id)}
            >
              {String(product.name_en)} · {String(product.sku)}
            </button>
          ))}
          {unlinked.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {unlinked.map((line) => {
                const unit = isQtyUnit(line.unit) ? line.unit : 'pc';
                return (
                  <li
                    key={line.key}
                    className="rounded-card border border-divider bg-surface p-3"
                  >
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <p
                          className={`break-words font-medium ${isLatinName(line.name) ? 'ltr-name' : ''}`}
                        >
                          {line.name}
                        </p>
                        <p className="text-small text-text-muted">
                          {t(`unit.${unit}`)} ·{' '}
                          {t('office.suppliers.line_total')}:{' '}
                          <MoneyText
                            paisa={mulDivRound(
                              draftQty(line.qtyMilli),
                              line.unitCredit,
                              1000,
                            )}
                          />
                        </p>
                      </div>
                      <button
                        type="button"
                        className="flex size-11 shrink-0 items-center justify-center rounded-control text-text-muted hover:bg-surface-2 hover:text-danger"
                        aria-label={`${t('office.suppliers.remove')} ${line.name}`}
                        title={`${t('office.suppliers.remove')} ${line.name}`}
                        onClick={() =>
                          setUnlinked((current) =>
                            current.filter((row) => row.key !== line.key),
                          )
                        }
                      >
                        <CloseIcon className="size-5" />
                      </button>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                      <div
                        className="col-span-2 sm:col-span-1"
                        data-testid="return-line-qty"
                      >
                        <QtyInput
                          label={t('office.suppliers.return_qty')}
                          ariaLabel={`${t('office.suppliers.return_qty')} ${line.name}`}
                          unit={unit}
                          value={line.qtyMilli}
                          onChange={(value) =>
                            setUnlinked((current) =>
                              current.map((row) =>
                                row.key === line.key
                                  ? { ...row, qtyMilli: value }
                                  : row,
                              ),
                            )
                          }
                        />
                      </div>
                      {can('cost.view') ? (
                        <MoneyInput
                          label={t('office.suppliers.credit_unit')}
                          value={line.unitCredit}
                          onChange={(value) =>
                            setUnlinked((current) =>
                              current.map((row) =>
                                row.key === line.key
                                  ? { ...row, unitCredit: value ?? 0 }
                                  : row,
                              ),
                            )
                          }
                        />
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      )}

      <fieldset className="flex flex-col gap-1 rounded-card border border-divider bg-surface p-3">
        <legend className="mb-1 text-small">
          {t('office.suppliers.return_reason')}
        </legend>
        <div className="flex flex-wrap gap-1">
          {REASONS.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={reasonKey === key}
              className={`${buttonQuiet} px-3 aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
              onClick={() => setReasonKey(key)}
            >
              {t(`office.suppliers.return_reason_${key}`)}
            </button>
          ))}
        </div>
        {reasonKey === 'other' ? (
          <input
            className={field}
            maxLength={120}
            value={reasonText}
            onChange={(event) => setReasonText(event.target.value)}
          />
        ) : null}
      </fieldset>

      <div className="flex flex-wrap items-baseline justify-between gap-2 rounded-card border border-divider bg-surface p-3">
        <span>{t('office.suppliers.return_total')}</span>
        <span className="text-title font-semibold">
          <MoneyText paisa={total} />
        </span>
      </div>
      {suggested > 0 ? (
        <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-3">
          <p className="text-small">
            {t('office.suppliers.return_suggested', {
              amount: money(suggested),
            })}
          </p>
          <MoneyInput
            label={t('office.suppliers.return_received')}
            value={refundReceived}
            onChange={(value) => {
              setRefundTouched(true);
              setRefundReceived(value);
            }}
          />
          <div className="flex gap-2">
            {(['cash', 'bank_wallet'] as const).map((method) => (
              <button
                key={method}
                type="button"
                aria-pressed={refundMethod === method}
                className={`${buttonQuiet} px-3 aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
                onClick={() => setRefundMethod(method)}
              >
                {t(`payment.${method}`)}
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <label className="flex flex-col gap-1 text-small">
        {t('office.suppliers.note')}
        <input
          className={field}
          maxLength={200}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </label>
      {refundReceived !== null && refundReceived > 0 ? (
        <p className="text-small text-text-muted">
          {t('office.suppliers.return_refund_hint')}
        </p>
      ) : null}

      {a4.dialog}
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
            disabled={!canSave}
            onClick={() => void save()}
          >
            {t('office.suppliers.return_save')}
          </button>
        </div>
      </div>
    </div>
  );
}
