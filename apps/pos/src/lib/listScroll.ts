/**
 * The master list and its detail are separate routes, so selecting a row remounts the list
 * and the document briefly collapses to the viewport. The master pane can be the window in
 * the page-scrolled list layout or a pane inside MasterDetail in the fixed two-column layout;
 * remember whichever one is active and restore it before paint.
 *
 * Only the >=1280 px two-column view keeps the position; below that the detail replaces the
 * list and MasterDetail starts it at the top instead.
 */
let savedScrollY = 0;

/** The active master column once the fixed two-pane layout has taken over. */
function masterPane(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const pane = document.querySelector<HTMLElement>('[data-list-scroll]');
  return pane && pane.scrollHeight > pane.clientHeight + 1 ? pane : null;
}

export function rememberListScroll(): void {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function' ||
    !window.matchMedia('(min-width: 1280px)').matches
  ) {
    savedScrollY = 0;
    return;
  }
  // Inside the fixed two-pane layout a row click only swaps the detail; the list
  // pane stays mounted, so there is nothing to restore later. Keeping a value
  // here would leak into an unrelated detail opened after leaving the section.
  if (masterPane()) return;
  savedScrollY = window.scrollY;
}

/** Read and clear the remembered position. */
export function takeListScroll(): number {
  const value = savedScrollY;
  savedScrollY = 0;
  return value;
}
