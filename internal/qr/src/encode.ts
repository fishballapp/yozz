/**
 * Vendored from uqr (https://github.com/unjs/uqr)
 * MIT License - Copyright (c) Project Nayuki
 */

import { ECC_BY_ORDINAL, EccMap, encodeSegments, makeBytes, makeSegments } from './qrcode.ts';
import { QrCodeDataType, type QrCodeGenerateResult, type QrEcc } from './types.ts';

export type { QrCodeGenerateResult, QrEcc } from './types.ts';

export type EncodeOptions = {
  readonly ecc?: QrEcc;
  readonly minVersion?: number;
};

export function encode(
  data: string | Readonly<Array<number>>,
  { ecc = 'L', minVersion = 1 }: EncodeOptions = {},
): QrCodeGenerateResult {
  const segment = (() => {
    if (typeof data === 'string') return makeSegments(data);
    if (Array.isArray(data)) return [makeBytes(data)];
    return undefined;
  })();

  if (!segment) {
    throw new Error(`Only string and binary data are supported, but got: ${typeof data}`);
  }

  const qr = encodeSegments(segment, EccMap[ecc], minVersion);

  return addBorder(
    {
      version: qr.version,
      ecc: ECC_BY_ORDINAL[qr.ecc[0]] ?? ecc,
      maskPattern: qr.mask,
      size: qr.size,
      data: qr.modules,
      types: qr.types,
    },
    1,
  );
}

function addBorder(input: QrCodeGenerateResult, border: number): QrCodeGenerateResult {
  if (!border) return input;

  const { size } = input;
  const newSize = size + border * 2;

  input.size = newSize;

  for (const row of input.data) {
    for (let i = 0; i < border; i++) {
      row.unshift(false);
      row.push(false);
    }
  }
  for (let i = 0; i < border; i++) {
    input.data.unshift(Array.from({ length: newSize }, () => false));
    input.data.push(Array.from({ length: newSize }, () => false));
  }

  const b = QrCodeDataType.Border;
  for (const row of input.types) {
    for (let i = 0; i < border; i++) {
      row.unshift(b);
      row.push(b);
    }
  }
  for (let i = 0; i < border; i++) {
    input.types.unshift(Array.from({ length: newSize }, () => b));
    input.types.push(Array.from({ length: newSize }, () => b));
  }

  return input;
}
