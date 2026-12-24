import { describe, expect, it } from 'vitest';
import { previewBlocks } from '../print/ReceiptPreview.tsx';
import { parseTaxPercent, resumeStep } from './SetupWizard.tsx';

describe('setup draft resume (UI-C1)', () => {
  it('never resumes past the owner/PIN step because the PIN is not persisted', () => {
    expect(resumeStep(4)).toBe(2);
    expect(resumeStep(3)).toBe(2);
    expect(resumeStep(2)).toBe(2);
    expect(resumeStep(1)).toBe(1);
    expect(resumeStep(0)).toBe(0);
    expect(resumeStep(-3)).toBe(0);
    expect(resumeStep(Number.NaN)).toBe(0);
  });
});

describe('setup step 3 helpers', () => {
  it('parses tax percent to basis points (0–25, 2 decimals)', () => {
    expect(parseTaxPercent('17')).toBe(1700);
    expect(parseTaxPercent('17.5')).toBe(1750);
    expect(parseTaxPercent('۱۷')).toBe(1700);
    expect(parseTaxPercent('')).toBe(0);
    expect(parseTaxPercent('25')).toBe(2500);
    expect(parseTaxPercent('25.01')).toBeNull();
    expect(parseTaxPercent('1.234')).toBeNull();
    expect(parseTaxPercent('abc')).toBeNull();
  });

  it('previews a tax line only when tax is on, and always the Powered by line', () => {
    const base = {
      name: 'Shop',
      address: 'Hall Road',
      phone: '+923001234567',
      header: '',
      footer: 'Thanks',
      tax_rate_bp: 0,
      inclusive: false,
    };
    const text = (s: typeof base) => JSON.stringify(previewBlocks(s));
    expect(text(base)).not.toContain('Sales tax');
    expect(text({ ...base, tax_rate_bp: 1700 })).toContain('Sales tax 17%');
    expect(text({ ...base, tax_rate_bp: 1700, inclusive: true })).toContain(
      'Includes Sales tax 17%',
    );
    expect(previewBlocks(base).at(-1)).toEqual({
      t: 'text',
      text: 'Powered by AlgoVyn',
      align: 'center',
      size: 'small',
    });
  });

  it('shows or hides the sample bundle component with show_bundle_items', () => {
    const base = {
      name: 'Shop',
      address: 'Hall Road',
      phone: '+923001234567',
      header: '',
      footer: 'Thanks',
      tax_rate_bp: 0,
      inclusive: false,
    };
    const shown = JSON.stringify(previewBlocks(base));
    expect(shown).toContain('Starter Pack');
    expect(shown).toContain('Samsung A15 4/128');
    expect(shown).toContain('Subtotal (1 item)');
    const hidden = JSON.stringify(
      previewBlocks({ ...base, show_bundle_items: false }),
    );
    expect(hidden).toContain('Starter Pack');
    expect(hidden).not.toContain('Samsung A15 4/128');
    expect(hidden).toContain('Subtotal (1 item)');
  });

  it('includes the table header in both 80 mm and 58 mm previews', () => {
    const base = {
      name: 'Shop',
      address: 'Hall Road',
      phone: '+923001234567',
      header: '',
      footer: 'Thanks',
      tax_rate_bp: 0,
      inclusive: false,
    };
    const wide = previewBlocks(base);
    expect(
      wide.find((block) => block.t === 'text' && block.cells?.length === 3),
    ).toMatchObject({
      cells: [
        { text: 'ITEM' },
        { text: 'QTY', align: 'end' },
        { text: 'AMOUNT', align: 'end' },
      ],
    });
    const narrow = previewBlocks(base, 'en', 'stacked', 32);
    expect(narrow).toContainEqual({
      t: 'pair',
      left: 'ITEM',
      right: 'AMOUNT',
      bold: true,
    });
  });

  it('shows You saved and warranty in the preview only when enabled', () => {
    const base = {
      name: 'Shop',
      address: 'Hall Road',
      phone: '+923001234567',
      header: '',
      footer: 'Thanks',
      tax_rate_bp: 0,
      inclusive: false,
      show_you_saved: true,
      print_warranty: true,
    };
    const shown = previewBlocks(base);
    expect(shown).toContainEqual({
      t: 'pair',
      left: 'You saved',
      right: 'Rs 2,000',
    });
    expect(
      shown.some(
        (block) => block.t === 'text' && block.text.startsWith('Warranty: '),
      ),
    ).toBe(true);
    const hidden = previewBlocks({
      ...base,
      show_you_saved: false,
      print_warranty: false,
    });
    expect(
      hidden.some((block) => block.t === 'pair' && block.left === 'You saved'),
    ).toBe(false);
    expect(
      hidden.some(
        (block) => block.t === 'text' && block.text.startsWith('Warranty: '),
      ),
    ).toBe(false);
    const hiddenBundle = previewBlocks({
      ...base,
      show_bundle_items: false,
      print_warranty: true,
    });
    expect(
      hiddenBundle.some(
        (block) => block.t === 'text' && block.text.startsWith('Warranty: '),
      ),
    ).toBe(true);
  });

  it('drops the bold bundle header when bundle items are hidden', () => {
    const base = {
      name: 'Shop',
      address: 'Hall Road',
      phone: '+923001234567',
      header: '',
      footer: 'Thanks',
      tax_rate_bp: 0,
      inclusive: false,
    };
    const bundle = (blocks: ReturnType<typeof previewBlocks>) =>
      blocks.find(
        (block) => block.t === 'item' && block.name === 'Starter Pack',
      );
    expect(bundle(previewBlocks(base))).toMatchObject({ bold: true });
    expect(
      bundle(previewBlocks({ ...base, show_bundle_items: false })),
    ).toMatchObject({ bold: false });
  });
});
