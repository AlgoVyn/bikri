import {
  type Block,
  buildSaleReceipt,
  urduReceiptLabels,
} from '@bikri/printer';
import { saleBasicInput } from '@bikri/printer/testing';
import { describe, expect, it } from 'vitest';
import { fakeCanvasDocument } from './fakeCanvas.ts';
import {
  jpegsToPdf,
  jpegToPdf,
  receiptRows,
  renderReceiptCanvas,
  toImageData,
} from './receiptImage.ts';

describe('receipt picture (screens/07 AC 2)', () => {
  it('writes every A4 page into one PDF', () => {
    const pdf = jpegsToPdf(
      [
        {
          jpeg: new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9]),
          width: 1240,
          height: 1754,
        },
        {
          jpeg: new Uint8Array([0xff, 0xd8, 2, 0xff, 0xd9]),
          width: 1240,
          height: 1754,
        },
      ],
      210,
    );
    const text = new TextDecoder('latin1').decode(pdf);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Count 2');
    expect(text.match(/\/MediaBox/g)).toHaveLength(2);
  });

  it('uses the thermal line layout: title, REPRINT, Powered by line', () => {
    const base = saleBasicInput();
    const blocks = buildSaleReceipt({
      ...base,
      sale: { ...base.sale, reprint: true },
    });
    const rows = receiptRows(blocks, {
      dots: 576,
      charsPerLine: 48,
      itemLayout: 'columns',
      logo: { width: 8, height: 4, data: new Uint8Array(32), format: 'gray' },
    });
    const texts = rows.flatMap((r) =>
      r.kind === 'text' ? [r.text.trim()] : [],
    );
    const title = texts.indexOf('SALE RECEIPT');
    expect(texts[title + 1]).toBe('REPRINT');
    expect(texts.at(-1)).toBe('Powered by AlgoVyn');
    expect(rows[0]?.kind).toBe('raster');
    expect(rows.every((r) => r.height > 0)).toBe(true);
  });

  it('draws rules as solid full-width rows with thicker emphasis', () => {
    const rows = receiptRows(
      [
        { t: 'rule', char: '-' },
        { t: 'rule', char: '=' },
      ],
      { dots: 576, charsPerLine: 48, itemLayout: 'columns', logo: null },
    );
    expect(rows[0]).toMatchObject({ kind: 'rule', char: '-' });
    expect(rows[1]).toMatchObject({ kind: 'rule', char: '=' });
    const thin = rows[0];
    const thick = rows[1];
    if (thin?.kind !== 'rule' || thick?.kind !== 'rule')
      throw new Error('no rule rows');
    expect(thick.thickness).toBeGreaterThan(thin.thickness);
    expect(
      receiptRows([{ t: 'rule', char: '-' }], {
        dots: 576,
        charsPerLine: 48,
        itemLayout: 'columns',
        logo: null,
      })[0]?.kind,
    ).toBe('rule');
  });

  it('keeps an RGBA shop logo in colour on the shared receipt image', () => {
    const rows = receiptRows([{ t: 'logo' }], {
      dots: 8,
      charsPerLine: 8,
      itemLayout: 'columns',
      logo: {
        width: 2,
        height: 1,
        format: 'rgba',
        data: Uint8ClampedArray.from([255, 0, 0, 255, 0, 0, 255, 255]),
      },
    });
    const row = rows[0];
    if (row?.kind !== 'raster') throw new Error('no logo row');
    expect(row.source.format).toBe('rgba');
    expect(Array.from(row.source.data)).toContain(255);
    expect(
      Array.from(row.source.data).some(
        (value, index, data) =>
          index % 4 === 0 &&
          value === 255 &&
          data[index + 1] === 0 &&
          data[index + 2] === 0,
      ),
    ).toBe(true);
  });

  it('keeps centred Urdu centred and blends transparent logo pixels over white', () => {
    const centred = receiptRows(
      [{ t: 'text', text: 'رسید', align: 'center' }],
      { dots: 576, charsPerLine: 48, itemLayout: 'columns', logo: null },
    );
    expect(centred[0]).toMatchObject({ kind: 'text', align: 'center' });
    const left = receiptRows([{ t: 'text', text: 'رسید', align: 'left' }], {
      dots: 576,
      charsPerLine: 48,
      itemLayout: 'columns',
      logo: null,
    });
    expect(left[0]).toMatchObject({ kind: 'text', align: 'left' });

    const ctx = {
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
    } as unknown as CanvasRenderingContext2D;
    const out = toImageData(ctx, {
      width: 2,
      height: 1,
      format: 'rgba',
      data: new Uint8Array([0, 0, 0, 0, 255, 0, 0, 128]),
    });
    expect([...out.data]).toEqual([255, 255, 255, 255, 255, 127, 127, 255]);
  });

  it('draws a mixed Urdu/English item in the same LTR columns as the preview', async () => {
    const { doc, calls } = fakeCanvasDocument();
    const blocks: Block[] = [
      {
        t: 'item',
        name: 'کیبل 1m',
        qty: '2',
        price: '450',
        amount: '900',
      },
    ];
    await renderReceiptCanvas(
      blocks,
      {
        dots: 576,
        charsPerLine: 48,
        itemLayout: 'columns',
        logo: null,
        padding: 0,
      },
      doc,
    );
    expect(
      calls.map((call) => [
        call.text,
        call.x,
        call.align,
        call.direction,
        call.maxWidth,
      ]),
    ).toEqual([
      ['کیبل \u20661m\u2069', 0, 'left', 'rtl', 276],
      ['450', 396, 'right', 'ltr', 120],
      ['2', 456, 'right', 'ltr', 60],
      ['900', 576, 'right', 'ltr', 120],
    ]);
    expect(calls[0]?.font).toContain('Noto Naskh Arabic UI');
    expect(calls[1]?.font).toContain('Inter');
  });

  it('does not load the Urdu face for an English-only receipt', async () => {
    const loads: string[] = [];
    const { doc } = fakeCanvasDocument();
    (doc as unknown as { fonts: unknown }).fonts = {
      load: async (font: string) => {
        loads.push(font);
        return [];
      },
    };
    await renderReceiptCanvas(
      [{ t: 'text', text: 'English receipt' }],
      { dots: 576, charsPerLine: 48, itemLayout: 'columns', logo: null },
      doc,
    );
    expect(loads.some((font) => font.includes('Noto'))).toBe(false);
    expect(loads.filter((font) => font.includes('Inter'))).toHaveLength(2);
  });

  it('isolates LTR phone, date and price runs in Urdu RTL canvas rows', async () => {
    const { doc, calls } = fakeCanvasDocument();
    await renderReceiptCanvas(
      [
        { t: 'text', text: 'فون: 0300 1234567', align: 'center' },
        { t: 'text', text: 'تاریخ 08-12-2026 02:43' },
        { t: 'text', text: 'رقم Rs 1,200' },
      ],
      {
        dots: 576,
        charsPerLine: 48,
        itemLayout: 'columns',
        logo: null,
        padding: 0,
      },
      doc,
    );
    expect(calls.map((call) => call.text)).toEqual([
      'فون: \u20660300 1234567\u2069',
      'تاریخ \u206608-12-2026 02:43\u2069',
      'رقم \u2066Rs 1,200\u2069',
    ]);
  });

  it('reserves 1.5x height for double-height rows and 2x for double rows', () => {
    const rows = receiptRows(
      [
        { t: 'text', text: 'Normal' },
        { t: 'text', text: 'Tall', size: 'double-height' },
        { t: 'text', text: 'Double', size: 'double' },
      ],
      { dots: 576, charsPerLine: 48, itemLayout: 'columns', logo: null },
    );
    // 80 mm / 48 columns uses the larger 20 px body font (30 px line).
    expect(rows.map((row) => row.height)).toEqual([30, 45, 60]);
    const narrow = receiptRows(
      [
        { t: 'text', text: 'Normal' },
        { t: 'text', text: 'Tall', size: 'double-height' },
        { t: 'text', text: 'Double', size: 'double' },
      ],
      { dots: 384, charsPerLine: 32, itemLayout: 'stacked', logo: null },
    );
    expect(narrow.map((row) => row.height)).toEqual([24, 36, 48]);
  });

  it('reserves 2x height for Urdu rows and applies heading scale', () => {
    const rows = receiptRows(
      [
        { t: 'text', text: 'Normal' },
        { t: 'text', text: 'رسید' },
        { t: 'text', text: 'رسید', size: 'double-height' },
        { t: 'text', text: 'رسید', size: 'double' },
      ],
      { dots: 576, charsPerLine: 48, itemLayout: 'columns', logo: null },
    );
    expect(rows.map((row) => row.height)).toEqual([30, 40, 60, 80]);
  });

  it('draws double-height headings at 1.5x proportional size instead of stretching', async () => {
    const { doc, calls } = fakeCanvasDocument();
    const blocks: Block[] = [
      {
        t: 'text',
        text: 'Supreme Electronics',
        align: 'center',
        bold: true,
        size: 'double-height',
      },
      {
        t: 'pair',
        left: 'TOTAL',
        right: 'Rs 800',
        bold: true,
        size: 'double-height',
      },
    ];
    await renderReceiptCanvas(
      blocks,
      {
        dots: 384,
        charsPerLine: 32,
        itemLayout: 'stacked',
        logo: null,
        padding: 0,
      },
      doc,
    );
    expect(calls.map((call) => call.font)).toEqual([
      expect.stringContaining("700 24px 'Inter'"),
      expect.stringContaining("700 24px 'Inter'"),
      expect.stringContaining("700 24px 'Inter'"),
    ]);
    expect(calls.map((call) => call.text)).toEqual([
      'Supreme Electronics',
      'TOTAL',
      'Rs 800',
    ]);
  });

  it('draws the Urdu 80 mm header in name/qty/price/amount columns', async () => {
    const input = saleBasicInput();
    input.labels = urduReceiptLabels;
    const { doc, calls } = fakeCanvasDocument();
    await renderReceiptCanvas(
      buildSaleReceipt(input),
      {
        dots: 576,
        charsPerLine: 48,
        itemLayout: 'columns',
        logo: null,
        padding: 0,
      },
      doc,
    );
    const header = calls
      .filter((call) => ['چیز', 'قیمت', 'تعداد', 'رقم'].includes(call.text))
      .map((call) => [
        call.text,
        call.x,
        call.align,
        call.direction,
        call.maxWidth,
      ]);
    expect(header).toEqual([
      ['چیز', 0, 'left', 'rtl', 276],
      ['قیمت', 396, 'right', 'rtl', 120],
      ['تعداد', 456, 'right', 'rtl', 60],
      ['رقم', 576, 'right', 'rtl', 120],
    ]);
  });

  it('draws a QR as a scannable row, not as its payload text', () => {
    const rows = receiptRows(
      [{ t: 'qr', data: '01J0000000000000000000000A' }],
      { dots: 576, charsPerLine: 48, itemLayout: 'columns', logo: null },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'qr',
      data: '01J0000000000000000000000A',
    });
    expect(rows[0]?.height).toBeGreaterThan(100);
  });

  it('wraps a JPEG in a one-page PDF at paper width', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    const pdf = new TextDecoder('latin1').decode(
      jpegToPdf(jpeg, 608, 1200, 80),
    );
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('/MediaBox [0 0 226.77 447.58]');
    expect(pdf).toContain('/Width 608 /Height 1200');
    expect(pdf).toContain('/Length 7');
    const xref = Number(/startxref\n(\d+)/u.exec(pdf)?.[1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
    const off = Number(/0 6\n0000000000 65535 f \n(\d{10})/u.exec(pdf)?.[1]);
    expect(pdf.slice(off, off + 7)).toBe('1 0 obj');
  });
});
