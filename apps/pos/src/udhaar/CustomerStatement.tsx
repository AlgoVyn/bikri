import { businessDate } from '@bikri/core';
import type { RasterSource } from '@bikri/printer';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
} from '../components/classes.ts';
import { UsersIcon } from '../components/icons.tsx';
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
import { emptyCart } from '../data/cart.ts';
import { customerContactName } from '../data/customers.ts';
import { getDb } from '../data/db.ts';
import { shopLogoBitmap } from '../data/logoBitmap.ts';
import { type PrinterKv, printerKind } from '../data/printerConfig.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import {
  customerStatement,
  refreshPromises,
  reminderLink,
  reminderMessage,
  type Statement,
  type StatementEntry,
  statementCsv,
} from '../data/udhaar.ts';
import { plainKey, useHotkey } from '../lib/hotkeys.ts';
import { createStatementExports } from '../lib/statementExports.ts';
import {
  ageLabel,
  balanceTone,
  dateText,
  entryDescription,
  entryDescriptionShort,
  limitPercent,
  shortDateText,
} from '../lib/udhaarFormat.ts';
import { useRecordBack } from '../peek/recordBack.ts';
import { useOpenPeek } from '../peek/usePeekNavigation.ts';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { SendDialog, type SendOption } from '../print/SendDialog.tsx';
import {
  deliverFile,
  type SendDelivery,
  sendResultMessage,
} from '../print/sendFile.ts';
import { closeShareWindow, openShareWindow } from '../print/shareWindow.ts';
import { useThermalPrintAction } from '../print/ThermalPrintDialog.tsx';
import { useSellStore } from '../sell/sellStore.ts';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useListFilters } from '../state/listFilters.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { billVisible } from '../state/reportScope.ts';
import { CustomerDialog } from './CustomerDialog.tsx';
import { PromiseDialog } from './PromiseDialog.tsx';
import { ReceivePaymentDialog } from './ReceivePaymentDialog.tsx';
import {
  activeStatementSendKind,
  statementSendKinds,
} from './statementSend.ts';

const STATEMENT_PAGE = 200;

