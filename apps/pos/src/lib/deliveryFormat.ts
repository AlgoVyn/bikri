const GENERATED_DELIVERY_REF = /^BKR-\d{8}-([A-Z0-9]+)$/iu;
const LONG_REF_CHARS = 12;

/**
 * Concise delivery reference for narrow thermal output. The screen, A4 slip and
 * exports keep the full stored supplier invoice number; the thermal statement only
 * needs enough to recognise the delivery. Generated `BKR-YYYYMMDD-XXXXXX`
 * references drop the date already printed on the row, keeping their suffix.
 */
export function shortDeliveryRef(value: string): string {
  const ref = value.trim();
  if (!ref) return '—';
  const generated = GENERATED_DELIVERY_REF.exec(ref);
  if (generated?.[1]) return `#${generated[1]}`;
  const chars = Array.from(ref);
  if (chars.length <= LONG_REF_CHARS) return ref;
  return `...${chars.slice(-8).join('')}`;
}
