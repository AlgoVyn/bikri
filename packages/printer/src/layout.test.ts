import { describe, expect, it } from 'vitest';
import {
  columnWidths,
  formatColumnHeader,
  formatItemLines,
  formatPair,
  itemLayoutFor,
  layOut,
  paperRuler,
  receiptFontScale,
  receiptFontWidthFactor,
  renderReceiptText,
  resolvePaper,
  sanitizeInline,
  wrapText,
} from './layout.ts';

// 06 §10 layout.test.ts: long names wrap, amounts right-align, pair overflow, 24/32/40/42/48/69 widths.

const WIDTHS = [24, 32, 40, 42, 48, 69] as const;

const hasControl = (text: string): boolean =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });

describe('wrapText', () => {
  it('breaks on spaces and hard-breaks long tokens', () => {
    expect(wrapText('USB-C cable 1m braided', 10)).toEqual([
      'USB-C',
      'cable 1m',
      'braided',
    ]);
    expect(wrapText('ABCDEFGHIJKL', 5)).toEqual(['ABCDE', 'FGHIJ', 'KL']);
    expect(wrapText('', 5)).toEqual([]);
    expect(wrapText('Cable\t1m\r', 12)).toEqual(['Cable 1m']);
    expect(() => wrapText('x', 0)).toThrow();
    // A first word wider than the line must not break on its own indentation.
    expect(wrapText('  SUPERLONGWORD', 8)[0]).toBe('  SUPERL');
  });

  it('never splits a surrogate pair or an Urdu base letter from its mark', () => {
    const emoji = wrapText('😀😀😀', 2);
    expect(emoji.join('')).toBe('😀😀😀');
    expect(emoji.every((line) => !/^[\uD800-\uDFFF]$/u.test(line))).toBe(true);
    const urdu = wrapText('بَبَبَبَ', 2);
    expect(urdu.join('')).toBe('بَبَبَبَ');
    expect(urdu.every((line) => line.length % 2 === 0)).toBe(true);
  });

  it('uses the ASCII fast path with the same break and trim rules', () => {
    expect(wrapText('one two three four', 7)).toEqual([
      'one two',
      'three',
      'four',
    ]);
    expect(wrapText('a  b   c', 2)).toEqual(['a', 'b', 'c']);
    expect(wrapText('   ', 5)).toEqual([]);
    expect(wrapText('ABCDEF', 3)).toEqual(['ABC', 'DEF']);
    // Control characters become spaces before wrapping, including at the end.
    expect(wrapText('Cable\t1m\r', 12)).toEqual(['Cable 1m']);
  });
});

describe('sanitizeInline', () => {
  it('returns clean ASCII unchanged and replaces controls otherwise', () => {
    expect(sanitizeInline('USB-C cable 1m')).toBe('USB-C cable 1m');
    expect(sanitizeInline('a\tb\u007fc')).toBe('a b c');
    // Non-ASCII is never touched by the ASCII check.
    expect(sanitizeInline('چائے')).toBe('چائے');
  });
});

describe('formatPair', () => {
  it.each(WIDTHS)('right-aligns the value at %i columns', (w) => {
    const [line] = formatPair('TOTAL', 'Rs 40,400', w);
    expect(line).toHaveLength(w);
    expect(line?.startsWith('TOTAL ')).toBe(true);
    expect(line?.endsWith('Rs 40,400')).toBe(true);
  });

  it('moves the value to the next line, right-aligned, when it does not fit', () => {
    expect(
      formatPair('Customer', 'Muhammad Bilal Hussain Qureshi', 32),
    ).toEqual(['Customer', '  Muhammad Bilal Hussain Qureshi']);
    expect(formatPair('', 'Rs 5', 8)).toEqual(['    Rs 5']);
    expect(formatPair('Only label', '', 8)).toEqual(['Only', 'label']);
  });

  it('replaces control characters before the short-line fast path', () => {
    const [line] = formatPair('Cus\tomer', 'Rs\r5', 20);
    expect(line).toContain('Cus omer');
    expect(hasControl(line ?? '')).toBe(false);
    const header = formatColumnHeader(
      { item: 'IT\nEM', qty: 'Q\tTY', price: 'PR\rICE', amount: 'AM\rOUNT' },
      24,
    );
    expect(hasControl(header)).toBe(false);
    for (const line of formatItemLines(
      {
        name: 'Rice\tbag',
        qty: '1\r',
        price: '5\r',
        amount: 'Rs\n5',
        detail: 'line\nbreak',
        breakdown: '1\tx 5',
      },
      48,
      'columns',
    ))
      expect(hasControl(line)).toBe(false);
  });

  it('measures Urdu by grapheme, not UTF-16 code units', () => {
    // 3 graphemes, 6 code units: the pair still fits one 10-column line.
    const urdu = 'بَبَبَ';
    expect(formatPair('', urdu, 10)).toEqual([`${' '.repeat(7)}${urdu}`]);
    const [line] = formatPair('Total', urdu, 12);
    expect(line).toBe(`Total${' '.repeat(4)}${urdu}`);
  });
});

