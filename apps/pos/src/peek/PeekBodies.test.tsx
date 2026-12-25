import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadArea } from '../i18n/areaLoader.ts';
import { initI18n } from '../i18n/i18n.ts';
import type { ProductPeekData } from './data.ts';
import { ProductPeekBody } from './PeekBodies.tsx';

const data: ProductPeekData = {
  product: {
    id: 'p1',
    name_en: 'Type-C cable 1 m white',
    created_at: 0,
    updated_at: 0,
    deleted_at: null,
    rev: 1,
  },
  category: null,
  onHand: 9000,
  // Current catalogue price; the bill below was sold at a lower price.
  price: 149900,
  cost: 110000,
  margin: null,
  minStock: 0,
  unit: 'pc',
  timeZone: 'Asia/Karachi',
  today: '2026-10-27',
  lastSale: null,
  lastDelivery: null,
  history: [
    {
      id: 'm-sale',
      date: '2026-10-27',
      reasonCode: 'sale',
      qtyMilli: -2000,
      balanceAfter: 9000,
      billInvoice: 'A-A-1',
      billDate: '2026-10-27',
      billBranchId: 'br-1',
      soldPrice: 120000,
    },
    {
      id: 'm-refund',
      date: '2026-10-27',
      reasonCode: 'refund_return',
      qtyMilli: 1000,
      balanceAfter: 11000,
      billInvoice: 'A-A-1',
      billDate: '2026-10-27',
      billBranchId: 'br-1',
      soldPrice: 120000,
    },
    {
      id: 'm-opening',
      date: '2026-10-20',
      reasonCode: 'opening',
      qtyMilli: 20000,
      balanceAfter: 12000,
      billInvoice: null,
      billDate: null,
      billBranchId: null,
      soldPrice: null,
    },
  ],
  hasMoreHistory: false,
};

describe('ProductPeekBody stock history', () => {
  beforeEach(async () => {
    await initI18n('en');
    await loadArea('office', 'en');
  });

  it('shows the bill and its sold price instead of the generic Sale reason', () => {
    render(
      <ProductPeekBody
        data={data}
        showCost={false}
        showDelivery={false}
        showLastSale={false}
      />,
    );
    const text = document.body.textContent ?? '';
    // Sale and refund rows both name bill A-A-1 and show what that bill charged
    // (Rs 1,200), not the current catalogue price (Rs 1,499) in the figure above.
    expect(text).toContain('Bill A-A-1');
    expect(text).toContain('Sold At');
    expect(text).toContain('1,200');
    expect(screen.queryByText('Sale', { exact: true })).toBeNull();
    // The refund row keeps its reason next to the same bill.
    expect(text).toContain('Refund Return');
    // Rows without a bill keep their reason.
    expect(text).toContain('Opening Stock');
    expect(screen.queryByRole('button', { name: 'Show Older' })).toBeNull();
  });

  it('shows Show Older when more stock history exists', () => {
    const onShowMoreHistory = vi.fn();
    render(
      <ProductPeekBody
        data={{ ...data, hasMoreHistory: true }}
        showCost={false}
        showDelivery={false}
        showLastSale={false}
        onShowMoreHistory={onShowMoreHistory}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show Older' }));
    expect(onShowMoreHistory).toHaveBeenCalledTimes(1);
  });
});
