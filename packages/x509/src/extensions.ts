import { DerError, type DerScanner, failStructure, UNIVERSAL_TAG } from './der.ts';
import { type Name, parseName } from './distinguished-name.ts';

/** Verbatim, never normalised: a dNSName with an embedded NUL keeps it, for the matcher to refuse. */
export type GeneralName =
  | { readonly kind: 'rfc822' | 'dns' | 'uri'; readonly value: string }
  | { readonly kind: 'ip'; readonly bytes: Uint8Array }
  | { readonly kind: 'directory'; readonly name: Name }
  /** Kept, because a constraint over a dropped form would be silently satisfied. */
  | { readonly kind: 'other'; readonly tagNumber: number; readonly bytes: Uint8Array };
export type BasicConstraints = {
  readonly isCa: boolean;
  /** `null` means unlimited. */
  readonly maximumPathLength: number | null;
};
export type GeneralSubtree = { readonly base: GeneralName };
export type NameConstraints = {
  readonly permitted: readonly GeneralSubtree[];
  readonly excluded: readonly GeneralSubtree[];
};
export type AuthorityKeyIdentifier = {
  readonly keyIdentifier: Uint8Array | null;
  readonly hasIssuerAndSerial: boolean;
};

/** KeyUsage's named bits, in bit order. */
const KEY_USAGE_BITS = [
  'digitalSignature',
  'nonRepudiation',
  'keyEncipherment',
  'dataEncipherment',
  'keyAgreement',
  'keyCertSign',
  'cRLSign',
  'encipherOnly',
  'decipherOnly',
] as const;
export type KeyUsageName = (typeof KEY_USAGE_BITS)[number];

type ExtensionValues = {
  readonly basicConstraints: BasicConstraints;
  readonly keyUsage: ReadonlySet<KeyUsageName>;
  readonly extendedKeyUsage: readonly string[];
  readonly subjectAltName: readonly GeneralName[];
  readonly nameConstraints: NameConstraints;
  readonly subjectKeyIdentifier: Uint8Array;
  readonly authorityKeyIdentifier: AuthorityKeyIdentifier;
  /** Only the count: nothing consults AIA, but an empty one is malformed. */
  readonly authorityInfoAccess: number;
};
export type Extension<T> = { readonly isCritical: boolean; readonly value: T };
type ExtensionSlots<Field extends keyof ExtensionValues> = {
  [Slot in Field]: Extension<ExtensionValues[Slot]> | null;
};
type KnownExtensions = ExtensionSlots<keyof ExtensionValues>;
export type Extensions = Readonly<KnownExtensions> & {
  /** Critical extensions this decoder does not interpret; validation fails closed on any. */
  readonly unrecognisedCritical: readonly string[];
};

export const EMPTY_EXTENSIONS: Extensions = {
  basicConstraints: null,
  keyUsage: null,
  extendedKeyUsage: null,
  subjectAltName: null,
  nameConstraints: null,
  subjectKeyIdentifier: null,
  authorityKeyIdentifier: null,
  authorityInfoAccess: null,
  unrecognisedCritical: [],
};

const asciiDecoder = new TextDecoder('ascii');
const IA5_STRING_KINDS: Readonly<Record<number, 'rfc822' | 'dns' | 'uri'>> = {
  1: 'rfc822',
  2: 'dns',
  6: 'uri',
};
const DIRECTORY_NAME_TAG = 4;
const IP_ADDRESS_TAG = 7;

