/**
 * Dependency-free printer configuration and receipt helpers shared by the shell,
 * Home, Sell and Settings. Kept separate from `receipt.ts` so importing `kv.printer`
 * metadata never pulls the whole `@bikri/printer` encoder into the initial bundle.
 */
import { commercialLines, parsePkPhone } from '@bikri/core';
import type { MasterRow, SyncedRow } from '@bikri/db';
import type { ItemLayout, SaleReceiptInput } from '@bikri/printer';
import { readStoredLanguage } from '../i18n/i18n.ts';
import { DEFAULT_TAX_LABEL, shopTaxLabel } from '../lib/taxLabel.ts';

/** `kv.printer` (06 §8, screens/17 Printer). Missing fields take the defaults noted. */
export type PrinterKv = {
  /** One printer per till: a thermal receipt printer or an A4 office printer. */
  kind?: 'thermal' | 'a4';
  transport?: 'usb' | 'serial' | 'system' | 'agent';
  /** Saved thermal transport while the till is in A4 mode. */
  thermal_transport?: 'usb' | 'serial' | 'system' | 'agent';
  /** Saved thermal agent queue/mode while the till is in A4 mode. */
  thermal_agent?: {
    printerName: string;
    mode: 'raw' | 'driver';
  };
  /** Saved A4 agent queue/mode while the till is in thermal mode. */
  a4_agent?: {
    printerName: string;
    mode: 'raw' | 'driver';
  };
  /** Physical paper/head width. Default 80. */
  paper_mm?: 58 | 80;
  /** Printer's current printable line width. 32 = a 58 mm printer setting. */
  chars_per_line?: number;
  /** Print area width in dots. 384 = 58 mm print, 512/576 = 80 mm print. */
  dots?: number;
  usb?: {
    vendorId: number;
    productId: number;
    serialNumber?: string | null;
    name?: string;
  };
  serial?: {
    usbVendorId?: number;
    usbProductId?: number;
    baudRate: number;
    flowControl: 'none' | 'hardware';
  };
  /** Explicit opt-in to full raster text on Web Serial (default off for throughput). */
  serial_raster_text?: boolean;
  /** Local print agent (docs/14-print-agent.md). The token is device-local and never exported. */
  agent?: {
    url: string;
    token: string;
    agentId: string;
    printerName: string;
    mode: 'raw' | 'driver';
  };
  /** Default partial. */
  cut?: 'partial' | 'full' | 'none';
  /** QR with the bill id. Default off. */
  qr?: boolean;
  /** Default 2. */
  drawer_pin?: 2 | 5;
  status_query?: boolean;
  /** Print after every sale. Default on. */
  auto_print?: boolean;
  /** 1–3, default 1. */
  copies?: number;
  /** Default on. */
  print_logo?: boolean;
  /** Default true. False uses text-mode PC437 rules when the printer lacks GS v 0 raster. */
  raster?: boolean;
  /** Print the day-close Z-report automatically. Default on. */
  print_day_close?: boolean;
  /** Open the drawer for sales with cash. Default on. */
  drawer?: boolean;
  /** A4 document switches (used only when `kind === 'a4'`). */
  a4?: {
    /** Default on. */
    amount_words?: boolean;
  };
};

/** Defaults to thermal for every existing saved profile. */
export function printerKind(
  printer: PrinterKv | null | undefined,
): 'thermal' | 'a4' {
  return printer?.kind === 'a4' ? 'a4' : 'thermal';
}

/** A saved profile with no transport is the "A4 then back to thermal" empty state. */
export function hasConfiguredPrinter(
  printer: PrinterKv | null | undefined,
): boolean {
  return Boolean(printer?.transport);
}

/**
 * ``app`` follows the device language (Urdu only; Roman Urdu receipts use English labels).
 * One helper keeps receipts, refunds and the preview in step with labels (D-101).
 */
export function resolveReceiptLanguage(
  value: string | null | undefined,
  uiLanguage: string = readStoredLanguage(),
): 'ur' | 'en' {
  return value === 'ur' || (value === 'app' && uiLanguage === 'ur')
    ? 'ur'
    : 'en';
}

