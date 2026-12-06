import type { ReactNode, Ref } from 'react';
import { buttonQuiet } from './classes.ts';
import { DateField } from './DateField.tsx';
import { MoneyText } from './MoneyText.tsx';

/** From/to fields and the all-time/jump-latest actions shared by party statements. */
export function StatementRangeBar({
  from,
  to,
  onFrom,
  onTo,
  labels,
  onJumpLatest,
}: {
  from: string;
  to: string;
  onFrom: (value: string) => void;
  onTo: (value: string) => void;
  labels: {
    from: string;
    to: string;
    allTime: string;
    jumpLatest?: string;
  };
  onJumpLatest?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <DateField
        className="w-[9.5rem]"
        label={labels.from}
        value={from}
        max={to}
        onChange={onFrom}
      />
      <DateField
        className="w-[9.5rem]"
        label={labels.to}
        value={to}
        min={from}
        onChange={onTo}
      />
      {from || to ? (
        <button
          type="button"
          className={buttonQuiet}
          onClick={() => {
            onFrom('');
            onTo('');
          }}
        >
          {labels.allTime}
        </button>
      ) : null}
      {onJumpLatest && labels.jumpLatest ? (
        <button type="button" className={buttonQuiet} onClick={onJumpLatest}>
          {labels.jumpLatest}
        </button>
      ) : null}
    </div>
  );
}

export type StatementColumn<Row> = {
  key: string;
  header: string;
  cell: (row: Row, index: number) => ReactNode;
  className?: string;
};

/** The five-column desktop ledger shared by customer and supplier statements. */
export function StatementTable<Row>({
  rows,
  columns,
  openingBalance,
  openingLabel,
  emptyLabel,
  ariaLabel,
  minWidthClass = 'min-w-0',
  containerClassName = '',
  stickyHeader = false,
  scrollable = true,
  rowKey,
  rowClassName,
  ref,
}: {
  rows: readonly Row[];
  columns: readonly StatementColumn<Row>[];
  openingBalance: number;
  openingLabel: string;
  emptyLabel: string;
  ariaLabel?: string;
  minWidthClass?: string;
  containerClassName?: string;
  stickyHeader?: boolean;
  /** False lets the containing master–detail pane own the vertical scroll. */
  scrollable?: boolean;
  rowKey: (row: Row, index: number) => string;
  rowClassName?: (row: Row, index: number) => string;
  ref?: Ref<HTMLElement>;
}) {
  return (
    <section
      ref={ref}
      aria-label={ariaLabel}
      className={`${scrollable ? 'overflow-auto' : 'overflow-clip'} rounded-card border border-divider ${containerClassName}`}
    >
      <table className={`w-full text-small ${minWidthClass}`}>
        <thead
          className={
            stickyHeader
              ? 'sticky top-0 z-10 bg-surface-2 text-text-muted'
              : 'bg-surface-2 text-text-muted'
          }
        >
          <tr className="border-b border-divider">
            {columns.map((column) => (
              <th key={column.key} className="p-2 text-start font-medium">
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {openingBalance !== 0 ? (
            <tr className="border-b border-divider">
              {columns.map((column, index) => {
                if (index === 1)
                  return (
                    <td key={column.key} className="p-2">
                      {openingLabel}
                    </td>
                  );
                if (index === columns.length - 1)
                  return (
                    <td key={column.key} className="p-2 text-start">
                      <MoneyText paisa={openingBalance} />
                    </td>
                  );
                return <td key={column.key} className="p-2" />;
              })}
            </tr>
          ) : null}
          {rows.length === 0 ? (
            <tr>
              <td
                colSpan={columns.length}
                className="p-4 text-center text-text-muted"
              >
                {emptyLabel}
              </td>
            </tr>
          ) : (
            rows.map((row, index) => (
              <tr
                key={rowKey(row, index)}
                className={
                  rowClassName?.(row, index) ??
                  'border-b border-divider last:border-0'
                }
              >
                {columns.map((column) => (
                  <td key={column.key} className={column.className ?? 'p-2'}>
                    {column.cell(row, index)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </section>
  );
}

/** Opening/empty rows plus the caller's cards for the phone ledger. */
export function StatementMobileList<Row>({
  rows,
  openingBalance,
  openingLabel,
  emptyLabel,
  renderRow,
}: {
  rows: readonly Row[];
  openingBalance: number;
  openingLabel: string;
  emptyLabel: string;
  renderRow: (row: Row, index: number) => ReactNode;
}) {
  return (
    <ul className="flex flex-col gap-2">
      {openingBalance !== 0 ? (
        <li className="flex items-center justify-between gap-2 rounded-card border border-divider bg-surface p-3 text-small">
          <span>{openingLabel}</span>
          <span className="font-medium">
            <MoneyText paisa={openingBalance} />
          </span>
        </li>
      ) : null}
      {rows.length === 0 ? (
        <li className="rounded-card border border-divider bg-surface p-4 text-center text-text-muted">
          {emptyLabel}
        </li>
      ) : (
        rows.map(renderRow)
      )}
    </ul>
  );
}

export function StatementPager({
  hasMore,
  label,
  onMore,
}: {
  hasMore: boolean;
  label: string;
  onMore: () => void;
}) {
  if (!hasMore) return null;
  return (
    <button type="button" className={buttonQuiet} onClick={onMore}>
      {label}
    </button>
  );
}
