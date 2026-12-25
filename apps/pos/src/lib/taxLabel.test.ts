import { describe, expect, it } from 'vitest';
import { DEFAULT_TAX_LABEL, shopTaxLabel } from './taxLabel.ts';

describe('shopTaxLabel', () => {
  it('upgrades only the legacy default and preserves custom labels', () => {
    expect(shopTaxLabel('Sales tax')).toBe('Sales Tax');
    expect(shopTaxLabel('GST')).toBe('GST');
    expect(shopTaxLabel('VAT (17%)')).toBe('VAT (17%)');
    expect(shopTaxLabel('Sales Tax')).toBe(DEFAULT_TAX_LABEL);
  });

  it('uses the provided fallback for a missing or blank label', () => {
    expect(shopTaxLabel(undefined)).toBe('Sales Tax');
    expect(shopTaxLabel('')).toBe('Sales Tax');
    expect(shopTaxLabel('', 'سیلز ٹیکس')).toBe('سیلز ٹیکس');
    expect(shopTaxLabel(null, 'Tax')).toBe('Tax');
  });
});
