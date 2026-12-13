import type { ReactNode } from 'react';

/**
 * One surface for a list screen (docs/08 §2): toolbar, optional context strip, then rows.
 * Screens must not stack a filter card, a summary card and a list card separately.
 */
export function ListSurface({
  toolbar,
  summary,
  stickyHeader,
  children,
}: {
  toolbar?: ReactNode;
  summary?: ReactNode;
  stickyHeader?: ReactNode;
  children: ReactNode;
}) {
  const stick = stickyHeader !== undefined;
  return (
    <div
      className={`rounded-card border border-divider bg-surface shadow-card ${stick ? 'overflow-clip' : 'overflow-hidden'}`}
    >
      <div
        data-list-sticky={stick ? '' : undefined}
        className={stick ? 'sticky top-0 z-10 bg-surface' : undefined}
      >
        {toolbar !== undefined ? (
          <div className="border-b border-divider p-3">{toolbar}</div>
        ) : null}
        {summary !== undefined ? (
          <div className="border-b border-divider px-3 py-2">{summary}</div>
        ) : null}
        {stickyHeader}
      </div>
      {children}
    </div>
  );
}
