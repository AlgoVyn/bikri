import { describe, expect, it } from 'vitest';
import { cellBoxes } from './cellLayout.ts';

describe('canvas cell layout (PRT-M1)', () => {
  it('keeps one LTR name/price/qty/amount order for a mixed English/Urdu row', () => {
    const boxes = cellBoxes(
      [
        { text: 'کیبل 1m' },
        { text: '450', align: 'end' },
        { text: '2', align: 'end' },
        { text: '900', align: 'end' },
      ],
      576,
      48,
    );
    expect(boxes).toEqual([
      { text: 'کیبل 1m', x: 0, align: 'left', maxWidth: 276, rtl: true },
      { text: '450', x: 396, align: 'right', maxWidth: 120, rtl: false },
      { text: '2', x: 456, align: 'right', maxWidth: 60, rtl: false },
      { text: '900', x: 576, align: 'right', maxWidth: 120, rtl: false },
    ]);
    // The columns never reverse: Urdu is a per-cell direction, not a row flip.
    expect(boxes.map((box) => box.x)).toEqual([0, 396, 456, 576]);
  });

  it('keeps the same order when every header cell is Urdu', () => {
    const boxes = cellBoxes(
      [
        { text: 'چیز' },
        { text: 'قیمت', align: 'end' },
        { text: 'تعداد', align: 'end' },
        { text: 'رقم', align: 'end' },
      ],
      576,
      48,
    );
    expect(boxes.map((box) => box.text)).toEqual([
      'چیز',
      'قیمت',
      'تعداد',
      'رقم',
    ]);
    expect(boxes.map((box) => box.rtl)).toEqual([true, true, true, true]);
    expect(boxes.map((box) => box.x)).toEqual([0, 396, 456, 576]);
    expect(boxes.map((box) => box.maxWidth)).toEqual([276, 120, 60, 120]);
  });

  it('spans a bundle component name over item + price and puts qty under QTY', () => {
    const boxes = cellBoxes(
      [
        { text: '  Galaxy A15', span: 2 },
        { text: '2', align: 'end' },
        { text: '', align: 'end' },
      ],
      576,
      48,
    );
    expect(boxes.map((box) => box.x)).toEqual([0, 456, 576]);
    expect(boxes.map((box) => box.maxWidth)).toEqual([396, 60, 120]);
    expect(boxes.map((box) => box.align)).toEqual(['left', 'right', 'right']);
  });

  it('keeps the legacy three-cell row geometry for older callers', () => {
    const boxes = cellBoxes(
      [
        { text: 'Tea' },
        { text: '1', align: 'end' },
        { text: '50', align: 'end' },
      ],
      576,
      48,
    );
    expect(boxes.map((box) => box.x)).toEqual([0, 396, 576]);
    expect(boxes.map((box) => box.maxWidth)).toEqual([336, 60, 180]);
  });

  it('gives a single cell the whole printable width', () => {
    expect(cellBoxes([{ text: 'Total' }], 384, 32)).toEqual([
      { text: 'Total', x: 0, align: 'left', maxWidth: 384, rtl: false },
    ]);
  });

  it('bounds a two-cell pair row to the printable width', () => {
    expect(
      cellBoxes(
        [{ text: 'کل بیلنس' }, { text: 'Rs 1,250', align: 'end' }],
        384,
        32,
      ),
    ).toEqual([
      { text: 'کل بیلنس', x: 0, align: 'left', maxWidth: 207, rtl: true },
      {
        text: 'Rs 1,250',
        x: 384,
        align: 'right',
        maxWidth: 165,
        rtl: false,
      },
    ]);
  });
});
