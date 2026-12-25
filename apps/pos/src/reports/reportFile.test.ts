import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReportBundle } from '../data/reportBundle.ts';
import {
  drawReport,
  type ReportFileLabels,
  type ReportFileMeta,
  reportLayout,
} from './reportFile.ts';

vi.mock('../lib/canvasFont.ts', () => ({
  LATIN_FONT: 'Inter, sans-serif',
  URDU_FONT: "'Noto Naskh Arabic UI', Inter, sans-serif",
  prepareCanvasFonts: async () => undefined,
  canvasFont: (lang: string, weight: number, size: number) =>
    `${weight} ${size}px ${
      lang === 'ur'
        ? "'Noto Naskh Arabic UI', Inter, sans-serif"
        : 'Inter, sans-serif'
    }`,
  latinCanvasFont: (weight: number, size: number) =>
    `${weight} ${size}px Inter, sans-serif`,
  latinFontFace: (font: string) =>
    font.replace(/^(\d+ \d+px)\s+.+$/u, '$1 Inter, sans-serif'),
}));

type DrawnText = {
  text: string;
  x: number;
  y: number;
  maxWidth: number | undefined;
  align: string;
  direction: string;
  font: string;
};

type DrawnRect = { x: number; y: number; w: number; h: number; fill: string };