const parseGeneralName = (
  scanner: DerScanner,
  offset: number,
  end: number,
  depth: number,
): GeneralName => {
  scanner.scanTlv(offset, end, depth);
  const { buffer, tagNumber, isConstructed, contentStart, contentEnd } = scanner;
  if (!scanner.isAtContextClass()) failStructure(offset, 'GeneralName context-tagged');

  if (tagNumber === DIRECTORY_NAME_TAG) {
    if (!isConstructed) failStructure(offset, 'directoryName constructed');
    // EXPLICIT, because `Name` is itself a CHOICE.
    const name = parseName(scanner, contentStart, contentEnd, depth + 1);
    if (scanner.contentEnd !== contentEnd) failStructure(offset, 'directoryName wraps 1 value');
    return { kind: 'directory', name };
  }

  if (isConstructed) scanner.validateTlv(offset, end, depth);
  const content = buffer.subarray(contentStart, contentEnd);
  const ia5StringKind = IA5_STRING_KINDS[tagNumber];
  if (ia5StringKind !== undefined) {
    for (let i = contentStart; i < contentEnd; i++) {
      if ((buffer[i] ?? 0) > 0x7f) {
        throw new DerError('malformed-value', offset, 'IA5String is 7-bit');
      }
    }
    return { kind: ia5StringKind, value: asciiDecoder.decode(content) };
  }
  return tagNumber === IP_ADDRESS_TAG
    ? { kind: 'ip', bytes: content }
    : { kind: 'other', tagNumber, bytes: buffer.subarray(offset, contentEnd) };
};

/** Decodes one extension's `extnValue`, whose content octets are `[start, end)`. */
type ExtensionValueDecoder<T> = (scanner: DerScanner, start: number, end: number) => T;

const decodeBasicConstraints: ExtensionValueDecoder<BasicConstraints> = (scanner, start, end) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.sequence, 'BasicConstraints');
  const sequenceEnd = scanner.contentEnd;
  let position = scanner.contentStart;
  let isCa = false;
  if (position < sequenceEnd) {
    scanner.scanTlv(position, sequenceEnd, 1);
    if (scanner.isAtUniversal(UNIVERSAL_TAG.boolean)) {
      isCa = scanner.readBoolean();
      position = scanner.contentEnd;
    }
  }
  let maximumPathLength: number | null = null;
  if (position < sequenceEnd) {
    scanner.expectUniversal(position, sequenceEnd, 1, UNIVERSAL_TAG.integer, 'INTEGER');
    maximumPathLength = Number(scanner.readInteger());
    if (maximumPathLength < 0 || !Number.isSafeInteger(maximumPathLength)) {
      throw new DerError('malformed-value', scanner.offset, 'pathLenConstraint');
    }
    position = scanner.contentEnd;
  }
  if (position !== sequenceEnd) failStructure(start, 'BasicConstraints trailing');
  return { isCa, maximumPathLength };
};

const decodeKeyUsage: ExtensionValueDecoder<ReadonlySet<KeyUsageName>> = (scanner, start, end) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.bitString, 'KeyUsage');
  const { bytes, unusedBits } = scanner.readBitString();
  const bitCount = bytes.length * 8 - unusedBits;
  // X.690 §8.6.2: bit 0 is the most significant bit of the first octet.
  return new Set(
    KEY_USAGE_BITS.filter(
      (_, bit) => bit < bitCount && ((bytes[bit >> 3] ?? 0) & (0x80 >> (bit & 7))) !== 0,
    ),
  );
};

const decodeExtendedKeyUsage: ExtensionValueDecoder<readonly string[]> = (scanner, start, end) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.sequence, 'ExtKeyUsage');
  const sequenceEnd = scanner.contentEnd;
  const purposeOids: string[] = [];
  for (let position = scanner.contentStart; position < sequenceEnd; position = scanner.contentEnd) {
    scanner.expectUniversal(position, sequenceEnd, 1, UNIVERSAL_TAG.oid, 'OID');
    purposeOids.push(scanner.readOid());
  }
  return purposeOids;
};

const decodeSubjectAltName: ExtensionValueDecoder<readonly GeneralName[]> = (
  scanner,
  start,
  end,
) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.sequence, 'SubjectAltName');
  const sequenceEnd = scanner.contentEnd;
  const names: GeneralName[] = [];
  for (let position = scanner.contentStart; position < sequenceEnd; position = scanner.contentEnd) {
    names.push(parseGeneralName(scanner, position, sequenceEnd, 1));
  }
  return names;
};

