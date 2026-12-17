import { generateQrMatrix } from '@internal/qr';
import { cn } from 'cn';
import { useMemo } from 'react';

const QUIET = 3;

export const QrCode = (p: { value: string; label: string; size?: number; className?: string }) => {
  const { size = 192 } = p;
  const { n, d } = useMemo(() => {
    const m = generateQrMatrix(p.value);
    const d = m
      .flatMap((row, y) => row.flatMap((c, x) => (c ? [`M${x + QUIET},${y + QUIET}h1v1h-1z`] : [])))
      .join('');
    return { n: m.length + QUIET * 2, d };
  }, [p.value]);
  return (
    <div className={cn('inline-block border border-rule bg-white p-3', p.className)}>
      <svg
        role="img"
        aria-label={p.label}
        xmlns="http://www.w3.org/2000/svg"
        viewBox={`0 0 ${n} ${n}`}
        width={size}
        height={size}
        className="block"
      >
        <rect width={n} height={n} fill="#ffffff" />
        <path d={d} fill="#000000" shapeRendering="crispEdges" />
      </svg>
    </div>
  );
};