/** Pakistani number as wa.me wants it: digits only, country code 92, no leading 0 or +. */
export function waNumber(phone: string): string | null {
  let digits = phone.replace(/\D/gu, '');
  if (digits.startsWith('0092')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = `92${digits.slice(1)}`;
  else if (digits.length === 10 && digits.startsWith('3'))
    digits = `92${digits}`;
  if (!/^92\d{9,10}$/u.test(digits)) return null;
  // WhatsApp only works for mobile numbers; parsePkPhone rejects landlines.
  return parsePkPhone(`+${digits}`)?.mobile === true ? digits : null;
}

/** `https://wa.me/92300…?text=…` (REQ-B04), or null when the phone is not a valid number. */
export function waLink(phone: string, text = ''): string | null {
  const number = waNumber(phone);
  if (!number) return null;
  return text.trim() === ''
    ? `https://wa.me/${number}`
    : `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
}

/** Both bills and quotations store the same bundle snapshot on their component rows. */
export function savedCommercialLines(lines: readonly SyncedRow[]) {
  return commercialLines(
    lines.map((line) => ({
      net: Number(line.net ?? 0),
      discount: Number(line.discount ?? 0),
      group: line.bundle_group ? String(line.bundle_group) : null,
      bundleQty: Number(line.bundle_qty ?? 0),
      bundleDiscount: Number(line.bundle_discount ?? 0),
    })),
  );
}

export type ReceiptPaper = {
  /** Physical paper/head width. */
  paperMm: 58 | 80;
  /** Width the printer is currently configured to print (58 or 80 mm). */
  printMm: 58 | 80;
  /** Physical print width in mm at 203 dpi (24 chars → 36 mm, 32 → 48, 48 → 72). */
  printWidthMm: number;
  charsPerLine: number;
  dots: number;
  /** Full paper/head width in dots. */
  paperDots: number;
  /** Left margin that centres the print area on the paper. */
  leftMarginDots: number;
  /** True only when Bikri must override the printer's native width/margin. */
  sendWidth: boolean;
  itemLayout: ItemLayout;
  qr: boolean;
};

/** Default print-area dots for the wizard's character choices. */
function dotsForChars(chars: number): number {
  if (chars <= 24) return 288;
  if (chars <= 32) return 384;
  if (chars === 42) return 512;
  return 576;
}

/** Paper of the configured printer; 80 mm (48 chars, 576 dots) when none is set up. */
export function receiptPaper(
  printer: PrinterKv | null | undefined,
): ReceiptPaper {
  const paperMm = printer?.paper_mm === 58 ? 58 : 80;
  const charsPerLine = printer?.chars_per_line ?? (paperMm === 58 ? 32 : 48);
  const dots = printer?.dots ?? dotsForChars(charsPerLine);
  // Mirrors @bikri/printer resolvePaper() without pulling the encoder package.
  const paperDots =
    paperMm === 80 && dots === 512 ? 512 : paperMm === 58 ? 384 : 576;
  const leftMarginDots = Math.max(0, Math.floor((paperDots - dots) / 2));
  const itemLayout: ItemLayout =
    paperMm === 58 || charsPerLine < 40 ? 'stacked' : 'columns';
  return {
    paperMm,
    printMm: dots <= 384 ? 58 : 80,
    printWidthMm: Math.round(dots / 8),
    charsPerLine,
    dots,
    paperDots,
    leftMarginDots,
    // Keyed on the margin, not on a paper/print comparison: a 58 mm printer
    // configured for 24 columns (288 dots) also needs GS L/GS W to centre it.
    sendWidth: leftMarginDots > 0,
    itemLayout,
    qr: printer?.qr === true,
  };
}

/** Shop fields every receipt prints, plus the receipt language (D-101). */
export async function receiptShop(
  db: Pick<import('@bikri/db').BikriDb, 'shop'>,
): Promise<{ shop: SaleReceiptInput['shop']; receiptLanguage: 'ur' | 'en' }> {
  const row = (await db.shop.get('shop')) as MasterRow | undefined;
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const receiptLanguage = resolveReceiptLanguage(text(row?.receipt_language));
  return {
    receiptLanguage,
    shop: {
      name: text(row?.name),
      showShopName: Number(row?.show_shop_name_on_receipt ?? 1) !== 0,
      showLogo: Number(row?.show_logo_on_receipt ?? 1) !== 0,
      showBundleItems: Number(row?.show_bundle_items ?? 1) !== 0,
      address: text(row?.address),
      phone: text(row?.phone),
      receiptHeader: text(row?.receipt_header),
      receiptFooter: text(row?.receipt_footer),
      showPaymentDetails: Number(row?.show_payment_details ?? 1) !== 0,
      showCashierOnReceipt: Number(row?.show_cashier_on_receipt ?? 1) !== 0,
      taxLabel: shopTaxLabel(
        text(row?.tax_label),
        receiptLanguage === 'ur' ? 'سیلز ٹیکس' : DEFAULT_TAX_LABEL,
      ),
      numberGrouping: row?.number_grouping === 'lakh' ? 'lakh' : 'intl',
      ntn: text(row?.ntn),
      strn: text(row?.strn),
      printWarranty: Number(row?.print_warranty ?? 1) !== 0,
      showYouSaved: Number(row?.show_you_saved ?? 0) === 1,
      timeZone: text(row?.timezone) || 'Asia/Karachi',
    },
  };
}
