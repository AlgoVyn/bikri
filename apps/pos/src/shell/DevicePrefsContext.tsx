import { useLiveQuery } from 'dexie-react-hooks';
import { createContext, type ReactNode, useContext } from 'react';
import { getDb } from '../data/db.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { type DevicePrefs, loadDevicePrefs } from './devicePrefs.ts';

/**
 * One `ui.prefs` / `auto_lock_minutes` subscription shared by the lock screen,
 * shell, Sell and sale-complete screens (M2). Without the provider each caller
 * opens its own live query.
 */
const NO_PROVIDER = Symbol('no-device-prefs-provider');
const DevicePrefsContext = createContext<
  DevicePrefs | undefined | typeof NO_PROVIDER
>(NO_PROVIDER);

export function DevicePrefsProvider({ children }: { children: ReactNode }) {
  const prefs = useLiveQuery(
    () => safeDbQuery(() => loadDevicePrefs(getDb()), undefined),
    [],
  );
  return (
    <DevicePrefsContext.Provider value={prefs}>
      {children}
    </DevicePrefsContext.Provider>
  );
}

export function useDevicePrefs(): DevicePrefs | undefined {
  const shared = useContext(DevicePrefsContext);
  // Keep hook order stable; inside the provider the fallback query does no DB read.
  const fallback = useLiveQuery(
    () =>
      shared !== NO_PROVIDER
        ? Promise.resolve(shared)
        : safeDbQuery(() => loadDevicePrefs(getDb()), undefined),
    [shared],
    shared === NO_PROVIDER ? undefined : shared,
  );
  return shared === NO_PROVIDER ? fallback : shared;
}
