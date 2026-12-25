import { addDays, BASE_PATH, businessDate } from '@bikri/core';
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

async function createQuote(cartId: 'c1' | 'c2' | 'c3' = 'c1') {
  const db = getDb();
  const staffId = useSession.getState().session?.staff_id ?? '';
  const ctx = await ledgerContext(db, staffId);
  const product = await saveNewProduct(
    db,
    {
      name_en: `Cable ${cartId} ${Date.now()}`,
      price: 120_000,
      opening_milli: 5_000,
      track_stock: true,
    },
    ctx,
  );
  const shop = await db.shop.get('shop');
  const money = shopMoney(shop);
  const today = businessDate(Date.now());
  let cart: ReturnType<typeof emptyCart> = {
    ...emptyCart(cartId),
    quote: {
      quote_id: null,
      quote_no: null,
      valid_until: addDays(today, 7),
      terms: '',
      mode: 'new' as const,
    },
  };
  cart = addProduct(cart, product, 1000, money.cost_method);
  await db.carts.put(cart);
  const { quote } = await saveQuote(db, {
    cartId,
    cart,
    money,
    validUntil: addDays(today, 7),
    terms: '',
    staffId,
  });
  return quote;
}

function stubWideDesktop() {
  const originalMatchMedia = window.matchMedia;
  const originalScrollTo = window.scrollTo;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes('min-width:'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  window.scrollTo = (() => {}) as typeof window.scrollTo;
  return () => {
    if (originalMatchMedia === undefined)
      Reflect.deleteProperty(window, 'matchMedia');
    else
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    window.scrollTo = originalScrollTo;
  };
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
      { name: 'Open Product: Anker Cable' },
      { timeout: 5000 },
    );
    expect(liveLink).toBeTruthy();

    expect(await screen.findByText('Old Charger')).toBeTruthy();
    expect(
      screen.queryByRole('link', { name: 'Open Product: Old Charger' }),
    ).toBeNull();

    expect(await screen.findByText('Custom Adapter')).toBeTruthy();
    expect(
      screen.queryByRole('link', { name: 'Open Product: Custom Adapter' }),
    ).toBeNull();

    await user.click(liveLink);

    expect(
      await screen.findByRole(
        'button',
        { name: 'Open Full Product' },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    await waitFor(() => {
      expect(router.state.location.searchStr).toContain(
        `peek=product%3A${liveProduct.id}`,
      );
    });
  });

  it('moves the list selection with arrows and opens it with Enter while a detail is open (UI-M2)', async () => {
    const restore = stubWideDesktop();
    try {
      const first = await createQuote('c1');
      const second = await createQuote('c2');
      const user = userEvent.setup();
      const router = await renderAt(`${BASE_PATH}/quotations/${second.id}`);
      await screen.findByTestId('quotations-master');
      await waitFor(() =>
        expect(screen.getAllByTestId('quote-row')).toHaveLength(2),
      );
      const rows = screen.getAllByTestId('quote-row');
      // Default order is newest first, so the open quote is row 0 and the older one row 1.
      expect(rows[0]?.textContent).toContain(second.quote_no);
      expect(rows[1]?.textContent).toContain(first.quote_no);
      expect(rows[0]?.getAttribute('aria-current')).toBe('page');

      await user.keyboard('{ArrowDown}');
      await waitFor(() =>
        expect(
          screen.getAllByTestId('quote-row')[1]?.getAttribute('aria-current'),
        ).toBe('page'),
      );
      await user.keyboard('{Enter}');
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/quotations/${first.id}`),
      );
    } finally {
      restore();
    }
  });

  it('rejects blank custom From/To dates instead of querying a wrong range (UI-L1)', async () => {
    await createQuote('c1');
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/quotations`);
    await screen.findByTestId('quote-row');
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    const from = screen.getByLabelText('From') as HTMLInputElement;
    const to = screen.getByLabelText('To') as HTMLInputElement;
    const initialFrom = from.value;
    const initialTo = to.value;
    const alertText = () => screen.queryByRole('alert')?.textContent ?? '';

    fireEvent.change(from, { target: { value: '' } });
    expect(alertText()).toContain('Choose a valid date range.');
    fireEvent.change(from, { target: { value: initialFrom } });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    fireEvent.change(to, { target: { value: '' } });
    expect(alertText()).toContain('Choose a valid date range.');
    fireEvent.change(to, { target: { value: initialTo } });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    fireEvent.change(from, { target: { value: '' } });
    fireEvent.change(to, { target: { value: '' } });
    expect(alertText()).toContain('Choose a valid date range.');
  });
});
