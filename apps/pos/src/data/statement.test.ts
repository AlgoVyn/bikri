import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STATEMENT_ITEM_LABELS,
  statementCsvRows,
  statementItemLines,
} from './statement.ts';

describe('statement item lines', () => {
  it('uses the supplied localized templates for simple lines', () => {
    const item = { name: 'Cable', qtyMilli: 1500, unitPrice: 500, amount: 750 };
    expect(statementItemLines(item, DEFAULT_STATEMENT_ITEM_LABELS)).toEqual([
      'Cable × 1.5 · Rs 5 each — Rs 7.50',
    ]);
    expect(
      statementItemLines(item, {
        line: '{{name}} × {{qty}} · {{unitPrice}} har ek — {{amount}}',
        bundle: DEFAULT_STATEMENT_ITEM_LABELS.bundle,
        component: DEFAULT_STATEMENT_ITEM_LABELS.component,
      }),
    ).toEqual(['Cable × 1.5 · Rs 5 har ek — Rs 7.50']);
  });

  it('renders a simple line with the Urdu template', () => {
    expect(
      statementItemLines(
        { name: 'Cable', qtyMilli: 1000, unitPrice: 500, amount: 500 },
        {
          line: '{{name}} × {{qty}} · {{unitPrice}} فی عدد — {{amount}}',
          bundle: DEFAULT_STATEMENT_ITEM_LABELS.bundle,
          component: DEFAULT_STATEMENT_ITEM_LABELS.component,
        },
      ),
    ).toEqual(['Cable × 1 · Rs 5 فی عدد — Rs 5']);
  });

  it('renders one paid pack line and unpriced component quantities', () => {
    expect(
      statementItemLines(
        {
          name: 'Pack',
          qtyMilli: 2000,
          unitPrice: 2500,
          amount: 5000,
          bundleComponents: [
            { name: 'Two', qtyMilli: 2000 },
            { name: 'One', qtyMilli: 2000 },
          ],
        },
        DEFAULT_STATEMENT_ITEM_LABELS,
      ),
    ).toEqual(['Pack × 2 — Rs 50', '  Two × 2', '  One × 2']);
    expect(
      statementItemLines(
        {
          name: 'Pack',
          qtyMilli: 2000,
          unitPrice: 2500,
          amount: 5000,
          bundleComponents: [
            { name: 'Two', qtyMilli: 2000 },
            { name: 'One', qtyMilli: 2000 },
          ],
        },
        DEFAULT_STATEMENT_ITEM_LABELS,
        false,
      ),
    ).toEqual(['Pack × 2 — Rs 50']);
  });

  it('omits bundle components from statement CSV rows when the shop hides them', () => {
    const row = {
      date: '2026-10-27',
      description: 'Sale',
      debit: 5000,
      credit: 0,
      balance: 5000,
      items: [
        {
          name: 'Pack',
          qtyMilli: 2000,
          unitPrice: 2500,
          amount: 5000,
          bundleComponents: [
            { name: 'Two', qtyMilli: 2000 },
            { name: 'One', qtyMilli: 2000 },
          ],
        },
      ],
    };
    const shown = statementCsvRows(
      [row],
      'debit',
      'credit',
      DEFAULT_STATEMENT_ITEM_LABELS,
    );
    expect(shown).toContain('Two × 2');
    expect(shown).toContain('One × 2');
    const hidden = statementCsvRows(
      [row],
      'debit',
      'credit',
      DEFAULT_STATEMENT_ITEM_LABELS,
      false,
    );
    expect(hidden).toContain('Pack × 2 — Rs 50');
    expect(hidden).not.toContain('Two × 2');
    expect(hidden).not.toContain('One × 2');
  });
});
