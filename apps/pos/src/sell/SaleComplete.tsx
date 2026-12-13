import { businessDate, formatQtyFromMilli } from '@bikri/core';
import type { PrintJob } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { MoneyText } from '../components/MoneyText.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { retryPrintJob } from '../data/printJobs.ts';
import {
  hasConfiguredPrinter,
  type PrinterKv,
  printerKind,
  queueSalePrint,
  receiptShareText,
  salePrintState,
} from '../data/receipt.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { saleChime } from '../lib/beep.ts';
import { formatBusinessDate } from '../lib/date.ts';
import { ignoresHotkey } from '../lib/hotkeys.ts';
import { formatShopMoney } from '../lib/money';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { SendDialog } from '../print/SendDialog.tsx';
import {
  deliverFile,
  type SendDelivery,
  sendResultMessage,
} from '../print/sendFile.ts';
import { closeShareWindow, openShareWindow } from '../print/shareWindow.ts';
import { useThermalPrintAction } from '../print/ThermalPrintDialog.tsx';
import { loadDevicePrefs } from '../shell/devicePrefs.ts';
import { useShopName } from '../shell/TopBarParts.tsx';
import type { Done } from './PayDialog.tsx';

/** Keys closer together than this are a barcode scanner, not a person (05-sell scanner rule). */
const SCAN_GAP_MS = 50;
const AUTO_CLOSE_MS = 8000;

/**
 * Turns the window's keys into scans and single-key shortcuts. A shortcut letter waits one
 * scanner gap so that the first character of a scan never triggers it.
 */
function useScanKeys(
  onScan: (code: string) => void,
  shortcuts: Record<string, () => void>,
  enabled = true,
) {
  const ref = useRef({ onScan, shortcuts, enabled });
  ref.current = { onScan, shortcuts, enabled };
  useEffect(() => {
    let buffer = '';
    let last = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const onKey = (e: KeyboardEvent) => {
      if (!ref.current.enabled) return;
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
      if (ignoresHotkey(e.target)) return;
      const now = performance.now();
      const fast = now - last < SCAN_GAP_MS;
      if (e.key === 'Enter') {
        if (fast && buffer.length >= 3) {
          e.preventDefault();
          e.stopPropagation();
          clearTimeout(pending);
          const code = buffer;
          buffer = '';
          ref.current.onScan(code);
        }
        buffer = '';
        return;
      }
      if (e.key === ' ') return;
      if (e.key.length !== 1) return;
      e.preventDefault();
      buffer = fast ? buffer + e.key : e.key;
      last = now;
      clearTimeout(pending);
      const action = ref.current.shortcuts[e.key.toLowerCase()];
      if (action && buffer.length === 1)
        pending = setTimeout(() => {
          if (buffer.length === 1 && ref.current.enabled) action();
        }, SCAN_GAP_MS + 10);
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(pending);
      window.removeEventListener('keydown', onKey, true);
    };
  }, []);
}

function PrintStatus({
  job,
  hasPrinter,
}: {
  job: PrintJob | undefined;
  hasPrinter: boolean;
}) {
  const { t } = useTranslation();
  if (!job) return null;
  const text =
    job.status === 'done'
      ? job.completed_via === 'system_dialog'
        ? t('done.print_dialog_sent')
        : job.completed_via === 'printer'
          ? t('done.printed')
          : t('done.print_not_confirmed')
      : job.status === 'failed'
        ? t('done.print_failed')
        : hasPrinter
          ? t('done.printing')
          : t('done.print_waiting');
  return (
    <p
      role="status"
      data-testid="print-status"
      className={`flex items-center gap-2 text-small ${job.status === 'failed' ? 'text-danger' : 'text-text-muted'}`}
    >
      {text}
    </p>
  );
}

