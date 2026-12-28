import type { BikriDb } from '@bikri/db';
import {
  type Block,
  formatReceiptMoney,
  formatReceiptPhone,
  hasNonAscii,
  scaleToFitColor,
  shopNameSize,
  textColumns,
} from '@bikri/printer';
import { shopLogoBitmap } from '../data/logoBitmap.ts';
import { resolveReceiptLanguage } from '../data/printerConfig.ts';
import { receiptPaper } from '../data/receipt.ts';
import type { StatementItem } from '../data/statement.ts';
import { qtyCsv } from '../lib/csv.ts';
import { shopGrouping } from '../lib/money.ts';
import { browserPrintDeps } from '../print/printDeps.ts';
import { printBlocks, readPrinter } from '../print/printService.ts';
import { PrintError } from '../print/transports.ts';
import type { StatementFileMeta } from './statementFile.ts';

/** PC437-safe money: ASCII `-`, grouped like the shop setting (06 §4). */
function money(paisa: number): string {
  return formatReceiptMoney(paisa, shopGrouping());
}

function signed(paisa: number): string {
  if (paisa === 0) return money(0);
  return `${paisa > 0 ? '+' : '-'}${money(Math.abs(paisa))}`;
}

/** Remove the space in `Rs 500` so unit price and line total fit one thermal line. */
function compactMoney(paisa: number): string {
  return money(paisa).replace(/^(-?)Rs /u, '$1Rs');
}

/**
 * One compact detail line for a thermal statement:
 * `  Name ×2 @Rs450 =Rs900`. The name is truncated so the line never wraps.
 * Small (Font B) gives 4/3 columns; Urdu lines wrap at 60% of that width.
 */
function statementItemLine(item: StatementItem, charsPerLine: number): string {
  const suffix = ` x${qtyCsv(item.qtyMilli)} @${compactMoney(item.unitPrice)} =${compactMoney(item.amount)}`;
  return statementNameLine(item.name, suffix, '  ', charsPerLine);
}

function statementNameLine(
  productName: string,
  suffix: string,
  indent: string,
  charsPerLine: number,
): string {
  // Keep this line ASCII: `hasNonAscii` would make the printer wrap it at 60%
  // of the column width even for an English product name.
  const capacity = textColumns('small', charsPerLine);
  const width = hasNonAscii(productName)
    ? Math.floor(capacity * 0.6)
    : capacity;
  const room = Math.max(1, width - indent.length - suffix.length);
  // Code points, never UTF-16 units: slicing an emoji in half breaks printing.
  const chars = Array.from(productName);
  const name =
    chars.length > room
      ? `${chars
          .slice(0, Math.max(0, room - 3))
          .join('')
          .trimEnd()}...`
      : productName;
  return `${indent}${name}${suffix}`;
}

/** Compact thermal lines for one item; a bundle header is followed by unpriced names. */
function statementItemLines(
  item: StatementItem,
  charsPerLine: number,
  showBundleItems = true,
): string[] {
  if (item.bundleComponents && item.bundleComponents.length > 0) {
    const header = statementNameLine(
      item.name,
      ` x${qtyCsv(item.qtyMilli)} =${compactMoney(item.amount)}`,
      '  ',
      charsPerLine,
    );
    if (!showBundleItems) return [header];
    return [
      header,
      ...item.bundleComponents.map((component) =>
        statementNameLine(
          component.name,
          ` x${qtyCsv(component.qtyMilli)}`,
          '    ',
          charsPerLine,
        ),
      ),
    ];
  }
  return [statementItemLine(item, charsPerLine)];
}

/** One short reference line for the thermal statement, truncated to stay on one line. */
function statementReferenceLine(
  label: string,
  reference: string,
  charsPerLine: number,
): string {
  const text = `  ${label}: ${reference}`;
  const capacity = textColumns('small', charsPerLine);
  const width = hasNonAscii(text) ? Math.floor(capacity * 0.6) : capacity;
  const chars = Array.from(text);
  return chars.length > width
    ? `${chars
        .slice(0, Math.max(0, width - 3))
        .join('')
        .trimEnd()}...`
    : text;
}

function finish(blocks: Block[]): Block[] {
  blocks.push({ t: 'feed', lines: 3 });
  blocks.push({ t: 'cut' });
  return blocks;
}

async function printer(db: BikriDb) {
  const current = await readPrinter(db);
  if (!current?.transport) throw new PrintError('NO_PRINTER');
  return current;
}

