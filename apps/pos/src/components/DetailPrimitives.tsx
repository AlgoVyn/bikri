import type { ReactNode } from 'react';

export function DetailMeta({
  label,
  value,
  wrap = false,
}: {
  label: string;
  value: ReactNode;
  wrap?: boolean;
}) {
  return (
    <div className={wrap ? 'min-w-0' : undefined}>
      <dt className="text-text-muted">{label}</dt>
      <dd className={wrap ? 'break-words' : undefined}>{value}</dd>
    </div>
  );
}

export function DetailRow({
  label,
  value,
  strong = false,
}: {
  label: string;
  value: ReactNode;
  strong?: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-baseline justify-between gap-2 ${strong ? 'border-t border-divider pt-1 font-semibold' : ''}`}
    >
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}
