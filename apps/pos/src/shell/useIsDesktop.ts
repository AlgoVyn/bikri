import { useMediaQuery } from './useMediaQuery.ts';

const DESKTOP_QUERY = '(min-width: 1024px)';

/** The rail-only shell is desktop; tablets and phones keep the top bar (D-219/D-220). */
export function useIsDesktop(): boolean {
  return useMediaQuery(DESKTOP_QUERY);
}
