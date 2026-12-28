import { businessDate } from '@bikri/core';
import type { RasterSource } from '@bikri/printer';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
} from '../components/classes.ts';
import { ChevronRightIcon, SuppliersIcon } from '../components/icons.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { PageActions } from '../components/PageActions.tsx';
import { PageLoading } from '../components/PageLoading';
import {
  PaymentDetailDialog,
  PaymentEntryMeta,
} from '../components/PaymentDetails.tsx';
import {
  StatementMobileList,
  StatementPager,
  StatementRangeBar,
  StatementTable,
} from '../components/StatementParts.tsx';
import { SubpageHeader } from '../components/SubpageHeader.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { shopLogoBitmap } from '../data/logoBitmap.ts';
import {
  type PrinterKv,
  printerKind,
  waNumber,
} from '../data/printerConfig.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import {
  supplierBalance,
  supplierStatement,
  supplierStatementCsv,
} from '../data/suppliers.ts';
import { plainKey, useHotkey } from '../lib/hotkeys.ts';
import { createStatementExports } from '../lib/statementExports.ts';
import { useRecordBack } from '../peek/recordBack.ts';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { SendDialog } from '../print/SendDialog.tsx';
import {
  deliverFile,
  type SendDelivery,
  sendResultMessage,
} from '../print/sendFile.ts';
import { closeShareWindow, openShareWindow } from '../print/shareWindow.ts';
import { useThermalPrintAction } from '../print/ThermalPrintDialog.tsx';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useListFilters } from '../state/listFilters.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { DeliveryDetailDialog } from './DeliveryDetailDialog.tsx';
import {
  dateText,
  shortDateText,
  supplierBalanceTone,
  supplierEntryDescription,
  supplierEntryDescriptionShort,
  supplierStatementExportRows,
} from './format.ts';
import { PaySupplierDialog } from './PaySupplierDialog.tsx';
import { SupplierDialog } from './SupplierDialog.tsx';

const STATEMENT_PAGE = 200;

