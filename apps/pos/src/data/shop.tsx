import type { MasterRow } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { createContext, type ReactNode, useContext } from 'react';
import { getDb } from './db.ts';
import { safeDbQuery } from './safeDb.ts';

/** The active shop row, with a single shell-wide live query. */
export type ShopModel = {
  loaded: boolean;
  shop: MasterRow | null;
};

const NO_SHOP: ShopModel = { loaded: false, shop: null };
const ShopContext = createContext<ShopModel | null>(null);

async function readShopRow(): Promise<MasterRow | null> {
  const db = getDb();
  const candidate =
    (await db.shop.get('shop')) ?? (await db.shop.toCollection().first());
  return candidate && !candidate.deleted_at ? candidate : null;
}

/**
 * One `shop` live query for the lock screen and shell. `MoneyGroupingProvider`,
 * `ShopTimeZoneProvider`, `useShopName`, `useShopMoney` and product screens read
 * the same snapshot instead of opening 5–6 subscriptions to the single row (M2).
 */
export function ShopProvider({ children }: { children: ReactNode }) {
  const value =
    useLiveQuery(
      () =>
        safeDbQuery(async (): Promise<ShopModel> => {
          try {
            return { loaded: true, shop: await readShopRow() };
          } catch (error) {
            if (
              error instanceof Error &&
              (error.name === 'NoActiveTenantError' ||
                error.name === 'DatabaseClosedError')
            )
              return { loaded: true, shop: null };
            throw error;
          }
        }, NO_SHOP),
      [],
      NO_SHOP,
    ) ?? NO_SHOP;
  return <ShopContext.Provider value={value}>{children}</ShopContext.Provider>;
}

/**
 * Reads the shared shop snapshot. Without a `ShopProvider` (isolated tests and
 * admin-like mounts) this falls back to its own live query.
 */
export function useShopRow(): ShopModel {
  const shared = useContext(ShopContext);
  const fallback =
    useLiveQuery(
      () => {
        if (shared !== null) return Promise.resolve(shared);
        return safeDbQuery(
          () => readShopRow().then((shop) => ({ loaded: true, shop })),
          NO_SHOP,
        );
      },
      [shared],
      shared ?? NO_SHOP,
    ) ?? NO_SHOP;
  return shared ?? fallback;
}
