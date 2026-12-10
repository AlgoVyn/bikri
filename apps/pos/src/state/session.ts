import { create } from 'zustand';
import { resetListFilters } from './listFilters.ts';

/** Unlocked staff (05 §4): kept in memory only, never persisted. */
export type Session = {
  staff_id: string;
  /** `support`: the view-only "Algovyn support" profile of a support device (13 §7.5). */
  role: 'owner' | 'manager' | 'cashier' | 'support';
  unlocked_at: number;
};

type SessionState = {
  session: Session | null;
  /** Set by the setup wizard's Finish so Home shows "Your shop is ready" once. */
  justSetUp: boolean;
  /** Where the wizard's Finish goes ('/products/import' for "Import a spreadsheet"). */
  afterSetup: '/' | '/products/import';
  unlock: (session: Session) => void;
  lock: () => void;
  setJustSetUp: (value: boolean) => void;
  setAfterSetup: (path: '/' | '/products/import') => void;
};

export const useSession = create<SessionState>((set, get) => ({
  session: null,
  justSetUp: false,
  afterSetup: '/',
  setJustSetUp: (justSetUp) => set({ justSetUp }),
  setAfterSetup: (afterSetup) => set({ afterSetup }),
  unlock: (session) => {
    const prevStaffId = get().session?.staff_id;
    if (prevStaffId !== undefined && prevStaffId !== session.staff_id) {
      resetListFilters();
    }
    set({ session });
  },
  lock: () => {
    resetListFilters();
    set({ session: null });
  },
}));