const parseGeneralSubtrees = (
  scanner: DerScanner,
  start: number,
  end: number,
): readonly GeneralSubtree[] => {
  const subtrees: GeneralSubtree[] = [];
  for (let position = start; position < end; position = scanner.contentEnd) {
    scanner.expectUniversal(position, end, 2, UNIVERSAL_TAG.sequence, 'GeneralSubtree');
    const subtreeEnd = scanner.contentEnd;
    if (scanner.contentStart === subtreeEnd) failStructure(position, 'empty GeneralSubtree');
    subtrees.push({ base: parseGeneralName(scanner, scanner.contentStart, subtreeEnd, 3) });
    // RFC 5280 §4.2.1.10 forbids both; skipping them would constrain less than stated.
    if (scanner.contentEnd !== subtreeEnd) {
      failStructure(position, 'GeneralSubtree forbids min/max');
    }
  }
  return subtrees;
};

const NAME_CONSTRAINTS_FIELDS = ['permitted', 'excluded'] as const;
const decodeNameConstraints: ExtensionValueDecoder<NameConstraints> = (scanner, start, end) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.sequence, 'NameConstraints');
  const sequenceEnd = scanner.contentEnd;
  const constraints: Partial<
    Record<(typeof NAME_CONSTRAINTS_FIELDS)[number], readonly GeneralSubtree[]>
  > = {};
  for (let position = scanner.contentStart; position < sequenceEnd; ) {
    scanner.scanTlv(position, sequenceEnd, 1);
    const { tagNumber, isConstructed, contentStart, contentEnd } = scanner;
    const field = scanner.isAtContextClass() ? NAME_CONSTRAINTS_FIELDS[tagNumber] : undefined;
    if (field === undefined || !isConstructed) {
      return failStructure(position, 'NameConstraints field');
    }
    // A second list would be a restriction that never reaches validation.
    if (constraints[field] !== undefined) failStructure(position, 'NameConstraints duplicate');
    const subtrees = parseGeneralSubtrees(scanner, contentStart, contentEnd);
    if (subtrees.length === 0) failStructure(position, 'empty GeneralSubtrees');
    constraints[field] = subtrees;
    position = contentEnd;
  }
  const { permitted, excluded } = constraints;
  if (permitted === undefined && excluded === undefined) {
    failStructure(start, 'empty NameConstraints');
  }
  return { permitted: permitted ?? [], excluded: excluded ?? [] };
};

const decodeSubjectKeyIdentifier: ExtensionValueDecoder<Uint8Array> = (scanner, start, end) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.octetString, 'SKI');
  return scanner.buffer.subarray(scanner.contentStart, scanner.contentEnd);
};

const decodeAuthorityKeyIdentifier: ExtensionValueDecoder<AuthorityKeyIdentifier> = (
  scanner,
  start,
  end,
) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.sequence, 'AKI');
  const sequenceEnd = scanner.contentEnd;
  let keyIdentifier: Uint8Array | null = null;
  let hasIssuerAndSerial = false;
  for (let position = scanner.contentStart; position < sequenceEnd; position = scanner.contentEnd) {
    scanner.scanTlv(position, sequenceEnd, 1);
    if (scanner.isAtContext(0)) {
      keyIdentifier ??= scanner.buffer.subarray(scanner.contentStart, scanner.contentEnd);
    }
    // authorityCertIssuer [1] and authorityCertSerialNumber [2], which CABF 7.1.2.11.1 forbids.
    if (scanner.isAtContext(1) || scanner.isAtContext(2)) hasIssuerAndSerial = true;
    if (scanner.isConstructed) scanner.validateTlv(position, sequenceEnd, 1);
  }
  return { keyIdentifier, hasIssuerAndSerial };
};

const countAuthorityInfoAccess: ExtensionValueDecoder<number> = (scanner, start, end) => {
  scanner.expectContained(start, end, UNIVERSAL_TAG.sequence, 'AIA');
  const sequenceEnd = scanner.contentEnd;
  let count = 0;
  for (let position = scanner.contentStart; position < sequenceEnd; count++) {
    position = scanner.validateTlv(position, sequenceEnd, 1);
  }
  if (count === 0) failStructure(start, 'empty AIA');
  return count;
};

