import { can as canDo, type Permission, type Role } from '@bikri/core';
import type { MasterRow } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
} from 'react';
import { getDb } from '../data/db.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { useSession } from './session.ts';

export type CurrentStaff = {
  staff: MasterRow | null;
  role: Role;
  can: (permission: Permission) => boolean;
  /** The view-only Algovyn support profile (13 §7.5). */
  support: boolean;
  /** The branch of this till; a cashier's history scope (screens/10). */
  branchId: string | null;
};

/** What the support profile may do: look, never write. */
const SUPPORT_ALLOWED: ReadonlySet<Permission> = new Set([
  'report.view',
  'cost.view',
  'dayclose.view_expected',
  'export.data',
  'settings.device',
  'settings.shop',
  'devices.manage',
]);

/**
 * The unlocked staff member. Until the PIN lock exists (T-035) a till with no session acts as
 * the shop's owner (D-090).
 */
function useCurrentStaffLive(): CurrentStaff {
  const session = useSession((s) => s.session);
  const localTenant =
    import.meta.env.DEV || import.meta.env.VITE_LOCAL_TENANT === 'dev';
  const staff = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const db = getDb();
        if (session?.role === 'support') return null;
        if (session) return (await db.staff.get(session.staff_id)) ?? null;
        // The dev/e2e shop has no PIN session; production must never act as owner
        // without an unlocked staff member.
        if (!localTenant) return null;
        const all = await db.staff.toArray();
        return (
          all.find(
            (s) => s.role === 'owner' && s.active === 1 && !s.deleted_at,
          ) ?? null
        );
      }, undefined),
    [session?.staff_id, localTenant],
  );
  const deviceBranch = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const row = await getDb().kv.get('device');
        const branch = (row?.value as { branch_id?: unknown } | undefined)
          ?.branch_id;
        return branch ? String(branch) : null;
      }, null),
    [],
  );
  const live = staff && staff.active === 1 && !staff.deleted_at ? staff : null;
  const loaded = staff !== undefined;
  useEffect(() => {
    if (session?.role === 'support' || !session || !loaded) return;
    // Wait until the live query has caught up with the newly unlocked profile; otherwise the
    // previous owner row can briefly look like a role change and lock the till immediately.
    if (live && live.id !== session.staff_id) return;
    // A revoked/deleted profile, or a role changed on another till, must not keep the old
    // permissions in memory (the server enforces the same rules, but the UI should not offer them).
    if (!live || live.role !== session.role) useSession.getState().lock();
  }, [session, loaded, live]);
  const support = session?.role === 'support';
  // Without a PIN session this browser must never act as the owner (D-090). Until the
  // live query resolves, only the local dev/e2e shop may assume the owner role;
  // production falls back to the least-privileged role (SYNC-L2).
  const role = (live?.role ??
    (loaded
      ? 'cashier'
      : (session?.role ?? (localTenant ? 'owner' : 'cashier')))) as Role;
  const json = String(live?.permissions_json ?? '{}');
  // Stable `can` and result object: consumers use this in memo dependencies
  // (D-231).
  const can = useCallback(
    (p: Permission) =>
      support ? SUPPORT_ALLOWED.has(p) : canDo(role, json, p),
    [support, role, json],
  );
  return useMemo(
    () =>
      support
        ? {
            staff: null,
            role: 'cashier' as Role,
            can,
            support: true,
            branchId: deviceBranch ?? null,
          }
        : {
            staff: live,
            role,
            can,
            support: false,
            branchId: deviceBranch ?? null,
          },
    [support, live, role, can, deviceBranch],
  );
}

const StaffContext = createContext<CurrentStaff | null>(null);

/**
 * One live subscription for the whole shell. Before this, 55 `useCurrentStaff` call sites
 * each registered two live queries (D-231 review).
 */
export function CurrentStaffProvider({ children }: { children: ReactNode }) {
  return createElement(
    StaffContext.Provider,
    { value: useCurrentStaffLive() },
    children,
  );
}

export function useCurrentStaff(): CurrentStaff {
  const shared = useContext(StaffContext);
  // Tests and the pre-shell setup pages render without the provider.
  // biome-ignore lint/correctness/useHookAtTopLevel: the shell mounts the provider once; tests render without it
  return shared ?? useCurrentStaffLive();
}
