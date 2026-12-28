import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createFakeRasterRenderer } from './fakeRaster.ts';
import { toHexLines } from './golden.ts';
import {
  type Block,
  buildRefundReceipt,
  buildSaleReceipt,
  buildTestPrint,
  type EncodeOptions,
  encodeEscPos,
  encodeGsV0,
  packMono,
  type RasterSource,
  renderReceiptText,
  resolvePaper,
} from './index.ts';
import { saleBasicInput } from './templates/saleBasicFixture.ts';

// 06 §10: byte-exact goldens for sale-basic at 80 and 58 mm, plus an Urdu (all-raster) receipt.
// Regenerate deliberately with UPDATE_GOLDEN=1 and review the diff.

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, '..', 'golden');
const FIXTURE = join(
  HERE,
  '..',
  '..',
  '..',
  'e2e',
  'fixtures',
  'sale-basic.json',
);
const UPDATE = process.env.UPDATE_GOLDEN === '1';

type SaleBasicFixture = {
  receipt_input: ReturnType<typeof saleBasicInput>;
  expected: { total: number; paid_total: number; change_given: number };
  receipt_text: { '80': string; '58': string };
};

function fixture(): SaleBasicFixture {
  return JSON.parse(readFileSync(FIXTURE, 'utf8')) as SaleBasicFixture;
}

function golden(name: string, actual: string): void {
  const path = join(GOLDEN, name);
  if (UPDATE || !existsSync(path)) {
    if (!UPDATE)
      throw new Error(`missing golden ${name}; run with UPDATE_GOLDEN=1`);
    writeFileSync(path, actual);
  }
  expect(actual, name).toBe(readFileSync(path, 'utf8'));
}

/** A deterministic 120×40 greyscale "logo": diagonal gradient with a dark border. */
function testLogo(): RasterSource {
  const width = 120;
  const height = 40;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const border = x < 2 || y < 2 || x >= width - 2 || y >= height - 2;
      data[y * width + x] = border
        ? 0
        : Math.round(((x + y) / (width + height)) * 255);
    }
  }
  return { width, height, data, format: 'gray' };
}

function encodeSale(
  mm: 58 | 80,
  extra: Partial<EncodeOptions> = {},
): Uint8Array {
  const paper = resolvePaper({ paperMm: mm });
  const blocks = buildSaleReceipt(saleBasicInput(), { paperMm: mm });
  return encodeEscPos(blocks, {
    charsPerLine: paper.charsPerLine,
    dots: paper.dots,
    leftMarginDots: paper.leftMarginDots,
    itemLayout: paper.itemLayout,
    logo: testLogo(),
    renderer: createFakeRasterRenderer(),
    ...extra,
  });
}

function hex(bytes: Uint8Array): string {
  return toHexLines(bytes).replace(/\n/g, ' ').trim();
}

function indexOf(haystack: Uint8Array, needle: number[]): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

describe('raster cells', () => {
  it('passes pair cells to the raster renderer', () => {
    const seen: unknown[] = [];
    const base = createFakeRasterRenderer();
    const renderer = {
      renderLine(
        text: string,
        options: Parameters<typeof base.renderLine>[1],
      ): RasterSource {
        seen.push(options.cells);
        return base.renderLine(text, options);
      },
    };
    const blocks: Block[] = [
      { t: 'pair', left: 'Total', right: '100' },
      { t: 'item', name: 'Tea', qty: '1', price: '50', amount: '50' },
    ];
    encodeEscPos(blocks, {
      charsPerLine: 32,
      dots: 384,
      leftMarginDots: 0,
      itemLayout: 'columns',
      language: 'ur',
      renderer,
    });
    expect(
      seen.some((cells) => Array.isArray(cells) && cells.length === 2),
    ).toBe(true);
    expect(
      seen.some((cells) => Array.isArray(cells) && cells.length === 4),
    ).toBe(true);
  });
});

