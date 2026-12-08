/**
 * Vendored from uqr (https://github.com/unjs/uqr)
 * MIT License - Copyright (c) Project Nayuki
 */

export const QrCodeDataType = {
  Border: -1,
  Data: 0,
  Function: 1,
  Position: 2,
  Timing: 3,
  Alignment: 4,
} as const;

export type QrCodeDataType = (typeof QrCodeDataType)[keyof typeof QrCodeDataType];

export type QrEcc = 'L' | 'M' | 'Q' | 'H';

export type QrCodeGenerateResult = {
  version: number;
  ecc: QrEcc;
  size: number;
  maskPattern: number;
  data: boolean[][];
  types: QrCodeDataType[][];
};
