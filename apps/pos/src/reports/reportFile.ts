import type { ReportBundle } from '../data/reportBundle.ts';
import {
  canvasFont,
  latinFontFace,
  prepareCanvasFonts,
} from '../lib/canvasFont.ts';
import { formatTimestamp } from '../lib/date.ts';
import { formatShopMoney } from '../lib/money';
import { CANVAS } from '../lib/palette.ts';
import { shortDate } from '../lib/reportFormat.ts';
import { bidiText, fitText } from '../print/canvasText.ts';
import { canvasBlob, canvasToPdfBlob } from '../print/receiptImage.ts';

export type ReportFileLabels = {
  title: string;
  range: string;
  generated: string;
  sold: string;
  bills: string;
  avgBill: string;
  grossProfit: string;
  expenses: string;
  netProfit: string;
  margin: string;
  tax: string;
  paymentMix: string;
  grossSold: string;
  refunded: string;
  chartProfit: string;
  udhaarGiven: string;
  udhaarReceived: string;
  methods: { cash: string; card: string; bank_wallet: string; udhaar: string };
};

export type ReportFileMeta = {
  shopName: string;
  from: string;
  to: string;
  generatedAt: number;
  lang: string;
  /** The shop's time zone for the generated-at stamp. */
  timeZone: string;
  showProfit: boolean;
  labels: ReportFileLabels;
  bundle: ReportBundle;
};

const WIDTH = 1240;
const MARGIN = 60;
const CONTENT_W = WIDTH - MARGIN * 2;
const CARD_GAP = 10;
const CARD_W = (CONTENT_W - CARD_GAP * 3) / 4;
const CARD_H = 72;
const CARD_ROW_STEP = 86;
const CARD_PAD_X = 14;
const CARDS_TOP = 240;
const CHART_HEIGHT = 300;
const BOTTOM_PAD = 48;

export type ReportLayout = {
  width: number;
  height: number;
  cardRows: number;
  chartTop: number;
  chartY: number;
  chartHeight: number;
  axisLabelY: number;
  mixTop: number;
  methodLabelY: number;
  methodValueY: number;
  udhaarY: number;
};

/** Compute vertical report coordinates and canvas height from the visible card count. */
export function reportLayout(cardCount: number): ReportLayout {
  const cardRows = Math.ceil(cardCount / 4);
  const chartTop = CARDS_TOP + cardRows * CARD_ROW_STEP + 30;
  const chartY = chartTop + 20;
  const axisLabelY = chartY + CHART_HEIGHT + 22;
  const mixTop = chartY + CHART_HEIGHT + 56;
  const methodLabelY = mixTop + 34;
  const methodValueY = methodLabelY + 26;
  const udhaarY = mixTop + 92;
  return {
    width: WIDTH,
    height: udhaarY + BOTTOM_PAD,
    cardRows,
    chartTop,
    chartY,
    chartHeight: CHART_HEIGHT,
    axisLabelY,
    mixTop,
    methodLabelY,
    methodValueY,
    udhaarY,
  };
}

