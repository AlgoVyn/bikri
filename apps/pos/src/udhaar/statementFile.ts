import type { RasterSource } from '@bikri/printer';
import {
  type StatementItem,
  type StatementItemLabels,
  statementItemLines,
} from '../data/statement.ts';
import {
  canvasFont,
  latinFontFace,
  prepareCanvasFonts,
} from '../lib/canvasFont.ts';
import { formatShopMoney } from '../lib/money';
import { CANVAS } from '../lib/palette.ts';
import { bidiText, fitText } from '../print/canvasText.ts';
import { logoOnlyHeader } from '../print/headerLayout.ts';
import { A4_HEIGHT } from '../print/paginate.ts';
import {
  canvasBlob,
  jpegPagesToPdfBlob,
  type PdfJpegPage,
} from '../print/receiptImage.ts';

export type StatementFileRow = {
  date: string;
  /** Compact DD/MM/YY date for the thermal print. */
  dateShort?: string;
  /** Shorter description for the thermal print. */
  descriptionShort?: string;
  description: string;
  /** Payment reference shown as a muted second line; notes stay internal. */
  reference?: string;
  debit: number;
  credit: number;
  balance: number;
  /** Sale-line details for the always-detailed statement exports. */
  items?: readonly StatementItem[];
  /** Internal pagination marker: this row only continues the previous bill's items. */
  continuation?: boolean;
};

export type StatementFileMeta = {
  shopName: string;
  shopAddress: string;
  shopPhone: string;
  /** Gray/RGBA shop logo from `kv.logo_bitmap`. */
  logo?: RasterSource | null;
  /** Shop setting `show_logo_on_receipt`; false hides the logo on the thermal print. */
  showLogo?: boolean;
  /** Shop setting `show_shop_name_on_receipt`; false hides the name on the thermal print. */
  showShopName?: boolean;
  /** Shop setting `show_bundle_items`; false prints only the priced pack header. */
  showBundleItems?: boolean;
  customerName: string;
  contactName?: string;
  phone: string;
  balance: number;
  from: string | null;
  to: string | null;
  rows: readonly StatementFileRow[];
  openingBalance: number;
  lang?: string;
  labels: {
    title: string;
    customer: string;
    phone: string;
    period: string;
    periodValue: string;
    date: string;
    description: string;
    debit: string;
    credit: string;
    balance: string;
    amount?: string;
    opening: string;
    total: string;
    totalDebit: string;
    totalCredit: string;
    closing: string;
    generatedBy: string;
    asOf: string;
    asOfLabel?: string;
    asOfValue?: string;
    pageOf?: string;
    reference: string;
    /** Localized item-line templates. */
    item: StatementItemLabels;
  };
};

const WIDTH = 1240;
const MARGIN = 80;
const ROW = 40;
const REFERENCE_ROW = 22;
const ITEM_ROW = 27;
/** First item baseline below a normal ledger row's text. */
const ITEM_TOP = 16;
/** First item baseline below a continuation row's divider. */
const CONTINUATION_TOP = 22;
/** Breathing room between a bill's item block and the next ledger entry. */
const ITEM_GAP = 24;
/** Top margin for continuation pages: only the ledger table continues. */
const CONTINUED_TABLE_TOP = 80;
/** A4 at 150 dpi; longer statements grow this one page instead of clipping. */
const MIN_HEIGHT = 1754;
const CARD_GAP = 16;
const NAVY = CANVAS.navy;

function rounded(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function rasterizeLogoCanvas(source: RasterSource): HTMLCanvasElement | null {
  const off = document.createElement('canvas');
  off.width = source.width;
  off.height = source.height;
  const offCtx = off.getContext('2d');
  if (!offCtx) {
    off.width = 0;
    off.height = 0;
    return null;
  }
  const image = offCtx.createImageData(source.width, source.height);
  if (source.format === 'gray') {
    const total = source.width * source.height;
    const src = source.data;
    const dst = image.data;
    for (let i = 0; i < total; i += 1) {
      const value = src[i] ?? 255;
      const out = i * 4;
      dst[out] = value;
      dst[out + 1] = value;
      dst[out + 2] = value;
      dst[out + 3] = 255;
    }
  } else {
    image.data.set(source.data.subarray(0, source.width * source.height * 4));
  }
  offCtx.putImageData(image, 0, 0);
  return off;
}

/** Scales a gray/RGBA bitmap with nearest-neighbour sampling; no network or Image decode. */
function drawBitmap(
  ctx: CanvasRenderingContext2D,
  source: RasterSource,
  x: number,
  y: number,
  maxWidth: number,
  maxHeight: number,
  prepared?: HTMLCanvasElement | null,
): { width: number; height: number } {
  const scale = Math.min(maxWidth / source.width, maxHeight / source.height, 1);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const off = prepared ?? rasterizeLogoCanvas(source);
  if (!off) return { width: 0, height: 0 };
  try {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      off,
      Math.round(x + (maxWidth - width) / 2),
      Math.round(y + (maxHeight - height) / 2),
      width,
      height,
    );
    ctx.restore();
    return { width, height };
  } finally {
    if (!prepared) {
      off.width = 0;
      off.height = 0;
    }
  }
}