type KnownExtension = {
  readonly field: keyof ExtensionValues;
  readonly decodeInto: (
    extensions: KnownExtensions,
    isCritical: boolean,
    scanner: DerScanner,
    start: number,
    end: number,
  ) => void;
};
const knownExtension = <Field extends keyof ExtensionValues>(
  field: Field,
  decodeValue: ExtensionValueDecoder<ExtensionValues[Field]>,
): KnownExtension => ({
  field,
  decodeInto: (extensions: ExtensionSlots<Field>, isCritical, scanner, start, end) => {
    extensions[field] = { isCritical, value: decodeValue(scanner, start, end) };
  },
});
const KNOWN_EXTENSIONS: Readonly<Record<string, KnownExtension>> = {
  '2.5.29.14': knownExtension('subjectKeyIdentifier', decodeSubjectKeyIdentifier),
  '2.5.29.15': knownExtension('keyUsage', decodeKeyUsage),
  '2.5.29.17': knownExtension('subjectAltName', decodeSubjectAltName),
  '2.5.29.19': knownExtension('basicConstraints', decodeBasicConstraints),
  '2.5.29.30': knownExtension('nameConstraints', decodeNameConstraints),
  '2.5.29.35': knownExtension('authorityKeyIdentifier', decodeAuthorityKeyIdentifier),
  '2.5.29.37': knownExtension('extendedKeyUsage', decodeExtendedKeyUsage),
  '1.3.6.1.5.5.7.1.1': knownExtension('authorityInfoAccess', countAuthorityInfoAccess),
};

/** The content octets `[start, end)` of `Extensions`, whose SEQUENCE is at `depth`. */
export const parseExtensions = (
  scanner: DerScanner,
  start: number,
  end: number,
  depth: number,
): Extensions => {
  const unrecognisedCritical: string[] = [];
  const extensions = { ...EMPTY_EXTENSIONS, unrecognisedCritical };
  const unknownOids = new Set<string>();

  for (let position = start; position < end; ) {
    scanner.expectUniversal(position, end, depth + 1, UNIVERSAL_TAG.sequence, 'Extension');
    const extensionEnd = scanner.contentEnd;
    scanner.expectUniversal(
      scanner.contentStart,
      extensionEnd,
      depth + 2,
      UNIVERSAL_TAG.oid,
      'OID',
    );
    const oid = scanner.readOid();
    const known = KNOWN_EXTENSIONS[oid];
    // RFC 5280 §4.2: at most one instance of each extension.
    if (known === undefined ? unknownOids.has(oid) : extensions[known.field] !== null) {
      failStructure(start, `duplicate ${oid}`);
    }

    const afterOid = scanner.contentEnd;
    if (afterOid >= extensionEnd) failStructure(position, 'Extension missing value');
    scanner.scanTlv(afterOid, extensionEnd, depth + 2);
    let isCritical = false;
    if (scanner.isAtUniversal(UNIVERSAL_TAG.boolean)) {
      isCritical = scanner.readBoolean();
      scanner.expectUniversal(
        scanner.contentEnd,
        extensionEnd,
        depth + 2,
        UNIVERSAL_TAG.octetString,
        'extnValue',
      );
    } else if (!scanner.isAtUniversal(UNIVERSAL_TAG.octetString)) {
      throw new DerError('unexpected-tag', scanner.offset, 'expected extnValue');
    }
    if (scanner.contentEnd !== extensionEnd) failStructure(position, 'Extension trailing');

    if (known !== undefined) {
      known.decodeInto(extensions, isCritical, scanner, scanner.contentStart, extensionEnd);
    } else {
      // Its value stays undecoded: some hold types RFC 5280 admits nowhere (Entrust's GeneralString).
      unknownOids.add(oid);
      if (isCritical) unrecognisedCritical.push(oid);
    }
    position = extensionEnd;
  }
  scanner.endAt(end);
  return extensions;
};
