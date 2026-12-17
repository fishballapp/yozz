import { DerScanner, failStructure, UNIVERSAL_TAG } from './der.ts';

/** `valueDer` keeps its string type: RFC 5280 name comparison turns on it. */
export type AttributeTypeAndValue = { readonly oid: string; readonly valueDer: Uint8Array };
/** Each inner array is one RDN: a SET, which may hold several attributes. */
export type RelativeDistinguishedNames = readonly (readonly AttributeTypeAndValue[])[];
export type Name = {
  readonly der: Uint8Array;
  readonly relativeDistinguishedNames: RelativeDistinguishedNames;
};

/** Content `parseName` has already checked, so it is read without checking again. */
const decodeRelativeDistinguishedNames = (
  buffer: Uint8Array,
  nameStart: number,
  nameEnd: number,
): RelativeDistinguishedNames => {
  const scanner = new DerScanner(buffer);
  const relativeDistinguishedNames: AttributeTypeAndValue[][] = [];
  for (let rdnStart = nameStart; rdnStart < nameEnd; ) {
    scanner.scanTlv(rdnStart, nameEnd, 1);
    const rdnEnd = scanner.contentEnd;
    const attributes: AttributeTypeAndValue[] = [];
    for (let attributeStart = scanner.contentStart; attributeStart < rdnEnd; ) {
      scanner.scanTlv(attributeStart, rdnEnd, 2);
      const attributeEnd = scanner.contentEnd;
      scanner.scanTlv(scanner.contentStart, attributeEnd, 3);
      attributes.push({
        oid: scanner.readOid(),
        valueDer: buffer.subarray(scanner.contentEnd, attributeEnd),
      });
      attributeStart = attributeEnd;
    }
    relativeDistinguishedNames.push(attributes);
    rdnStart = rdnEnd;
  }
  return relativeDistinguishedNames;
};

/**
 * Checks the whole Name now and decodes its attributes only when asked: path building compares
 * `der`, and only a directoryName constraint reads the attributes.
 */
export const parseName = (
  scanner: DerScanner,
  offset: number,
  end: number,
  depth: number,
): Name => {
  scanner.expectUniversal(offset, end, depth, UNIVERSAL_TAG.sequence, 'Name');
  const { buffer, contentStart: nameStart, contentEnd: nameEnd } = scanner;
  for (let rdnStart = nameStart; rdnStart < nameEnd; ) {
    scanner.expectUniversal(rdnStart, nameEnd, depth + 1, UNIVERSAL_TAG.set, 'RDN');
    const rdnEnd = scanner.contentEnd;
    // RFC 5280 §4.1.2.4: SET SIZE (1..MAX).
    if (scanner.contentStart === rdnEnd) failStructure(rdnStart, 'empty RDN');
    for (let attributeStart = scanner.contentStart; attributeStart < rdnEnd; ) {
      scanner.expectUniversal(attributeStart, rdnEnd, depth + 2, UNIVERSAL_TAG.sequence, 'ATV');
      const attributeEnd = scanner.contentEnd;
      scanner.expectUniversal(
        scanner.contentStart,
        attributeEnd,
        depth + 3,
        UNIVERSAL_TAG.oid,
        'OID',
      );
      scanner.readOid();
      const valueStart = scanner.contentEnd;
      if (
        valueStart >= attributeEnd ||
        scanner.validateTlv(valueStart, attributeEnd, depth + 3) !== attributeEnd
      ) {
        failStructure(attributeStart, 'ATV malformed');
      }
      attributeStart = attributeEnd;
    }
    rdnStart = rdnEnd;
  }
  scanner.endAt(nameEnd);
  let decoded: RelativeDistinguishedNames | null = null;
  return {
    der: buffer.subarray(offset, nameEnd),
    get relativeDistinguishedNames() {
      decoded ??= decodeRelativeDistinguishedNames(buffer, nameStart, nameEnd);
      return decoded;
    },
  };
};
