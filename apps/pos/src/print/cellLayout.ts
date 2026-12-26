/** Canvas column boxes shared by the thermal raster and the shared picture. */
import { columnWidths, type LaidCell, lineNeedsRtl } from '@bikri/printer';

export type CellBox = {
  text: string;
  /** Left edge in receipt-local dots (0 is the printable left edge). */
  x: number;
  align: 'left' | 'right';
  /** Maximum drawn width for this column, in dots. */
  maxWidth: number;
  rtl: boolean;
};

type Box = (cells: readonly LaidCell[], index: number) => CellBox;

/**
 * Places a laid-out row in receipt order (name, qty, price, amount) regardless
 * of the line direction. HTML/preview use the same LTR grid; Urdu stays a
 * per-cell direction and font, never a reason to reverse the columns. Each cell
 * is bounded to its real column width so a wide Urdu cell cannot run into the
 * neighbouring column.
 */
export function cellBoxes(
  cells: readonly LaidCell[],
  dots: number,
  charsPerLine: number,
): CellBox[] {
  const width = Math.max(1, dots);
  const box: Box = (list, index) => {
    const text = list[index]?.text ?? '';
    return {
      text,
      x: 0,
      align: 'left',
      maxWidth: width,
      rtl: lineNeedsRtl(text),
    };
  };
  if (cells.length > 2) {
    const chars =
      Number.isInteger(charsPerLine) && charsPerLine >= 24 ? charsPerLine : 48;
    const widths = columnWidths(chars);
    const amountPx = (width * widths.amount) / chars;
    const qtyPx = (width * widths.qty) / chars;
    const pricePx = (width * widths.price) / chars;
    const totalColumns = cells.reduce((sum, cell) => sum + (cell.span ?? 1), 0);
    if (totalColumns >= 4) {
      if (cells[0]?.span === 2 && cells.length === 3) {
        // Bundle component: name spans item + price, qty sits under QTY.
        return [
          {
            ...box(cells, 0),
            maxWidth: Math.max(1, width - amountPx - qtyPx),
          },
          {
            ...box(cells, 1),
            x: width - amountPx,
            align: 'right',
            maxWidth: Math.max(1, qtyPx),
          },
          {
            ...box(cells, 2),
            x: width,
            align: 'right',
            maxWidth: Math.max(1, amountPx),
          },
        ];
      }
      return [
        {
          ...box(cells, 0),
          maxWidth: Math.max(1, width - amountPx - qtyPx - pricePx),
        },
        {
          ...box(cells, 1),
          x: width - amountPx - qtyPx,
          align: 'right',
          maxWidth: Math.max(1, pricePx),
        },
        {
          ...box(cells, 2),
          x: width - amountPx,
          align: 'right',
          maxWidth: Math.max(1, qtyPx),
        },
        {
          ...box(cells, 3),
          x: width,
          align: 'right',
          maxWidth: Math.max(1, amountPx),
        },
      ];
    }
    // Legacy three-cell rows (name/qty/amount) keep the original 5/15 grid.
    const legacyQtyPx = (width * 5) / chars;
    const legacyAmountPx = (width * 15) / chars;
    return [
      {
        ...box(cells, 0),
        maxWidth: Math.max(1, width - legacyAmountPx - legacyQtyPx),
      },
      {
        ...box(cells, 1),
        x: width - legacyAmountPx,
        align: 'right',
        maxWidth: Math.max(1, legacyQtyPx),
      },
      {
        ...box(cells, 2),
        x: width,
        align: 'right',
        maxWidth: Math.max(1, legacyAmountPx),
      },
    ];
  }
  if (cells.length === 1) return [{ ...box(cells, 0), maxWidth: width }];
  const chars =
    Number.isInteger(charsPerLine) && charsPerLine >= 24 ? charsPerLine : 48;
  // Reserve one character cell between the two columns; a fixed 60/40 split
  // squashed time stamps and names on 58 mm paper (PRT-M4).
  const gap = Math.max(4, Math.round(width / chars));
  const available = Math.max(2, width - gap);
  const weight = (text: string): number => {
    const count = [...text.trim()].length;
    return Math.max(1, Math.round(count * (lineNeedsRtl(text) ? 1.25 : 1)));
  };
  const leftWeight = weight(cells[0]?.text ?? '');
  const rightWeight = weight(cells[1]?.text ?? '');
  const leftWidth = Math.max(
    1,
    Math.min(
      available - 1,
      Math.round((available * leftWeight) / (leftWeight + rightWeight)),
    ),
  );
  return [
    { ...box(cells, 0), maxWidth: leftWidth },
    ...(cells.length > 1
      ? [
          {
            ...box(cells, 1),
            x: width,
            align: 'right' as const,
            maxWidth: Math.max(1, available - leftWidth),
          },
        ]
      : []),
  ];
}