type StatementTotals = {
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  header: ReturnType<typeof logoOnlyHeader>;
};

function computeStatementTotals(meta: StatementFileMeta): StatementTotals {
  let totalDebit = 0;
  let totalCredit = 0;
  for (const row of meta.rows) {
    totalDebit += row.debit;
    totalCredit += row.credit;
  }
  const closingBalance = meta.rows[0]?.balance ?? meta.openingBalance;
  const header = logoOnlyHeader(meta.logo, meta.showLogo, meta.showShopName);
  return { totalDebit, totalCredit, closingBalance, header };
}

type DrawOptions = {
  rows?: readonly StatementFileRow[];
  showOpening?: boolean;
  final?: boolean;
  /** Page 2+: continue the ledger without repeating the first-page header. */
  continued?: boolean;
  fontsReady?: boolean;
  preparedLogo?: HTMLCanvasElement | null;
  totals?: StatementTotals;
};

/** Option B A4 statement: white paper, thin navy rules, no full-bleed band. */
async function draw(
  meta: StatementFileMeta,
  options: DrawOptions = {},
): Promise<HTMLCanvasElement> {
  if (!options.fontsReady) await prepareCanvasFonts(meta.lang);
  const allRows = meta.rows;
  const rows = options.rows ?? allRows;
  const extras =
    options.showOpening !== false && meta.openingBalance !== 0 ? 1 : 0;
  const { totalDebit, totalCredit, closingBalance, header } =
    options.totals ?? computeStatementTotals(meta);
  const headerShift = header.shift;
  const tableY = options.continued ? CONTINUED_TABLE_TOP : 470 + headerShift;
  const contentBottom =
    tableY +
    48 +
    30 +
    extras * ROW +
    rows.reduce(
      (sum, row) =>
        sum +
        statementRowHeight(
          row,
          meta.labels.item,
          meta.showBundleItems !== false,
        ),
      0,
    ) +
    150;
  const height = Math.max(MIN_HEIGHT, contentBottom + 30);
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas not available');
  const rtl = meta.lang === 'ur';
  const startSide: CanvasTextAlign = rtl ? 'right' : 'left';
  const endSide: CanvasTextAlign = rtl ? 'left' : 'right';
  const edge = (x: number) => (rtl ? WIDTH - x : x);
  const boxLeft = (x: number, width: number) => (rtl ? WIDTH - x - width : x);
  ctx.direction = rtl ? 'rtl' : 'ltr';
  /**
   * Draws one statement value through the bidi rules: pure Latin data (phones,
   * dates, amounts) is laid out LTR in the Latin face, while a mixed value with
   * Urdu text isolates its Latin/digit runs. Uses the caller's current font and
   * textAlign (left/right stay physical).
   */
  const fill = (
    value: string,
    x: number,
    y: number,
    maxWidth?: number,
  ): void => {
    if (value.length === 0) return;
    const bidi = bidiText(value, rtl);
    ctx.save();
    if (rtl && bidi.latin) ctx.font = latinFontFace(ctx.font);
    ctx.direction = bidi.direction;
    const out =
      maxWidth !== undefined ? fitText(ctx, bidi.text, maxWidth) : bidi.text;
    ctx.fillText(out, x, y, maxWidth);
    ctx.restore();
  };
  const headPx = rtl ? 16 : 13;
  ctx.fillStyle = CANVAS.paper;
  ctx.fillRect(0, 0, WIDTH, height);

  if (!options.continued) {
    // White header: shop mark, name and contact at the start; statement title at the end.
    const logoOnly = header.logoOnly;
    const hasMark = meta.showLogo !== false;
    const hasLogo = meta.logo != null && hasMark;
    const logoWidth = logoOnly ? header.logoWidth : 92;
    const logoHeight = logoOnly ? header.logoHeight : 92;
    const cardX = boxLeft(MARGIN, logoWidth);
    const cardY = logoOnly ? header.logoY : 64;
    if (hasLogo && meta.logo) {
      drawBitmap(
        ctx,
        meta.logo,
        cardX,
        cardY,
        logoWidth,
        logoHeight,
        options.preparedLogo,
      );
    } else if (hasMark) {
      const markX = boxLeft(MARGIN, 84);
      ctx.fillStyle = NAVY;
      rounded(ctx, markX, cardY, 84, 84, 14);
      ctx.fill();
      ctx.fillStyle = CANVAS.paper;
      ctx.font = canvasFont(meta.lang, 700, 38);
      ctx.textAlign = 'center';
      fill(
        (meta.shopName.trim()[0] ?? 'B').toUpperCase(),
        markX + 42,
        cardY + 53,
      );
      ctx.textAlign = startSide;
    }
    const hasName = meta.showShopName !== false;
    const shopTextX =
      hasMark && !logoOnly
        ? rtl
          ? WIDTH - MARGIN - 116
          : MARGIN + 116
        : edge(MARGIN);
    const addressY = logoOnly
      ? header.addressY
      : hasMark || hasName
        ? 132
        : 102;
    const contactY = logoOnly
      ? header.contactY
      : hasMark || hasName
        ? 160
        : 132;
    const clearsTitle = logoOnly && addressY >= 152;
    const shopMax = clearsTitle
      ? WIDTH - MARGIN * 2
      : rtl
        ? shopTextX - MARGIN - 420
        : WIDTH - MARGIN - shopTextX - 420;
    ctx.textAlign = startSide;
    ctx.fillStyle = NAVY;
    ctx.font = canvasFont(meta.lang, 700, 34);
    if (hasName) fill(meta.shopName, shopTextX, 102, shopMax);
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 17);
    if (meta.shopAddress.trim())
      fill(meta.shopAddress.trim(), shopTextX, addressY, shopMax);
    if (meta.shopPhone.trim())
      fill(
        `${meta.labels.phone}: ${meta.shopPhone.trim()}`,
        shopTextX,
        contactY,
        shopMax,
      );
    ctx.textAlign = endSide;
    ctx.fillStyle = NAVY;
    ctx.font = canvasFont(meta.lang, 700, 40);
    fill(meta.labels.title, rtl ? MARGIN : WIDTH - MARGIN, 102, 400);
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 16);
    fill(meta.labels.asOf, rtl ? MARGIN : WIDTH - MARGIN, 132);
    ctx.textAlign = startSide;
    ctx.fillStyle = NAVY;
    ctx.fillRect(MARGIN, logoOnly ? header.ruleY : 190, WIDTH - MARGIN * 2, 4);

    // Customer + period strip: a thin outlined strip, not a filled card.
    ctx.save();
    ctx.strokeStyle = CANVAS.rule;
    ctx.lineWidth = 1;
    rounded(ctx, MARGIN, 204 + headerShift, WIDTH - MARGIN * 2, 104, 10);
    ctx.stroke();
    ctx.restore();
    const customerX = rtl ? WIDTH - MARGIN - 24 : MARGIN + 24;
    const periodX = rtl ? MARGIN + 24 : WIDTH - MARGIN - 24;
    ctx.textAlign = startSide;
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 15);
    fill(meta.labels.customer, customerX, 234 + headerShift);
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 24);
    fill(
      [meta.customerName, meta.contactName].filter(Boolean).join(' · '),
      customerX,
      268 + headerShift,
      560,
    );
    if (meta.phone.trim()) {
      ctx.fillStyle = CANVAS.muted;
      ctx.font = canvasFont(meta.lang, 400, 17);
      fill(
        `${meta.labels.phone}: ${meta.phone.trim()}`,
        customerX,
        292 + headerShift,
      );
    }
    ctx.textAlign = endSide;
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 15);
    fill(meta.labels.period, periodX, 234 + headerShift);
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 19);
    fill(meta.labels.periodValue, periodX, 268 + headerShift);
    ctx.textAlign = startSide;

    // Summary cards.
    const cardWidth = (WIDTH - MARGIN * 2 - CARD_GAP * 3) / 4;
    const cards = [
      { label: meta.labels.opening, value: meta.openingBalance },
      { label: meta.labels.totalDebit, value: totalDebit },
      { label: meta.labels.totalCredit, value: totalCredit },
      { label: meta.labels.closing, value: closingBalance },
    ];
    cards.forEach((card, index) => {
      const x = rtl
        ? WIDTH - MARGIN - cardWidth - index * (cardWidth + CARD_GAP)
        : MARGIN + index * (cardWidth + CARD_GAP);
      const textX = rtl ? x + cardWidth - 16 : x + 16;
      ctx.save();
      ctx.strokeStyle = CANVAS.rule;
      ctx.lineWidth = 1;
      rounded(ctx, x, 336 + headerShift, cardWidth, 92, 10);
      ctx.stroke();
      ctx.restore();
      ctx.textAlign = startSide;
      ctx.fillStyle = CANVAS.muted;
      ctx.font = canvasFont(meta.lang, 400, 15);
      fill(card.label, textX, 366 + headerShift, cardWidth - 32);
      ctx.fillStyle = index === 3 ? NAVY : CANVAS.ink;
      ctx.font = canvasFont(meta.lang, 700, 23);
      fill(
        formatShopMoney(card.value),
        textX,
        402 + headerShift,
        cardWidth - 32,
      );
    });
  }

  // Ledger table.
  const cols = {
    date: MARGIN + 20,
    description: MARGIN + 200,
    debit: 860,
    credit: 1000,
    balance: WIDTH - MARGIN - 20,
  };
  const dateX = edge(cols.date);
  const descriptionX = edge(cols.description);
  const debitX = edge(cols.debit);
  const creditX = edge(cols.credit);
  const balanceX = edge(cols.balance);
  // Leave the full debit column free: long descriptions used to paint under
  // the right-aligned amount (and mirrored in Urdu).
  const descriptionWidth = Math.abs(cols.debit - cols.description) - 150;
  const itemWidth = Math.abs(cols.debit - cols.description) - 160;
  ctx.fillStyle = CANVAS.paper;
  ctx.fillRect(MARGIN, tableY, WIDTH - MARGIN * 2, 48);
  ctx.fillStyle = CANVAS.muted;
  ctx.font = canvasFont(meta.lang, 700, headPx);
  ctx.textAlign = startSide;
  fill(meta.labels.date.toUpperCase(), dateX, tableY + 30);
  fill(meta.labels.description.toUpperCase(), descriptionX, tableY + 30);
  ctx.textAlign = endSide;
  fill(meta.labels.debit.toUpperCase(), debitX, tableY + 30);
  fill(meta.labels.credit.toUpperCase(), creditX, tableY + 30);
  fill(meta.labels.balance.toUpperCase(), balanceX, tableY + 30);
  ctx.textAlign = startSide;
  ctx.strokeStyle = NAVY;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(MARGIN, tableY + 48);
  ctx.lineTo(WIDTH - MARGIN, tableY + 48);
  ctx.stroke();
  ctx.lineWidth = 1;

  let rowTop = tableY + 48;
  const drawRow = (values: StatementFileRow | null, index: number): void => {
    const rowStart = rowTop;
    const continuation = values?.continuation === true;
    const reference = values ? rowReference(values) : '';
    const referenceExtra = reference ? REFERENCE_ROW : 0;
    const rowHeight = values
      ? statementRowHeight(
          values,
          meta.labels.item,
          meta.showBundleItems !== false,
        )
      : ROW;
    if (index % 2 === 1) {
      ctx.fillStyle = CANVAS.stripe;
      ctx.fillRect(MARGIN, rowTop, WIDTH - MARGIN * 2, rowHeight);
    }
    ctx.font = canvasFont(meta.lang, 400, 18);
    ctx.fillStyle = CANVAS.ink;
    if (!values) {
      const baseline = rowTop + 28;
      ctx.textAlign = startSide;
      fill(meta.labels.opening, descriptionX, baseline);
      ctx.textAlign = endSide;
      fill(formatShopMoney(meta.openingBalance), balanceX, baseline);
      ctx.textAlign = startSide;
    } else if (continuation) {
      // No date, amount or balance on a continuation; only the item lines.
    } else {
      const baseline = rowTop + 28;
      ctx.fillStyle = CANVAS.muted;
      ctx.font = canvasFont(meta.lang, 400, 16);
      ctx.textAlign = startSide;
      fill(values.date, dateX, baseline);
      ctx.fillStyle = CANVAS.ink;
      ctx.font = canvasFont(meta.lang, 400, 18);
      fill(values.description, descriptionX, baseline, descriptionWidth);
      if (reference) {
        ctx.fillStyle = CANVAS.muted;
        ctx.font = canvasFont(meta.lang, 400, 14);
        fill(
          `${meta.labels.reference}: ${reference}`,
          descriptionX,
          rowStart + ROW + 9,
          descriptionWidth,
        );
        ctx.fillStyle = CANVAS.ink;
        ctx.font = canvasFont(meta.lang, 400, 18);
      }
      ctx.textAlign = endSide;
      fill(values.debit ? formatShopMoney(values.debit) : '', debitX, baseline);
      fill(
        values.credit ? formatShopMoney(values.credit) : '',
        creditX,
        baseline,
      );
      fill(formatShopMoney(values.balance), balanceX, baseline);
      ctx.textAlign = startSide;
    }
    const items = values?.items ?? [];
    if (items.length > 0) {
      ctx.font = canvasFont(meta.lang, 400, 15);
      ctx.fillStyle = CANVAS.muted;
      ctx.textAlign = startSide;
      let itemY =
        rowStart +
        (continuation ? CONTINUATION_TOP : ROW + referenceExtra + ITEM_TOP);
      for (const item of items) {
        for (const detail of statementItemLines(
          item,
          meta.labels.item,
          meta.showBundleItems !== false,
        )) {
          fill(
            detail,
            rtl ? descriptionX - 18 : cols.description + 18,
            itemY,
            itemWidth,
          );
          itemY += ITEM_ROW;
        }
      }
      ctx.fillStyle = CANVAS.ink;
    }
    // The divider is the bottom edge of this row, never a line through its text.
    // Deriving both the stripe height and the divider from `rowStart + rowHeight`
    // keeps them aligned for normal and continuation rows.
    rowTop = rowStart + rowHeight;
    ctx.strokeStyle = CANVAS.line;
    ctx.beginPath();
    ctx.moveTo(MARGIN, rowTop);
    ctx.lineTo(WIDTH - MARGIN, rowTop);
    ctx.stroke();
  };
  rows.forEach((values, index) => {
    drawRow(values, index);
  });
  if (extras) drawRow(null, rows.length);

  if (options.final !== false) {
    // Closing balance band and footer.
    const closingY = rowTop + 34;
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 18);
    ctx.textAlign = startSide;
    fill(meta.labels.closing, descriptionX, closingY);
    ctx.fillStyle = NAVY;
    ctx.font = canvasFont(meta.lang, 700, 26);
    ctx.textAlign = endSide;
    fill(formatShopMoney(closingBalance), balanceX, closingY + 2);
    ctx.textAlign = startSide;

    const footerY = Math.max(closingY + 100, height - 52);
    ctx.strokeStyle = CANVAS.rule;
    ctx.beginPath();
    ctx.moveTo(MARGIN, footerY - 24);
    ctx.lineTo(WIDTH - MARGIN, footerY - 24);
    ctx.stroke();
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 14);
    ctx.textAlign = startSide;
    fill(meta.labels.generatedBy, edge(MARGIN), footerY);
    ctx.textAlign = endSide;
    fill(meta.labels.asOf, edge(WIDTH - MARGIN), footerY);
    ctx.textAlign = startSide;
  }
  return canvas;
}

