import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { takeListScroll } from '../lib/listScroll.ts';

/** True while the two-column master–detail workspace is showing (≥1280 px). */
export function useMasterDetailWide(): boolean {
  const [wide, setWide] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(min-width: 1280px)').matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(min-width: 1280px)');
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return wide;
}

/**
 * Master–detail workspace (screens 08/10/12/13). Until a row is selected the list uses the
 * full width and the page scrolls. On >=1280 the selected detail sits beside a viewport-height
 * pair of independently scrolling panes, so the document itself does not scroll. Below 1280
 * only the list or the selected detail is shown.
 */
export function MasterDetail({
  master,
  detail,
  showDetail,
  masterTestId,
  detailTestId,
}: {
  master: ReactNode;
  detail?: ReactNode;
  showDetail: boolean;
  masterTestId?: string;
  detailTestId?: string;
}) {
  const masterScrollRef = useRef<HTMLDivElement>(null);
  const wide = useMasterDetailWide();
  const fixed = showDetail && wide;

  // Selecting a row in the page-scrolled list switches to the fixed pane layout. Save the
  // window offset from the list, then move it into the list pane before paint.
  useLayoutEffect(() => {
    if (!showDetail) return;
    if (typeof window === 'undefined') return;
    if (typeof window.matchMedia !== 'function') return;
    if (!wide) {
      window.scrollTo(0, 0);
      return;
    }
    const y = takeListScroll();
    // The grid can spend a frame at zero height while the route swaps panes. Keep
    // applying the offset until the list pane has its real scroll height (or give up).
    let rafId: number | null = null;
    if (y > 0) {
      let frames = 0;
      const restore = () => {
        rafId = null;
        const pane = masterScrollRef.current;
        if (!pane) return;
        pane.scrollTop = y;
        if (
          frames < 30 &&
          (pane.clientHeight === 0 || pane.scrollHeight <= y)
        ) {
          frames += 1;
          rafId = requestAnimationFrame(restore);
          return;
        }
        // Restoring the page offset can put the selected row behind the
        // newly pinned controls. Measure whichever sticky item is currently
        // pinned at the pane top (Sales has one column header per day).
        const paneTop = pane.getBoundingClientRect().top;
        let stickyBottom = 0;
        for (const sticky of pane.querySelectorAll<HTMLElement>(
          '[data-list-sticky]',
        )) {
          const rect = sticky.getBoundingClientRect();
          if (rect.top <= paneTop + 1 && rect.bottom > paneTop + 1) {
            stickyBottom = Math.max(stickyBottom, rect.bottom);
          }
        }
        if (stickyBottom === 0) return;
        const keepSelectionVisible = (retries: number) => {
          rafId = null;
          const selected = pane.querySelector('[aria-current="page"]');
          if (!selected && retries > 0) {
            // The virtual list may need a frame to render the restored rows.
            rafId = requestAnimationFrame(() =>
              keepSelectionVisible(retries - 1),
            );
            return;
          }
          if (!selected) return;
          const obscured = stickyBottom - selected.getBoundingClientRect().top;
          if (obscured > 0) pane.scrollTop -= obscured + 8;
        };
        keepSelectionVisible(2);
      };
      rafId = requestAnimationFrame(restore);
    }
    // The fixed grid now owns the viewport; clear any page offset from the list-only state.
    window.scrollTo(0, 0);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [showDetail, wide]);

  return (
    <div
      className={
        showDetail
          ? `mx-auto flex w-full max-w-[1720px] flex-col gap-4 p-4 xl:gap-6 xl:p-6 xl:grid xl:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] ${
              fixed
                ? 'xl:h-[calc(100dvh-var(--bikri-banner-height,0px))] xl:grid-rows-[minmax(0,1fr)] xl:items-stretch xl:overflow-hidden'
                : 'xl:items-start'
            }`
          : // No detail: the list's own pageClass owns the gutter and max-width.
            ''
      }
    >
      {/* Below xl the detail replaces the list; do not mount the hidden list and its
          live queries behind `display: none`. The nested scroll node always exists so
          opening a detail does not remount the list. */}
      {!showDetail || wide ? (
        <div
          className={
            showDetail
              ? 'min-w-0 max-xl:hidden xl:flex xl:min-h-0 xl:flex-col'
              : 'min-w-0'
          }
          data-testid={masterTestId}
        >
          <div
            ref={masterScrollRef}
            data-list-scroll
            className={
              fixed
                ? 'bikri-scrollbar relative min-h-0 flex-1 overflow-y-auto'
                : 'min-w-0'
            }
          >
            {master}
          </div>
        </div>
      ) : null}
      {showDetail ? (
        <div
          className="min-w-0 xl:flex xl:min-h-0 xl:flex-col"
          data-testid={detailTestId}
        >
          <div
            className={
              fixed
                ? 'bikri-scrollbar relative min-h-0 flex-1 overflow-y-auto'
                : 'min-w-0'
            }
          >
            {detail}
          </div>
        </div>
      ) : null}
    </div>
  );
}
