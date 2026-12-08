import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';
import { generateQrMatrix } from './index.ts';

const decodeMatrix = (matrix: readonly (readonly boolean[])[], scale = 4): string | null => {
  // Add 3 modules of white padding around encode()'s 1-module border for a full 4-module quiet zone.
  const pad = 3;
  const totalModules = matrix.length + pad * 2;
  const width = totalModules * scale;
  const rgba = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < matrix.length; y++) {
    const row = matrix[y]!;
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const offset = (((y + pad) * scale + dy) * width + (x + pad) * scale + dx) * 4;
          rgba[offset] = 0;
          rgba[offset + 1] = 0;
          rgba[offset + 2] = 0;
        }
      }
    }
  }
  return jsQR(rgba, width, width)?.data ?? null;
};

describe('generateQrMatrix', () => {
  it('wraps a square QR grid in a 1-module light quiet-zone border', () => {
    // Version 1 is 21×21 modules; +1 border on each side yields 23×23.
    const matrix = generateQrMatrix('test');
    expect(matrix).toHaveLength(23);
    for (const row of matrix) expect(row).toHaveLength(23);
    expect(matrix[0]!.every(cell => !cell)).toBe(true);
    expect(matrix.at(-1)!.every(cell => !cell)).toBe(true);
    expect(matrix.every(row => !row[0] && !row.at(-1))).toBe(true);
  });

  it.each([
    ['numeric', '0123456789'],
    ['alphanumeric', 'HELLO WORLD 42'],
    ['utf-8', 'https://example.com/café?x=1'],
  ])('encodes %s payloads into a matrix decodable by jsQR', (_mode, payload) => {
    expect(decodeMatrix(generateQrMatrix(payload))).toBe(payload);
  });

  it('respects minVersion when sizing the matrix', () => {
    // Version 3 is 29×29 modules; +1 border on each side yields 31×31.
    const matrix = generateQrMatrix('hi', { minVersion: 3, ecc: 'H' });
    expect(matrix).toHaveLength(31);
    expect(decodeMatrix(matrix)).toBe('hi');
  });
});