function fakeCanvas() {
  const texts: DrawnText[] = [];
  const rects: DrawnRect[] = [];
  let align = 'start';
  let direction = 'ltr';
  let font = '10px sans-serif';
  let fillStyle = '';
  const stack: Array<{ align: string; direction: string; font: string }> = [];

  const ctx = new Proxy(
    {},
    {
      get(target, prop) {
        if (prop === 'measureText')
          return (value: unknown) => ({ width: String(value).length * 8 });
        if (prop === 'textAlign') return align;
        if (prop === 'direction') return direction;
        if (prop === 'font') return font;
        if (prop === 'fillStyle') return fillStyle;
        if (prop === 'save')
          return () => {
            stack.push({ align, direction, font });
          };
        if (prop === 'restore')
          return () => {
            const prev = stack.pop();
            if (prev) {
              align = prev.align;
              direction = prev.direction;
              font = prev.font;
            }
          };
        if (prop === 'fillRect')
          return (x: unknown, y: unknown, w: unknown, h: unknown) => {
            rects.push({
              x: Number(x),
              y: Number(y),
              w: Number(w),
              h: Number(h),
              fill: fillStyle,
            });
          };
        if (prop === 'fillText')
          return (
            text: unknown,
            x: unknown,
            y: unknown,
            maxWidth?: unknown,
          ) => {
            texts.push({
              text: String(text),
              x: Number(x),
              y: Number(y),
              maxWidth: maxWidth === undefined ? undefined : Number(maxWidth),
              align,
              direction,
              font,
            });
          };
        if (
          [
            'beginPath',
            'stroke',
            'fill',
            'rect',
            'strokeRect',
            'closePath',
            'moveTo',
            'lineTo',
          ].includes(String(prop))
        )
          return () => undefined;
        return (target as Record<PropertyKey, unknown>)[prop];
      },
      set(target, prop, value) {
        if (prop === 'textAlign') align = String(value);
        if (prop === 'direction') direction = String(value);
        if (prop === 'font') font = String(value);
        if (prop === 'fillStyle') fillStyle = String(value);
        (target as Record<PropertyKey, unknown>)[prop] = value;
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;

  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;

  return { canvas, texts, rects };
}

function makeBundle(tax: number): ReportBundle {
  return {
    range: { from: '2026-12-14', to: '2026-12-14' },
    summary: {
      grossSold: 150_000,
      sold: 100_000,
      bills: 2,
      avgBill: 50_000,
      grossProfit: 40_000,
      expenses: 5_000,
      netProfit: 35_000,
      marginBp: 4000,
      udhaarGiven: 30_000,
      udhaarReceived: 10_000,
      tax,
      refunded: 50_000,
      refundCount: 1,
      refundExcessMilli: 0,
      paymentMix: {
        cash: 70_000,
        card: 10_000,
        bank_wallet: 5_000,
        udhaar: 15_000,
      },
      daily: [
        {
          date: '2026-12-14',
          sold: 100_000,
          bills: 2,
          grossProfit: 40_000,
          expenses: 5_000,
          netProfit: 35_000,
          tax,
          udhaarGiven: 30_000,
          udhaarReceived: 10_000,
          refundExcessMilli: 0,
          mix: {
            cash: 70_000,
            card: 10_000,
            bank_wallet: 5_000,
            udhaar: 15_000,
          },
        },
      ],
      hourly: [],
    },
    products: {
      rows: [],
      bestByQty: [],
      bestByRevenue: [],
      bestByProfit: [],
      categories: [],
      brands: [],
      slowMovers: [],
    },
    stock: {
      value: 0,
      items: [],
      lowStock: [],
      outOfStock: [],
      negativeStock: [],
      attention: [],
      movements: [],
      supplierReturns: { count: 0, credit: 0, difference: 0, rows: [] },
    },
    udhaar: {
      totalOwed: 0,
      count: 0,
      buckets: [],
      top: [],
      rows: [],
    },
    staff: [],
    dayCloses: {
      rows: [],
      expected: 0,
      counted: 0,
      difference: 0,
      shortCount: 0,
      shortTotal: 0,
      overCount: 0,
      overTotal: 0,
    },
    expenses: { total: 5_000, rows: [], entries: [] },
    taxEnabled: tax > 0,
  };
}

const LABELS_EN: ReportFileLabels = {
  title: 'Reports',
  range: 'Range',
  generated: 'Generated',
  sold: 'Net Sales',
  bills: 'Bills',
  avgBill: 'Average Bill',
  grossProfit: 'Profit',
  expenses: 'Expenses',
  netProfit: 'Profit After Expenses',
  margin: 'Profit Margin',
  tax: 'Tax',
  paymentMix: 'How Customers Paid',
  grossSold: 'Gross Sales',
  refunded: 'Refunds',
  chartProfit: 'Profit',
  udhaarGiven: 'Credit Given',
  udhaarReceived: 'Credit Received',
  methods: {
    cash: 'Cash',
    card: 'Card',
    bank_wallet: 'Bank/Wallet',
    udhaar: 'Credit',
  },
};

const LABELS_UR: ReportFileLabels = {
  title: 'رپورٹس',
  range: 'عرصہ',
  generated: 'تیار شدہ',
  sold: 'خالص فروخت',
  bills: 'بل',
  avgBill: 'اوسط بل',
  grossProfit: 'منافع',
  expenses: 'اخراجات',
  netProfit: 'اخراجات کے بعد منافع',
  margin: 'منافع کا تناسب',
  tax: 'ٹیکس',
  paymentMix: 'گاہک نے کیسے ادائیگی کی',
  grossSold: 'مجموعی فروخت',
  refunded: 'واپسیاں',
  chartProfit: 'منافع',
  udhaarGiven: 'ادھار دیا',
  udhaarReceived: 'ادھار وصول',
  methods: {
    cash: 'نقد',
    card: 'کارڈ',
    bank_wallet: 'بینک/والیٹ',
    udhaar: 'ادھار',
  },
};

function makeMeta(
  overrides: Partial<ReportFileMeta> & { tax?: number } = {},
): ReportFileMeta {
  const { tax = 0, ...rest } = overrides;
  return {
    shopName: 'Algovyn Mobiles',
    from: '2026-12-14',
    to: '2026-12-14',
    generatedAt: Date.UTC(2026, 11, 14, 1, 43),
    lang: 'en',
    timeZone: 'Asia/Karachi',
    showProfit: true,
    labels: LABELS_EN,
    bundle: makeBundle(tax),
    ...rest,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reportFile layout and RTL alignment', () => {
  it.each([
    { showProfit: false, tax: 0, cards: 6 },
    { showProfit: false, tax: 17_000, cards: 7 },
    { showProfit: true, tax: 0, cards: 9 },
    { showProfit: true, tax: 17_000, cards: 10 },
  ])(
    'sizes the canvas for all rows (showProfit=$showProfit, tax=$tax)',
    async ({ showProfit, tax, cards }) => {
      const fake = fakeCanvas();
      const layout = reportLayout(cards);
      await drawReport(makeMeta({ showProfit, tax }), fake.canvas);

      expect(fake.canvas.height).toBe(layout.height);
      expect(fake.canvas.height).toBeGreaterThanOrEqual(layout.udhaarY + 48);

      for (const call of fake.texts) {
        expect(call.y).toBeGreaterThan(0);
        expect(call.y).toBeLessThanOrEqual(fake.canvas.height - 20);
      }

      const cashAmount = fake.texts.find((t) => t.text === 'Rs 700');
      const creditSummary = fake.texts.find((t) =>
        t.text.includes('Credit Given: Rs 300'),
      );
      expect(cashAmount?.y).toBe(layout.methodValueY);
      expect(creditSummary?.y).toBe(layout.udhaarY);
    },
  );

  it('uses physical left/right alignment and bounded coordinates in en, roman-ur, and ur', async () => {
    for (const lang of ['en', 'roman-ur', 'ur'] as const) {
      const fake = fakeCanvas();
      const rtl = lang === 'ur';
      await drawReport(
        makeMeta({
          lang,
          tax: 17_000,
          labels: rtl ? LABELS_UR : LABELS_EN,
        }),
        fake.canvas,
      );

      // Every call uses explicit physical alignment rather than 'start'.
      for (const call of fake.texts) {
        expect(call.align).not.toBe('start');
        expect(['left', 'right']).toContain(call.align);
        expect(call.x).toBeGreaterThanOrEqual(60);
        expect(call.x).toBeLessThanOrEqual(1180);
      }

      // First card ("Net Sales" / "خالص فروخت") and its value stay inside card 0's box.
      const cardRects = fake.rects.filter((r) => r.h === 72);
      expect(cardRects).toHaveLength(10);
      const firstCard = cardRects[0]!;
      const netSalesLabel = fake.texts.find((t) =>
        t.text.includes(rtl ? 'خالص فروخت' : 'Net Sales'),
      );
      const netSalesValue = fake.texts.find((t) => t.text === 'Rs 1,000');
      expect(netSalesLabel).toBeDefined();
      expect(netSalesValue).toBeDefined();
      expect(netSalesLabel!.x).toBeGreaterThanOrEqual(firstCard.x);
      expect(netSalesLabel!.x).toBeLessThanOrEqual(firstCard.x + firstCard.w);
      expect(netSalesValue!.x).toBeGreaterThanOrEqual(firstCard.x);
      expect(netSalesValue!.x).toBeLessThanOrEqual(firstCard.x + firstCard.w);
      expect(netSalesLabel!.maxWidth).toBeCloseTo(firstCard.w - 28, 5);

      if (rtl) {
        expect(firstCard.x).toBeGreaterThan(900);
        expect(netSalesLabel!.align).toBe('right');
        expect(netSalesLabel!.direction).toBe('rtl');
        expect(netSalesValue!.align).toBe('right');
        expect(netSalesValue!.direction).toBe('ltr');
      } else {
        expect(firstCard.x).toBe(60);
        expect(netSalesLabel!.align).toBe('left');
        expect(netSalesValue!.align).toBe('left');
      }

      // Axis dates remain anchored at left and right ends of the chart in every language.
      const axisCalls = fake.texts.filter((t) => t.y === 870);
      expect(axisCalls).toHaveLength(2);
      expect(axisCalls[0]!.align).toBe('left');
      expect(axisCalls[0]!.x).toBe(60);
      expect(axisCalls[1]!.align).toBe('right');
      expect(axisCalls[1]!.x).toBe(1180);
    }
  });
});
