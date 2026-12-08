import { encode } from './encode.ts';
import { getReedSolomonSpec } from './qrcode.ts';
import { QrCodeDataType, type QrEcc } from './types.ts';

// `encode()` embeds a 1-module quiet zone; 3 more lands on the spec's 4-module total.
const MARGIN = 3;

// Per-block Reed-Solomon damage ceiling as a fraction of each block's error-correction capacity
// (`floor(eccPerBlock / 2)`). Keeping every interleaved block at or below 65% of its correction
// capacity guarantees 0% decode failures even when every excavated codeword is corrupted by a dark
// logo, while leaving ≥35% untouched headroom in every block for camera blur, glare, or print noise.
const MAX_RS_BLOCK_DAMAGE_FRACTION = 0.65;
const MAX_CUTOUT_AREA_FRACTION = 0.13;
const DEFAULT_MARK_AREA_FRACTION = 0.065;
const PAD_X = 1.4;
const PAD_Y = 1.2;

const DATA_IMAGE_URI_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

export type QrCenterMark =
  | {
      readonly kind: 'svg';
      /** `minX minY width height` viewBox; its width/height ratio determines the cutout shape. */
      readonly viewBox: string;
      /** Trusted inner SVG markup rendered inside a centered nested `<svg viewBox="...">`. */
      readonly content: string;
      /** Target mark width as a fraction of the QR module grid (clamped to scannable bounds). */
      readonly scale?: number;
    }
  | {
      readonly kind: 'image';
      /** Inline `data:image/(png|jpeg|webp);base64,...` URI so SVGs stay self-contained. */
      readonly href: string;
      /** Natural width / height of the image; defaults to `1` (square). */
      readonly aspectRatio?: number;
      /** Target mark width as a fraction of the QR module grid (clamped to scannable bounds). */
      readonly scale?: number;
      /** Corner radius as a fraction of the smaller mark side (`0` square to `0.5` circle). */
      readonly radius?: number;
    };

export type GenerateQrSvgOptions = {
  readonly size?: number;
  readonly tile?: boolean;
  readonly quietZone?: boolean;
  readonly ink?: string;
  /** Defaults to `'H'` when `mark` is set, otherwise `'L'`. */
  readonly ecc?: QrEcc;
  /** Minimum QR version (1–40); bumped automatically when `mark` needs interior room. */
  readonly minVersion?: number;
  /** Optional center logo/watermark placed in a clean module-aligned cutout. */
  readonly mark?: QrCenterMark;
};

type ParsedMark = {
  readonly aspectRatio: number;
  readonly scale: number | undefined;
  readonly render: (box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly totalSize: number;
  }) => string;
};

const parseViewBox = (
  viewBox: string,
): { readonly normalized: string; readonly aspectRatio: number } => {
  const parts = viewBox
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some(value => !Number.isFinite(value))) {
    throw new RangeError(`Invalid SVG viewBox: "${viewBox}"`);
  }
  const [minX, minY, width, height] = parts;
  if (
    minX === undefined ||
    minY === undefined ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0
  ) {
    throw new RangeError(`SVG viewBox must have positive width and height: "${viewBox}"`);
  }
  return {
    normalized: `${minX} ${minY} ${width} ${height}`,
    aspectRatio: width / height,
  };
};

// Short deterministic FNV-1a id so multiple inline SVGs on one page (e.g. a print sheet) never
// collide on clipPath ids when their geometry differs.
const clipIdFor = (key: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `qr-mark-${(hash >>> 0).toString(36)}`;
};

const fmt = (value: number): string => String(Math.round(value * 1000) / 1000);

