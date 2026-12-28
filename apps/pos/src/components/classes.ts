export const buttonPrimary =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-control bg-primary px-4 font-medium text-primary-ink transition-colors duration-150 hover:bg-primary-hover active:bg-primary-hover disabled:pointer-events-none disabled:cursor-default disabled:bg-surface-2 disabled:text-text-muted disabled:ring-1 disabled:ring-border disabled:ring-inset';

export const buttonDanger =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-control bg-danger px-4 font-medium text-danger-ink transition-colors duration-150 hover:opacity-90 active:opacity-90 disabled:pointer-events-none disabled:cursor-default disabled:bg-surface-2 disabled:text-text-muted';

export const buttonDangerQuiet =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-control border border-danger bg-surface px-4 font-medium text-danger transition-colors duration-150 hover:bg-danger-subtle disabled:pointer-events-none disabled:cursor-default disabled:border-divider disabled:bg-surface-2 disabled:text-text-muted';

export const buttonQuiet =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-control border border-border-strong bg-surface px-4 text-text transition-colors duration-150 hover:bg-surface-2 active:bg-surface-2 disabled:pointer-events-none disabled:cursor-default disabled:border-divider disabled:bg-surface-2 disabled:text-text-muted';

/** A quieter outlined action for low-emphasis controls beside a primary or empty state. */
export const buttonQuietSoft =
  'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-control border border-border bg-surface px-4 text-text-muted transition-colors duration-150 hover:bg-surface-2 active:bg-surface-2 disabled:pointer-events-none disabled:cursor-default disabled:border-divider disabled:bg-surface-2 disabled:text-text-muted';

/** Column-header band shared by list and detail tables (docs/08 §2). */
export const tableHeadClass =
  'bg-table-head text-small font-medium text-text-muted';

/** Square 44 px quiet control for dense rows (cart steppers, label copies). */
export const buttonQuietDense =
  'inline-flex min-h-12 min-w-12 cursor-pointer items-center justify-center rounded-control border border-border-strong bg-surface px-0 text-text transition-colors duration-150 hover:bg-surface-2 active:bg-surface-2 disabled:pointer-events-none disabled:cursor-default disabled:border-divider disabled:bg-surface-2 disabled:text-text-muted';

/** The standard card surface (settings sections, forms, list panels). */
export const cardClass = 'rounded-card border border-divider bg-surface';

/** Standard text field. Numbers and identifiers opt into `monoFieldClass`. */
export const fieldClass =
  'h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-body text-text placeholder:text-text-muted transition-colors duration-150';

/** Identifiers, codes and numeric values that should use tabular/mono figures. */
export const monoFieldClass = `${fieldClass} font-mono tabular-nums`;

/** Multiline field matching `fieldClass`. */
export const textareaClass =
  'min-h-20 w-full rounded-control border border-border-strong bg-surface px-3 py-2 text-body text-text transition-colors duration-150';

/**
 * Page containers (docs/08 §2 — Layout containers). A screen picks one width by its job;
 * it never invents its own max-width. MasterDetail owns the workspace width itself.
 */
export type PageWidth = 'focused' | 'standard' | 'wide' | 'workspace';

const PAGE_WIDTH: Record<PageWidth, string> = {
  focused: 'max-w-[896px]',
  standard: 'max-w-[1152px]',
  wide: 'max-w-[1440px]',
  workspace: 'max-w-[1720px]',
};

export function pageClass(
  width: PageWidth = 'standard',
  gap: 'gap-3' | 'gap-4' | 'gap-6' = 'gap-3',
  bottom: 'none' | 'save-bar' = 'none',
): string {
  // Repeat the fixed save-bar clearance at xl, where `xl:p-6` would otherwise reset `pb-28`.
  return `mx-auto flex w-full ${PAGE_WIDTH[width]} flex-col ${gap} p-4 xl:p-6${
    bottom === 'save-bar' ? ' pb-28 xl:pb-28' : ''
  }`;
}
