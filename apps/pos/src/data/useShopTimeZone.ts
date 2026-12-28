import { isTimeZone } from '@bikri/core';
import type { MasterRow } from '@bikri/db';
import type { Table } from 'dexie';
import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
} from 'react';
import { useShopRow } from './shop.tsx';

type ShopSource = { table(name: string): Table };

/** The stored time zone with the documented default, before IANA validation. */
export function shopTimeZoneValue(shop: unknown): string {
  const timezone = (shop as { timezone?: unknown } | null | undefined)
    ?.timezone;
  return String(timezone ?? '').trim() || 'Asia/Karachi';
}

/** Validated IANA zone from an already loaded shop row. */
export function shopTimeZoneOf(shop: unknown): string {
  const tz = String(
    (shop as { timezone?: unknown } | null | undefined)?.timezone ?? '',
  );
  return isTimeZone(tz) ? tz : 'Asia/Karachi';
}

/**
 * The shop's time zone, with the documented default. Kept in its own module so the
 * shell/Banners do not pull the whole sales-history data layer into the initial bundle.
 * A typo from an import/restore must not make every Intl call throw (D-218).
 */
export async function shopTimeZone(src: ShopSource): Promise<string> {
  const shop = await (src.table('shop') as Table<MasterRow, string>).get(
    'shop',
  );
  return shopTimeZoneOf(shop);
}

const ShopTimeZoneContext = createContext<string | null>(null);
const ShopTimeZoneReadyContext = createContext<boolean | null>(null);

/**
 * One live query for the shell; every `useShopTimeZone` site reads the context.
 * Inside `ShopProvider` this reads the shared shop row without another query.
 */
export function ShopTimeZoneProvider({ children }: { children: ReactNode }) {
  const { loaded, shop } = useShopRow();
  return createElement(
    ShopTimeZoneContext.Provider,
    { value: shopTimeZoneOf(shop) },
    createElement(
      ShopTimeZoneReadyContext.Provider,
      { value: loaded },
      children,
    ),
  );
}

/** For isolated mounts/tests without `ShopProvider`. */
function useShopTimeZoneLive(): string {
  const { shop } = useShopRow();
  return shopTimeZoneOf(shop);
}

export function useShopTimeZone(): string {
  const shared = useContext(ShopTimeZoneContext);
  // biome-ignore lint/correctness/useHookAtTopLevel: the shell mounts the provider once; tests render without it
  return shared ?? useShopTimeZoneLive();
}

/** False only while the shop row is still loading; tests without a provider stay ready. */
export function useShopTimeZoneReady(): boolean {
  return useContext(ShopTimeZoneReadyContext) ?? true;
}
