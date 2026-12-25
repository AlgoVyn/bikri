export const DEFAULT_TAX_LABEL = 'Sales Tax';

/** Default written by older setup wizards before Title Case copy (v1.2.63). */
const LEGACY_DEFAULT_TAX_LABEL = 'Sales tax';

/**
 * Resolve a shop's stored tax label for screens and printing. Only the exact legacy
 * default is upgraded to Title Case; custom labels and an explicit fallback are kept.
 */
export function shopTaxLabel(
  value: unknown,
  fallback: string = DEFAULT_TAX_LABEL,
): string {
  const label = typeof value === 'string' ? value : '';
  if (label === '') return fallback;
  return label === LEGACY_DEFAULT_TAX_LABEL ? DEFAULT_TAX_LABEL : label;
}