export async function drawReport(
  meta: ReportFileMeta,
  targetCanvas?: HTMLCanvasElement,
): Promise<HTMLCanvasElement> {
  await prepareCanvasFonts(meta.lang);
  const { bundle, labels } = meta;
  const summary = bundle.summary;
  const days = summary.daily.length;
  const cards = [
    [labels.sold, formatShopMoney(summary.sold)],
    [labels.grossSold, formatShopMoney(summary.grossSold)],
    [labels.refunded, formatShopMoney(summary.refunded)],
    [labels.bills, String(summary.bills)],
    [labels.avgBill, formatShopMoney(summary.avgBill)],
    ...(meta.showProfit
      ? [
          [labels.grossProfit, formatShopMoney(summary.grossProfit)],
          [labels.expenses, formatShopMoney(summary.expenses)],
          [labels.netProfit, formatShopMoney(summary.netProfit)],
        ]
      : [[labels.expenses, formatShopMoney(summary.expenses)]]),
    ...(summary.tax !== 0 ? [[labels.tax, formatShopMoney(summary.tax)]] : []),
    ...(meta.showProfit
      ? [[labels.margin, `${(summary.marginBp / 100).toFixed(1)}%`]]
      : []),
  ] as [string, string][];

  const layout = reportLayout(cards.length);
  const canvas = targetCanvas ?? document.createElement('canvas');
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas not available');
  // Urdu labels must shape right-to-left; English and Roman Urdu stay LTR (UI-L8).
  const rtl = meta.lang.startsWith('ur');
  const startSide: CanvasTextAlign = rtl ? 'right' : 'left';
  const startX = rtl ? WIDTH - MARGIN : MARGIN;
  const boxLeft = (x: number, width: number) => (rtl ? WIDTH - x - width : x);
  ctx.direction = rtl ? 'rtl' : 'ltr';
  /**
   * Pure Latin data in an Urdu report (dates, amounts, the shop name) is laid out
   * LTR in the Latin face; mixed strings keep RTL with isolated Latin runs. Physical
   * `left`/`right` alignment stays anchored inside the caller's box.
   */
  const fill = (
    value: string,
    x: number,
    y: number,
    maxWidth?: number,
    align: CanvasTextAlign = startSide,
  ): void => {
    if (value.length === 0) return;
    const bidi = bidiText(value, rtl);
    ctx.save();
    if (rtl && bidi.latin) ctx.font = latinFontFace(ctx.font);
    ctx.textAlign = align;
    ctx.direction = bidi.direction;
    const out =
      maxWidth !== undefined ? fitText(ctx, bidi.text, maxWidth) : bidi.text;
    ctx.fillText(out, x, y, maxWidth);
    ctx.restore();
  };
  ctx.fillStyle = CANVAS.paper;
  ctx.fillRect(0, 0, layout.width, layout.height);
  ctx.fillStyle = CANVAS.ink;
  ctx.font = canvasFont(meta.lang, 700, 40);
  fill(meta.shopName, startX, 70, CONTENT_W);
  ctx.font = canvasFont(meta.lang, 700, 28);
  fill(labels.title, startX, 132, CONTENT_W);
  ctx.font = canvasFont(meta.lang, 400, 20);
  ctx.fillStyle = CANVAS.muted;
  fill(
    `${labels.range}: ${shortDate(meta.from, meta.lang)} – ${shortDate(meta.to, meta.lang)}`,
    startX,
    168,
    CONTENT_W,
  );
  fill(
    `${labels.generated}: ${formatTimestamp(meta.generatedAt, meta.lang, meta.timeZone, 'datetimeShort')}`,
    startX,
    198,
    CONTENT_W,
  );

  const cardTextMaxW = CARD_W - CARD_PAD_X * 2;
  cards.forEach(([label, value], index) => {
    const column = index % 4;
    const row = Math.floor(index / 4);
    const cardX = boxLeft(MARGIN + column * (CARD_W + CARD_GAP), CARD_W);
    const y = CARDS_TOP + row * CARD_ROW_STEP;
    const textX = rtl ? cardX + CARD_W - CARD_PAD_X : cardX + CARD_PAD_X;
    ctx.fillStyle = CANVAS.surface2;
    ctx.fillRect(cardX, y, CARD_W, CARD_H);
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 16);
    fill(label, textX, y + 26, cardTextMaxW);
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 22);
    fill(value, textX, y + 56, cardTextMaxW);
  });

  ctx.fillStyle = CANVAS.ink;
  ctx.font = canvasFont(meta.lang, 700, 22);
  fill(
    meta.showProfit ? `${labels.sold} / ${labels.chartProfit}` : labels.sold,
    startX,
    layout.chartTop,
    CONTENT_W,
  );
  const values = summary.daily.flatMap((day) =>
    meta.showProfit ? [day.sold, day.grossProfit] : [day.sold],
  );
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = max - min || 1;
  const chartX = MARGIN;
  const chartY = layout.chartY;
  const chartW = CONTENT_W;
  const barW = Math.max(1, Math.min(14, chartW / Math.max(1, days) - 1));
  const zero = chartY + ((max - 0) / span) * layout.chartHeight;
  ctx.strokeStyle = CANVAS.rule;
  ctx.beginPath();
  ctx.moveTo(chartX, zero);
  ctx.lineTo(chartX + chartW, zero);
  ctx.stroke();
  summary.daily.forEach((day, index) => {
    const x =
      chartX + (days === 1 ? chartW / 2 : (index / (days - 1)) * chartW);
    const y = chartY + ((max - day.sold) / span) * layout.chartHeight;
    ctx.fillStyle = CANVAS.primary;
    if (day.sold >= 0) {
      ctx.fillRect(x - barW / 2, y, barW, Math.max(0, zero - y));
    } else {
      ctx.fillRect(x - barW / 2, zero, barW, Math.max(0, y - zero));
    }
  });
  if (meta.showProfit) {
    ctx.strokeStyle = CANVAS.success;
    ctx.lineWidth = 2;
    ctx.beginPath();
    summary.daily.forEach((day, index) => {
      const x =
        chartX + (days === 1 ? chartW / 2 : (index / (days - 1)) * chartW);
      const y = chartY + ((max - day.grossProfit) / span) * layout.chartHeight;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.lineWidth = 1;
  }
  if (summary.daily.length > 0) {
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 14);
    const first = summary.daily[0];
    const last = summary.daily.at(-1);
    if (first) {
      fill(
        shortDate(first.date, meta.lang),
        chartX,
        layout.axisLabelY,
        chartW / 2 - 8,
        'left',
      );
    }
    if (last) {
      fill(
        shortDate(last.date, meta.lang),
        chartX + chartW,
        layout.axisLabelY,
        chartW / 2 - 8,
        'right',
      );
    }
  }

  ctx.fillStyle = CANVAS.ink;
  ctx.font = canvasFont(meta.lang, 700, 22);
  fill(labels.paymentMix, startX, layout.mixTop, CONTENT_W);
  ctx.font = canvasFont(meta.lang, 400, 18);
  const methods = [
    [labels.methods.cash, summary.paymentMix.cash],
    [labels.methods.card, summary.paymentMix.card],
    [labels.methods.bank_wallet, summary.paymentMix.bank_wallet],
    [labels.methods.udhaar, summary.paymentMix.udhaar],
  ] as const;
  const colW = CONTENT_W / 4;
  const colMaxW = colW - 16;
  methods.forEach(([label, value], index) => {
    const colLeft = boxLeft(MARGIN + index * colW, colW);
    const textX = rtl ? colLeft + colW : colLeft;
    ctx.fillStyle = CANVAS.muted;
    fill(label, textX, layout.methodLabelY, colMaxW);
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 18);
    fill(formatShopMoney(value), textX, layout.methodValueY, colMaxW);
    ctx.font = canvasFont(meta.lang, 400, 18);
  });
  ctx.fillStyle = CANVAS.muted;
  fill(
    `${labels.udhaarGiven}: ${formatShopMoney(summary.udhaarGiven)}   ·   ${labels.udhaarReceived}: ${formatShopMoney(summary.udhaarReceived)}`,
    startX,
    layout.udhaarY,
    CONTENT_W,
  );
  return canvas;
}

export async function reportPng(meta: ReportFileMeta): Promise<Blob> {
  const canvas = await drawReport(meta);
  try {
    return await canvasBlob(canvas, 'image/png');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function reportPdf(meta: ReportFileMeta): Promise<Blob> {
  const canvas = await drawReport(meta);
  try {
    return await canvasToPdfBlob(canvas, 210);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