describe('statement entry layout', () => {
  it('uses proportional wrapping whenever text is rasterised', () => {
    const seen: string[] = [];
    const base = createFakeRasterRenderer();
    const renderer = {
      renderLine(
        text: string,
        options: Parameters<typeof base.renderLine>[1],
      ): RasterSource {
        seen.push(text);
        return base.renderLine(text, options);
      },
    };
    const blocks: Block[] = [
      {
        t: 'entry',
        left: '13/11/26 - Payment - Cash with extra reference',
        right: '-Rs 250',
      },
    ];
    encodeEscPos(blocks, { charsPerLine: 48, dots: 576, renderer });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('Cash with extra reference');
    expect(seen[0]).toContain('-Rs 250');
  });

  it('keeps monospace wrapping when raster text is disabled', () => {
    const blocks: Block[] = [
      {
        t: 'entry',
        left: '13/11/26 - Payment - Cash with extra reference',
        right: '-Rs 250',
      },
    ];
    const bytes = encodeEscPos(blocks, {
      charsPerLine: 48,
      dots: 576,
      rasterText: false,
    });
    const text = [...bytes].map((b) => String.fromCharCode(b)).join('');
    // The non-proportional 48-column layout wraps the long entry over two
    // text-mode lines instead of fitting it on one proportional row.
    expect(text).not.toContain(
      '13/11/26 - Payment - Cash with extra reference',
    );
    expect(text).toContain('13/11/26 - Payment - Cash with extra');
    expect(text).toContain('reference');
  });
});

describe('raster profile width', () => {
  it('passes the base printer columns alongside the size-adjusted grid', () => {
    const seen: { charsPerLine?: number; baseCharsPerLine?: number }[] = [];
    const base = createFakeRasterRenderer();
    const renderer = {
      renderLine(
        text: string,
        options: Parameters<typeof base.renderLine>[1],
      ): RasterSource {
        seen.push({
          charsPerLine: options.charsPerLine,
          baseCharsPerLine: options.baseCharsPerLine,
        });
        return base.renderLine(text, options);
      },
    };
    encodeEscPos(
      [
        { t: 'text', text: 'Powered by AlgoVyn', size: 'small' },
        { t: 'text', text: 'TOTAL', size: 'double' },
      ],
      { charsPerLine: 48, dots: 576, renderer },
    );
    expect(seen).toEqual([
      { charsPerLine: 64, baseCharsPerLine: 48 },
      { charsPerLine: 24, baseCharsPerLine: 48 },
    ]);
  });
});

describe('sale-basic fixture (e2e/fixtures/sale-basic.json)', () => {
  it('matches the template input and the T2 totals (07 §3.3)', () => {
    const f = fixture();
    expect(saleBasicInput()).toEqual(f.receipt_input);
    expect(f.expected).toEqual({
      total: 4_300_000,
      paid_total: 4_300_000,
      change_given: 700_000,
    });
  });

  for (const mm of [80, 58] as const) {
    it(`renders the ${mm} mm text exactly as the fixture snapshot`, () => {
      const paper = resolvePaper({ paperMm: mm });
      const text = renderReceiptText(
        buildSaleReceipt(saleBasicInput(), { paperMm: mm }),
        paper,
      );
      expect(text).toBe(fixture().receipt_text[String(mm) as '80' | '58']);
      for (const line of text.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(paper.charsPerLine);
      }
    });
  }
});

describe('ESC/POS goldens', () => {
  it('sale-basic 80 mm', () => {
    golden('sale-basic-80.hex', toHexLines(encodeSale(80)));
  });

  it('sale-basic 58 mm', () => {
    golden('sale-basic-58.hex', toHexLines(encodeSale(58)));
  });

  it('sale-basic 80 mm in Urdu mode: every text line is a raster (06 §6)', () => {
    const bytes = encodeSale(80, { language: 'ur' });
    golden('sale-basic-ur-80.hex', toHexLines(bytes));
    // No printable ASCII text runs: only commands and GS v 0 bands.
    expect(
      indexOf(
        bytes,
        [...'INV-A-1042'].map((c) => c.charCodeAt(0)),
      ),
    ).toBe(-1);
    expect(indexOf(bytes, [0x1d, 0x76, 0x30, 0x00, 72, 0])).toBeGreaterThan(0);
  });

  it('test print 80 mm', () => {
    const blocks = buildTestPrint({ charsPerLine: 48 });
    const bytes = encodeEscPos(blocks, {
      charsPerLine: 48,
      dots: 576,
      renderer: createFakeRasterRenderer(),
    });
    golden('test-print-80.hex', toHexLines(bytes));
  });
});