function statementHeight(
  meta: StatementFileMeta,
  rows: readonly StatementFileRow[],
  showOpening: boolean,
): number {
  const extras = showOpening && meta.openingBalance !== 0 ? 1 : 0;
  const tableY = 470 + statementHeaderShift(meta);
  const contentBottom =
    tableY +
    48 +
    30 +
    extras * ROW +
    rows.reduce(
      (sum, row) =>
        sum +
        statementRowHeight(
          row,
          meta.labels.item,
          meta.showBundleItems !== false,
        ),
      0,
    ) +
    150;
  return Math.max(MIN_HEIGHT, contentBottom + 30);
}

/** The trimmed payment reference shown on a normal statement row. */
function rowReference(row: StatementFileRow): string {
  return row.continuation ? '' : String(row.reference ?? '').trim();
}

function itemLineCount(
  row: StatementFileRow,
  labels: StatementItemLabels,
  showBundleItems: boolean,
): number {
  return (row.items ?? []).reduce(
    (sum, item) =>
      sum + statementItemLines(item, labels, showBundleItems).length,
    0,
  );
}

/** Height of one ledger row, including its reference line and item block. */
function statementRowHeight(
  row: StatementFileRow,
  labels: StatementItemLabels,
  showBundleItems: boolean,
): number {
  const items = itemLineCount(row, labels, showBundleItems);
  if (row.continuation)
    return CONTINUATION_TOP + (items > 0 ? items * ITEM_ROW + ITEM_GAP : 0);
  const reference = rowReference(row) ? REFERENCE_ROW : 0;
  return (
    ROW + reference + (items > 0 ? ITEM_TOP + items * ITEM_ROW + ITEM_GAP : 0)
  );
}