/** Supplier detail / ledger (screens/13). */
export function SupplierStatement({
  supplierId,
  embedded = false,
  initialDeliveryId,
}: {
  supplierId: string;
  embedded?: boolean;
  /** Opens the delivery details dialog directly (`?delivery=<purchaseId>`). */
  initialDeliveryId?: string;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const navigate = useNavigate();
  const recordBack = useRecordBack('/suppliers', 'nav.suppliers');
  const { can, role } = useCurrentStaff();
  const canSeeDelivery = can('purchase.create') || can('cost.view');
  const canSeeCosts = can('cost.view') || can('purchase.create');
  const readOnly = useReadOnly();
  const [payOpen, setPayOpen] = useState(false);
  const [paymentDetailId, setPaymentDetailId] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [deliveryId, setDeliveryId] = useState<string | null>(
    canSeeDelivery ? (initialDeliveryId ?? null) : null,
  );
  const rangeKey = `supplier:${supplierId}`;
  const partyRange = useListFilters((s) => s.partyRanges[rangeKey]);
  const setPartyRange = useListFilters((s) => s.setPartyRange);
  const from = partyRange?.from ?? '';
  const to = partyRange?.to ?? '';
  const setFrom = (next: string) => {
    const current = useListFilters.getState().partyRanges[rangeKey];
    setPartyRange(rangeKey, { from: next, to: current?.to ?? '' });
  };
  const setTo = (next: string) => {
    const current = useListFilters.getState().partyRanges[rangeKey];
    setPartyRange(rangeKey, { from: current?.from ?? '', to: next });
  };
  const [visibleRows, setVisibleRows] = useState(STATEMENT_PAGE);
  const [sendOpen, setSendOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [returnShareId, setReturnShareId] = useState<string | null>(null);
  const [sendingReturn, setSendingReturn] = useState(false);
  // One layout at a time; the hidden one still mapped every entry and formatted
  // its dates (D-231).
  const wide = useMediaQuery('(min-width: 640px)');
  const printer =
    useLiveQuery(
      async () =>
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      [],
    ) ?? null;
  const range =
    from || to
      ? { from: from || '0000-01-01', to: to || '9999-12-31' }
      : undefined;
  const data = useLiveQuery(async () => {
    const db = getDb();
    const supplier = await db.suppliers.get(supplierId);
    if (!supplier || supplier.deleted_at) return null;
    const tz = await shopTimeZone(db);
    const shop = await db.shop.get('shop');
    return {
      supplier,
      statement: await supplierStatement(db, supplierId, visibleRows, range),
      balance: await supplierBalance(db, supplierId),
      tz,
      shopName: String(shop?.name ?? ''),
      shopAddress: String(shop?.address ?? ''),
      shopPhone: String(shop?.phone ?? ''),
      showLogo: Number(shop?.show_logo_on_receipt ?? 1) !== 0,
      showShopName: Number(shop?.show_shop_name_on_receipt ?? 1) !== 0,
    };
  }, [supplierId, from, to, visibleRows]);

  // A new supplier or date filter starts again at the newest page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on filter changes
  useEffect(() => setVisibleRows(STATEMENT_PAGE), [supplierId, from, to]);
  // Deep link from a stock movement: open the delivery even when this screen is mounted.
  // Without `purchase.create`/`cost.view` the dialog would reveal unit costs, so clear the
  // parameter instead of opening it (screens/13, UI-H1).
  useEffect(() => {
    if (!initialDeliveryId) {
      setDeliveryId(null);
      return;
    }
    if (!canSeeDelivery) {
      setDeliveryId(null);
      void navigate({
        to: '/suppliers/$supplierId',
        params: { supplierId },
        search: {},
        state: true,
        replace: true,
      });
      return;
    }
    setDeliveryId(initialDeliveryId);
  }, [initialDeliveryId, canSeeDelivery, navigate, supplierId]);

  useHotkey(
    plainKey('d'),
    () =>
      void navigate({
        to: '/suppliers/$supplierId/delivery/new',
        params: { supplierId },
      }),
    { enabled: can('purchase.create') && !readOnly },
  );
  useHotkey(plainKey('p'), () => setPayOpen(true), {
    enabled: can('purchase.create') && !readOnly,
  });
  useHotkey(
    plainKey('r'),
    () =>
      void navigate({
        to: '/suppliers/$supplierId/return/new',
        params: { supplierId },
      }),
    { enabled: can('purchase.create') && !readOnly },
  );

  const a4 = useA4PrintAction({
    title: t('ui.a4_statement_title'),
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const { statementPngPages } = await import('../udhaar/statementFile.ts');
      return statementPngPages(await fullMeta());
    },
  });
  const thermal = useThermalPrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const { statementPreviewPng } = await import('../udhaar/creditPrint.ts');
      return statementPreviewPng(getDb(), await fullMeta());
    },
    onPrint: async () => {
      const { printCustomerStatement } = await import(
        '../udhaar/creditPrint.ts'
      );
      await printCustomerStatement(getDb(), await fullMeta());
    },
  });

  const tz = data?.tz ?? 'Asia/Karachi';
  type StatementData = NonNullable<typeof data>['statement'];
  const mapRows = useCallback(
    (value: StatementData) =>
      value.rows.map((row) => ({
        date: dateText(String(row.entry.business_date), i18n.language, tz),
        dateShort: shortDateText(String(row.entry.business_date), tz),
        description: supplierEntryDescription(t, row),
        descriptionShort: supplierEntryDescriptionShort(t, row),
        got: row.got,
        paid: row.paid,
        debit: row.got,
        credit: row.paid,
        balance: row.balance,
        items: row.items,
        paymentId:
          row.paymentPurpose === 'supplier_payment' && row.entry.source_id
            ? String(row.entry.source_id)
            : null,
        reference: row.reference,
        paymentNote: row.paymentNote,
      })),
    [i18n.language, tz, t],
  );
  const rows = useMemo(
    () => (data ? mapRows(data.statement) : []),
    [data, mapRows],
  );

  if (data === null)
    return (
      <p className="p-6 text-center text-text-muted">
        {t('office.suppliers.not_found')}
      </p>
    );
  if (!data) return <PageLoading compact />;

  const {
    supplier,
    statement,
    balance,
    shopName,
    shopAddress,
    shopPhone,
    showLogo,
    showShopName,
  } = data;
  const name = String(supplier.name);
  const supplierPhone = String(supplier.phone ?? '');
  const supplierAddress = String(supplier.address ?? '');
  // The stored phone may not be a usable wa.me number; do not offer WhatsApp for it.
  const sharePhone = waNumber(supplierPhone) ? supplierPhone : null;
  // The data layer returns the newest page; CSV/PDF/share load every row separately.
  const shownRows = statement.rows;
  const shownOpening = statement.openingBalance;
  const openDelivery = (purchaseId: string | null) => {
    if (purchaseId) setDeliveryId(purchaseId);
  };
  const purchaseIdFor = (row: (typeof shownRows)[number]): string | null =>
    can('purchase.create') || can('cost.view')
      ? row.kind === 'purchase' && row.entry.source_id
        ? String(row.entry.source_id)
        : null
      : null;
  const returnIdFor = (row: (typeof shownRows)[number]): string | null =>
    can('export.data') &&
    canSeeCosts &&
    row.kind === 'return' &&
    row.entry.source_id
      ? String(row.entry.source_id)
      : null;
  const periodValue =
    from || to
      ? `${from ? dateText(from, i18n.language, tz) : '…'} – ${
          to ? dateText(to, i18n.language, tz) : '…'
        }`
      : t('office.suppliers.all_time');
  const asOfDate = dateText(
    to || businessDate(Date.now(), tz),
    i18n.language,
    tz,
  );
  const itemLabels = {
    line: t('office.udhaar.statement_item_line'),
    bundle: t('office.udhaar.statement_bundle_line'),
    component: t('office.udhaar.statement_bundle_component'),
  };
  const effectiveShowLogo = showLogo && printer?.print_logo !== false;
  const statementMetaHeader = () => ({
    shopName,
    shopAddress,
    shopPhone,
    logo: null as RasterSource | null,
    showLogo: effectiveShowLogo,
    showShopName,
    customerName: name,
    phone: supplierPhone,
    balance,
    from: from || null,
    to: to || null,
    lang: i18n.language,
    labels: {
      title: t('office.suppliers.statement'),
      customer: t('office.suppliers.statement_supplier'),
      phone: t('office.suppliers.phone'),
      period: t('office.suppliers.statement_period'),
      periodValue,
      date: t('office.suppliers.date'),
      description: t('office.suppliers.description'),
      reference: t('office.payments.reference'),
      debit: t('office.suppliers.statement_debit'),
      credit: t('office.suppliers.statement_credit'),
      balance: t('office.suppliers.balance'),
      amount: t('office.suppliers.amount'),
      opening: t('office.suppliers.entry_opening'),
      total: t('office.suppliers.total'),
      totalDebit: t('office.suppliers.total_debit'),
      totalCredit: t('office.suppliers.total_credit'),
      closing: t('office.suppliers.closing_balance'),
      generatedBy: t('office.suppliers.generated_by'),
      pageOf: t('ui.a4_page_of', { page: '{page}', pages: '{pages}' }),
      item: itemLabels,
      asOf: t('office.suppliers.as_of', { date: asOfDate }),
      asOfLabel: t('office.suppliers.as_of_label'),
      asOfValue: asOfDate,
    },
  });
  const mapExportRows = (list: ReturnType<typeof mapRows>) =>
    supplierStatementExportRows(list);
  const fullStatement = () =>
    supplierStatement(
      getDb(),
      supplierId,
      Number.POSITIVE_INFINITY,
      range,
      canSeeCosts,
    );
  const fullMeta = async () => {
    const [full, logo] = await Promise.all([
      fullStatement(),
      effectiveShowLogo ? shopLogoBitmap(getDb()) : Promise.resolve(null),
    ]);
    return {
      ...statementMetaHeader(),
      logo,
      rows: mapExportRows(mapRows(full)),
      openingBalance: full.openingBalance,
    };
  };
  const printStatement = async () => {
    if (printerKind(printer) === 'a4') {
      await a4.start();
      return;
    }
    await thermal.start();
  };
  const sendStatement = async (delivery: SendDelivery) => {
    if (sending) return;
    const win = delivery === 'whatsapp' ? openShareWindow() : null;
    setSending(true);
    try {
      const { statementPdf } = await import('../udhaar/statementFile.ts');
      const blob = await statementPdf(await fullMeta());
      const result = await deliverFile({
        blob,
        filename: `statement-${name}.pdf`,
        title: name,
        phone: sharePhone,
        delivery,
        win,
      });
      setSendOpen(false);
      const message = sendResultMessage(result);
      if (message) toast.push(t(message), 'info');
    } catch {
      closeShareWindow(win);
      toast.push(t('ui.send_failed'), 'error');
    } finally {
      setSending(false);
    }
  };
  const shareReturn = async (delivery: SendDelivery) => {
    if (!returnShareId || sendingReturn) return;
    const currentReturnId = returnShareId;
    const win = delivery === 'whatsapp' ? openShareWindow() : null;
    setSendingReturn(true);
    try {
      const [{ supplierReturnA4Document }, { a4DocumentPdf }] =
        await Promise.all([
          import('../print/a4Documents.ts'),
          import('../print/a4Document.ts'),
        ]);
      const doc = await supplierReturnA4Document(getDb(), currentReturnId);
      if (!doc) throw new Error('missing supplier return');
      const result = await deliverFile({
        blob: await a4DocumentPdf(doc),
        filename: `supplier-return-${currentReturnId.slice(-8)}.pdf`,
        title: name,
        phone: sharePhone,
        delivery,
        win,
      });
      setReturnShareId((id) => (id === currentReturnId ? null : id));
      const message = sendResultMessage(result);
      if (message) toast.push(t(message), 'info');
    } catch {
      closeShareWindow(win);
      toast.push(t('ui.send_failed'), 'error');
    } finally {
      setSendingReturn(false);
    }
  };
  const { exportCsv } = createStatementExports({
    t,
    toast,
    loadFull: fullStatement,
    mapRows,
    csv: (fullRows) => supplierStatementCsv(fullRows, itemLabels),
    buildMeta: (fullRows, openingBalance) => ({
      ...statementMetaHeader(),
      rows: mapExportRows(fullRows),
      openingBalance,
    }),
    filePrefix: 'supplier',
    name,
  });

  return (
    <div
      className={
        embedded ? 'flex min-w-0 flex-col gap-3' : pageClass('focused')
      }
    >
      <SubpageHeader
        backTo="/suppliers"
        backLabel={recordBack?.label ?? t('office.suppliers.back')}
        onBack={recordBack?.onActivate}
        hideBackBelowLg
        icon={<SuppliersIcon />}
        title={name}
        stackActions={embedded}
        subtitle={
          supplierPhone || supplierAddress ? (
            <span className="flex flex-col gap-0.5">
              {supplierPhone ? (
                <a
                  href={`tel:${supplierPhone}`}
                  dir="ltr"
                  className="inline-flex min-h-11 items-center underline"
                >
                  {supplierPhone}
                </a>
              ) : null}
              {supplierAddress ? (
                <span dir="auto" className="break-words">
                  {supplierAddress}
                </span>
              ) : null}
            </span>
          ) : undefined
        }
        actions={
          <PageActions
            primary={
              can('purchase.create') ? (
                <Link
                  to="/suppliers/$supplierId/delivery/new"
                  params={{ supplierId }}
                  className={`${buttonPrimary} ${readOnly ? 'pointer-events-none bg-surface-2 text-text-muted' : ''}`}
                  aria-disabled={readOnly}
                  onClick={(event) => {
                    if (readOnly) event.preventDefault();
                  }}
                >
                  {t('office.suppliers.record_delivery')}
                </Link>
              ) : undefined
            }
            secondary={
              <>
                {can('purchase.create') ? (
                  <button
                    type="button"
                    className={buttonQuiet}
                    disabled={readOnly}
                    onClick={() => setPayOpen(true)}
                  >
                    {t('office.suppliers.pay_supplier')}
                  </button>
                ) : null}
                {can('export.data') ? (
                  <>
                    <button
                      type="button"
                      className={buttonQuiet}
                      onClick={() => void printStatement()}
                    >
                      {t('office.suppliers.print_statement')}
                    </button>
                    <button
                      type="button"
                      data-testid="supplier-share-statement"
                      className={buttonQuiet}
                      onClick={() => setSendOpen(true)}
                    >
                      {t('ui.send')}
                    </button>
                  </>
                ) : null}
              </>
            }
            more={[
              ...(can('purchase.create')
                ? [
                    {
                      label: t('office.suppliers.pay_supplier'),
                      mobileOnly: true,
                      disabled: readOnly,
                      onSelect: () => setPayOpen(true),
                    },
                    {
                      label: t('office.suppliers.return_supplier'),
                      to: `/suppliers/${supplierId}/return/new`,
                      disabled: readOnly,
                    },
                  ]
                : []),
              ...(can('party.edit') && role !== 'cashier'
                ? [
                    {
                      label: t('office.suppliers.edit'),
                      disabled: readOnly,
                      onSelect: () => setEditOpen(true),
                    },
                  ]
                : []),
              ...(can('export.data')
                ? [
                    {
                      label: t('office.suppliers.print_statement'),
                      mobileOnly: true,
                      onSelect: () => void printStatement(),
                    },
                    {
                      label: t('ui.send'),
                      mobileOnly: true,
                      onSelect: () => setSendOpen(true),
                    },
                    {
                      label: t('office.suppliers.export_csv'),
                      onSelect: () => void exportCsv(),
                    },
                  ]
                : []),
            ]}
          />
        }
      />

      <section className="rounded-card border border-divider bg-surface p-4 shadow-card">
        <div data-testid="supplier-balance">
          <p className="text-small text-text-muted">
            {balance > 0
              ? t('office.suppliers.you_owe_label')
              : balance < 0
                ? t('office.suppliers.advance_label')
                : t('office.suppliers.settled')}{' '}
          </p>
          {balance !== 0 ? (
            <p
              className={`mt-1 text-title font-semibold ${supplierBalanceTone(balance)}`}
            >
              <MoneyText paisa={Math.abs(balance)} />
            </p>
          ) : null}
        </div>
      </section>

      <StatementRangeBar
        from={from}
        to={to}
        onFrom={setFrom}
        onTo={setTo}
        labels={{
          from: t('office.suppliers.from'),
          to: t('office.suppliers.to'),
          allTime: t('office.suppliers.all_time'),
        }}
      />

      {!wide ? (
        <StatementMobileList
          rows={shownRows}
          openingBalance={shownOpening}
          openingLabel={t('office.suppliers.entry_opening')}
          emptyLabel={t('office.suppliers.no_entries')}
          renderRow={(row, index) => {
            const purchaseId = purchaseIdFor(row);
            return (
              <li
                key={row.entry.id}
                className={`relative rounded-card border border-divider bg-surface p-3 text-small ${
                  purchaseId ? 'hover:bg-surface-2' : ''
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-text-muted">
                    {dateText(
                      String(row.entry.business_date),
                      i18n.language,
                      tz,
                    )}
                  </span>
                  <span className="font-medium">
                    <MoneyText paisa={row.balance} />
                  </span>
                </div>
                {purchaseId ? (
                  <button
                    type="button"
                    className="mt-1 flex min-h-11 items-center gap-1 text-start underline-offset-2 hover:underline"
                    onClick={() => openDelivery(purchaseId)}
                  >
                    {rows[index]?.description}
                    <ChevronRightIcon className="size-3.5 shrink-0 rtl:rotate-180" />
                  </button>
                ) : (
                  <div className="mt-1 flex flex-col items-start gap-0.5">
                    <span className="flex flex-wrap items-center gap-2">
                      {rows[index]?.paymentId ? (
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center gap-1 text-start underline-offset-2 hover:underline"
                          onClick={() =>
                            setPaymentDetailId(rows[index]?.paymentId ?? null)
                          }
                        >
                          {rows[index]?.description}
                          <ChevronRightIcon className="size-3.5 shrink-0 rtl:rotate-180" />
                        </button>
                      ) : (
                        <span>{rows[index]?.description}</span>
                      )}
                      {returnIdFor(row) ? (
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center text-caption underline underline-offset-2"
                          aria-label={`${t('ui.send')} · ${rows[index]?.description ?? ''}`}
                          onClick={() =>
                            setReturnShareId(returnIdFor(row) ?? null)
                          }
                        >
                          {t('ui.send')}
                        </button>
                      ) : null}
                    </span>
                    <PaymentEntryMeta
                      reference={rows[index]?.reference ?? ''}
                      note={rows[index]?.paymentNote ?? ''}
                    />
                  </div>
                )}
                <dl className="mt-2 grid grid-cols-2 gap-2">
                  <div>
                    <dt className="text-text-muted">
                      {t('office.suppliers.got')}
                    </dt>
                    <dd className="text-start">
                      {row.got > 0 ? <MoneyText paisa={row.got} /> : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-text-muted">
                      {t('office.suppliers.paid')}
                    </dt>
                    <dd className="text-start">
                      {row.paid > 0 ? <MoneyText paisa={row.paid} /> : '—'}
                    </dd>
                  </div>
                </dl>
              </li>
            );
          }}
        />
      ) : null}

      {wide ? (
        <StatementTable
          rows={shownRows}
          columns={[
            {
              key: 'date',
              header: t('office.suppliers.date'),
              className: 'p-2 whitespace-nowrap',
              cell: (_row, index) => rows[index]?.date,
            },
            {
              key: 'description',
              header: t('office.suppliers.description'),
              cell: (row, index) => {
                const purchaseId = purchaseIdFor(row);
                const returnId = returnIdFor(row);
                if (purchaseId)
                  return (
                    <button
                      type="button"
                      className="inline-flex min-h-11 items-center gap-1 text-start underline-offset-2 hover:underline"
                      onClick={() => openDelivery(purchaseId)}
                    >
                      {rows[index]?.description}
                      <ChevronRightIcon className="size-3.5 shrink-0 rtl:rotate-180" />
                    </button>
                  );
                return (
                  <span className="flex flex-col gap-0.5">
                    <span className="flex flex-wrap items-center gap-2">
                      {rows[index]?.paymentId ? (
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center gap-1 text-start underline-offset-2 hover:underline"
                          onClick={() =>
                            setPaymentDetailId(rows[index]?.paymentId ?? null)
                          }
                        >
                          {rows[index]?.description}
                          <ChevronRightIcon className="size-3.5 shrink-0 rtl:rotate-180" />
                        </button>
                      ) : (
                        <span>{rows[index]?.description}</span>
                      )}
                      {returnId ? (
                        <button
                          type="button"
                          className="inline-flex min-h-11 items-center text-caption underline underline-offset-2"
                          aria-label={`${t('ui.send')} · ${rows[index]?.description ?? ''}`}
                          onClick={() => setReturnShareId(returnId)}
                        >
                          {t('ui.send')}
                        </button>
                      ) : null}
                    </span>
                    <PaymentEntryMeta
                      reference={rows[index]?.reference ?? ''}
                      note={rows[index]?.paymentNote ?? ''}
                    />
                  </span>
                );
              },
            },
            {
              key: 'got',
              header: t('office.suppliers.got'),
              className: 'p-2 text-start',
              cell: (row) =>
                row.got > 0 ? <MoneyText paisa={row.got} /> : '—',
            },
            {
              key: 'paid',
              header: t('office.suppliers.paid'),
              className: 'p-2 text-start',
              cell: (row) =>
                row.paid > 0 ? <MoneyText paisa={row.paid} /> : '—',
            },
            {
              key: 'balance',
              header: t('office.suppliers.balance'),
              className: 'p-2 text-start font-medium',
              cell: (row) => <MoneyText paisa={row.balance} />,
            },
          ]}
          openingBalance={shownOpening}
          openingLabel={t('office.suppliers.entry_opening')}
          emptyLabel={t('office.suppliers.no_entries')}
          ariaLabel={t('office.suppliers.statement')}
          rowKey={(row) => row.entry.id}
          rowClassName={(row) =>
            `border-b border-divider last:border-0 ${
              purchaseIdFor(row) ? 'hover:bg-surface-2' : ''
            }`
          }
        />
      ) : null}

      <StatementPager
        hasMore={statement.hasMore}
        label={t('office.suppliers.show_older')}
        onMore={() => setVisibleRows((count) => count + STATEMENT_PAGE)}
      />

      {a4.dialog}
      {thermal.dialog}
      {payOpen ? (
        <PaySupplierDialog
          open
          onOpenChange={setPayOpen}
          supplierId={supplierId}
          supplierName={name}
          balance={balance}
        />
      ) : null}
      {paymentDetailId !== null ? (
        <PaymentDetailDialog
          key={paymentDetailId}
          open
          onOpenChange={(open) => {
            if (!open) setPaymentDetailId(null);
          }}
          paymentId={paymentDetailId}
          partyName={name}
        />
      ) : null}
      {editOpen ? (
        <SupplierDialog open onOpenChange={setEditOpen} supplier={supplier} />
      ) : null}
      {deliveryId !== null ? (
        <DeliveryDetailDialog
          purchaseId={deliveryId}
          open
          onOpenChange={(open) => {
            if (!open) {
              setDeliveryId(null);
              if (initialDeliveryId)
                void navigate({
                  to: '/suppliers/$supplierId',
                  params: { supplierId },
                  search: {},
                  state: true,
                  replace: true,
                });
            }
          }}
        />
      ) : null}
      {sendOpen ? (
        <SendDialog
          open
          onClose={() => setSendOpen(false)}
          title={t('ui.send')}
          subtitle={name}
          options={[
            {
              id: 'statement',
              label: t('ui.send_statement'),
              hint: t('ui.send_statement_hint'),
            },
          ]}
          selected="statement"
          onSelect={() => undefined}
          phone={sharePhone}
          busy={sending}
          onSend={(delivery) => void sendStatement(delivery)}
        />
      ) : null}
      {returnShareId !== null ? (
        <SendDialog
          open
          onClose={() => setReturnShareId(null)}
          title={t('ui.send')}
          subtitle={name}
          options={[
            {
              id: 'return',
              label: t('ui.send_return'),
              hint: t('ui.send_return_hint'),
            },
          ]}
          selected="return"
          onSelect={() => undefined}
          phone={sharePhone}
          busy={sendingReturn}
          onSend={(delivery) => void shareReturn(delivery)}
        />
      ) : null}
    </div>
  );
}
