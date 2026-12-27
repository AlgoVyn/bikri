/**
 * Literal catalog-key maps for the two dynamic root namespaces (`payment.*`, `unit.*`).
 * Keeping the keys as literals lets `tools/check-i18n-keys.mjs` audit them and stops a
 * bare `t(\`payment.${...}\`)` template from hiding the whole namespace.
 */
const PAYMENT_KEYS: Readonly<Record<string, string>> = {
  cash: 'payment.cash',
  card: 'payment.card',
  bank_wallet: 'payment.bank_wallet',
  udhaar: 'payment.udhaar',
};

export function paymentLabelKey(method: string): string {
  return PAYMENT_KEYS[method] ?? `payment.${method}`;
}

export function unitLabelKey(unit: string): string {
  switch (unit) {
    case 'pc':
      return 'unit.pc';
    case 'pair':
      return 'unit.pair';
    case 'set':
      return 'unit.set';
    case 'box':
      return 'unit.box';
    case 'pack':
      return 'unit.pack';
    case 'dozen':
      return 'unit.dozen';
    case 'm':
      return 'unit.m';
    case 'kg':
      return 'unit.kg';
    case 'g':
      return 'unit.g';
    case 'l':
      return 'unit.l';
    case 'ml':
      return 'unit.ml';
    default:
      return `unit.${unit}`;
  }
}
