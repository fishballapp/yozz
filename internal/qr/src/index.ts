import { type EncodeOptions, encode } from './encode.ts';

export const generateQrMatrix = (data: string, options?: EncodeOptions): boolean[][] =>
  encode(data, options).data;

export type { EncodeOptions, QrEcc } from './encode.ts';
export * from './svg.ts';