/** Step 2 of the pay modal (screens/07). */
export function SaleComplete({
  done,
  onNewSale,
  onScan,
  onOpenBill,
}: {
  done: Done;
  onNewSale: () => void;
  onScan: (code: string) => void;
  onOpenBill: () => void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { sale } = done;
  const saleId = String(sale.id);
  const invoice = String(sale.invoice_no);
  const timeZone = useShopTimeZone();
  const shopName = useShopName();
  const late =
    businessDate(Number(sale.created_at), timeZone) !==
    String(sale.business_date);
  const newSale = useRef<HTMLButtonElement>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendKind, setSendKind] = useState<'receipt' | 'a4'>('receipt');
  const [sending, setSending] = useState(false);
  useEffect(() => newSale.current?.focus(), []);
  const printState = useLiveQuery(
    () => salePrintState(getDb(), saleId),
    [saleId],
  );
  const job = printState?.job;
  const printed = printState?.printed === true;
  const prefs = useLiveQuery(() => loadDevicePrefs(getDb()), []);
  const sounded = useRef(false);
  useEffect(() => {
    if (!prefs?.saleSound || sounded.current) return;
    sounded.current = true;
    saleChime();
    navigator.vibrate?.(12);
  }, [prefs?.saleSound]);
  const settings = useLiveQuery(
    async () => ({
      printer: hasConfiguredPrinter(
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      ),
    }),
    [],
  );
  const printer =
    useLiveQuery(
      async () =>
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      [],
    ) ?? null;
  const isA4 = printerKind(printer) === 'a4';
  const waiting =
    !isA4 && (job?.status === 'queued' || job?.status === 'printing');
  const failed = !isA4 && job?.status === 'failed';
  const a4 = useA4PrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const [{ saleA4Document }, { a4DocumentPngPages }] = await Promise.all([
        import('../print/a4Documents.ts'),
        import('../print/a4Document.ts'),
      ]);
      const doc = await saleA4Document(getDb(), saleId, {
        words: printer?.a4?.amount_words !== false,
      });
      return doc ? a4DocumentPngPages(doc) : null;
    },
  });
  const thermal = useThermalPrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const { salePreviewPng } = await import('../print/receiptFiles.ts');
      return salePreviewPng(getDb(), saleId, { reprint: printed });
    },
    onPrint: async () => {
      await queueSalePrint(getDb(), saleId);
    },
  });
  // Keep the callback in a ref so a parent re-render does not restart the countdown,
  // and pause it while a share/PDF is in flight.
  const autoCloseRef = useRef(onNewSale);
  autoCloseRef.current = onNewSale;
  useEffect(() => {
    if (!prefs?.autoClose || sendOpen || sending || a4.open || thermal.open)
      return;
    const timer = setTimeout(() => autoCloseRef.current(), AUTO_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [prefs?.autoClose, sendOpen, sending, a4.open, thermal.open]);

  const printReceipt = async () => {
    if (!printState || waiting) return;
    if (isA4) {
      await a4.start();
      return;
    }
    if (failed && job) {
      await retryPrintJob(getDb(), job.id, { reprint: printed });
      return;
    }
    await thermal.start();
  };

  const send = async (delivery: SendDelivery) => {
    if (sending) return;
    const win = delivery === 'whatsapp' ? openShareWindow() : null;
    setSending(true);
    try {
      const phone = done.customerPhone ? String(done.customerPhone) : null;
      const { saleReceipt, receiptPng } = await import(
        '../print/receiptFiles.ts'
      );
      const r = await saleReceipt(getDb(), saleId);
      if (!r) throw new Error('missing sale');
      const text = receiptShareText(r.input);
      let blob: Blob;
      let filename: string;
      if (sendKind === 'a4') {
        const [{ saleA4Document }, { a4DocumentPdf }] = await Promise.all([
          import('../print/a4Documents.ts'),
          import('../print/a4Document.ts'),
        ]);
        const doc = await saleA4Document(getDb(), saleId, {
          words: printer?.a4?.amount_words !== false,
        });
        if (!doc) throw new Error('missing invoice');
        blob = await a4DocumentPdf(doc);
        filename = `${invoice}-A4.pdf`;
      } else {
        blob = await receiptPng(r);
        filename = `${invoice}.png`;
      }
      const result = await deliverFile({
        blob,
        filename,
        text,
        title: invoice,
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

  useScanKeys(
    onScan,
    {
      n: onNewSale,
      p: () => void printReceipt(),
    },
    !sendOpen && !sending && !a4.open && !thermal.open,
  );

  const change = Number(sale.change_given ?? 0);
  const udhaar = Number(sale.udhaar_amount ?? 0);
  return (
    <div
      className="mx-auto flex w-full max-w-md flex-col items-center gap-3 py-4 text-center"
      data-testid="sale-complete"
    >
      <span
        aria-hidden="true"
        className="flex size-16 items-center justify-center rounded-full bg-success-subtle text-success-subtle-ink"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="34"
          height="34"
          fill="none"
        >
          <path
            className="bikri-check"
            d="M5 12.5 9.5 17 19 7.5"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      <p className="text-title" data-testid="sale-saved">
        {t('pay.saved', { invoice })}
      </p>
      {late ? (
        <p
          data-testid="sale-backdated"
          className="rounded-control border border-warning bg-warning-subtle px-2 py-1 text-small text-warning-subtle-ink"
        >
          {t('done.recorded_late', {
            date: formatBusinessDate(String(sale.business_date), i18n.language),
          })}
        </p>
      ) : null}
      {change > 0 ? (
        <p className="text-figure font-semibold" data-testid="done-change">
          {t('pay.change', { amount: formatShopMoney(change) })}
        </p>
      ) : null}
      {udhaar > 0 ? (
        <p data-testid="done-udhaar">
          {t('pay.udhaar_written', {
            amount: formatShopMoney(udhaar),
            name: done.customerName,
            balance: formatShopMoney(done.balance),
          })}
        </p>
      ) : null}
      <div
        data-testid="sale-receipt"
        className="receipt-paper bikri-receipt-in w-full p-3 text-start text-small"
      >
        {shopName ? (
          <p className="mb-2 text-center font-semibold">{shopName}</p>
        ) : null}
        <dl>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-text-muted">{t('done.invoice')}</dt>
            <dd className="font-sans tabular-nums">{invoice}</dd>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2">
            <dt className="text-text-muted">{t('done.date')}</dt>
            <dd>
              {formatBusinessDate(String(sale.business_date), i18n.language)}
            </dd>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2">
            <dt className="text-text-muted">
              {t('sell.items', {
                count:
                  Number(sale.items_qty_milli ?? 0) % 1000 === 0
                    ? Number(sale.items_qty_milli ?? 0) / 1000
                    : formatQtyFromMilli(
                        Number(sale.items_qty_milli ?? 0),
                        'pc',
                      ),
              })}
            </dt>
            <dd>
              <MoneyText paisa={Number(sale.total ?? 0)} />
            </dd>
          </div>
          <div className="mt-1 flex items-center justify-between gap-2">
            <dt className="text-text-muted">{t('done.paid')}</dt>
            <dd>
              <MoneyText paisa={Number(sale.paid_total ?? 0)} />
            </dd>
          </div>
          {change > 0 ? (
            <div className="mt-1 flex items-center justify-between gap-2">
              <dt className="text-text-muted">{t('pay.change_label')}</dt>
              <dd>
                <MoneyText paisa={change} />
              </dd>
            </div>
          ) : null}
          {done.customerName ? (
            <div className="mt-1 flex items-center justify-between gap-2">
              <dt className="text-text-muted">{t('done.customer')}</dt>
              <dd className="truncate">{done.customerName}</dd>
            </div>
          ) : null}
        </dl>
      </div>
      <PrintStatus job={job} hasPrinter={settings?.printer ?? false} />
      <button
        ref={newSale}
        type="button"
        className={`${buttonPrimary} min-h-14 w-full text-title`}
        onClick={onNewSale}
      >
        {t('pay.new_sale')}
      </button>
      <div className="grid w-full grid-cols-2 gap-2 sm:grid-cols-3">
        <button
          type="button"
          className={`${buttonQuiet} gap-2`}
          onClick={() => void printReceipt()}
          disabled={!printState || waiting}
        >
          {isA4
            ? t('done.print_invoice')
            : waiting
              ? t('done.print_queued')
              : failed
                ? t('done.retry_print')
                : printed
                  ? t('done.print_again')
                  : t('done.print_receipt')}
        </button>
        <button
          type="button"
          className={buttonQuiet}
          onClick={() => setSendOpen(true)}
        >
          {t('ui.send')}
        </button>
        <button
          type="button"
          className={`${buttonQuiet} col-span-2 sm:col-span-1`}
          onClick={onOpenBill}
        >
          {t('done.open_bill')}
        </button>
      </div>
      {a4.dialog}
      {thermal.dialog}
      <SendDialog
        open={sendOpen}
        onClose={() => setSendOpen(false)}
        title={t('ui.send')}
        subtitle={`${invoice}${done.customerName ? ` · ${done.customerName}` : ''}`}
        options={[
          {
            id: 'receipt',
            label: t('ui.send_receipt'),
            hint: t('ui.send_receipt_hint'),
          },
          { id: 'a4', label: t('ui.send_a4'), hint: t('ui.send_a4_hint') },
        ]}
        selected={sendKind}
        onSelect={(id) => setSendKind(id === 'a4' ? 'a4' : 'receipt')}
        phone={done.customerPhone ? String(done.customerPhone) : null}
        busy={sending}
        onSend={(delivery) => void send(delivery)}
      />
    </div>
  );
}