describe('visible line padding', () => {
  it('pads by grapheme width so Urdu centres on the printed column', () => {
    const out = renderReceiptText(
      [{ t: 'text', text: 'بَبَبَ', align: 'center' }],
      { charsPerLine: 10, itemLayout: 'stacked' },
    );
    expect(out).toBe(`   بَبَبَ    \n`);
  });
});

describe('pair layout', () => {
  it('lays a small pair at the Font B width, not the Font A width', () => {
    const laid = layOut(
      [
        {
          t: 'pair',
          left: 'Opening',
          right: 'Rs 500',
          size: 'small',
        },
      ],
      { charsPerLine: 48, itemLayout: 'columns' },
    );
    const line = laid.find((command) => command.kind === 'text');
    if (line?.kind !== 'text') throw new Error('no text line');
    expect(line.size).toBe('small');
    // Font B is 9 dots wide against Font A's 12: 48 → 64 columns.
    expect(line.text).toHaveLength(64);
    expect(line.text.startsWith('Opening ')).toBe(true);
    expect(line.text.endsWith('Rs 500')).toBe(true);
  });

  it('exposes pair and item columns for the HTML fallback', () => {
    const laid = layOut(
      [
        { t: 'pair', left: 'Balance', right: 'Rs 1,250' },
        {
          t: 'item',
          name: 'USB-C cable 1m',
          qty: '2',
          price: '450',
          amount: 'Rs 900',
        },
      ],
      { charsPerLine: 48, itemLayout: 'columns' },
    );
    const texts = laid.filter((command) => command.kind === 'text');
    expect(texts[0]?.cells).toEqual([
      { text: 'Balance' },
      { text: 'Rs 1,250', align: 'end' },
    ]);
    expect(texts[1]?.cells).toEqual([
      { text: 'USB-C cable 1m' },
      { text: '450', align: 'end' },
      { text: '2', align: 'end' },
      { text: 'Rs 900', align: 'end' },
    ]);
  });
});