/** Thermal receipt blocks for one customer statement. */
export function statementBlocks(
  meta: StatementFileMeta,
  charsPerLine = 48,
): Block[] {
  const closingBalance = meta.rows[0]?.balance ?? meta.openingBalance;
  const blocks: Block[] = [];
  if (meta.showLogo !== false) blocks.push({ t: 'logo' });
  const shopName = meta.showShopName === false ? '' : meta.shopName.trim();
  if (shopName.length > 0)
    blocks.push({
      t: 'text',
      text: shopName,
      align: 'center',
      bold: true,
      size: shopNameSize(shopName, charsPerLine),
    });
  const shopAddress = meta.shopAddress.trim();
  if (shopAddress.length > 0) {
    blocks.push({ t: 'text', text: shopAddress, align: 'center' });
  }
  const shopPhone = formatReceiptPhone(meta.shopPhone);
  if (shopPhone.length > 0) {
    blocks.push({
      t: 'text',
      text: `${meta.labels.phone}: ${shopPhone}`,
      align: 'center',
    });
  }
  blocks.push(
    { t: 'rule', char: '-' },
    { t: 'text', text: meta.labels.title, align: 'center', bold: true },
    { t: 'rule', char: '-' },
  );
  const party = [meta.customerName, meta.contactName]
    .map((value) => value?.trim() ?? '')
    .filter((value) => value.length > 0)
    .join(' - ');
  if (party.length > 0) {
    blocks.push({ t: 'pair', left: meta.labels.customer, right: party });
  }
  const phone = meta.phone.trim();
  if (phone.length > 0) {
    blocks.push({ t: 'pair', left: meta.labels.phone, right: phone });
  }
  blocks.push({
    t: 'pair',
    left: meta.labels.period,
    right: meta.labels.periodValue,
  });
  if (meta.labels.asOfValue) {
    blocks.push({
      t: 'pair',
      left: meta.labels.asOfLabel ?? meta.labels.date,
      right: meta.labels.asOfValue,
    });
  } else {
    blocks.push({ t: 'text', text: meta.labels.asOf, align: 'left' });
  }
  blocks.push({ t: 'rule', char: '-' });
  blocks.push({
    t: 'pair',
    left: `${meta.labels.date} / ${meta.labels.description}`,
    right: meta.labels.amount ?? 'Amount',
    bold: true,
  });
  blocks.push({ t: 'rule', char: '-' });
  for (const row of meta.rows) {
    const delta = row.debit - row.credit;
    const amount = signed(delta);
    const entry = `${row.dateShort ?? row.date} - ${row.descriptionShort ?? row.description}`;
    // The entry layout keeps date/description and the amount on one line in
    // proportional/raster output and wraps long descriptions underneath.
    blocks.push({
      t: 'entry',
      left: entry,
      right: amount,
    });
    const reference = String(row.reference ?? '').trim();
    if (reference) {
      blocks.push({
        t: 'text',
        text: statementReferenceLine(
          meta.labels.reference,
          reference,
          charsPerLine,
        ),
        size: 'small',
      });
    }
    for (const item of row.items ?? []) {
      for (const line of statementItemLines(
        item,
        charsPerLine,
        meta.showBundleItems !== false,
      )) {
        blocks.push({
          t: 'text',
          text: line,
          size: 'small',
        });
      }
    }
  }
  if (meta.openingBalance !== 0) {
    blocks.push({
      t: 'pair',
      left: meta.labels.opening,
      right: signed(meta.openingBalance),
      size: 'small',
    });
  }
  blocks.push({ t: 'rule', char: '=' });
  blocks.push({
    t: 'pair',
    left: meta.labels.total,
    right: money(closingBalance),
    bold: true,
    size: 'double-height',
  });
  return finish(blocks);
}

/** PNG preview of the same thermal statement blocks the printer receives. */
export async function statementPreviewPng(
  db: BikriDb,
  meta: StatementFileMeta,
): Promise<Blob> {
  // A preview works before a printer is configured; receiptPaper defaults to 80 mm.
  const current = await readPrinter(db);
  const paper = receiptPaper(current);
  const storedLogo = await shopLogoBitmap(db);
  const logo =
    current?.print_logo === false || !storedLogo
      ? null
      : scaleToFitColor(
          storedLogo,
          Math.max(1, Math.round(paper.dots * 0.25)),
          64,
        );
  const { receiptPng } = await import('../print/receiptFiles.ts');
  const shop = (await db.shop.get('shop')) as
    | { receipt_language?: unknown }
    | undefined;
  const language = resolveReceiptLanguage(
    typeof shop?.receipt_language === 'string' ? shop.receipt_language : '',
  );
  return receiptPng({
    blocks: statementBlocks(meta, paper.charsPerLine),
    paper,
    logo,
    printer: current,
    language,
  });
}

export async function printCustomerStatement(
  db: BikriDb,
  meta: StatementFileMeta,
): Promise<void> {
  const current = await printer(db);
  const paper = receiptPaper(current);
  await printBlocks(
    db,
    statementBlocks(meta, paper.charsPerLine),
    current,
    browserPrintDeps(),
    1,
    undefined,
    undefined,
    // A statement is a summary document, not a receipt: keep the mark modest.
    { logoWidthPct: 0.25, logoMaxHeight: 64 },
  );
}