const parseMark = (mark: QrCenterMark): ParsedMark => {
  if (mark.scale !== undefined && (!Number.isFinite(mark.scale) || mark.scale <= 0)) {
    throw new RangeError(`Mark scale must be a positive finite number, got: ${mark.scale}`);
  }
  if (mark.kind === 'svg') {
    const { normalized, aspectRatio } = parseViewBox(mark.viewBox);
    return {
      aspectRatio,
      scale: mark.scale,
      render: ({ x, y, width, height }) =>
        `<svg x="${fmt(x)}" y="${fmt(y)}" width="${fmt(width)}" height="${fmt(height)}" viewBox="${normalized}" preserveAspectRatio="xMidYMid meet">${mark.content}</svg>`,
    };
  }

  if (!DATA_IMAGE_URI_PATTERN.test(mark.href)) {
    throw new RangeError(
      'QR image mark href must be a base64 data URI (data:image/png|jpeg|webp;base64,...)',
    );
  }
  const aspectRatio = mark.aspectRatio ?? 1;
  if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    throw new RangeError(`Mark aspectRatio must be positive, got: ${aspectRatio}`);
  }
  const radius = Math.min(0.5, Math.max(0, mark.radius ?? 0));

  return {
    aspectRatio,
    scale: mark.scale,
    render: ({ x, y, width, height, totalSize }) => {
      if (radius === 0) {
        return `<image href="${mark.href}" x="${fmt(x)}" y="${fmt(y)}" width="${fmt(width)}" height="${fmt(height)}" preserveAspectRatio="xMidYMid meet"/>`;
      }
      const rx = Math.min(width, height) * radius;
      const id = clipIdFor(
        `${totalSize}:${fmt(x)}:${fmt(y)}:${fmt(width)}:${fmt(height)}:${fmt(rx)}`,
      );
      return [
        `<defs><clipPath id="${id}"><rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(width)}" height="${fmt(height)}" rx="${fmt(rx)}" ry="${fmt(rx)}"/></clipPath></defs>`,
        `<image href="${mark.href}" x="${fmt(x)}" y="${fmt(y)}" width="${fmt(width)}" height="${fmt(height)}" preserveAspectRatio="xMidYMid meet" clip-path="url(#${id})"/>`,
      ].join('');
    },
  };
};

// Odd module counts keep cutouts centered symmetrically around the odd-sized QR grid.
const toOdd = (value: number, min: number, max: number): number => {
  const clamped = Math.min(max, Math.max(min, Math.round(value)));
  if (clamped % 2 === 1) return clamped;
  if (clamped + 1 <= max) return clamped + 1;
  return Math.max(min, clamped - 1);
};

type CutoutLayout = {
  readonly cutW: number;
  readonly cutH: number;
  readonly markW: number;
  readonly markH: number;
};

type CodewordPlacement = {
  readonly numBlocks: number;
  readonly maxDamagedPerBlock: number;
  /** Encoded `(blockIndex << 16) | codewordInBlock` per unbordered QR data module, or -1. */
  readonly cellCodeword: Int32Array;
  readonly moduleCount: number;
  readonly center: number;
  readonly types: readonly (readonly QrCodeDataType[])[];
};

const buildCodewordPlacement = (
  version: number,
  ecc: QrEcc,
  types: readonly (readonly QrCodeDataType[])[],
  moduleCount: number,
): CodewordPlacement => {
  const { numBlocks, eccPerBlock, rawCodewords } = getReedSolomonSpec(version, ecc);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortDataLen = Math.floor(rawCodewords / numBlocks) - eccPerBlock;

  // Mirror QrCode.addEccAndInterleave's exact interleaving order so each bit index maps to its
  // exact Reed-Solomon block and position within that block.
  const cwPacked = new Int32Array(rawCodewords);
  let idx = 0;
  for (let i = 0; i < shortDataLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      cwPacked[idx++] = (b << 16) | i;
    }
  }
  for (let b = numShortBlocks; b < numBlocks; b++) {
    cwPacked[idx++] = (b << 16) | shortDataLen;
  }
  for (let i = 0; i < eccPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) {
      cwPacked[idx++] = (b << 16) | (shortDataLen + 1 + i);
    }
  }

  const cellCodeword = new Int32Array(moduleCount * moduleCount).fill(-1);
  let bitIdx = 0;
  for (let right = moduleCount - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < moduleCount; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? moduleCount - 1 - vert : vert;
        if (types[y + 1]?.[x + 1] === QrCodeDataType.Data && bitIdx < rawCodewords * 8) {
          cellCodeword[y * moduleCount + x] = cwPacked[bitIdx >>> 3] ?? -1;
          bitIdx++;
        }
      }
    }
  }

  const blockCapacity = Math.floor(eccPerBlock / 2);
  return {
    numBlocks,
    maxDamagedPerBlock: Math.max(1, Math.floor(blockCapacity * MAX_RS_BLOCK_DAMAGE_FRACTION)),
    cellCodeword,
    moduleCount,
    center: (moduleCount - 1) / 2,
    types,
  };
};

