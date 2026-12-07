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
  chartSold: string;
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

async function draw(meta: ReportFileMeta): Promise<HTMLCanvasElement> {
  await prepareCanvasFonts(meta.lang);
  const { bundle, labels } = meta;
  const summary = bundle.summary;
  const days = summary.daily.length;
  const chartHeight = 300;
  const height = 420 + chartHeight + 220;
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas not available');
  // Urdu labels must shape right-to-left; English and Roman Urdu stay LTR (UI-L8).
  const rtl = meta.lang.startsWith('ur');
  ctx.direction = rtl ? 'rtl' : 'ltr';
  /**
   * Pure Latin data in an Urdu report (dates, amounts, the shop name) is laid out
   * LTR in the Latin face; mixed strings keep RTL with isolated Latin runs.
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
  ctx.fillStyle = CANVAS.paper;
  ctx.fillRect(0, 0, WIDTH, height);
  ctx.fillStyle = CANVAS.ink;
  ctx.font = canvasFont(meta.lang, 700, 40);
  fill(meta.shopName, MARGIN, 70);
  ctx.font = canvasFont(meta.lang, 700, 28);
  fill(labels.title, MARGIN, 132);
  ctx.font = canvasFont(meta.lang, 400, 20);
  ctx.fillStyle = CANVAS.muted;
  fill(
    `${labels.range}: ${shortDate(meta.from, meta.lang)} – ${shortDate(meta.to, meta.lang)}`,
    MARGIN,
    168,
  );
  fill(
    `${labels.generated}: ${formatTimestamp(meta.generatedAt, meta.lang, meta.timeZone, 'datetimeShort')}`,
    MARGIN,
    198,
  );

  const cards = [
    [labels.sold, formatShopMoney(summary.sold)],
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
  const cardWidth = (WIDTH - MARGIN * 2 - 30) / 4;
  cards.forEach(([label, value], index) => {
    const column = index % 4;
    const row = Math.floor(index / 4);
    const x = MARGIN + column * (cardWidth + 10);
    const y = 240 + row * 86;
    ctx.fillStyle = CANVAS.surface2;
    ctx.fillRect(x, y, cardWidth, 72);
    ctx.fillStyle = CANVAS.muted;
    ctx.font = canvasFont(meta.lang, 400, 16);
    fill(label, x + 14, y + 26);
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 22);
    fill(value, x + 14, y + 56);
  });

  const chartTop = 240 + Math.ceil(cards.length / 4) * 86 + 30;
  ctx.fillStyle = CANVAS.ink;
  ctx.font = canvasFont(meta.lang, 700, 22);
  fill(
    meta.showProfit
      ? `${labels.chartSold} / ${labels.chartProfit}`
      : labels.chartSold,
    MARGIN,
    chartTop,
  );
  const values = summary.daily.flatMap((day) =>
    meta.showProfit ? [day.sold, day.grossProfit] : [day.sold],
  );
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = max - min || 1;
  const chartX = MARGIN;
  const chartY = chartTop + 20;
  const chartW = WIDTH - MARGIN * 2;
  const barW = Math.max(1, Math.min(14, chartW / Math.max(1, days) - 1));
  const zero = chartY + ((max - 0) / span) * chartHeight;
  ctx.strokeStyle = CANVAS.rule;
  ctx.beginPath();
  ctx.moveTo(chartX, zero);
  ctx.lineTo(chartX + chartW, zero);
  ctx.stroke();
  summary.daily.forEach((day, index) => {
    const x =
      chartX + (days === 1 ? chartW / 2 : (index / (days - 1)) * chartW);
    const y = chartY + ((max - day.sold) / span) * chartHeight;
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
      const y = chartY + ((max - day.grossProfit) / span) * chartHeight;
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
    if (first)
      fill(shortDate(first.date, meta.lang), chartX, chartY + chartHeight + 22);
    if (last) {
      const label = shortDate(last.date, meta.lang);
      fill(
        label,
        chartX + chartW - ctx.measureText(label).width,
        chartY + chartHeight + 22,
      );
    }
  }

  const mixTop = chartY + chartHeight + 56;
  ctx.fillStyle = CANVAS.ink;
  ctx.font = canvasFont(meta.lang, 700, 22);
  fill(labels.paymentMix, MARGIN, mixTop);
  ctx.font = canvasFont(meta.lang, 400, 18);
  const methods = [
    [labels.methods.cash, summary.paymentMix.cash],
    [labels.methods.card, summary.paymentMix.card],
    [labels.methods.bank_wallet, summary.paymentMix.bank_wallet],
    [labels.methods.udhaar, summary.paymentMix.udhaar],
  ] as const;
  methods.forEach(([label, value], index) => {
    const x = MARGIN + index * 280;
    const y = mixTop + 34;
    ctx.fillStyle = CANVAS.muted;
    fill(label, x, y);
    ctx.fillStyle = CANVAS.ink;
    ctx.font = canvasFont(meta.lang, 700, 18);
    fill(formatShopMoney(value), x, y + 26);
    ctx.font = canvasFont(meta.lang, 400, 18);
  });
  ctx.fillStyle = CANVAS.muted;
  fill(
    `${labels.udhaarGiven}: ${formatShopMoney(summary.udhaarGiven)}   ·   ${labels.udhaarReceived}: ${formatShopMoney(summary.udhaarReceived)}`,
    MARGIN,
    mixTop + 92,
  );
  return canvas;
}

export async function reportPng(meta: ReportFileMeta): Promise<Blob> {
  const canvas = await draw(meta);
  try {
    return await canvasBlob(canvas, 'image/png');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function reportPdf(meta: ReportFileMeta): Promise<Blob> {
  const canvas = await draw(meta);
  try {
    return await canvasToPdfBlob(canvas, 210);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
