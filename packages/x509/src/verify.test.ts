import { describe, expect, it } from 'vitest';
import { DerError, type DerFailureCode } from './der.ts';
import { ecdsaDerToP1363 } from './verify.ts';

const signature = (...hexOctets: readonly string[]): Uint8Array =>
  Uint8Array.fromHex(hexOctets.join('').replaceAll(' ', ''));

describe('ecdsaDerToP1363', () => {
  it('pads each scalar to the full width', () => {
    expect(ecdsaDerToP1363(signature('30 06', '02 01 05', '02 01 07'), 4).toHex()).toBe(
      '0000000500000007',
    );
  });

  it('drops the sign octet of a scalar as wide as the curve', () => {
    expect(ecdsaDerToP1363(signature('30 08', '02 03 00 ff 01', '02 01 07'), 2).toHex()).toBe(
      'ff010007',
    );
  });

  it.each<{ readonly why: string; readonly der: Uint8Array; readonly code: DerFailureCode }>([
    { why: 'no octets', der: signature(), code: 'malformed-structure' },
    { why: 'a SET', der: signature('31 06', '02 01 05', '02 01 07'), code: 'unexpected-tag' },
    { why: 'one scalar', der: signature('30 03', '02 01 05'), code: 'malformed-structure' },
    {
      why: 'three scalars',
      der: signature('30 09', '02 01 05', '02 01 07', '02 01 09'),
      code: 'malformed-structure',
    },
    {
      why: 'octets after the SEQUENCE',
      der: signature('30 06', '02 01 05', '02 01 07', '00'),
      code: 'trailing-data',
    },
    {
      why: 'a scalar that is no INTEGER',
      der: signature('30 06', '04 01 05', '02 01 07'),
      code: 'unexpected-tag',
    },
    {
      why: 'a needlessly padded scalar',
      der: signature('30 07', '02 02 00 05', '02 01 07'),
      code: 'malformed-value',
    },
    { why: 'zero', der: signature('30 06', '02 01 00', '02 01 07'), code: 'malformed-value' },
    {
      why: 'a negative scalar',
      der: signature('30 06', '02 01 ff', '02 01 07'),
      code: 'malformed-value',
    },
    {
      why: 'a scalar wider than the curve',
      der: signature('30 08', '02 03 01 00 00', '02 01 07'),
      code: 'malformed-value',
    },
  ])('rejects $why', ({ der, code }) => {
    expect(() => ecdsaDerToP1363(der, 2)).toThrow(DerError);
    expect(() => ecdsaDerToP1363(der, 2)).toThrow(expect.objectContaining({ code }));
  });
});
