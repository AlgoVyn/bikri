import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeSale } from '../data/sale.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, sale, shopWithStock, t2Cart } from '../data/testShop.ts';
import { renderA4Document } from './a4Document.ts';
import { saleA4Document } from './a4Documents.ts';

vi.mock('../lib/canvasFont.ts', () => ({
  prepareCanvasFonts: async () => undefined,
  canvasFont: (_lang: string, _weight: number, size: number) =>
    `${size}px sans-serif`,
}));

type DrawnText = {
  text: string;
  x: number;
  align: string;
  direction: string;
};

function fakeCanvas() {
  const calls: DrawnText[] = [];
  let align = 'left';
  let direction = 'ltr';
  const ctx = new Proxy(
    {},
    {
      get(target, prop) {
        if (prop === 'measureText')
          return (value: unknown) => ({ width: String(value).length * 8 });
        if (prop === 'textAlign') return align;
        if (prop === 'direction') return direction;
        if (prop === 'fillText')
          return (text: unknown, x: unknown) => {
            calls.push({
              text: String(text),
              x: Number(x),
              align,
              direction,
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

afterEach(() => {
  vi.restoreAllMocks();
  dropTestDbs();
});

describe('A4 Urdu layout', () => {
  it('mirrors start/end coordinates and text direction vs English while keeping numbers LTR', async () => {
    const urFx = await shopWithStock('a4-rtl-ur');
    await addShop(urFx.db, { receipt_language: 'ur' });
    const urInput = sale(t2Cart(urFx.phone, urFx.buds), [
      { method: 'cash', amount: 5000000 },
    ]);
    await completeSale(urFx.db, urInput, urFx.ctx, NOW);
    const urDoc = await saleA4Document(urFx.db, urInput.saleId);
    expect(urDoc?.lang).toBe('ur');

    const urCanvas = fakeCanvas();
    vi.spyOn(document, 'createElement').mockReturnValueOnce(urCanvas.canvas);
    await renderA4Document(urDoc as NonNullable<typeof urDoc>);

    const urShop = urCanvas.calls.find((c) => c.text === urDoc?.shop.name);
    const urTitle = urCanvas.calls.find((c) => c.text === urDoc?.title);
    const urNumber = urCanvas.calls.find((c) => c.text === urDoc?.number);
    expect(urShop?.x).toBeGreaterThan(620);
    expect(urShop?.align).toBe('right');
    expect(urShop?.direction).toBe('rtl');
    expect(urTitle?.x).toBeLessThan(620);
    expect(urTitle?.align).toBe('left');
    expect(urNumber?.direction).toBe('ltr');
    expect(urNumber?.align).toBe('left');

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
  });
});
