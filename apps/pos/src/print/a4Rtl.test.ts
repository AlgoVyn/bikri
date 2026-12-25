import { englishA4Labels } from '@bikri/printer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeSale } from '../data/sale.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, sale, shopWithStock, t2Cart } from '../data/testShop.ts';
import {
  type A4Document,
  renderA4Document,
  renderA4Pages,
} from './a4Document.ts';
import { saleA4Document } from './a4Documents.ts';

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
  align: string;
  direction: string;
  font: string;
};

function fakeCanvas() {
  const calls: DrawnText[] = [];
  let align = 'left';
  let direction = 'ltr';
  let font = '10px sans-serif';
  const ctx = new Proxy(
    {},
    {
      get(target, prop) {
        if (prop === 'measureText')
          return (value: unknown) => ({ width: String(value).length * 8 });
        if (prop === 'textAlign') return align;
        if (prop === 'direction') return direction;
        if (prop === 'font') return font;
        if (prop === 'fillText')
          return (text: unknown, x: unknown, y: unknown) => {
            calls.push({
              text: String(text),
              x: Number(x),
              y: Number(y),
              align,
              direction,
              font,
            });
          };
        if (
          [
            'save',
            'restore',
            'beginPath',
            'stroke',
            'fill',
            'rect',
            'fillRect',
            'strokeRect',
            'closePath',
            'quadraticCurveTo',
            'translate',
            'scale',
            'rotate',
            'arc',
            'drawImage',
            'setLineDash',
            'clearRect',
            'clip',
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
  return { canvas, calls };
}

const LRI = '\u2066';
const PDI = '\u2069';

afterEach(() => {
  vi.restoreAllMocks();
  dropTestDbs();
});

describe('A4 Urdu layout', () => {
  it('keeps Urdu labels RTL while drawing Latin data LTR in Inter', async () => {
    const urFx = await shopWithStock('a4-rtl-ur');
    await addShop(urFx.db, { receipt_language: 'ur' });
    await urFx.db.customers.put({
      id: 'cust-a4',
      name: 'Ali Raza',
      phone: '+923009998877',
      address: '12-A Gulberg III, Lahore',
      note: '',
      credit_limit: 0,
      hard_limit: 0,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    const urInput = sale(
      { ...t2Cart(urFx.phone, urFx.buds), customer_id: 'cust-a4' },
      [{ method: 'cash', amount: 5000000 }],
    );
    await completeSale(urFx.db, urInput, urFx.ctx, NOW);
    const urDoc = await saleA4Document(urFx.db, urInput.saleId);
    expect(urDoc?.lang).toBe('ur');

    const urCanvas = fakeCanvas();
    vi.spyOn(document, 'createElement').mockReturnValueOnce(urCanvas.canvas);
    await renderA4Document(urDoc as NonNullable<typeof urDoc>);

    const drawn = (value: string | undefined) =>
      urCanvas.calls.find((c) => c.text === value);

    const urShop = drawn(urDoc?.shop.name);
    const urTitle = drawn(urDoc?.title);
    const urNumber = drawn(urDoc?.number);
    expect(urShop?.x).toBeGreaterThan(620);
    expect(urShop?.align).toBe('right');
    // A Latin shop name is laid out LTR in the Latin face inside an Urdu doc.
    expect(urShop?.direction).toBe('ltr');
    expect(urShop?.font).toContain('Inter');
    expect(urTitle?.x).toBeLessThan(620);
    expect(urTitle?.align).toBe('left');
    expect(urTitle?.direction).toBe('rtl');
    expect(urTitle?.font).toContain('Naskh');
    expect(urNumber?.direction).toBe('ltr');
    expect(urNumber?.align).toBe('left');

    // Pure Latin values: phone, address and date.
    const urDate = drawn(urDoc?.date);
    expect(urDate?.direction).toBe('ltr');
    expect(urDate?.font).toContain('Inter');

    const urPartyName = drawn(urDoc?.party?.name);
    expect(urPartyName?.direction).toBe('ltr');
    expect(urPartyName?.font).toContain('Inter');

    const urCustomerPhone = drawn('+923009998877');
    expect(urCustomerPhone?.direction).toBe('ltr');
    expect(urCustomerPhone?.font).toContain('Inter');

    const urCustomerAddress = drawn('12-A Gulberg III, Lahore');
    expect(urCustomerAddress?.direction).toBe('ltr');
    expect(urCustomerAddress?.font).toContain('Inter');

    // The shop contact line mixes an Urdu label with the phone: the line stays
    // RTL and the phone run is isolated so it renders 923001234567+ -> +923001234567.
    const urContact = urCanvas.calls.find((c) =>
      c.text.includes('+923001234567'),
    );
    expect(urContact?.direction).toBe('rtl');
    expect(urContact?.text).toContain(`${LRI}+923001234567${PDI}`);

    // Urdu labels stay RTL in the Urdu face.
    const urPartyHeading = drawn(urDoc?.party?.heading.toUpperCase());
    expect(urPartyHeading?.direction).toBe('rtl');
    expect(urPartyHeading?.font).toContain('Naskh');

    // Amount In Words flows directly under the totals on a short bill.
    const urWords = drawn(urDoc?.words);
    const urTotal = drawn(urDoc?.total);
    expect(urWords).toBeDefined();
    expect(urTotal).toBeDefined();
    expect((urWords?.y ?? 0) - (urTotal?.y ?? 0)).toBeLessThan(200);

    const enFx = await shopWithStock('a4-rtl-en');
    await addShop(enFx.db, { receipt_language: 'en' });
    const enInput = sale(t2Cart(enFx.phone, enFx.buds), [
      { method: 'cash', amount: 5000000 },
    ]);
    await completeSale(enFx.db, enInput, enFx.ctx, NOW);
    const enDoc = await saleA4Document(enFx.db, enInput.saleId);
    expect(enDoc?.lang).toBe('en');

    const enCanvas = fakeCanvas();
    vi.spyOn(document, 'createElement').mockReturnValueOnce(enCanvas.canvas);
    await renderA4Document(enDoc as NonNullable<typeof enDoc>);

    const enShop = enCanvas.calls.find((c) => c.text === enDoc?.shop.name);
    const enTitle = enCanvas.calls.find((c) => c.text === enDoc?.title);
    expect(enShop?.x).toBeLessThan(620);
    expect(enShop?.align).toBe('left');
    expect(enShop?.direction).toBe('ltr');
    expect(enTitle?.x).toBeGreaterThan(620);
    expect(enTitle?.align).toBe('right');

    // No billed-to block: the invoice details box moves to the start (left) side.
    expect(enDoc?.party).toBeUndefined();
    const enDetails = enCanvas.calls.find(
      (c) =>
        c.text === (enDoc?.detailsHeading ?? 'INVOICE DETAILS').toUpperCase(),
    );
    expect(enDetails?.x).toBeLessThan(620);
  });
});

describe('A4 continuation pages', () => {
  it('continues the table without repeating the first-page header and meta', async () => {
    const recorded: ReturnType<typeof fakeCanvas>[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(() => {
      const made = fakeCanvas();
      recorded.push(made);
      return made.canvas;
    });
    const labels = englishA4Labels;
    const doc: A4Document = {
      lang: 'en',
      labels,
      shop: {
        name: 'Bilal Mobile',
        address: 'Main Bazaar',
        phone: '03001234567',
        receiptHeader: '',
        receiptFooter: '',
        showPaymentDetails: true,
        showCashierOnReceipt: true,
        taxLabel: 'Sales Tax',
        numberGrouping: 'intl',
        ntn: '',
        strn: '',
        printWarranty: true,
        showYouSaved: false,
        timeZone: 'Asia/Karachi',
        showLogo: false,
        showShopName: true,
      },
      logo: null,
      title: labels.invoiceTitle,
      number: 'A-1',
      date: '01 Jan 2026',
      detailsHeading: labels.invoiceDetails,
      party: {
        heading: labels.billedTo,
        name: 'Ali Raza',
        lines: ['03001234567'],
      },
      details: [
        { label: 'Bill', value: 'A-1' },
        { label: 'Date', value: '01 Jan 2026' },
      ],
      showRate: true,
      showDiscount: false,
      showQty: true,
      lines: Array.from({ length: 100 }, (_, index) => ({
        name: `Line ${index + 1}`,
        qty: '1',
        rate: 'Rs 100',
        amount: 'Rs 100',
      })),
      totals: [{ label: labels.subtotal, value: 'Rs 10,000' }],
      totalLabel: labels.total,
      total: 'Rs 10,000',
      box: {
        heading: labels.payment,
        rows: [{ label: labels.cash, value: 'Rs 10,000' }],
      },
      words: 'Rupees ten thousand only',
      terms: 'Terms apply',
      poweredBy: 'Powered by AlgoVyn',
    };
    const pages = await renderA4Pages(doc);
    expect(pages.length).toBeGreaterThan(1);
    expect(recorded).toHaveLength(pages.length);
    const textsFor = (index: number) =>
      recorded[index]?.calls.map((call) => call.text) ?? [];
    expect(textsFor(0)).toContain(doc.shop.name);
    expect(textsFor(0)).toContain(doc.title);
    expect(textsFor(0)).toContain(doc.party?.name);
    expect(textsFor(0)).toContain((doc.detailsHeading ?? '').toUpperCase());
    for (let index = 1; index < recorded.length; index += 1) {
      const texts = textsFor(index);
      expect(texts).not.toContain(doc.shop.name);
      expect(texts).not.toContain(doc.title);
      expect(texts).not.toContain(doc.party?.name);
      expect(texts).not.toContain((doc.detailsHeading ?? '').toUpperCase());
      expect(texts).toContain(labels.item.toUpperCase());
      const itemHeader = recorded[index]?.calls.find(
        (call) => call.text === labels.item.toUpperCase(),
      );
      expect(itemHeader?.y).toBe(104);
      expect(texts.some((text) => /^Line \d+$/u.test(text))).toBe(true);
    }
    const lastTexts = textsFor(recorded.length - 1);
    expect(lastTexts).toContain(labels.total);
    expect(lastTexts).toContain(doc.total);
    expect(recorded.every((page) => page.canvas.height === 1754)).toBe(true);
  });
});
