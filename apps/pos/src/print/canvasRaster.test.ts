import { describe, expect, it } from 'vitest';
import { createCanvasRasterRenderer } from './canvasRaster.ts';
import { fakeCanvasDocument } from './fakeCanvas.ts';

const options = {
  dots: 576,
  charsPerLine: 48,
  align: 'left' as const,
  bold: false,
  size: 'normal' as const,
};

describe('canvas raster cells (PRT-M1)', () => {
  it('draws a mixed Urdu/English item in one LTR column order', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    renderer.renderLine('', {
      ...options,
      rtl: true,
      cells: [
        { text: 'کیبل 1m' },
        { text: '2', align: 'end' },
        { text: 'Rs 900', align: 'end' },
      ],
    });
    expect(calls.map((call) => call.text)).toEqual([
      'کیبل \u20661m\u2069',
      '2',
      'Rs 900',
    ]);
    expect(calls.map((call) => call.x)).toEqual([0, 396, 576]);
    expect(calls.map((call) => call.align)).toEqual(['left', 'right', 'right']);
    // The line is RTL because of the name; qty and amount stay LTR inside
    // their own cells instead of following the line direction.
    expect(calls.map((call) => call.direction)).toEqual(['rtl', 'ltr', 'ltr']);
    // Each cell is capped at its real column, not the full 576-dot paper.
    expect(calls.map((call) => call.maxWidth)).toEqual([336, 60, 180]);
    expect(calls[0]?.font).toContain("400 20px 'Noto Naskh Arabic UI'");
    expect(calls[1]?.font).toContain("500 20px 'Inter'");
    expect(calls[2]?.font).toContain("500 20px 'Inter'");
  });

  it('keeps the four-column header order for a fully Urdu row', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    renderer.renderLine('', {
      ...options,
      rtl: true,
      cells: [
        { text: 'چیز' },
        { text: 'قیمت', align: 'end' },
        { text: 'تعداد', align: 'end' },
        { text: 'رقم', align: 'end' },
      ],
    });
    expect(calls.map((call) => call.text)).toEqual([
      'چیز',
      'قیمت',
      'تعداد',
      'رقم',
    ]);
    expect(calls.map((call) => call.x)).toEqual([0, 396, 456, 576]);
    expect(calls.map((call) => call.maxWidth)).toEqual([276, 120, 60, 120]);
    expect(calls.every((call) => call.direction === 'rtl')).toBe(true);
  });

  it('draws double-height lines at 1.5x proportional size instead of stretching', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    const source = renderer.renderLine('TOTAL', {
      ...options,
      dots: 384,
      charsPerLine: 32,
      size: 'double-height',
      bold: true,
      rtl: false,
    });
    expect(source.height).toBe(36);
    expect(calls[0]?.font).toContain("700 24px 'Inter'");
    const rtl = renderer.renderLine('کل', {
      ...options,
      dots: 384,
      charsPerLine: 32,
      size: 'double-height',
      rtl: true,
    });
    expect(rtl.height).toBe(48);
    expect(calls[1]?.font).toContain('24px');
  });

  it('gives Urdu rows a taller 2x line box than Latin rows', () => {
    const { doc } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    const latin = renderer.renderLine('TOTAL', {
      ...options,
      dots: 384,
      charsPerLine: 32,
      rtl: false,
    });
    const urdu = renderer.renderLine('کل', {
      ...options,
      dots: 384,
      charsPerLine: 32,
      rtl: true,
    });
    expect(latin.height).toBe(24);
    expect(urdu.height).toBe(32);
  });

  it('draws the pair row in start/end order when the label is Urdu', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    renderer.renderLine('', {
      ...options,
      rtl: true,
      cells: [{ text: 'کل بیلنس' }, { text: 'Rs 1,250', align: 'end' }],
    });
    expect(calls.map((call) => call.text)).toEqual(['کل بیلنس', 'Rs 1,250']);
    expect(calls.map((call) => call.x)).toEqual([0, 576]);
    expect(calls.map((call) => call.align)).toEqual(['left', 'right']);
  });

  it('uses a 1.25x larger font on 80 mm / 42+ columns and keeps 58 mm unchanged', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    const wide = renderer.renderLine('TOTAL', { ...options, rtl: false });
    expect(wide.height).toBe(30);
    expect(calls[0]?.font).toContain("500 20px 'Inter'");
    const wide42 = renderer.renderLine('TOTAL', {
      ...options,
      dots: 512,
      charsPerLine: 42,
      rtl: false,
    });
    expect(wide42.height).toBe(30);
    expect(calls[1]?.font).toContain("500 20px 'Inter'");
    const narrow = renderer.renderLine('TOTAL', {
      ...options,
      dots: 384,
      charsPerLine: 32,
      rtl: false,
    });
    expect(narrow.height).toBe(24);
    expect(calls[2]?.font).toContain("500 16px 'Inter'");
    const urduWide = renderer.renderLine('کل', {
      ...options,
      rtl: true,
    });
    expect(urduWide.height).toBe(40);
    expect(calls[3]?.font).toContain("400 20px 'Noto Naskh Arabic UI'");
    const urduNarrow = renderer.renderLine('کل', {
      ...options,
      dots: 384,
      charsPerLine: 32,
      rtl: true,
    });
    expect(urduNarrow.height).toBe(32);
    expect(calls[4]?.font).toContain("400 16px 'Noto Naskh Arabic UI'");
  });

  it('keys the large font off the base profile width, not small/double grids', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    // 58 mm / 32 base: Font B small has 42 grid columns but keeps 12 px.
    const small58 = renderer.renderLine('Powered by AlgoVyn', {
      ...options,
      dots: 384,
      charsPerLine: 42,
      baseCharsPerLine: 32,
      size: 'small',
      rtl: false,
    });
    expect(small58.height).toBe(18);
    expect(calls[0]?.font).toContain("500 12px 'Inter'");
    // 80 mm / 48 base: double has 24 grid columns but renders at 2 × 20 px.
    const double80 = renderer.renderLine('TOTAL', {
      ...options,
      charsPerLine: 24,
      baseCharsPerLine: 48,
      size: 'double',
      rtl: false,
    });
    expect(double80.height).toBe(60);
    expect(calls[1]?.font).toContain("500 40px 'Inter'");
    const double80Rtl = renderer.renderLine('کل', {
      ...options,
      charsPerLine: 24,
      baseCharsPerLine: 48,
      size: 'double',
      rtl: true,
    });
    expect(double80Rtl.height).toBe(80);
    expect(calls[2]?.font).toContain("400 40px 'Noto Naskh Arabic UI'");
  });

  it('isolates LTR phone, date and price runs in Urdu RTL lines and cells', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    renderer.renderLine('فون: 0300 1234567', {
      ...options,
      rtl: true,
      align: 'center',
    });
    renderer.renderLine('تاریخ 08-12-2026 02:43', {
      ...options,
      rtl: true,
    });
    renderer.renderLine('رقم Rs 1,200', {
      ...options,
      rtl: true,
    });
    renderer.renderLine('', {
      ...options,
      rtl: true,
      cells: [{ text: 'تاریخ 08-12-2026' }, { text: 'Rs 1,200', align: 'end' }],
    });
    expect(calls.map((call) => call.text)).toEqual([
      'فون: \u20660300 1234567\u2069',
      'تاریخ \u206608-12-2026 02:43\u2069',
      'رقم \u2066Rs 1,200\u2069',
      'تاریخ \u206608-12-2026\u2069',
      'Rs 1,200',
    ]);
  });

  it('matches receiptImage proportional Urdu font scaling at 44/58/80 mm', () => {
    const { doc, calls } = fakeCanvasDocument();
    const renderer = createCanvasRasterRenderer(doc);
    const cases = [
      { dots: 576, columns: 48 },
      { dots: 512, columns: 42 },
      { dots: 384, columns: 32 },
      { dots: 288, columns: 24 },
    ];
    for (const { dots, columns } of cases) {
      renderer.renderLine('کل', {
        ...options,
        dots,
        charsPerLine: columns,
        rtl: true,
      });
    }
    expect(calls.map((call) => call.font)).toEqual([
      "400 20px 'Noto Naskh Arabic UI', serif",
      "400 20px 'Noto Naskh Arabic UI', serif",
      "400 16px 'Noto Naskh Arabic UI', serif",
      "400 16px 'Noto Naskh Arabic UI', serif",
    ]);
  });
});
