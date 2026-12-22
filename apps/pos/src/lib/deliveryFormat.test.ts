import { describe, expect, it } from 'vitest';
import { shortDeliveryRef } from './deliveryFormat.ts';

describe('shortDeliveryRef', () => {
  it('keeps only the suffix of a generated delivery reference', () => {
    expect(shortDeliveryRef('BKR-20261221-K7M2Q9')).toBe('#K7M2Q9');
  });

  it('keeps a short supplier invoice number unchanged', () => {
    expect(shortDeliveryRef('SUP-552')).toBe('SUP-552');
  });

  it('shrinks long ids and references to their distinguishing tail', () => {
    expect(shortDeliveryRef('01MAC379QDCSGRHYF56B2ZMPRQ')).toBe('...6B2ZMPRQ');
    expect(shortDeliveryRef('LONG-DELIVERY-REFERENCE')).toBe('...EFERENCE');
  });

  it('shows a dash when the reference is blank', () => {
    expect(shortDeliveryRef('   ')).toBe('—');
  });
});