function statementPageGroups(
  meta: StatementFileMeta,
): StatementFileRow[][] | null {
  if (statementHeight(meta, meta.rows, true) <= A4_HEIGHT) return null;
  // The opening row only exists on the last page, but reserving it everywhere keeps
  // any page from overflowing by one row. Continuation pages omit the first-page
  // header/meta, so they can hold more rows than page 1.
  const capacityFor = (tableY: number): number =>
    Math.max(
      1,
      A4_HEIGHT -
        tableY -
        48 -
        30 -
        150 -
        30 -
        (meta.openingBalance !== 0 ? ROW : 0),
    );
  const firstCapacity = capacityFor(470 + statementHeaderShift(meta));
  const continuationCapacity = capacityFor(CONTINUED_TABLE_TOP);
  const moreLines = Math.max(
    1,
    Math.floor((continuationCapacity - CONTINUATION_TOP - ITEM_GAP) / ITEM_ROW),
  );
  // A single delivery can have more rendered item lines than fit on one sheet.
  // Split only its item block, counting rendered lines (a bundle header plus its
  // components) rather than the number of StatementItem objects: the ledger
  // amount stays on the first chunk and later pages continue the lines.
  const rows: StatementFileRow[] = [];
  for (const row of meta.rows) {
    const items = row.items ?? [];
    const referenceExtra = rowReference(row) ? REFERENCE_ROW : 0;
    const firstLines = Math.max(
      1,
      Math.floor(
        (firstCapacity - ROW - referenceExtra - ITEM_TOP - ITEM_GAP) / ITEM_ROW,
      ),
    );
    const itemLines = items.map(
      (item) =>
        statementItemLines(
          item,
          meta.labels.item,
          meta.showBundleItems !== false,
        ).length,
    );
    const totalLines = itemLines.reduce((sum, count) => sum + count, 0);
    if (totalLines <= firstLines) {
      rows.push(row);
      continue;
    }
    let at = 0;
    let first = true;
    while (at < items.length) {
      const capacity = first ? firstLines : moreLines;
      const chunk: StatementItem[] = [];
      let lines = 0;
      while (at < items.length) {
        const item = items[at];
        const count = itemLines[at] ?? 0;
        if (item === undefined) break;
        if (chunk.length > 0 && lines + count > capacity) break;
        chunk.push(item);
        lines += count;
        at += 1;
        // A single item (the largest bundle is one header plus 20 components) fits
        // inside either capacity; guard against a malformed item larger than a page.
        if (lines >= capacity) break;
      }
      rows.push(
        first
          ? { ...row, items: chunk }
          : {
              ...row,
              continuation: true,
              items: chunk,
              reference: '',
              debit: 0,
              credit: 0,
              balance: 0,
            },
      );
      first = false;
    }
  }
  const groups: StatementFileRow[][] = [];
  let group: StatementFileRow[] = [];
  let used = 0;
  for (const row of rows) {
    const capacity = groups.length === 0 ? firstCapacity : continuationCapacity;
    const rowHeight = statementRowHeight(
      row,
      meta.labels.item,
      meta.showBundleItems !== false,
    );
    if (group.length > 0 && used + rowHeight > capacity) {
      groups.push(group);
      group = [];
      used = 0;
    }
    group.push(row);
    used += rowHeight;
  }
  if (group.length > 0) groups.push(group);
  return groups.length > 1 ? groups : null;
}