// Checks that a centered cutout fits inside every RS block's damage budget and never clips an
// off-center alignment pattern (only V7+'s single dead-center alignment pattern may be cleared).
const cutoutFitsBudget = (placement: CodewordPlacement, cutW: number, cutH: number): boolean => {
  const { moduleCount, center, types, cellCodeword, numBlocks, maxDamagedPerBlock } = placement;
  const halfW = (cutW - 1) / 2;
  const halfH = (cutH - 1) / 2;
  const x0 = Math.max(0, center - halfW);
  const x1 = Math.min(moduleCount - 1, center + halfW);
  const y0 = Math.max(0, center - halfH);
  const y1 = Math.min(moduleCount - 1, center + halfH);

  const damaged = Array.from({ length: numBlocks }, () => new Set<number>());
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const cellType = types[y + 1]?.[x + 1];
      if (
        cellType === QrCodeDataType.Alignment &&
        (Math.abs(x - center) > 2 || Math.abs(y - center) > 2)
      ) {
        return false;
      }
      const packed = cellCodeword[y * moduleCount + x] ?? -1;
      if (packed >= 0) {
        const block = packed >>> 16;
        const set = damaged[block];
        if (set !== undefined) {
          set.add(packed & 0xffff);
          if (set.size > maxDamagedPerBlock) return false;
        }
      }
    }
  }
  return true;
};

const computeCutout = (
  placement: CodewordPlacement,
  { aspectRatio, scale }: Pick<ParsedMark, 'aspectRatio' | 'scale'>,
): CutoutLayout => {
  const { moduleCount } = placement;
  // Stay clear of finder+format bands (0..8) on the short axis and timing (6) on the long axis.
  const maxSafeW = aspectRatio >= 1 ? moduleCount - 14 : moduleCount - 18;
  const maxSafeH = aspectRatio >= 1 ? moduleCount - 18 : moduleCount - 14;
  const minCutW = aspectRatio < 0.25 ? 3 : 5;
  const minCutH = aspectRatio > 3 ? 3 : 5;
  const boundedMaxW = Math.max(minCutW, maxSafeW);
  const boundedMaxH = Math.max(minCutH, maxSafeH);

  const desiredMarkW =
    scale !== undefined
      ? Math.min(0.65, Math.max(0.12, scale)) * moduleCount
      : Math.sqrt(DEFAULT_MARK_AREA_FRACTION * moduleCount * moduleCount * aspectRatio);
  const desiredMarkH = desiredMarkW / aspectRatio;

  let cutW = toOdd(desiredMarkW + PAD_X, minCutW, boundedMaxW);
  let cutH = toOdd(desiredMarkH + PAD_Y, minCutH, boundedMaxH);

  const maxArea = MAX_CUTOUT_AREA_FRACTION * moduleCount * moduleCount;
  while (
    (cutW * cutH > maxArea || !cutoutFitsBudget(placement, cutW, cutH)) &&
    (cutW > minCutW || cutH > minCutH)
  ) {
    const shrinkW =
      cutW > minCutW &&
      (cutH <= minCutH || (cutW - PAD_X) / Math.max(1, cutH - PAD_Y) >= aspectRatio);
    if (shrinkW) {
      cutW -= 2;
    } else {
      cutH -= 2;
    }
  }

  const innerW = Math.max(1, cutW - PAD_X);
  const innerH = Math.max(1, cutH - PAD_Y);
  const markW = innerW / innerH > aspectRatio ? innerH * aspectRatio : innerW;
  const markH = innerW / innerH > aspectRatio ? innerH : innerW / aspectRatio;

  return { cutW, cutH, markW, markH };
};

