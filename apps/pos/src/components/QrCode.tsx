import type qrcode from 'qrcode-generator';
import { useEffect, useMemo, useState } from 'react';

type QrFactory = typeof qrcode;

/**
 * QR code as an SVG path (enrol links, screens/17 Add a till). The generator is
 * imported only when a QR is actually rendered, so the settings/admin pages do not
 * put it in the shared component chunk (H1).
 */
export function QrCode({
  value,
  size = 176,
  label,
}: {
  value: string;
  size?: number;
  label: string;
}) {
  const [factory, setFactory] = useState<QrFactory | null>(null);
  useEffect(() => {
    let alive = true;
    void import('qrcode-generator')
      .then((module) => {
        if (alive) setFactory(() => module.default);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const { path, n } = useMemo(() => {
    if (factory === null) return { path: '', n: 0 };
    const qr = factory(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < count; r += 1)
      for (let c = 0; c < count; c += 1)
        if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
    return { path: d, n: count + 4 };
  }, [factory, value]);
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${n || 1} ${n || 1}`}
      shapeRendering="crispEdges"
      className="rounded-control bg-white"
    >
      <rect width={n || 1} height={n || 1} fill="#fff" />
      {n > 0 ? <path d={path} fill="#000" /> : null}
    </svg>
  );
}