function paintStatementPageNumber(
  ctx: CanvasRenderingContext2D,
  meta: StatementFileMeta,
  page: number,
  pages: number,
): void {
  if (!meta.labels.pageOf || pages <= 1) return;
  const rtl = meta.lang === 'ur';
  ctx.save();
  ctx.fillStyle = CANVAS.muted;
  ctx.font = canvasFont(meta.lang, 400, 13);
  const bidi = bidiText(
    meta.labels.pageOf
      .replace('{page}', String(page))
      .replace('{pages}', String(pages)),
    rtl,
  );
  if (rtl && bidi.latin) ctx.font = latinFontFace(ctx.font);
  ctx.direction = bidi.direction;
  ctx.textAlign = 'center';
  ctx.fillText(bidi.text, WIDTH / 2, A4_HEIGHT - 88);
  ctx.restore();
}

/** Extra header height for a logo-only statement (shop name hidden). */
export function statementHeaderShift(
  meta: Pick<StatementFileMeta, 'showShopName' | 'showLogo' | 'logo'>,
): number {
  return logoOnlyHeader(meta.logo, meta.showLogo, meta.showShopName).shift;
}

async function streamStatementPages<T>(
  meta: StatementFileMeta,
  encodePage: (canvas: HTMLCanvasElement, index: number) => Promise<T>,
): Promise<T[]> {
  await prepareCanvasFonts(meta.lang);
  const totals = computeStatementTotals(meta);
  const groups = statementPageGroups(meta);
  const pageCount = groups ? groups.length : 1;
  const preparedLogo =
    pageCount > 1 && meta.logo != null && meta.showLogo !== false
      ? rasterizeLogoCanvas(meta.logo)
      : null;
  const results: T[] = [];
  try {
    for (let index = 0; index < pageCount; index += 1) {
      const page = await draw(meta, {
        rows: groups ? (groups[index] ?? []) : meta.rows,
        showOpening: index === pageCount - 1,
        final: index === pageCount - 1,
        continued: index > 0,
        fontsReady: true,
        preparedLogo,
        totals,
      });
      try {
        const ctx = page.getContext('2d');
        if (ctx) paintStatementPageNumber(ctx, meta, index + 1, pageCount);
        results.push(await encodePage(page, index));
      } finally {
        page.width = 0;
        page.height = 0;
      }
      if (index % 4 === 3 && index + 1 < pageCount)
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return results;
  } finally {
    if (preparedLogo) {
      preparedLogo.width = 0;
      preparedLogo.height = 0;
    }
  }
}

/** True multi-page render for long statements, without cutting ledger rows. */
export async function renderStatementPages(
  meta: StatementFileMeta,
): Promise<HTMLCanvasElement[]> {
  await prepareCanvasFonts(meta.lang);
  const totals = computeStatementTotals(meta);
  const groups = statementPageGroups(meta);
  const pageCount = groups ? groups.length : 1;
  const preparedLogo =
    pageCount > 1 && meta.logo != null && meta.showLogo !== false
      ? rasterizeLogoCanvas(meta.logo)
      : null;
  const pages: HTMLCanvasElement[] = [];
  try {
    for (let index = 0; index < pageCount; index += 1) {
      const page = await draw(meta, {
        rows: groups ? (groups[index] ?? []) : meta.rows,
        showOpening: index === pageCount - 1,
        final: index === pageCount - 1,
        continued: index > 0,
        fontsReady: true,
        preparedLogo,
        totals,
      });
      const ctx = page.getContext('2d');
      if (ctx) paintStatementPageNumber(ctx, meta, index + 1, pageCount);
      pages.push(page);
    }
    return pages;
  } finally {
    if (preparedLogo) {
      preparedLogo.width = 0;
      preparedLogo.height = 0;
    }
  }
}

export async function statementPngPages(
  meta: StatementFileMeta,
): Promise<Blob[]> {
  return streamStatementPages(meta, (canvas) =>
    canvasBlob(canvas, 'image/png'),
  );
}

export async function statementPdf(meta: StatementFileMeta): Promise<Blob> {
  const jpegs: PdfJpegPage[] = await streamStatementPages(
    meta,
    async (canvas) => {
      const blob = await canvasBlob(canvas, 'image/jpeg', 0.92);
      return {
        jpeg: new Uint8Array(await blob.arrayBuffer()),
        width: canvas.width,
        height: canvas.height,
      };
    },
  );
  return jpegPagesToPdfBlob(jpegs, 210);
}