describe('item columns (06 §4.1)', () => {
  it('uses name 1–23, price 24–33, qty 34–38, amount 39–48 at 48 columns', () => {
    expect(columnWidths(48)).toEqual({
      name: 23,
      qty: 5,
      price: 10,
      amount: 10,
    });
    const header = formatColumnHeader(
      { item: 'ITEM', qty: 'QTY', price: 'PRICE', amount: 'AMOUNT' },
      48,
    );
    expect(header).toHaveLength(48);
    expect(header.slice(28, 33)).toBe('PRICE');
    expect(header.slice(35, 38)).toBe('QTY');
    expect(header.slice(42)).toBe('AMOUNT');
    const first = formatItemLines(
      {
        name: 'USB-C cable 1m',
        qty: '2',
        price: '450',
        amount: 'Rs 900',
      },
      48,
      'columns',
    );
    expect(first).toHaveLength(1);
    expect(first[0]?.[37]).toBe('2');
    expect(first[0]?.slice(30, 33)).toBe('450');
    expect(first[0]?.slice(-6)).toBe('Rs 900');
    expect(first[0]).not.toContain(' x ');
  });

  it('spans the name over item + price for bundle components', () => {
    const [line] = formatItemLines(
      {
        name: '  Samsung Galaxy A15 128 GB',
        qty: '2',
        price: '',
        amount: '',
        spanPrice: true,
      },
      42,
      'columns',
    );
    expect(line).toBe('  Samsung Galaxy A15 128 GB    2          ');
    const laid = layOut(
      [
        {
          t: 'item',
          name: '  Galaxy A15',
          qty: '2',
          price: '',
          amount: '',
          spanPrice: true,
        },
      ],
      { charsPerLine: 42, itemLayout: 'columns' },
    );
    const text = laid.find((command) => command.kind === 'text');
    if (text?.kind !== 'text') throw new Error('no text line');
    expect(text.cells).toEqual([
      { text: '  Galaxy A15', span: 2 },
      { text: '2', align: 'end' },
      { text: '', align: 'end' },
    ]);
  });

  it('keeps an Urdu quantity in the qty column when its graphemes fit', () => {
    // 4 graphemes / 8 code units; the old .length check stacked the line.
    const qty = 'بَبَبَ';
    const [line] = formatItemLines(
      { name: 'Rice', qty, price: '5', amount: 'Rs 5' },
      48,
      'columns',
    );
    expect(line).toContain(qty);
    expect(line?.endsWith('Rs 5')).toBe(true);
  });

  it('stacks instead of truncating a quantity, price or amount that does not fit', () => {
    const lines = formatItemLines(
      {
        name: 'Rice bag',
        qty: '12.345',
        price: '1,00,000',
        amount: 'Rs 12,34,56,789.00',
        detail: 'Rs 1,00,000 each - less Rs 2,000',
      },
      48,
      'columns',
    );
    expect(lines.join('\n')).toContain('12.345');
    expect(lines.join('\n')).toContain('1,00,000');
    expect(lines.join('\n')).toContain('Rs 12,34,56,789.00');
    expect(lines.join('\n')).not.toContain('Rs 1,00,000 each');
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(48);
    const laid = layOut(
      [
        {
          t: 'item',
          name: 'Rice bag',
          qty: '12.345',
          price: '1,00,000',
          amount: 'Rs 12,34,56,789.00',
        },
      ],
      { charsPerLine: 48, itemLayout: 'columns' },
    );
    const pair = laid.find(
      (command) =>
        command.kind === 'text' &&
        command.cells !== undefined &&
        command.text.includes('12.345'),
    );
    if (pair?.kind !== 'text') throw new Error('no stacked pair line');
    expect(pair.text).toContain(' 12.345  1,00,000');
    expect(pair.cells).toEqual([
      { text: ' 12.345  1,00,000' },
      { text: 'Rs 12,34,56,789.00', align: 'end' },
    ]);
  });

  it('never prints the qty x price detail line in columns mode', () => {
    const lines = formatItemLines(
      {
        name: 'Rice bag',
        qty: '1',
        price: '1,000',
        amount: 'Rs 1,000',
        breakdown: ' 1 x 1,000 -2,000',
        detail: '1 x 1,000 -2,000',
      },
      48,
      'columns',
    );
    expect(lines).toHaveLength(1);
    expect(lines.join('\n')).toContain('1,000');
    expect(lines.join('\n')).not.toContain('1 x');
  });

  it('wraps a long name to at most 2 lines without a detail line', () => {
    const lines = formatItemLines(
      {
        name: 'Samsung Galaxy A15 4/128 Blue with official warranty card and box',
        qty: '1',
        price: '42,000',
        amount: 'Rs 40,000',
        detail: 'Rs 42,000 each - less Rs 2,000',
      },
      48,
      'columns',
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('42,000');
    expect(lines[0]?.endsWith('Rs 40,000')).toBe(true);
    expect(lines[1]?.endsWith('...')).toBe(true);
    expect(lines[1]?.length).toBeLessThanOrEqual(23);
    expect(lines.join('\n')).not.toContain('Rs 42,000 each');
  });

  it('truncates non-ASCII names and amounts without splitting surrogates', () => {
    const lines = formatItemLines(
      {
        name: `${'😀'.repeat(40)}`,
        qty: '1',
        price: '5',
        amount: 'Rs 5',
      },
      24,
      'columns',
    );
    for (const line of lines) {
      expect(line.isWellFormed()).toBe(true);
      expect([...line].length).toBeLessThanOrEqual(24);
    }
    expect(lines.some((line) => line.endsWith('...'))).toBe(true);
    const header = formatColumnHeader(
      { item: 'آئٹم', qty: '😀'.repeat(10), price: 'قیمت', amount: 'رقم' },
      24,
    );
    expect(header.isWellFormed()).toBe(true);
    expect([...header]).toHaveLength(24);
  });

  it('stacks name then breakdown/amount at 58 mm (06 §4.2)', () => {
    expect(
      formatItemLines(
        {
          name: 'Samsung A15 4/128 Blue',
          qty: '1',
          amount: 'Rs 40,000',
          breakdown: ' 1 x 42,000 -2,000',
        },
        32,
        'stacked',
      ),
    ).toEqual(['Samsung A15 4/128 Blue', ' 1 x 42,000 -2,000     Rs 40,000']);
  });

  it('chooses stacked below 40 columns and always on 44/58 mm', () => {
    expect(itemLayoutFor(32, 80)).toBe('stacked');
    expect(itemLayoutFor(42, 80)).toBe('columns');
    expect(columnWidths(42)).toEqual({
      name: 17,
      qty: 5,
      price: 10,
      amount: 10,
    });
    expect(itemLayoutFor(48, 58)).toBe('stacked');
    expect(
      resolvePaper({ paperMm: 80, charsPerLine: 42, dots: 512 }),
    ).toMatchObject({
      charsPerLine: 42,
      dots: 512,
      bytesPerRow: 64,
      itemLayout: 'columns',
    });
  });

  it('enlarges the thermal body font on 80 mm / 42+ column profiles', () => {
    expect(receiptFontWidthFactor(32)).toBe(0.75);
    expect(receiptFontWidthFactor(40)).toBe(0.75);
    expect(receiptFontWidthFactor(41)).toBe(0.75);
    expect(receiptFontWidthFactor(42)).toBe(0.6);
    expect(receiptFontWidthFactor(48)).toBe(0.6);
    expect(receiptFontWidthFactor(69)).toBe(0.6);
    expect(receiptFontScale(32)).toBe(1);
    expect(receiptFontScale(42)).toBeCloseTo(1.25, 5);
    expect(receiptFontScale(48)).toBeCloseTo(1.25, 5);
  });
});

describe('every supported width', () => {
  it.each(WIDTHS)('keeps every line within %i columns', (w) => {
    const text = renderReceiptText(
      [
        {
          t: 'text',
          text: 'Algovyn Mobiles and Electronics Hall Road',
          align: 'center',
          size: 'double',
        },
        { t: 'rule', char: '-' },
        { t: 'pair', left: 'Subtotal (3 items)', right: 'Rs 1,23,45,678.90' },
        {
          t: 'item',
          name: 'A very long product name that wraps',
          qty: '12.5',
          price: '987.65',
          amount: 'Rs 12,345.50',
        },
        { t: 'text', text: paperRuler(w) },
      ],
      { charsPerLine: w, itemLayout: itemLayoutFor(w, 80) },
    );
    for (const line of text.trimEnd().split('\n')) {
      expect(line.length, line).toBeLessThanOrEqual(w);
    }
    expect(text).toContain(paperRuler(w));
    expect(paperRuler(w)).toHaveLength(w);
  });

  it('wraps non-ASCII text into renderable lines instead of one clipped paragraph', () => {
    const laid = layOut(
      [
        {
          t: 'text',
          text: 'یہ ایک بہت لمبا اردو نام ہے جو کئی سطروں میں تقسیم ہونا چاہیے',
          align: 'center',
        },
      ],
      { charsPerLine: 32, itemLayout: 'stacked' },
    );
    const lines = laid
      .map((c) => (c.kind === 'text' ? c.text : ''))
      .filter(Boolean);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(20);
  });

  it('halves the width for double-size text', () => {
    const laid = layOut(
      [{ t: 'text', text: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', size: 'double' }],
      {
        charsPerLine: 32,
        itemLayout: 'stacked',
      },
    );
    expect(laid.map((c) => (c.kind === 'text' ? c.text : ''))).toEqual([
      'ABCDEFGHIJKLMNOP',
      'QRSTUVWXYZ',
    ]);
  });

  it('marks horizontal rules for solid rendering while keeping the text snapshot', () => {
    const laid = layOut(
      [
        { t: 'rule', char: '-' },
        { t: 'rule', char: '=' },
      ],
      { charsPerLine: 8, itemLayout: 'columns' },
    );
    expect(laid).toMatchObject([
      { kind: 'text', text: '--------', rule: '-' },
      { kind: 'text', text: '========', rule: '=' },
    ]);
  });

  it('fits an entry proportionally while keeping raw text wrapping', () => {
    const block = {
      t: 'entry' as const,
      left: '13/11/26 - Payment - Cash with extra reference',
      right: '-Rs 250',
      size: 'small' as const,
    };
    const raw = layOut([block], {
      charsPerLine: 32,
      itemLayout: 'stacked',
    });
    expect(raw.length).toBeGreaterThan(1);
    const proportional = layOut([block], {
      charsPerLine: 32,
      itemLayout: 'stacked',
      proportional: true,
    });
    expect(proportional).toHaveLength(1);
    expect(proportional[0]).toMatchObject({
      kind: 'text',
      cells: [
        { text: '13/11/26 - Payment - Cash with extra reference' },
        { text: '-Rs 250', align: 'end' },
      ],
    });
  });

  it('keeps cells on a one-line raw entry for raster fallback alignment', () => {
    const laid = layOut(
      [
        {
          t: 'entry',
          left: '13/11/26 - ادائیگی',
          right: '-Rs 250',
          size: 'small',
        },
      ],
      { charsPerLine: 32, itemLayout: 'stacked' },
    );
    expect(laid).toHaveLength(1);
    expect(laid[0]).toMatchObject({
      kind: 'text',
      cells: [
        { text: '13/11/26 - ادائیگی' },
        { text: '-Rs 250', align: 'end' },
      ],
    });
  });

  it('rejects bad feed counts and widths', () => {
    expect(() =>
      layOut([{ t: 'feed', lines: -1 }], {
        charsPerLine: 32,
        itemLayout: 'stacked',
      }),
    ).toThrow();
    expect(() =>
      layOut([], { charsPerLine: 0, itemLayout: 'stacked' }),
    ).toThrow();
  });
});
