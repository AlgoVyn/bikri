import type { ReactNode } from 'react';

export function PeekFigures({ children }: { children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid gap-2 @[460px]:grid-cols-3">{children}</div>
    </div>
  );
}

export function PeekFigure({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-1 rounded-card border border-divider bg-surface-2 px-3 py-2 @[460px]:block @[460px]:py-3">
      <span className="block text-small text-text-muted">{label}</span>
      <strong className="@container block text-end text-h2 font-semibold text-text wrap-anywhere @[460px]:mt-0.5 @[460px]:text-start @[460px]:text-title">
        {children}
      </strong>
    </div>
  );
}

export function PeekFacts({
  rows,
}: {
  rows: readonly { label: string; value: ReactNode }[];
}) {
  return (
    <div className="rounded-card border border-divider">
      {rows.map((row) => (
        <div
          key={row.label}
          className="flex items-start justify-between gap-3 border-b border-divider px-3 py-2 text-small last:border-b-0"
        >
          <span className="shrink-0 text-text-muted">{row.label}</span>
          <span className="min-w-0 text-end">{row.value}</span>
        </div>
      ))}
    </div>
  );
}

export function PeekSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-card border border-divider">
      <h3 className="border-b border-divider bg-surface-2 px-3 py-2 text-title font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

export function PeekRow({
  label,
  value,
  strong = false,
}: {
  label: ReactNode;
  value: ReactNode;
  strong?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-divider px-3 py-2 text-small last:border-b-0">
      <span className="min-w-0">{label}</span>
      <span
        className={`shrink-0 text-end ${strong ? 'font-semibold' : 'font-medium'}`}
      >
        {value}
      </span>
    </div>
  );
}

export function PeekNote({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-card bg-info-subtle px-3 py-2 text-small text-info-subtle-ink">
      {children}
    </p>
  );
}

export function PeekEmpty({ children }: { children: ReactNode }) {
  return <p className="px-3 py-3 text-small text-text-muted">{children}</p>;
}
