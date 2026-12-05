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

function fakeCanvas() {
  const aligns: string[] = [];
  let align = 'left';
  const ctx = new Proxy(
    {},
    {
      get(target, prop) {
        if (prop === 'measureText') return () => ({ width: 20 });
        if (prop === 'textAlign') return align;
        if (prop === 'fillText') return () => undefined;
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
        if (prop === 'textAlign') {
          align = String(value);
          aligns.push(align);
        }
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
  return { canvas, aligns };
}

afterEach(() => {
  vi.restoreAllMocks();
  dropTestDbs();
});

describe('A4 Urdu layout', () => {
  it('mirrors start/end alignment while keeping numeric cells LTR', async () => {
    const fx = await shopWithStock('a4-rtl');
    await addShop(fx.db, { receipt_language: 'ur' });
    const input = sale(t2Cart(fx.phone, fx.buds), [
      { method: 'cash', amount: 5000000 },
    ]);
    await completeSale(fx.db, input, fx.ctx, NOW);
    const doc = await saleA4Document(fx.db, input.saleId);
    expect(doc?.lang).toBe('ur');
    const { canvas, aligns } = fakeCanvas();
    vi.spyOn(document, 'createElement').mockReturnValue(canvas);
    await renderA4Document(doc as NonNullable<typeof doc>);
    expect(aligns).toContain('right');
    expect(aligns).toContain('left');
  });
});
