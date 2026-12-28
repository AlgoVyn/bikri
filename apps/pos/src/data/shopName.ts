import { useLiveQuery } from 'dexie-react-hooks';
import { getDb } from './db.ts';
import { tenantInfo } from './localTenant.ts';
import { safeDbQuery } from './safeDb.ts';
import { useShopRow } from './shop.tsx';

/** The shop's own name (shop row, else the tenant's display name). */
export function useShopName(): string | null {
  const { loaded, shop } = useShopRow();
  const name = shop?.name ? String(shop.name) : null;
  const fallback =
    useLiveQuery(
      () =>
        safeDbQuery(
          () =>
            !loaded || name !== null
              ? Promise.resolve(name)
              : tenantInfo(getDb()).then(
                  (tenant) => tenant?.display_name ?? null,
                ),
          null,
        ),
      [loaded, name],
    ) ?? null;
  return name ?? fallback;
}
