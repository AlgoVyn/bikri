import { addDays, BASE_PATH, businessDate } from '@bikri/core';
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addProduct,
  addQuickSale,
  emptyCart,
  shopMoney,
} from '../data/cart.ts';
import { ledgerContext, saveNewProduct } from '../data/catalog.ts';
import { getDb } from '../data/db.ts';
import { saveQuote } from '../data/quotes.ts';
import { seedReadyShop, unlockAs } from '../dev/seed.ts';
import { initI18n } from '../i18n/i18n.ts';
import { routeTree } from '../routeTree.gen.ts';
import { useSession } from '../state/session.ts';

async function renderAt(entry: string) {
  const history = createMemoryHistory({ initialEntries: [entry] });
  const router = createRouter({ routeTree, history, basepath: BASE_PATH });
  await router.load();
  render(<RouterProvider router={router} />);
  return router;
}

describe('QuoteDetail product peek links', () => {
  beforeEach(async () => {
    localStorage.clear();
    await initI18n('en');
    await seedReadyShop();
    await unlockAs('owner', 'Adnan');
  });

  it('opens product peek for live quotation items and leaves deleted or quick-sale items plain', async () => {
    const user = userEvent.setup();
    const db = getDb();
    const staffId = useSession.getState().session?.staff_id ?? '';
    const ctx = await ledgerContext(db, staffId);

    const liveProduct = await saveNewProduct(
      db,
      {
        name_en: 'Anker Cable',
        price: 120_000,
        opening_milli: 5_000,
        track_stock: true,
      },
      ctx,
    );
    const deletedProduct = await saveNewProduct(
      db,
      {
        name_en: 'Old Charger',
        price: 200_000,
        opening_milli: 2_000,
        track_stock: true,
      },
      ctx,
    );

    const shop = await db.shop.get('shop');
    const money = shopMoney(shop);
    const today = businessDate(Date.now());
    let cart: ReturnType<typeof emptyCart> = {
      ...emptyCart('c1'),
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: addDays(today, 7),
        terms: '',
        mode: 'new' as const,
      },
    };
    cart = addProduct(cart, liveProduct, 1000, money.cost_method);
    cart = addProduct(cart, deletedProduct, 1000, money.cost_method);
    cart = addQuickSale(cart, {
      name: 'Custom Adapter',
      price: 50_000,
      qtyMilli: 1000,
    });
    await db.carts.put(cart);

    const { quote } = await saveQuote(db, {
      cartId: 'c1',
      cart,
      money,
      validUntil: addDays(today, 7),
      terms: '',
      staffId,
    });

    // Soft-delete after saving the quotation so the snapshot stays intact while the catalogue entry is archived.
    await db.products.update(deletedProduct.id, { deleted_at: Date.now() });

    const router = await renderAt(`${BASE_PATH}/quotations/${quote.id}`);

    const liveLink = await screen.findByRole(
      'link',
      { name: 'Open product: Anker Cable' },
      { timeout: 5000 },
    );
    expect(liveLink).toBeTruthy();

    expect(await screen.findByText('Old Charger')).toBeTruthy();
    expect(
      screen.queryByRole('link', { name: 'Open product: Old Charger' }),
    ).toBeNull();

    expect(await screen.findByText('Custom Adapter')).toBeTruthy();
    expect(
      screen.queryByRole('link', { name: 'Open product: Custom Adapter' }),
    ).toBeNull();

    await user.click(liveLink);

    expect(
      await screen.findByRole(
        'button',
        { name: 'Open full product' },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    await waitFor(() => {
      expect(router.state.location.searchStr).toContain(
        `peek=product%3A${liveProduct.id}`,
      );
    });
  });
});
