export type HeaderLogo = { width: number; height: number };

export type LogoOnlyHeader = {
  logoOnly: boolean;
  shift: number;
  logoY: number;
  logoWidth: number;
  logoHeight: number;
  addressY: number;
  contactY: number;
  ruleY: number;
};

/**
 * The A4 header needs one rule for every combination of shop name and logo:
 * - name + logo: logo beside the name (existing layout);
 * - logo only: the logo becomes the identity block, with the contact details
 *   stacked directly underneath instead of floating beside a small mark;
 * - name only / neither: the contact block starts at the text margin.
 *
 * The logo box is capped at 320×120 and the actual rendered height drives the
 * shift, so a wide logo does not leave a large empty band and a square logo is
 * not rendered as a tiny mark.
 */
export function logoOnlyHeader(
  logo: HeaderLogo | null | undefined,
  showLogo: boolean | undefined,
  showShopName: boolean | undefined,
  maxWidth = 320,
  maxHeight = 120,
): LogoOnlyHeader {
  if (
    showShopName !== false ||
    showLogo === false ||
    logo == null ||
    !(
      Number.isFinite(logo.width) &&
      Number.isFinite(logo.height) &&
      logo.width > 0 &&
      logo.height > 0
    )
  ) {
    return {
      logoOnly: false,
      shift: 0,
      logoY: 64,
      logoWidth: 0,
      logoHeight: 0,
      addressY: 0,
      contactY: 0,
      ruleY: 190,
    };
  }
  const scale = Math.min(maxWidth / logo.width, maxHeight / logo.height, 1);
  const logoWidth = Math.max(1, Math.round(logo.width * scale));
  const logoHeight = Math.max(1, Math.round(logo.height * scale));
  const logoY = 44;
  const addressY = logoY + logoHeight + 24;
  const contactY = addressY + 26;
  const ruleY = Math.max(190, contactY + 28);
  return {
    logoOnly: true,
    shift: ruleY - 190,
    logoY,
    logoWidth,
    logoHeight,
    addressY,
    contactY,
    ruleY,
  };
}
