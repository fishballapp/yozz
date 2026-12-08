import { generateQrMatrix } from '@internal/qr';
import { cn } from 'cn';
import { useMemo } from 'react';

// `generateQrMatrix` embeds a 1-module border; 3 more gives the spec's 4-module quiet zone.
const QUIET_MARGIN = 3;

/**
 * Renders a scannable QR code as native React SVG inside a crisp white quiet-zone plate.
 * Never touches `innerHTML`: modules are emitted as a single crisp-edged `<path>`.
 */
export const QrCode = ({
  value,
  label,
  size = 192,
  className,
}: {
  readonly value: string;
  readonly label: string;
  readonly size?: number;
  readonly className?: string;
}) => {
  const { totalSize, path } = useMemo(() => {
    const matrix = generateQrMatrix(value);
    const total = matrix.length + QUIET_MARGIN * 2;
    const segments: string[] = [];
    for (let y = 0; y < matrix.length; y++) {
      const row = matrix[y];
      if (row === undefined) continue;
      for (let x = 0; x < row.length; x++) {
        if (row[x]) {
          segments.push(`M${x + QUIET_MARGIN},${y + QUIET_MARGIN}h1v1h-1z`);
        }
      }
    }
    return { totalSize: total, path: segments.join('') };
  }, [value]);

  return (
    <div className={cn('inline-block border border-rule bg-white p-3', className)}>
      <svg
        role="img"
        aria-label={label}
        xmlns="http://www.w3.org/2000/svg"
        viewBox={`0 0 ${totalSize} ${totalSize}`}
        width={size}
        height={size}
        className="block"
      >
        <rect width={totalSize} height={totalSize} fill="#ffffff" />
        <path d={path} fill="#000000" shapeRendering="crispEdges" />
      </svg>
    </div>
  );
};