/** Customer khata statement (screens/12). */
export function CustomerStatement({
  customerId,
  embedded = false,
}: {
  customerId: string;
  embedded?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const openPeek = useOpenPeek();
  const recordBack = useRecordBack('/udhaar', 'peek.customers');
  const toast = useToast();
  const { can, role, support, branchId, staff } = useCurrentStaff();
  const readOnly = useReadOnly();
  const canEditPromises = can('party.edit');
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [paymentDetailId, setPaymentDetailId] = useState<string | null>(null);
  const [promiseOpen, setPromiseOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const rangeKey = `customer:${customerId}`;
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
  const [sendKind, setSendKind] = useState<'reminder' | 'statement'>(
    'reminder',
  );
  const [sending, setSending] = useState(false);
  const a4Builder = useRef<null | (() => Promise<Blob[] | null>)>(null);
  const printer =
    useLiveQuery(
      async () =>
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      [],
    ) ?? null;
  const a4 = useA4PrintAction({
    title: t('ui.a4_statement_title'),
    onError: (message) => toast.push(message, 'error'),
    build: async () => (a4Builder.current ? a4Builder.current() : null),
  });
  const thermal = useThermalPrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const { statementPreviewPng } = await import('./creditPrint.ts');
      return statementPreviewPng(getDb(), await fullMeta());
    },
    onPrint: async () => {
      const { printCustomerStatement } = await import('./creditPrint.ts');
      await printCustomerStatement(getDb(), await fullMeta());
    },
  });
  // Render one layout: the card list and the table both mapped every entry and
  // formatted two dates per row, even when CSS hid one of them (D-231).
  const wide = useMediaQuery('(min-width: 640px)');
  const desktop = useMediaQuery('(min-width: 1280px)');

  useEffect(() => {
    if (!canEditPromises) return;
    void (async () => {
      const db = getDb();
      const tz = await shopTimeZone(db);
      await refreshPromises(db, {
        today: businessDate(Date.now(), tz),
        actor: staff?.id ?? null,
      });
    })().catch(() => undefined);
  }, [canEditPromises, staff?.id]);

  const range =
    from || to
      ? { from: from || '0000-01-01', to: to || '9999-12-31' }
      : undefined;
  const data = useLiveQuery(async () => {
    const db = getDb();
    const customer = await db.customers.get(customerId);
    if (!customer) return null;
    const tz = await shopTimeZone(db);
    const today = businessDate(Date.now(), tz);
    const statement = await customerStatement(
      db,
      customerId,
      range,
      visibleRows,
    );
    const balanceRow = await db.party_balances.get(['customer', customerId]);
    const promise = (
      await db.promises.where('customer_id').equals(customerId).toArray()
    )
      .filter((p) => !p.deleted_at && p.status === 'open')
      .sort((a, b) =>
        String(a.promised_on).localeCompare(String(b.promised_on)),
      )[0];
    const shop = await db.shop.get('shop');
    return {
      customer,
      statement,
      tz,
      today,
      balance: balanceRow?.balance ?? statement.balance,
      oldest: balanceRow?.oldest_unpaid_at,
      promise: promise ?? null,
      shopName: String(shop?.name ?? ''),
      shopAddress: String(shop?.address ?? ''),
      shopPhone: String(shop?.phone ?? ''),
      showLogo: Number(shop?.show_logo_on_receipt ?? 1) !== 0,
      showShopName: Number(shop?.show_shop_name_on_receipt ?? 1) !== 0,
      showBundleItems: Number(shop?.show_bundle_items ?? 1) !== 0,
    };
  }, [customerId, from, to, visibleRows]);

  // A new customer or date filter starts again at the newest page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on filter changes
  useEffect(() => setVisibleRows(STATEMENT_PAGE), [customerId, from, to]);

  useHotkey(plainKey('r'), () => setReceiveOpen(true), {
    enabled: can('payment.receive') && !readOnly,
  });

  const tz = data?.tz ?? 'Asia/Karachi';
  const mapRows = useCallback(
    (value: Statement) =>
      value.rows.map((row) => ({
        date: dateText(String(row.entry.business_date), i18n.language, tz),
        dateShort: shortDateText(String(row.entry.business_date), tz),
        description: entryDescription(t, row),
        descriptionShort: entryDescriptionShort(t, row),
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
        voided: row.voided,
        items: row.items,
        paymentId:
          row.paymentPurpose === 'customer_payment' && row.entry.source_id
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
        {t('office.udhaar.not_found')}
      </p>
    );
  if (!data) return <PageLoading compact />;

  const {
    customer,
    statement,
    today,
    balance,
    shopName,
    shopAddress,
    shopPhone,
    showLogo,
    showShopName,
    showBundleItems,
  } = data;
  const phone = String(customer.phone ?? '');
  const address = String(customer.address ?? '');
  const name = String(customer.name);
  const contact = customerContactName(customer);
  const reminderText = reminderMessage(
    i18n.language as 'en' | 'ur' | 'roman-ur',
    {
      name: contact || name,
      shop: shopName,
      balance,
      date: dateText(today, i18n.language, tz),
    },
  );
  const reminder = balance > 0 ? reminderLink(phone, reminderText) : null;
  // The data layer returns the newest page; the printed statement and CSV load every
  // row separately, so paging the screen does not truncate an export.
  const shownRows = statement.rows;
  const shownOpening = statement.openingBalance;
  // A bill link that opens "You don't have access" is worse than plain text; share the
  // same today/branch rule as BillDetail (05 §6, UI-H1).
  const canViewBill = (row: StatementEntry) =>
    billVisible(
      role,
      support,
      can('report.view'),
      String(row.entry.business_date) === today,
      branchId === null || String(row.entry.branch_id) === branchId,
    );
  const periodValue =
    from || to
      ? `${from ? dateText(from, i18n.language, tz) : '…'} – ${
          to ? dateText(to, i18n.language, tz) : '…'
        }`
      : t('office.udhaar.all_time');
  const asOfDate = dateText(to || today, i18n.language, tz);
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
    showBundleItems,
    customerName: name,
    contactName: contact,
    phone,
    balance,
    from: from || null,
    to: to || null,
    lang: i18n.language,
    labels: {
      title: t('office.udhaar.statement'),
      customer: t('office.udhaar.statement_customer'),
      phone: t('office.udhaar.phone'),
      period: t('office.udhaar.statement_period'),
      periodValue,
      date: t('office.udhaar.date'),
      description: t('office.udhaar.description'),
      reference: t('office.payments.reference'),
      debit: t('office.udhaar.statement_debit'),
      credit: t('office.udhaar.statement_credit'),
      balance: t('office.udhaar.balance'),
      amount: t('office.udhaar.amount'),
      opening: t('office.udhaar.entry_opening'),
      total: t('office.udhaar.total'),
      totalDebit: t('office.udhaar.total_debit'),
      totalCredit: t('office.udhaar.total_credit'),
      closing: t('office.udhaar.closing_balance'),
      generatedBy: t('office.udhaar.generated_by'),
      pageOf: t('ui.a4_page_of', { page: '{page}', pages: '{pages}' }),
      item: itemLabels,
      asOf: t('office.udhaar.as_of', { date: asOfDate }),
      asOfLabel: t('office.udhaar.as_of_label'),
      asOfValue: asOfDate,
    },
  });
  // Every export carries the bill's item lines and leaves out voided bills and
  // their reversing rows; only the screen shows the full history.
  const fullStatement = () =>
    customerStatement(
      getDb(),
      customerId,
      range,
      Number.POSITIVE_INFINITY,
      true,
      false,
    );
  const fullMeta = async () => {
    const [full, logo] = await Promise.all([
      fullStatement(),
      effectiveShowLogo ? shopLogoBitmap(getDb()) : Promise.resolve(null),
    ]);
    return {
      ...statementMetaHeader(),
      logo,
      rows: mapRows(full),
      openingBalance: full.openingBalance,
    };
  };

  a4Builder.current = async () => {
    const { statementPngPages } = await import('./statementFile.ts');
    return statementPngPages(await fullMeta());
  };
  const { exportCsv } = createStatementExports({
    t,
    toast,
    loadFull: fullStatement,
    mapRows,
    csv: (fullRows) => statementCsv(fullRows, itemLabels, showBundleItems),
    buildMeta: (fullRows, openingBalance) => ({
      ...statementMetaHeader(),
      rows: fullRows,
      openingBalance,
    }),
    filePrefix: 'statement',
    name,
  });
  const printStatement = async () => {
    if (printerKind(printer) === 'a4') {
      await a4.start();
      return;
    }
    await thermal.start();
  };
  const canExportStatement = can('export.data');
  // A reminder is useful whenever the customer owes money; the phone check only
  // decides whether the WhatsApp action is enabled inside the sheet.
  const hasBalance = balance > 0;
  const sendKinds = statementSendKinds(hasBalance, canExportStatement);
  const activeSendKind = activeStatementSendKind(
    sendKind,
    hasBalance,
    canExportStatement,
  );
  const canSend = sendKinds.length > 0;
  const openSend = () => {
    setSendKind(sendKinds[0] ?? 'statement');
    setSendOpen(true);
  };
  const sendOptions: SendOption[] = [
    ...(sendKinds.includes('reminder')
      ? [
          {
            id: 'reminder',
            label: t('ui.send_reminder'),
            hint: t('ui.send_reminder_hint'),
            textOnly: true,
          },
        ]
      : []),
    ...(sendKinds.includes('statement')
      ? [
          {
            id: 'statement',
            label: t('ui.send_statement'),
            hint: t('ui.send_statement_hint'),
          },
        ]
      : []),
  ];
  const send = async (delivery: SendDelivery) => {
    if (sending) return;
    if (activeSendKind === 'reminder') {
      if (reminder) window.open(reminder, '_blank', 'noopener');
      setSendOpen(false);
      return;
    }
    if (activeSendKind === null) {
      setSendOpen(false);
      return;
    }
    const win = delivery === 'whatsapp' ? openShareWindow() : null;
    setSending(true);
    try {
      const { statementPdf } = await import('./statementFile.ts');
      const blob = await statementPdf(await fullMeta());
      const result = await deliverFile({
        blob,
        filename: `statement-${name}.pdf`,
        title: name,
        phone: phone || null,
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
  const sellTo = async () => {
    const db = getDb();
    const active = useSellStore.getState().active;
    const cart = (await db.carts.get(active)) ?? emptyCart(active);
    await db.carts.put({
      ...cart,
      customer_id: customerId,
      updated_at: Date.now(),
    });
    useSellStore.getState().setActive(active);
    void navigate({ to: '/sell' });
  };

  const percent = limitPercent(
    balance,
    customer.credit_limit === null || customer.credit_limit === undefined
      ? null
      : Number(customer.credit_limit),
  );

  return (
    <div
      className={
        embedded ? 'flex min-w-0 flex-col gap-3' : pageClass('focused')
      }
    >
      <SubpageHeader
        backTo="/udhaar"
        backLabel={recordBack?.label ?? t('office.udhaar.back_customers')}
        onBack={recordBack?.onActivate}
        hideBackBelowLg
        icon={<UsersIcon />}
        title={name}
        stackActions={embedded}
        subtitle={
          contact || phone || address ? (
            <span className="flex flex-col gap-0.5">
              {contact ? (
                <span dir="auto" className="break-words">
                  {contact}
                </span>
              ) : null}
              {phone ? (
                <a
                  href={`tel:${phone}`}
                  dir="ltr"
                  className="inline-flex min-h-11 items-center underline"
                >
                  {phone}
                </a>
              ) : null}
              {address ? (
                <span dir="auto" className="break-words">
                  {address}
                </span>
              ) : null}
            </span>
          ) : undefined
        }
        actions={
          <PageActions
            primary={
              can('payment.receive') ? (
                <button
                  type="button"
                  className={buttonPrimary}
                  disabled={readOnly}
                  onClick={() => setReceiveOpen(true)}
                >
                  {t('office.udhaar.receive_money')}
                </button>
              ) : undefined
            }
            secondary={
              <>
                <button
                  type="button"
                  className={buttonQuiet}
                  disabled={!canSend}
                  onClick={openSend}
                >
                  {t('ui.send')}
                </button>
                {can('export.data') ? (
                  <button
                    type="button"
                    className={buttonQuiet}
                    onClick={() => void printStatement()}
                  >
                    {t('office.udhaar.print_statement')}
                  </button>
                ) : null}
              </>
            }
            more={[
              {
                label: t('ui.send'),
                mobileOnly: true,
                disabled: !canSend,
                onSelect: openSend,
              },
              ...(can('party.edit')
                ? [
                    {
                      label: t('office.udhaar.add_promise'),
                      disabled: readOnly,
                      onSelect: () => setPromiseOpen(true),
                    },
                    ...(role !== 'cashier'
                      ? [
                          {
                            label: t('office.udhaar.edit'),
                            disabled: readOnly,
                            onSelect: () => setEditOpen(true),
                          },
                        ]
                      : []),
                  ]
                : []),
              ...(can('sale.create') && !readOnly
                ? [
                    {
                      label: t('office.udhaar.sell_to', { name }),
                      onSelect: () => void sellTo(),
                    },
                  ]
                : []),
              ...(can('export.data')
                ? [
                    {
                      label: t('office.udhaar.print_statement'),
                      mobileOnly: true,
                      onSelect: () => void printStatement(),
                    },
                    {
                      label: t('office.udhaar.export_csv'),
                      onSelect: () => void exportCsv(),
                    },
                  ]
                : []),
            ]}
          />
        }
      />

      <section className="rounded-card border border-divider bg-surface p-4 shadow-card">
        <div className="grid grid-cols-2 gap-3">
          <div data-testid="statement-balance">
            <p className="text-small text-text-muted">
              {balance > 0
                ? t('office.udhaar.owes_label')
                : balance < 0
                  ? t('office.udhaar.in_credit_label')
                  : t('office.udhaar.settled')}{' '}
            </p>
            {balance !== 0 ? (
              <p
                className={`mt-1 text-title font-semibold ${balanceTone(balance)}`}
              >
                <MoneyText paisa={Math.abs(balance)} />
              </p>
            ) : null}
          </div>
          <div>
            <p className="text-small text-text-muted">
              {t('office.udhaar.limit')}
            </p>
            <p className="mt-1 text-title font-semibold">
              {customer.credit_limit === null ||
              customer.credit_limit === undefined ? (
                t('office.udhaar.no_limit')
              ) : (
                <MoneyText paisa={Number(customer.credit_limit)} />
              )}
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-divider pt-3 text-small">
          {percent !== null ? (
            <>
              <span
                className="h-2 w-40 overflow-hidden rounded-full bg-surface-2"
                role="img"
                aria-label={t('office.udhaar.limit_bar', { percent })}
              >
                <span
                  className={`block h-full ${percent >= 100 ? 'bg-danger' : percent >= 80 ? 'bg-warning' : 'bg-primary'}`}
                  style={{ width: `${percent}%` }}
                />
              </span>
              <span
                className={
                  percent >= 100
                    ? 'text-danger'
                    : percent >= 80
                      ? 'text-warning'
                      : 'text-text-muted'
                }
              >
                {percent}%
                {percent >= 100
                  ? ` · ${t('office.udhaar.over_limit')}`
                  : percent >= 80
                    ? ` · ${t('office.udhaar.near_limit')}`
                    : ''}
              </span>
            </>
          ) : null}
          <span className="text-text-muted">
            {ageLabel(t, data.oldest ?? null)}
          </span>
          {data.promise ? (
            <span className="text-text-muted">
              {t('office.udhaar.promise_on', {
                date: dateText(
                  String(data.promise.promised_on),
                  i18n.language,
                  tz,
                ),
              })}
            </span>
          ) : null}
        </div>
      </section>

      <StatementRangeBar
        from={from}
        to={to}
        onFrom={setFrom}
        onTo={setTo}
        labels={{
          from: t('office.udhaar.from'),
          to: t('office.udhaar.to'),
          allTime: t('office.udhaar.all_time'),
        }}
      />

      {!wide ? (
        <StatementMobileList
          rows={shownRows}
          openingBalance={shownOpening}
          openingLabel={t('office.udhaar.entry_opening')}
          emptyLabel={t('office.udhaar.no_entries')}
          renderRow={(row, index) => (
            <li
              key={row.entry.id}
              className="rounded-card border border-divider bg-surface p-3 text-small"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-text-muted">{rows[index]?.date}</span>
                <span className="font-medium">
                  <MoneyText paisa={row.balance} />
                </span>
              </div>
              <p className="mt-1 flex flex-wrap items-center gap-2">
                {row.saleId && canViewBill(row) ? (
                  <Link
                    to="/sales/$id"
                    params={{ id: row.saleId }}
                    className="inline-flex min-h-11 items-center underline"
                    onClick={(event) =>
                      openPeek(
                        event,
                        { kind: 'bill', id: String(row.saleId) },
                        {
                          key: 'peek.origin_customer',
                          params: { name: String(data.customer.name) },
                        },
                      )
                    }
                  >
                    {rows[index]?.description}
                  </Link>
                ) : rows[index]?.paymentId ? (
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center text-start underline"
                    onClick={() =>
                      setPaymentDetailId(rows[index]?.paymentId ?? null)
                    }
                  >
                    {rows[index]?.description}
                  </button>
                ) : (
                  rows[index]?.description
                )}
                {rows[index]?.voided ? (
                  <span className="rounded-full bg-danger-subtle px-2 text-caption font-medium text-danger-subtle-ink">
                    {t('office.udhaar.voided_bill')}
                  </span>
                ) : null}
              </p>
              <PaymentEntryMeta
                reference={rows[index]?.reference ?? ''}
                note={rows[index]?.paymentNote ?? ''}
              />
              <dl className="mt-2 grid grid-cols-2 gap-2">
                <div>
                  <dt className="text-text-muted">
                    {t('office.udhaar.debit')}
                  </dt>
                  <dd className="text-start">
                    {row.debit > 0 ? <MoneyText paisa={row.debit} /> : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-text-muted">
                    {t('office.udhaar.credit')}
                  </dt>
                  <dd className="text-start">
                    {row.credit > 0 ? <MoneyText paisa={row.credit} /> : '—'}
                  </dd>
                </div>
              </dl>
            </li>
          )}
        />
      ) : null}

      {wide ? (
        <StatementTable
          rows={shownRows}
          columns={[
            {
              key: 'date',
              header: t('office.udhaar.date'),
              className: 'p-2 whitespace-nowrap',
              cell: (_row, index) => rows[index]?.date,
            },
            {
              key: 'description',
              header: t('office.udhaar.description'),
              cell: (row, index) => (
                <span className="flex flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2">
                    {row.saleId && canViewBill(row) ? (
                      <Link
                        to="/sales/$id"
                        params={{ id: row.saleId }}
                        className="inline-flex min-h-11 items-center underline"
                        onClick={(event) =>
                          openPeek(
                            event,
                            { kind: 'bill', id: String(row.saleId) },
                            {
                              key: 'peek.origin_customer',
                              params: {
                                name: String(data.customer.name),
                              },
                            },
                          )
                        }
                      >
                        {rows[index]?.description}
                      </Link>
                    ) : rows[index]?.paymentId ? (
                      <button
                        type="button"
                        className="inline-flex min-h-11 items-center text-start underline"
                        onClick={() =>
                          setPaymentDetailId(rows[index]?.paymentId ?? null)
                        }
                      >
                        {rows[index]?.description}
                      </button>
                    ) : (
                      rows[index]?.description
                    )}
                    {rows[index]?.voided ? (
                      <span className="rounded-full bg-danger-subtle px-2 text-caption font-medium text-danger-subtle-ink">
                        {t('office.udhaar.voided_bill')}
                      </span>
                    ) : null}
                  </span>
                  <PaymentEntryMeta
                    reference={rows[index]?.reference ?? ''}
                    note={rows[index]?.paymentNote ?? ''}
                  />
                </span>
              ),
            },
            {
              key: 'debit',
              header: t('office.udhaar.debit'),
              className: 'p-2 text-start',
              cell: (row) =>
                row.debit > 0 ? <MoneyText paisa={row.debit} /> : '—',
            },
            {
              key: 'credit',
              header: t('office.udhaar.credit'),
              className: 'p-2 text-start',
              cell: (row) =>
                row.credit > 0 ? <MoneyText paisa={row.credit} /> : '—',
            },
            {
              key: 'balance',
              header: t('office.udhaar.balance'),
              className: 'p-2 text-start font-medium',
              cell: (row) => <MoneyText paisa={row.balance} />,
            },
          ]}
          openingBalance={shownOpening}
          openingLabel={t('office.udhaar.entry_opening')}
          emptyLabel={t('office.udhaar.no_entries')}
          minWidthClass="min-w-0"
          containerClassName={embedded ? '' : 'max-h-[60vh]'}
          scrollable={!embedded}
          stickyHeader={desktop}
          rowKey={(row) => row.entry.id}
        />
      ) : null}

      <StatementPager
        hasMore={statement.hasMore}
        label={t('office.udhaar.show_older')}
        onMore={() => setVisibleRows((count) => count + STATEMENT_PAGE)}
      />

      <p className="text-small text-text-muted">
        {t('office.udhaar.balance')}: <MoneyText paisa={balance} /> ·{' '}
        {dateText(today, i18n.language, tz)}
      </p>

      {receiveOpen ? (
        <ReceivePaymentDialog
          open
          onOpenChange={setReceiveOpen}
          customerId={customerId}
          customerName={name}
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
      {promiseOpen ? (
        <PromiseDialog
          open
          onOpenChange={setPromiseOpen}
          customerId={customerId}
          customerName={name}
          balance={balance}
        />
      ) : null}
      {editOpen ? (
        <CustomerDialog open onOpenChange={setEditOpen} customer={customer} />
      ) : null}
      {a4.dialog}
      {thermal.dialog}
      {sendOpen ? (
        <SendDialog
          open
          onClose={() => setSendOpen(false)}
          title={t('ui.send')}
          subtitle={name}
          options={sendOptions}
          selected={activeSendKind ?? 'reminder'}
          onSelect={(id) =>
            setSendKind(id === 'statement' ? 'statement' : 'reminder')
          }
          phone={phone || null}
          busy={sending}
          onSend={(delivery) => void send(delivery)}
        />
      ) : null}
    </div>
  );
}
