import { formatQtyFromMilli } from '@bikri/core';
import type { MasterRow, SyncedRow } from '@bikri/db';

import { Link, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonDangerQuiet,
  buttonPrimary,
  buttonQuiet,
  tableHeadClass,
} from '../components/classes.ts';
import {
  DetailMeta,
  DetailRow as Row,
} from '../components/DetailPrimitives.tsx';
import { DialogFooter } from '../components/DialogFooter.tsx';
import { ChevronLeftIcon, ChevronRightIcon } from '../components/icons.tsx';
import { useMasterDetailWide } from '../components/MasterDetail.tsx';
import { Modal } from '../components/Modal.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { OverrideDialog } from '../components/OverrideDialog.tsx';
import {
  type PageActionItem,
  PageActions,
} from '../components/PageActions.tsx';
import { PageLoading } from '../components/PageLoading.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import { findFreeCart, saleApprovers } from '../data/cart.ts';
import { getDb } from '../data/db.ts';
import {
  type PrinterKv,
  printerKind,
  savedCommercialLines,
} from '../data/printerConfig.ts';
import {
  cancelQuote,
  QuoteError,
  queueQuotePrint,
  quoteStatus,
  startQuoteCart,
} from '../data/quotes.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { ReadOnlyError } from '../data/write.ts';
import { formatBusinessDate } from '../lib/date.ts';
import { plainKey, useHotkey } from '../lib/hotkeys.ts';
import { isLatinName } from '../lib/productFormat.ts';
import { useRecordBack } from '../peek/recordBack.ts';
import { useOpenPeek } from '../peek/usePeekNavigation.ts';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { SendDialog } from '../print/SendDialog.tsx';
import {
  deliverFile,
  type SendDelivery,
  sendResultMessage,
} from '../print/sendFile.ts';
import { closeShareWindow, openShareWindow } from '../print/shareWindow.ts';
import { useThermalPrintAction } from '../print/ThermalPrintDialog.tsx';
import { useSellStore } from '../sell/sellStore.ts';
import { useIsDesktop } from '../shell/useIsDesktop.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { quoteVisible } from '../state/reportScope.ts';

type Loaded = {
  quote: SyncedRow;
  lines: SyncedRow[];
  liveProductIds: Set<string>;
  staffName: string;
  deviceName: string;
  shopName: string;
  branchName: string;
  convertedInvoice: string | null;
  numberGrouping: 'intl' | 'lakh';
};