describe('ESC/POS commands (06 §3)', () => {
  const sale80 = encodeSale(80);

  it('starts with initialise, PC437, 1.5x line spacing, the centred margin and the configured width', () => {
    expect(hex(sale80.subarray(0, 16))).toBe(
      '1b 40 1b 74 00 1b 33 24 1d 4c 00 00 1d 57 40 02',
    );
    expect(hex(encodeSale(58).subarray(0, 16))).toBe(
      '1b 40 1b 74 00 1b 33 24 1d 4c 00 00 1d 57 80 01',
    );
  });

  it('centres a 58 mm print area on 80 mm paper with a 96-dot margin', () => {
    const paper = resolvePaper({ paperMm: 80, charsPerLine: 32, dots: 384 });
    expect(paper.paperDots).toBe(576);
    expect(paper.leftMarginDots).toBe(96);
    const bytes = encodeEscPos(
      buildSaleReceipt(saleBasicInput(), {
        paperMm: 80,
        charsPerLine: 32,
        dots: 384,
      }),
      {
        charsPerLine: 32,
        dots: 384,
        leftMarginDots: paper.leftMarginDots,
        itemLayout: paper.itemLayout,
        renderer: createFakeRasterRenderer(),
      },
    );
    expect(hex(bytes.subarray(0, 16))).toBe(
      '1b 40 1b 74 00 1b 33 24 1d 4c 60 00 1d 57 80 01',
    );
  });

  it('centres a 24-column print area on 80 mm paper with a 144-dot margin', () => {
    const paper = resolvePaper({ paperMm: 80, charsPerLine: 24, dots: 288 });
    expect(paper.paperDots).toBe(576);
    expect(paper.leftMarginDots).toBe(144);
    const bytes = encodeEscPos(
      buildSaleReceipt(saleBasicInput(), {
        paperMm: 80,
        charsPerLine: 24,
        dots: 288,
      }),
      {
        charsPerLine: 24,
        dots: 288,
        leftMarginDots: paper.leftMarginDots,
        itemLayout: paper.itemLayout,
        renderer: createFakeRasterRenderer(),
      },
    );
    expect(hex(bytes.subarray(0, 16))).toBe(
      '1b 40 1b 74 00 1b 33 24 1d 4c 90 00 1d 57 20 01',
    );
  });

  it('prints "Powered by AlgoVyn" as the last small raster row before feed 3 (06 §4.4)', () => {
    for (const [bytes, widthBytes] of [
      [sale80, 72],
      [encodeSale(58), 48],
    ] as const) {
      expect(indexOf(bytes, [0x1b, 0x4d, 0x01])).toBe(-1);
      const feed = indexOf(bytes, [0x1b, 0x64, 0x03]);
      // The fake renderer draws small lines 6 rows tall.
      const footer = [0x1d, 0x76, 0x30, 0x00, widthBytes, 0, 6, 0];
      const at = indexOf(bytes, footer);
      expect(at).toBeGreaterThan(0);
      expect(at + footer.length + widthBytes * 6).toBe(feed);
    }
  });

  it('draws the Powered by line as the last raster row on Urdu receipts, never as Font B text', () => {
    const bytes = encodeSale(80, { language: 'ur' });
    expect(indexOf(bytes, [0x1b, 0x4d, 0x01])).toBe(-1);
    const feed = indexOf(bytes, [0x1b, 0x64, 0x03]);
    // Last GS v 0 before the feed: 72 bytes wide, 6 rows (the fake renderer's 70 % "small").
    const header = [0x1d, 0x76, 0x30, 0x00, 72, 0, 6, 0];
    const at = indexOf(bytes, header);
    expect(at).toBeGreaterThan(0);
    expect(at + header.length + 72 * 6).toBe(feed);
  });

  it('ends with feed 3, partial cut and drawer pin 2', () => {
    expect(hex(sale80.subarray(sale80.length - 12))).toBe(
      '1b 64 03 1d 56 42 00 1b 70 00 19 fa',
    );
  });

  it('prints the logo as GS v 0 at 72 bytes per row on 80 mm and 48 on 58 mm', () => {
    expect(indexOf(sale80, [0x1d, 0x76, 0x30, 0x00, 72, 0])).toBeGreaterThan(0);
    expect(
      indexOf(encodeSale(58), [0x1d, 0x76, 0x30, 0x00, 48, 0]),
    ).toBeGreaterThan(0);
  });

  it('draws rules as solid full-width raster lines, not ASCII dashes', () => {
    const bytes = encodeEscPos(
      [
        { t: 'rule', char: '-' },
        { t: 'rule', char: '=' },
      ],
      { charsPerLine: 48, dots: 576, cut: 'none' },
    );
    const start = indexOf(bytes, [0x1d, 0x76, 0x30, 0x00, 72, 0, 2, 0]);
    expect(start).toBe(16);
    // Two solid rows across all 72 bytes, then a one-line feed.
    expect(
      bytes.slice(start + 8, start + 8 + 144).every((b) => b === 0xff),
    ).toBe(true);
    expect(hex(bytes.subarray(start + 8 + 144, start + 8 + 144 + 3))).toBe(
      '1b 64 01',
    );
    const double = indexOf(bytes, [0x1d, 0x76, 0x30, 0x00, 72, 0, 4, 0]);
    expect(double).toBeGreaterThan(start);
    expect(
      indexOf(
        bytes,
        [...'---'].map((c) => c.charCodeAt(0)),
      ),
    ).toBe(-1);
  });

  it('falls back to PC437 box-drawing rules for rasterless printers', () => {
    const bytes = encodeEscPos(
      [
        { t: 'rule', char: '-' },
        { t: 'rule', char: '=' },
      ],
      { charsPerLine: 32, dots: 384, cut: 'none', raster: false },
    );
    expect(indexOf(bytes, [0x1d, 0x76, 0x30])).toBe(-1);
    expect(hex(bytes.subarray(16, 16 + 33))).toBe(
      `${Array.from({ length: 32 }, () => 'c4').join(' ')} 0a`,
    );
    expect(hex(bytes.subarray(16 + 33, 16 + 66 + 1))).toBe(
      `${Array.from({ length: 32 }, () => 'cd').join(' ')} 0a`,
    );
  });

  it('writes multi-band images directly with the encodeGsV0 bytes (M17.1)', () => {
    const source: RasterSource = {
      width: 8,
      height: 600,
      data: Uint8Array.from({ length: 8 * 600 }, (_, i) =>
        Math.floor(i / 8) % 2 === 0 ? 0 : 255,
      ),
      format: 'gray',
    };
    const bytes = encodeEscPos([{ t: 'image', source }], {
      charsPerLine: 48,
      dots: 8,
    });
    // 16 bytes of init/code-page/line-spacing/margin/width precede the raster.
    expect([...bytes.subarray(16)]).toEqual([
      ...encodeGsV0(packMono(source, 'threshold')),
    ]);
  });

  it('honours drawer pin 5, full cut and no cut', () => {
    const pin5 = encodeSale(80, { drawerPin: 5 });
    expect(hex(pin5.subarray(pin5.length - 5))).toBe('1b 70 01 19 fa');
    expect(
      indexOf(encodeSale(80, { cut: 'full' }), [0x1d, 0x56, 0x41, 0x00]),
    ).toBeGreaterThan(0);
    const none = encodeSale(80, { cut: 'none' });
    expect(indexOf(none, [0x1d, 0x56])).toBe(-1);
  });

  it('omits the drawer when the sale has no cash', () => {
    const input = saleBasicInput();
    input.payments = [
      { method: 'card', amount: input.sale.total, reference: '1234' },
    ];
    input.sale.cashTendered = 0;
    input.sale.changeGiven = 0;
    const blocks = buildSaleReceipt(input, { paperMm: 80 });
    expect(blocks.some((b) => b.t === 'drawer')).toBe(false);
  });

  it('encodes QR model 2, module size, level M, store and print', () => {
    const bytes = encodeEscPos([{ t: 'qr', data: 'abc' }], {
      charsPerLine: 48,
      dots: 576,
    });
    expect(hex(bytes.subarray(16))).toBe(
      [
        '1b 61 01',
        '1d 28 6b 04 00 31 41 32 00',
        '1d 28 6b 03 00 31 43 06',
        '1d 28 6b 03 00 31 45 31',
        '1d 28 6b 06 00 31 50 30 61 62 63',
        '1d 28 6b 03 00 31 51 30',
      ].join(' '),
    );
    const small = encodeEscPos([{ t: 'qr', data: 'abc' }], {
      charsPerLine: 32,
      dots: 384,
    });
    expect(
      indexOf(small, [0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x04]),
    ).toBeGreaterThan(0);
  });

  it('rasterises English text by default so the printer matches the Inter preview', () => {
    const seen: string[] = [];
    const base = createFakeRasterRenderer();
    const renderer = {
      renderLine(
        text: string,
        options: Parameters<typeof base.renderLine>[1],
      ): RasterSource {
        seen.push(text);
        return base.renderLine(text, options);
      },
    };
    const bytes = encodeEscPos(
      [{ t: 'text', text: 'SALE RECEIPT', bold: true, size: 'double' }],
      { charsPerLine: 48, dots: 576, renderer },
    );
    expect(seen).toEqual(['SALE RECEIPT']);
    // Blank bottom rows are trimmed, so the double-size fake glyph band is 7 rows.
    expect(indexOf(bytes, [0x1d, 0x76, 0x30, 0x00, 72, 0, 7, 0])).toBe(16);
    expect(
      indexOf(
        bytes,
        [...'SALE RECEIPT'].map((c) => c.charCodeAt(0)),
      ),
    ).toBe(-1);
  });

  it('trims blank raster rows and carries them as ESC J dot feeds', () => {
    const blank: RasterSource = {
      width: 576,
      height: 8,
      data: new Uint8Array(576 * 8).fill(255),
      format: 'gray',
    };
    const onlyBlank = encodeEscPos([{ t: 'text', text: 'A' }], {
      charsPerLine: 48,
      dots: 576,
      renderer: { renderLine: () => blank },
    });
    expect(indexOf(onlyBlank, [0x1d, 0x76, 0x30, 0x00])).toBe(-1);
    expect(indexOf(onlyBlank, [0x1b, 0x4a, 8])).toBeGreaterThan(0);

    const padded: RasterSource = {
      width: 576,
      height: 16,
      data: new Uint8Array(576 * 16).fill(255),
      format: 'gray',
    };
    padded.data[8 * 576 + 3] = 0;
    const trimmed = encodeEscPos([{ t: 'text', text: 'A' }], {
      charsPerLine: 48,
      dots: 576,
      renderer: { renderLine: () => padded },
    });
    expect(indexOf(trimmed, [0x1b, 0x4a, 7])).toBeGreaterThan(0);
    expect(indexOf(trimmed, [0x1b, 0x4a, 8])).toBeGreaterThan(0);
    expect(
      indexOf(trimmed, [0x1d, 0x76, 0x30, 0x00, 72, 0, 1, 0]),
    ).toBeGreaterThan(0);
  });

  it('handles style changes, large buffers and invalid option guards', () => {
    const styled = encodeEscPos(
      [
        { t: 'text', text: 'Right', size: 'double-height', align: 'right' },
        { t: 'text', text: 'Small', size: 'small' },
        { t: 'text', text: 'x'.repeat(5000), nowrap: true },
      ],
      { charsPerLine: 48, dots: 576, raster: false, rasterText: false },
    );
    expect(styled.length).toBeGreaterThan(5000);
    expect(() =>
      encodeEscPos([{ t: 'text', text: 'چ' }], {
        charsPerLine: 48,
        dots: 576,
        raster: false,
        rasterText: false,
      }),
    ).toThrow(/non-ASCII/);
    expect(() =>
      encodeEscPos([{ t: 'text', text: 'Hi' }], {
        charsPerLine: 48,
        dots: 576,
        leftMarginDots: -1,
      }),
    ).toThrow(/leftMarginDots/);
    expect(() =>
      encodeEscPos([{ t: 'text', text: 'Hi' }], {
        charsPerLine: 48,
        dots: 576,
        leftMarginDots: 0x10000,
      }),
    ).toThrow(/leftMarginDots/);
  });

  it('keeps ASCII lines in text mode when rasterText is off while rules stay raster', () => {
    const seen: string[] = [];
    const base = createFakeRasterRenderer();
    const renderer = {
      renderLine(
        text: string,
        options: Parameters<typeof base.renderLine>[1],
      ): RasterSource {
        seen.push(text);
        return base.renderLine(text, options);
      },
    };
    const bytes = encodeEscPos(
      [
        { t: 'rule', char: '-' },
        { t: 'text', text: 'SALE RECEIPT', bold: true },
        { t: 'text', text: 'چائے' },
      ],
      { charsPerLine: 48, dots: 576, renderer, rasterText: false },
    );
    const text = [...bytes].map((b) => String.fromCharCode(b)).join('');
    expect(text).toContain('SALE RECEIPT');
    expect(seen).toEqual(['چائے']);
    expect(indexOf(bytes, [0x1d, 0x76, 0x30, 0x00, 72, 0, 2, 0])).toBe(16);
  });

  it('switches bold and size only when they change in rasterless text mode', () => {
    const blocks: Block[] = [
      { t: 'text', text: 'A', bold: true, size: 'double', align: 'center' },
      { t: 'text', text: 'B', bold: true, size: 'double', align: 'center' },
      { t: 'text', text: 'C' },
    ];
    const bytes = encodeEscPos(blocks, {
      charsPerLine: 48,
      dots: 576,
      raster: false,
    });
    expect(hex(bytes)).toBe(
      '1b 40 1b 74 00 1b 33 24 1d 4c 00 00 1d 57 40 02 1b 61 01 1b 45 01 1d 21 11 1b 33 48 41 0a 42 0a 1b 61 00 1b 45 00 1d 21 00 1b 33 24 43 0a',
    );
  });

  it('rasterises a non-ASCII line in place in English mode and needs a renderer for it', () => {
    const blocks: Block[] = [{ t: 'text', text: 'Chai چائے' }];
    expect(() => encodeEscPos(blocks, { charsPerLine: 48, dots: 576 })).toThrow(
      /RasterRenderer/,
    );
    const bytes = encodeEscPos(blocks, {
      charsPerLine: 48,
      dots: 576,
      renderer: createFakeRasterRenderer(),
    });
    expect(indexOf(bytes, [0x1d, 0x76, 0x30, 0x00, 72, 0, 8, 0])).toBe(16);
  });

  it('builds a refund receipt without money-back rows when nothing is paid back', () => {
    const shop = saleBasicInput().shop;
    const blocks = buildRefundReceipt(
      {
        shop,
        staffName: 'Adnan',
        customerName: 'Bilal Hussain',
        originalInvoiceNo: 'INV-A-1042',
        originalCreatedAt: Date.parse('2026-10-27T09:05:00.000Z'),
        refundCreatedAt: Date.parse('2026-10-28T09:05:00.000Z'),
        lines: [{ name: 'Earbuds', qtyMilli: 1000, amount: 350_000 }],
        exactAmount: 350_000,
        rounding: 0,
        amount: 0,
        method: null,
        udhaarPart: 350_000,
        khataBalancePaisa: 0,
        reason: 'Faulty',
      },
      { paperMm: 80 },
    );
    const text = renderReceiptText(blocks, resolvePaper({ paperMm: 80 }));
    expect(text).toContain('REFUND RECEIPT');
    expect(text).toContain('Taken Off Ledger');
    expect(text).not.toContain('Paid Back');
    expect(blocks.some((b) => b.t === 'drawer')).toBe(false);
  });
});