// Dark modules on a light ground, whatever the page around it looks like: a themed or inverted code
// is one some phone cameras won't read. `ink` is black unless a design's own near-black ink is
// wanted. By default the modules sit on a white tile with the full quiet zone. `tile: false` leaves
// the ground clear, for a code drawn straight onto a light paper, and `quietZone: false` crops to
// the modules, for a caller whose own padding keeps the code clear, so it lines up with what's
// beside it.
export const generateQrSvg = (
  data: string,
  {
    size = 256,
    tile = true,
    quietZone = true,
    ink = '#000000',
    ecc,
    minVersion,
    mark,
  }: GenerateQrSvgOptions = {},
): string => {
  const parsedMark = mark === undefined ? undefined : parseMark(mark);
  const effectiveEcc = ecc ?? (parsedMark === undefined ? 'L' : 'H');
  const requiredMinVersion = (() => {
    if (parsedMark === undefined) return 1;
    // Wide/tall marks need Version 5 (37×37, 4 blocks × 11-codeword capacity) so a 5-module-tall
    // center wordmark fits inside every Reed-Solomon block's 65% damage budget (V3 has only 2
    // blocks, and V4-H drops to 8-codeword capacity per block).
    if (parsedMark.aspectRatio > 1.8 || parsedMark.aspectRatio < 0.55) return 5;
    return 2;
  })();
  const effectiveMinVersion = Math.max(minVersion ?? 1, requiredMinVersion);

  const {
    version,
    ecc: actualEcc,
    data: matrix,
    types,
  } = encode(data, {
    ecc: effectiveEcc,
    minVersion: effectiveMinVersion,
  });
  // Without a quiet zone, encode()'s 1-module border is cropped off too.
  const margin = quietZone ? MARGIN : -1;
  const totalSize = matrix.length + margin * 2;
  // `encode()` adds a 1-module border around the N×N QR grid.
  const moduleCount = matrix.length - 2;
  const center = (matrix.length - 1) / 2;

  const cutout =
    parsedMark === undefined
      ? undefined
      : computeCutout(buildCodewordPlacement(version, actualEcc, types, moduleCount), parsedMark);
  const halfCutW = cutout === undefined ? -1 : (cutout.cutW - 1) / 2;
  const halfCutH = cutout === undefined ? -1 : (cutout.cutH - 1) / 2;

  const isExcavated = (x: number, y: number): boolean => {
    if (cutout === undefined) return false;
    if (Math.abs(x - center) > halfCutW || Math.abs(y - center) > halfCutH) return false;
    const cellType = types[y]?.[x];
    // Never clear finder, timing, format/version, or off-center alignment modules.
    if (cellType === QrCodeDataType.Data) return true;
    return (
      cellType === QrCodeDataType.Alignment &&
      Math.abs(x - center) <= 2 &&
      Math.abs(y - center) <= 2
    );
  };

  const path = matrix
    .flatMap((row, y) =>
      row.flatMap((isDark, x) =>
        isDark && !isExcavated(x, y) ? [`M${x + margin},${y + margin}h1v1h-1z`] : [],
      ),
    )
    .join('');

  const markSvg =
    parsedMark === undefined || cutout === undefined
      ? ''
      : parsedMark.render({
          x: (totalSize - cutout.markW) / 2,
          y: (totalSize - cutout.markH) / 2,
          width: cutout.markW,
          height: cutout.markH,
          totalSize,
        });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" width="${size}" height="${size}">`,
    tile ? `<rect width="${totalSize}" height="${totalSize}" fill="#ffffff"/>` : '',
    // Keep `crispEdges` on the QR modules only so diagonal/curved center marks stay anti-aliased.
    `<path d="${path}" fill="${ink}" shape-rendering="crispEdges"/>`,
    markSvg,
    '</svg>',
  ].join('');
};