export function QuoteDetail({ quoteId }: { quoteId: string }) {
  const { t } = useTranslation();
  const { role, support, can, branchId } = useCurrentStaff();
  const timeZone = useShopTimeZone();
  const { today } = useBusinessDates(timeZone);
  const data = useLiveQuery(async (): Promise<Loaded | null> => {
    const db = getDb();
    const quote = await db.quotations.get(quoteId);
    if (!quote) return null;
    const lines = (
      await db.quotation_lines
        .where('quote_id')
        .equals(quoteId)
        .sortBy('line_no')
    ).filter(
      (line: SyncedRow) =>
        line.deleted_at === null || line.deleted_at === undefined,
    );
    const productIds = [
      ...new Set(
        lines
          .flatMap((line) => [line.product_id, line.bundle_id])
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ];
    const productRows =
      productIds.length > 0 ? await db.products.bulkGet(productIds) : [];
    const liveProductIds = new Set(
      productRows
        .filter((row): row is MasterRow => row !== undefined && !row.deleted_at)
        .map((row) => row.id),
    );
    const staff = quote.staff_id
      ? await db.staff.get(String(quote.staff_id))
      : undefined;
    const device = quote.device_id
      ? await db.devices.get(String(quote.device_id))
      : undefined;
    const shop = await db.shop.get('shop');
    const branch = quote.branch_id
      ? await db.branches.get(String(quote.branch_id))
      : undefined;
    const sale = quote.converted_sale_id
      ? await db.sales.get(String(quote.converted_sale_id))
      : undefined;
    return {
      quote,
      lines,
      liveProductIds,
      staffName: staff ? String(staff.name) : '',
      deviceName: device ? String(device.name) : '',
      shopName: shop ? String(shop.name) : '',
      branchName: branch ? String(branch.name) : '',
      convertedInvoice: sale ? String(sale.invoice_no) : null,
      numberGrouping: shop?.number_grouping === 'lakh' ? 'lakh' : 'intl',
    };
  }, [quoteId]);

  if (data === undefined) return <PageLoading compact />;
  if (data === null)
    return (
      <p className="p-4 text-text-muted">{t('office.quotations.not_found')}</p>
    );
  if (
    !quoteVisible({
      role,
      support,
      canViewReports: can('report.view'),
      canQuote: can('sale.create'),
      status: String(data.quote.status),
      businessDate: String(data.quote.business_date),
      branchId,
      quoteBranchId: String(data.quote.branch_id ?? ''),
      today,
      timeZone,
      convertedAt: Number(data.quote.converted_at ?? 0) || null,
      cancelledAt: Number(data.quote.cancelled_at ?? 0) || null,
    })
  )
    return (
      <p className="p-4 text-text-muted">{t('office.quotations.forbidden')}</p>
    );
  return <QuoteDetailBody quoteId={quoteId} data={data} />;
}

function QuoteDetailBody({ quoteId, data }: { quoteId: string; data: Loaded }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const navigate = useNavigate();
  const setActive = useSellStore((s) => s.setActive);
  const { staff, can } = useCurrentStaff();
  const allStaff = useLiveQuery(() => getDb().staff.toArray(), []) ?? [];
  const readOnly = useReadOnly();
  const canQuote = can('sale.create');
  const recordBack = useRecordBack('/quotations', 'nav.sales');
  const openPeek = useOpenPeek();
  const wide = useMasterDetailWide();
  const desktop = useIsDesktop();
  const timeZone = useShopTimeZone();
  const { today } = useBusinessDates(timeZone);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [expiredOpen, setExpiredOpen] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const submitGuard = useSubmitGuard();

  const { quote, lines } = data;
  const display = quoteStatus(quote, today);
  const terminal = display === 'converted' || display === 'cancelled';
  const expired = display === 'expired';

  const openCart = async (
    mode: 'edit' | 'convert' | 'duplicate',
    pricing: 'quoted' | 'today' = 'quoted',
    approvedBy: string | null = null,
  ) => {
    if (readOnly) {
      toast.push(t('tenant.readOnly.blocked'), 'error');
      return;
    }
    try {
      setBusy(true);
      const db = getDb();
      const carts = await db.carts.bulkGet(['c1', 'c2', 'c3']);
      const free = findFreeCart(carts);
      if (free === null) {
        toast.push(t('office.quotations.no_free_cart'), 'error');
        return;
      }
      const cart = await startQuoteCart(db, {
        quoteId,
        cartId: free,
        mode,
        pricing,
        approvedBy,
        staffId: staff?.id ?? null,
      });
      setActive(cart.id);
      void navigate({ to: '/sell' });
    } catch (err) {
      toast.push(
        err instanceof QuoteError && err.code === 'bundle_changed'
          ? t('office.quotations.bundle_changed')
          : t('errors.generic'),
        'error',
      );
    } finally {
      setBusy(false);
    }
  };

  const doCancel = async () => {
    if (reason.trim().length === 0) return;
    if (!submitGuard.lock()) return;
    try {
      setBusy(true);
      await cancelQuote(getDb(), {
        quoteId,
        reason,
        staffId: staff?.id ?? String(quote.staff_id),
      });
      setCancelOpen(false);
      toast.push(t('office.quotations.cancelled_toast'));
    } catch (err) {
      toast.push(
        err instanceof ReadOnlyError
          ? t('tenant.readOnly.blocked')
          : t('errors.generic'),
        'error',
      );
    } finally {
      submitGuard.unlock();
      setBusy(false);
    }
  };

  const printer =
    useLiveQuery(
      async () =>
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      [],
    ) ?? null;
  const a4 = useA4PrintAction({
    title: t('ui.a4_quote_title'),
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const [{ quotationA4Document }, { a4DocumentPngPages }] =
        await Promise.all([
          import('../print/a4Documents.ts'),
          import('../print/a4Document.ts'),
        ]);
      const doc = await quotationA4Document(getDb(), quoteId, {
        words: printer?.a4?.amount_words !== false,
      });
      return doc ? a4DocumentPngPages(doc) : null;
    },
  });
  const thermal = useThermalPrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const { quotationPreviewPng } = await import('../print/receiptFiles.ts');
      return quotationPreviewPng(getDb(), quoteId);
    },
    onPrint: async () => {
      await queueQuotePrint(getDb(), quoteId);
      toast.push(t('office.quotations.print_queued'));
    },
  });
  const doPrint = async () => {
    if (printerKind(printer) === 'a4') {
      await a4.start();
      return;
    }
    await thermal.start();
  };
  const doSend = async (delivery: SendDelivery) => {
    if (sending) return;
    const win = delivery === 'whatsapp' ? openShareWindow() : null;
    setSending(true);
    try {
      const [{ quotationA4Document }, { a4DocumentPdf }] = await Promise.all([
        import('../print/a4Documents.ts'),
        import('../print/a4Document.ts'),
      ]);
      const doc = await quotationA4Document(getDb(), quoteId, {
        words: printer?.a4?.amount_words !== false,
      });
      if (!doc) throw new Error('missing quote');
      const blob = await a4DocumentPdf(doc);
      const phone = quote.customer_phone ? String(quote.customer_phone) : null;
      const result = await deliverFile({
        blob,
        filename: `${String(quote.quote_no)}.pdf`,
        title: String(quote.quote_no),
        phone,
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

  const approve = can('catalog.edit');
  const approvers = saleApprovers(allStaff, {
    permission: 'catalog.edit',
    sellerId: staff?.id ?? null,
  });
  const verifyQuotePrice = async (pin: string, profileId: string) => {
    const approver = allStaff.find((row) => row.id === profileId);
    if (!approver) return false;
    const { verifyPinWithLockout } = await import('../data/pinLock.ts');
    const result = await verifyPinWithLockout(getDb(), approver.id, pin);
    if (result.kind !== 'ok') return false;
    setOverrideOpen(false);
    setTimeout(() => {
      void openCart('convert', 'quoted', approver.id);
    }, 0);
    return true;
  };

  const ready = !cancelOpen && !expiredOpen && !overrideOpen && !busy;
  useHotkey(plainKey('p'), () => void doPrint(), { enabled: ready });
  useHotkey(
    plainKey('c'),
    () => {
      if (expired) setExpiredOpen(true);
      else void openCart('convert');
    },
    { enabled: ready && !terminal && !readOnly && canQuote },
  );
  useHotkey(plainKey('e'), () => void openCart('edit'), {
    enabled: ready && !terminal && !readOnly && canQuote,
  });

  const commercial = savedCommercialLines(lines);
  const groupNames = new Map<string, SyncedRow[]>();
  for (const line of lines) {
    if (!line.bundle_group) continue;
    const group = String(line.bundle_group);
    const rows = groupNames.get(group);
    if (rows === undefined) groupNames.set(group, [line]);
    else rows.push(line);
  }
  const seenGroups = new Set<string>();
  const canConvert = !terminal && !readOnly && canQuote;
  const moreActions: PageActionItem[] = [];
  moreActions.push({
    label: t('ui.send'),
    mobileOnly: true,
    disabled: sending,
    onSelect: () => setSendOpen(true),
  });
  if (!desktop && canConvert)
    moreActions.push({
      label: t('office.quotations.print'),
      onSelect: () => void doPrint(),
    });
  if (canConvert)
    moreActions.push({
      label: t('common.edit'),
      disabled: busy,
      onSelect: () => void openCart('edit'),
    });
  if (canQuote && !readOnly)
    moreActions.push({
      label: t('office.quotations.duplicate'),
      disabled: busy,
      onSelect: () => void openCart('duplicate'),
    });
  if (canConvert)
    moreActions.push({
      label: t('office.quotations.cancel'),
      tone: 'danger',
      disabled: busy,
      onSelect: () => setCancelOpen(true),
    });

  return (
    <div data-testid="quote-detail" className="flex min-w-0 flex-col gap-3">
      <header
        data-testid="quote-record-header"
        className="flex min-w-0 flex-col gap-3 border-b border-divider bg-bg pb-3 lg:sticky lg:top-0 lg:z-20"
      >
        <div className="flex flex-wrap items-center gap-2">
          {recordBack ? (
            <Link
              to="/quotations"
              search={{ quote: undefined }}
              data-testid="quote-back"
              aria-label={recordBack.label}
              title={recordBack.label}
              onClick={(event) => {
                event.preventDefault();
                recordBack.onActivate();
              }}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-control border border-border-strong bg-surface text-text hover:bg-surface-2 max-lg:hidden"
            >
              <ChevronLeftIcon className="size-5 rtl:rotate-180" />
            </Link>
          ) : null}
          <h1 className="me-auto font-sans text-h1 font-semibold">
            {String(quote.quote_no)}
          </h1>
          <span
            data-testid="quote-status"
            className={`rounded-full px-2 text-small font-medium ${
              display === 'open'
                ? 'bg-primary-subtle text-primary-subtle-ink'
                : display === 'converted'
                  ? 'bg-success-subtle text-success-subtle-ink'
                  : display === 'expired'
                    ? 'bg-warning-subtle text-warning-subtle-ink'
                    : 'bg-danger-subtle text-danger-subtle-ink'
            }`}
          >
            {t(`office.quotations.status_${display}`)}
          </span>
        </div>
        <PageActions
          primary={
            canConvert ? (
              <button
                type="button"
                data-testid="convert-quote"
                className={buttonPrimary}
                disabled={busy}
                onClick={() =>
                  expired ? setExpiredOpen(true) : void openCart('convert')
                }
              >
                {t('office.quotations.convert')}
              </button>
            ) : (
              <button
                type="button"
                data-testid="print-quote"
                className={buttonPrimary}
                onClick={() => void doPrint()}
              >
                {t('office.quotations.print')}
              </button>
            )
          }
          secondary={
            <>
              {desktop && canConvert ? (
                <button
                  type="button"
                  data-testid="print-quote"
                  className={buttonQuiet}
                  onClick={() => void doPrint()}
                >
                  {t('office.quotations.print')}
                </button>
              ) : null}
              <button
                type="button"
                data-testid="send-quote"
                className={buttonQuiet}
                disabled={sending}
                aria-busy={sending}
                onClick={() => setSendOpen(true)}
              >
                {t('ui.send')}
              </button>
            </>
          }
          more={moreActions}
          primaryLast={!wide}
        />
      </header>

      {quote.converted_sale_id && data.convertedInvoice ? (
        <div
          data-testid="quote-converted-banner"
          className="rounded-control bg-success-subtle px-3 py-2 text-small text-success-subtle-ink"
        >
          {t('office.quotations.converted_to')}{' '}
          <Link
            to="/sales/$id"
            params={{ id: String(quote.converted_sale_id) }}
            className="inline-flex min-h-11 items-center gap-1 font-medium underline underline-offset-2"
            onClick={(event) =>
              openPeek(
                event,
                { kind: 'bill', id: String(quote.converted_sale_id) },
                {
                  key: 'peek.origin_quotation',
                  params: { quote: String(quote.quote_no) },
                },
              )
            }
          >
            {data.convertedInvoice ?? ''}
            <ChevronRightIcon
              aria-hidden="true"
              className="size-4 rtl:rotate-180"
            />
          </Link>
        </div>
      ) : null}
      {expired ? (
        <div className="rounded-control bg-warning-subtle px-3 py-2 text-small text-warning-subtle-ink">
          {t('office.quotations.expired_notice', {
            date: formatBusinessDate(String(quote.valid_until), i18n.language),
          })}
        </div>
      ) : null}
      {display === 'cancelled' ? (
        <div className="rounded-control bg-danger-subtle px-3 py-2 text-small text-danger-subtle-ink">
          {t('office.quotations.cancelled_reason', {
            reason: String(quote.cancelled_reason ?? ''),
          })}
        </div>
      ) : null}

      {desktop ? (
        <div
          ref={toast.setAnchor}
          data-toast-placement="top"
          className="relative h-0"
        />
      ) : null}

      <div
        data-testid="quote-record"
        className="overflow-clip rounded-card border border-divider bg-surface"
      >
        <dl
          className={`grid grid-cols-2 gap-2 border-b border-divider p-3 text-small ${
            wide ? '' : 'sm:grid-cols-4'
          }`}
        >
          <DetailMeta
            wrap
            label={t('office.quotations.created')}
            value={formatBusinessDate(
              String(quote.business_date),
              i18n.language,
            )}
          />
          <DetailMeta
            wrap
            label={t('office.quotations.valid_until')}
            value={formatBusinessDate(String(quote.valid_until), i18n.language)}
          />
          <DetailMeta
            wrap
            label={t('office.quotations.customer')}
            value={
              quote.customer_name ? (
                <span className="flex flex-col">
                  <span>{String(quote.customer_name)}</span>
                  {quote.customer_phone ? (
                    <bdi dir="ltr" className="text-caption text-text-muted">
                      {String(quote.customer_phone)}
                    </bdi>
                  ) : null}
                </span>
              ) : (
                t('sell.walk_in')
              )
            }
          />
          <DetailMeta
            wrap
            label={t('office.quotations.staff')}
            value={data.staffName || '—'}
          />
          <DetailMeta
            wrap
            label={t('office.quotations.device')}
            value={data.deviceName || '—'}
          />
          <DetailMeta
            wrap
            label={t('office.quotations.branch')}
            value={data.branchName || '—'}
          />
        </dl>

        <section>
          <table className="w-full text-small">
            <thead className={tableHeadClass}>
              <tr className="border-b border-divider text-start">
                <th className="p-2 text-start">
                  {t('office.quotations.item')}
                </th>
                <th className="p-2 text-start">{t('office.quotations.qty')}</th>
                <th
                  className={
                    wide ? 'hidden' : 'hidden p-2 text-start sm:table-cell'
                  }
                >
                  {t('office.quotations.unit_price')}
                </th>
                <th
                  className={
                    wide ? 'hidden' : 'hidden p-2 text-start sm:table-cell'
                  }
                >
                  {t('office.quotations.discount')}
                </th>
                <th className="p-2 text-start">
                  {t('office.quotations.amount')}
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => {
                if (line.bundle_group) {
                  const group = String(line.bundle_group);
                  if (seenGroups.has(group)) return null;
                  seenGroups.add(group);
                  const groupLines = groupNames.get(group) ?? [line];
                  const first = groupLines[0] ?? line;
                  const totals = commercial.groups.get(group);
                  const qty = Number(first.bundle_qty ?? 0);
                  const rate = Number(first.bundle_price ?? 0);
                  return (
                    <Fragment key={group}>
                      <tr className="border-b border-divider bg-surface-2">
                        <td className="p-2 wrap-anywhere">
                          <span className="flex flex-wrap items-center gap-2 font-medium">
                            <QuoteProductLink
                              id={
                                first.bundle_id &&
                                data.liveProductIds.has(String(first.bundle_id))
                                  ? String(first.bundle_id)
                                  : null
                              }
                              name={String(
                                first.bundle_name ?? first.name_snapshot,
                              )}
                              quoteNo={String(quote.quote_no)}
                            />
                            <span className="rounded-full bg-surface px-1.5 text-caption font-medium text-text-muted">
                              {t('office.quotations.bundle')}
                            </span>
                          </span>
                          <span
                            className={
                              wide
                                ? 'block text-caption text-text-muted'
                                : 'block text-caption text-text-muted sm:hidden'
                            }
                          >
                            {qty} × <MoneyText paisa={rate} />
                            {totals?.discount ? (
                              <>
                                {' '}
                                · <MoneyText paisa={-totals.discount} />
                              </>
                            ) : null}
                          </span>
                        </td>
                        <td className="p-2 tabular-nums">{qty}</td>
                        <td
                          className={
                            wide
                              ? 'hidden'
                              : 'hidden p-2 text-start sm:table-cell'
                          }
                        >
                          <MoneyText paisa={rate} />
                        </td>
                        <td
                          className={
                            wide
                              ? 'hidden'
                              : 'hidden p-2 text-start sm:table-cell'
                          }
                        >
                          <MoneyText paisa={totals?.discount ?? 0} />
                        </td>
                        <td
                          className="p-2 text-start font-semibold"
                          data-testid="quote-bundle-amount"
                        >
                          <MoneyText paisa={totals?.amount ?? 0} />
                        </td>
                      </tr>
                      {groupLines.map((component) => (
                        <tr
                          key={String(component.id)}
                          className="border-b border-divider last:border-0"
                        >
                          <td className="p-2 ps-6">
                            <QuoteProductLink
                              id={
                                component.product_id &&
                                data.liveProductIds.has(
                                  String(component.product_id),
                                )
                                  ? String(component.product_id)
                                  : null
                              }
                              name={String(component.name_snapshot)}
                              quoteNo={String(quote.quote_no)}
                            />
                          </td>
                          <td className="p-2 tabular-nums">
                            {formatQtyFromMilli(
                              Number(component.qty_milli),
                              '',
                            )}
                          </td>
                          <td colSpan={3} />
                        </tr>
                      ))}
                    </Fragment>
                  );
                }
                return (
                  <tr
                    key={String(line.id)}
                    className="border-b border-divider last:border-0"
                  >
                    <td className="p-2">
                      <QuoteProductLink
                        id={
                          line.product_id &&
                          data.liveProductIds.has(String(line.product_id))
                            ? String(line.product_id)
                            : null
                        }
                        name={String(line.name_snapshot)}
                        quoteNo={String(quote.quote_no)}
                      />
                      {line.note ? (
                        <span className="block text-small text-text-muted">
                          {String(line.note)}
                        </span>
                      ) : null}
                    </td>
                    <td className="p-2 tabular-nums">
                      {formatQtyFromMilli(Number(line.qty_milli), '')}
                    </td>
                    <td
                      className={
                        wide ? 'hidden' : 'hidden p-2 text-start sm:table-cell'
                      }
                    >
                      <MoneyText paisa={Number(line.unit_price)} />
                    </td>
                    <td
                      className={
                        wide ? 'hidden' : 'hidden p-2 text-start sm:table-cell'
                      }
                    >
                      <MoneyText paisa={Number(line.discount ?? 0)} />
                    </td>
                    <td className="p-2 text-start">
                      <MoneyText paisa={Number(line.net ?? 0)} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>

        <div className="grid border-t border-divider sm:grid-cols-2">
          <section className="border-b border-divider p-3 text-small sm:border-b-0 sm:border-e">
            <h2 className="sr-only">{t('office.quotations.total')}</h2>
            <Row
              label={t('office.quotations.subtotal')}
              value={<MoneyText paisa={Number(quote.subtotal ?? 0)} />}
            />
            {commercial.itemDiscount > 0 ? (
              <Row
                label={t('office.quotations.item_discounts')}
                value={<MoneyText paisa={commercial.itemDiscount} />}
              />
            ) : null}
            {commercial.bundleDiscount > 0 ? (
              <Row
                label={t('office.bill.totals_bundle_discount')}
                value={<MoneyText paisa={commercial.bundleDiscount} />}
              />
            ) : null}
            {Number(quote.bill_discount ?? 0) > 0 ? (
              <Row
                label={t('office.quotations.discount')}
                value={<MoneyText paisa={Number(quote.bill_discount)} />}
              />
            ) : null}
            {Number(quote.tax ?? 0) > 0 && Number(quote.tax_inclusive) !== 1 ? (
              <Row
                label={t('office.quotations.tax', {
                  rate: Number(quote.tax_rate_bp) / 100,
                })}
                value={<MoneyText paisa={Number(quote.tax)} />}
              />
            ) : null}
            {Number(quote.rounding ?? 0) !== 0 ? (
              <Row
                label={t('office.quotations.rounding')}
                value={<MoneyText paisa={Number(quote.rounding)} />}
              />
            ) : null}
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-divider pt-1">
              <span className="font-semibold">
                {t('office.quotations.total')}
              </span>
              <span
                className="text-h2 font-semibold tabular-nums"
                data-testid="quote-total"
              >
                <MoneyText paisa={Number(quote.total ?? 0)} />
              </span>
            </div>
            {Number(quote.tax ?? 0) > 0 && Number(quote.tax_inclusive) === 1 ? (
              <Row
                label={t('office.quotations.includes_tax', {
                  rate: Number(quote.tax_rate_bp) / 100,
                })}
                value={<MoneyText paisa={Number(quote.tax)} />}
              />
            ) : null}
          </section>

          <section className="p-3 text-small">
            <h2 className="mb-2 text-small font-semibold">
              {t('office.quotations.terms')}
            </h2>
            {String(quote.note ?? '').trim() ? (
              <p
                dir="auto"
                className="whitespace-pre-wrap break-words rounded-control bg-surface-2 p-2"
              >
                {String(quote.note)}
              </p>
            ) : (
              <p className="text-text-muted">—</p>
            )}
            <div className="mt-3 flex flex-wrap justify-between gap-2 border-t border-divider pt-2 text-caption text-text-muted">
              <span>
                {t('office.quotations.created_by', {
                  staff: data.staffName || '—',
                })}
              </span>
              <span data-testid="quote-not-invoice">
                {t('office.quotations.not_tax_invoice')}
              </span>
            </div>
          </section>
        </div>
      </div>

      <Modal
        open={cancelOpen}
        onOpenChange={(open) => {
          setCancelOpen(open);
          if (!open) setReason('');
        }}
        title={t('office.quotations.cancel_title')}
      >
        <p className="text-small text-text-muted">
          {t('office.quotations.cancel_body')}
        </p>
        <label className="flex flex-col gap-1 text-small">
          <span>{t('office.quotations.cancel_reason')}</span>
          <textarea
            className="min-h-24 w-full rounded-control border border-border-strong bg-surface px-3 py-2"
            value={reason}
            maxLength={120}
            placeholder={t('office.quotations.cancel_reason')}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <DialogFooter>
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => setCancelOpen(false)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={buttonDangerQuiet}
            disabled={busy || reason.trim().length === 0}
            onClick={() => void doCancel()}
          >
            {t('office.quotations.cancel')}
          </button>
        </DialogFooter>
      </Modal>

      <Modal
        open={expiredOpen}
        onOpenChange={setExpiredOpen}
        title={t('office.quotations.expired_title')}
      >
        <p className="text-small text-text-muted">
          {t('office.quotations.expired_choice_body', {
            date: formatBusinessDate(String(quote.valid_until), i18n.language),
          })}
        </p>
        <DialogFooter>
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => setExpiredOpen(false)}
          >
            {t('common.cancel')}
          </button>
          {approve || approvers.length > 0 ? (
            <button
              type="button"
              data-testid="use-quoted"
              className={buttonQuiet}
              disabled={busy}
              onClick={() => {
                setExpiredOpen(false);
                if (approve)
                  void openCart('convert', 'quoted', staff?.id ?? null);
                else setOverrideOpen(true);
              }}
            >
              {t('office.quotations.use_quoted')}
            </button>
          ) : null}
          <button
            type="button"
            data-testid="convert-today"
            className={buttonPrimary}
            disabled={busy}
            onClick={() => {
              setExpiredOpen(false);
              void openCart('convert', 'today');
            }}
          >
            {t('office.quotations.convert_today')}
          </button>
        </DialogFooter>
      </Modal>

      {overrideOpen ? (
        <OverrideDialog
          open
          onOpenChange={setOverrideOpen}
          body={t('office.quotations.quoted_approval_body')}
          profiles={approvers.map((row) => ({
            id: row.id,
            label: String(row.name),
          }))}
          verify={verifyQuotePrice}
        />
      ) : null}
      {sendOpen ? (
        <SendDialog
          open
          onClose={() => setSendOpen(false)}
          title={t('ui.send')}
          subtitle={String(quote.quote_no)}
          options={[
            {
              id: 'quote',
              label: t('ui.send_quote'),
              hint: t('ui.send_quote_hint'),
            },
          ]}
          selected="quote"
          onSelect={() => undefined}
          phone={quote.customer_phone ? String(quote.customer_phone) : null}
          busy={sending}
          onSend={(delivery) => void doSend(delivery)}
        />
      ) : null}
      {a4.dialog}
      {thermal.dialog}
    </div>
  );
}

/** Open the referenced product in a read-only peek while keeping quick-sales/deleted rows plain. */
function QuoteProductLink({
  id,
  name,
  quoteNo,
  className = '',
}: {
  id: string | null;
  name: string;
  quoteNo: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const openPeek = useOpenPeek();
  const classes =
    `data-name inline-flex min-h-11 items-center ${isLatinName(name) ? 'ltr-name' : ''} ${className}`.trim();
  if (!id) return <span className={classes}>{name}</span>;
  return (
    <Link
      to="/products/$id"
      params={{ id }}
      aria-label={t('office.bill.open_product', { name })}
      className={`${classes} underline-offset-2 hover:underline`}
      onClick={(event) =>
        openPeek(
          event,
          { kind: 'product', id },
          {
            key: 'peek.origin_quotation',
            params: { quote: quoteNo },
          },
        )
      }
    >
      {name}
      <ChevronRightIcon
        aria-hidden="true"
        className="ms-1 inline size-3 text-text-muted rtl:rotate-180"
      />
    </Link>
  );
}
