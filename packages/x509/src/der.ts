/** Certificates nest about ten deep; this fires long before V8's own stack does. */
const MAX_DEPTH = 32;
/** Depth does not bound this: a shallow value can hold a million empty TLVs. */
const MAX_NODES = 50_000;
/** Keeps every length sum inside a safe integer. */
const MAX_LENGTH_OCTETS = 4;
const MAX_TAG_OCTETS = 4;
/** No real arc comes close; an unbounded one grows a bigint. */
const MAX_OID_ARC_OCTETS = 16;

export type DerFailureCode =
  | 'truncated'
  | 'indefinite-length'
  | 'reserved-length'
  | 'non-minimal-length'
  | 'length-too-large'
  | 'non-minimal-tag'
  | 'tag-too-large'
  | 'wrong-form'
  | 'unsupported-universal-tag'
  | 'depth-exceeded'
  | 'trailing-data'
  | 'unexpected-tag'
  | 'malformed-structure'
  | 'malformed-value';

export class DerError extends Error {
  readonly code: DerFailureCode;
  readonly offset: number;
  constructor(code: DerFailureCode, offset: number, detail: string) {
    super(`${code} at offset ${offset}: ${detail}`);
    this.name = 'DerError';
    this.code = code;
    this.offset = offset;
  }
}

const fail = (code: DerFailureCode, offset: number, detail: string): never => {
  throw new DerError(code, offset, detail);
};
export const failStructure = (offset: number, detail: string): never =>
  fail('malformed-structure', offset, detail);

export const UNIVERSAL_TAG = {
  boolean: 1,
  integer: 2,
  bitString: 3,
  octetString: 4,
  null: 5,
  oid: 6,
  utf8String: 12,
  sequence: 16,
  set: 17,
  printableString: 19,
  teletexString: 20,
  ia5String: 22,
  utcTime: 23,
  generalizedTime: 24,
  universalString: 28,
  bmpString: 30,
} as const;

const PRIMITIVE_FORM = 1;
const CONSTRUCTED_FORM = 2;
/** X.690 §10.2: the form DER requires of each universal tag. A tag left at zero is refused. */
const REQUIRED_FORM = new Uint8Array(32);
for (const tagNumber of Object.values(UNIVERSAL_TAG)) REQUIRED_FORM[tagNumber] = PRIMITIVE_FORM;
REQUIRED_FORM[UNIVERSAL_TAG.sequence] = CONSTRUCTED_FORM;
REQUIRED_FORM[UNIVERSAL_TAG.set] = CONSTRUCTED_FORM;

const UNIVERSAL_CLASS = 0;
const CONTEXT_CLASS = 2;

const byteAt = (buffer: Uint8Array, position: number, end: number): number =>
  position >= end ? fail('truncated', position, 'unexpected EOF') : (buffer[position] ?? 0);

/**
 * Walks one encoding, holding the header of the last TLV scanned and what is left of the node
 * budget. One scanner serves a whole top-level parse, so walking a certificate allocates nothing
 * per TLV, and no parse can disturb another. That sets the two rules every parser here follows:
 *
 * - **Reading:** a field holds only until the next scan, by this code or by any parser it calls.
 *   Copy what must outlive one into a local first, above all the enclosing `contentEnd`.
 * - **Returning:** a parser that consumes a TLV leaves `contentEnd` at that TLV's end, through
 *   `endAt` if it scanned inside, so its caller resumes from `scanner.contentEnd`.
 */
export class DerScanner {
  readonly buffer: Uint8Array;
  /** The two class bits as encoded; `isAtUniversal` and `isAtContext` name the ones X.509 uses. */
  classBits: number = UNIVERSAL_CLASS;
  tagNumber = 0;
  isConstructed = false;
  /** Of the identifier octet. */
  offset = 0;
  contentStart = 0;
  contentEnd = 0;
  private remainingNodes = MAX_NODES;

  constructor(buffer: Uint8Array) {
    this.buffer = buffer;
  }

  endAt(position: number): void {
    this.contentEnd = position;
  }
  isAtUniversal(tagNumber: number): boolean {
    return this.classBits === UNIVERSAL_CLASS && this.tagNumber === tagNumber;
  }
  isAtContext(tagNumber: number): boolean {
    return this.classBits === CONTEXT_CLASS && this.tagNumber === tagNumber;
  }
  isAtContextClass(): boolean {
    return this.classBits === CONTEXT_CLASS;
  }

  /** Reads one header. `end` is the enclosing bound: no length may run past it. */
  scanTlv(offset: number, end: number, depth: number): void {
    const { buffer } = this;
    if (depth > MAX_DEPTH) fail('depth-exceeded', offset, `depth > ${MAX_DEPTH}`);
    if (--this.remainingNodes < 0) fail('depth-exceeded', offset, `over ${MAX_NODES} nodes`);
    const identifier = byteAt(buffer, offset, end);
    const classBits = identifier >> 6;
    const isConstructed = (identifier & 0x20) !== 0;
    let tagNumber = identifier & 0x1f;
    let position = offset + 1;
    if (tagNumber === 0x1f) {
      tagNumber = 0;
      for (;;) {
        const tagOctet = byteAt(buffer, position, end);
        if (position === offset + 1 && tagOctet === 0x80) {
          fail('non-minimal-tag', offset, 'leading 0x80');
        }
        if (position - offset > MAX_TAG_OCTETS) {
          fail('tag-too-large', offset, `over ${MAX_TAG_OCTETS} tag octets`);
        }
        tagNumber = tagNumber * 128 + (tagOctet & 0x7f);
        position++;
        if ((tagOctet & 0x80) === 0) break;
      }
      if (tagNumber < 0x1f) fail('non-minimal-tag', offset, 'fits short form');
    }
    const lengthOffset = position;
    const firstLengthOctet = byteAt(buffer, position++, end);
    let length = firstLengthOctet;
    if (firstLengthOctet >= 0x80) {
      if (firstLengthOctet === 0x80) fail('indefinite-length', lengthOffset, 'indefinite length');
      if (firstLengthOctet === 0xff) fail('reserved-length', lengthOffset, 'reserved length');
      const lengthOctets = firstLengthOctet & 0x7f;
      if (lengthOctets > MAX_LENGTH_OCTETS) {
        fail('length-too-large', lengthOffset, `${lengthOctets} length octets`);
      }
      length = 0;
      for (let i = 0; i < lengthOctets; i++) {
        const lengthOctet = byteAt(buffer, position++, end);
        if (i === 0 && lengthOctet === 0) fail('non-minimal-length', lengthOffset, 'leading zero');
        length = length * 256 + lengthOctet;
      }
      if (length < 0x80) fail('non-minimal-length', lengthOffset, 'fits short form');
    }
    const contentEnd = position + length;
    if (contentEnd > end) fail('truncated', offset, `needs ${length}, ${end - position} remain`);
    if (classBits === UNIVERSAL_CLASS) {
      const requiredForm = REQUIRED_FORM[tagNumber] ?? 0;
      if (requiredForm === 0) fail('unsupported-universal-tag', offset, `tag ${tagNumber}`);
      if ((requiredForm === CONSTRUCTED_FORM) !== isConstructed) {
        fail('wrong-form', offset, `tag ${tagNumber}`);
      }
    }
    this.classBits = classBits;
    this.tagNumber = tagNumber;
    this.isConstructed = isConstructed;
    this.offset = offset;
    this.contentStart = position;
    this.contentEnd = contentEnd;
  }

  /** Checks a TLV and everything nested in it; returns its end, where the scanner is left too. */
  validateTlv(offset: number, end: number, depth: number): number {
    this.scanTlv(offset, end, depth);
    const { isConstructed, contentStart, contentEnd } = this;
    if (!isConstructed) return contentEnd;
    for (let position = contentStart; position < contentEnd; ) {
      position = this.validateTlv(position, contentEnd, depth + 1);
    }
    this.endAt(contentEnd);
    return contentEnd;
  }

  expectUniversal(
    position: number,
    end: number,
    depth: number,
    tagNumber: number,
    what: string,
  ): void {
    if (position >= end) failStructure(position, `missing ${what}`);
    this.scanTlv(position, end, depth);
    if (!this.isAtUniversal(tagNumber)) fail('unexpected-tag', this.offset, `expected ${what}`);
  }

  /**
   * `expectUniversal` for a complete encoding filling `[start, end)`: the whole input, or one an
   * OCTET STRING wraps. Depth starts again inside it, but its nodes come out of the same budget.
   */
  expectContained(start: number, end: number, tagNumber: number, what: string): void {
    this.expectUniversal(start, end, 0, tagNumber, what);
    if (this.contentEnd !== end) fail('trailing-data', this.contentEnd, 'trailing bytes');
  }

  readBoolean(): boolean {
    return readBoolean(this.buffer, this.contentStart, this.contentEnd, this.offset);
  }
  readInteger(): bigint {
    return readInteger(this.buffer, this.contentStart, this.contentEnd, this.offset);
  }
  readOid(): string {
    return readOid(this.buffer, this.contentStart, this.contentEnd, this.offset);
  }
  readBitString(): BitString {
    return readBitString(this.buffer, this.contentStart, this.contentEnd, this.offset);
  }
  readTime(): Temporal.Instant {
    if (this.classBits !== UNIVERSAL_CLASS) fail('unexpected-tag', this.offset, 'expected time');
    return readTime(this.buffer, this.contentStart, this.contentEnd, this.tagNumber, this.offset);
  }
}

export type TagClass = 'universal' | 'application' | 'context' | 'private';
const TAG_CLASSES: readonly TagClass[] = ['universal', 'application', 'context', 'private'];

type DerNodeBase = {
  readonly tagClass: TagClass;
  readonly tagNumber: number;
  readonly offset: number;
  readonly bytes: Uint8Array;
  readonly content: Uint8Array;
};
export type DerNode =
  | (DerNodeBase & { readonly isConstructed: false })
  | (DerNodeBase & { readonly isConstructed: true; readonly children: readonly DerNode[] });

const decodeNode = (scanner: DerScanner, offset: number, end: number, depth: number): DerNode => {
  scanner.scanTlv(offset, end, depth);
  const { buffer, classBits, tagNumber, isConstructed, contentStart, contentEnd } = scanner;
  const base = {
    tagClass: TAG_CLASSES[classBits] ?? 'private',
    tagNumber,
    offset,
    bytes: buffer.subarray(offset, contentEnd),
    content: buffer.subarray(contentStart, contentEnd),
  };
  if (!isConstructed) return { ...base, isConstructed: false };
  const children: DerNode[] = [];
  for (let position = contentStart; position < contentEnd; ) {
    const child = decodeNode(scanner, position, contentEnd, depth + 1);
    children.push(child);
    position += child.bytes.length;
  }
  return { ...base, isConstructed: true, children };
};

/** Exactly one TLV; re-enter a nested value with `decodeDer(node.content)`. */
export const decodeDer = (input: Uint8Array): DerNode => {
  const node = decodeNode(new DerScanner(input), 0, input.length, 0);
  if (node.bytes.length !== input.length) {
    fail('trailing-data', node.bytes.length, 'trailing bytes');
  }
  return node;
};

/** Reads the content octets `[start, end)` of the TLV at `offset`, which is only for errors. */
type ContentReader<T> = (buffer: Uint8Array, start: number, end: number, offset: number) => T;

const decodeUniversal = <T>(
  node: DerNode,
  tagNumber: number,
  what: string,
  readContent: ContentReader<T>,
): T => {
  if (node.tagClass !== 'universal' || node.tagNumber !== tagNumber) {
    fail('unexpected-tag', node.offset, what);
  }
  return readContent(node.content, 0, node.content.length, node.offset);
};

const readBoolean: ContentReader<boolean> = (buffer, start, end, offset) => {
  if (end - start !== 1) fail('malformed-value', offset, 'BOOLEAN is 1 octet');
  const octet = buffer[start];
  if (octet === 0x00) return false;
  if (octet === 0xff) return true;
  return fail('malformed-value', offset, `invalid BOOLEAN 0x${octet?.toString(16)}`);
};
export const decodeBoolean = (node: DerNode) =>
  decodeUniversal(node, UNIVERSAL_TAG.boolean, 'BOOLEAN', readBoolean);

const readInteger: ContentReader<bigint> = (buffer, start, end, offset) => {
  const length = end - start;
  if (length <= 0) fail('malformed-value', offset, 'empty INTEGER');
  const first = buffer[start] ?? 0;
  const second = length > 1 ? buffer[start + 1] : undefined;
  // X.690 §8.3.2: the leading nine bits may be neither all zero nor all one.
  if (
    (first === 0x00 && second !== undefined && second < 0x80) ||
    (first === 0xff && second !== undefined && second >= 0x80)
  ) {
    fail('malformed-value', offset, 'non-minimal INTEGER');
  }
  const isNegative = first >= 0x80;
  if (length <= 6) {
    let value = isNegative ? first - 256 : first;
    for (let i = start + 1; i < end; i++) value = value * 256 + (buffer[i] ?? 0);
    return BigInt(value);
  }
  let magnitude = 0n;
  let position = start;
  for (; position + 4 <= end; position += 4) {
    const word =
      (((buffer[position] ?? 0) << 24) |
        ((buffer[position + 1] ?? 0) << 16) |
        ((buffer[position + 2] ?? 0) << 8) |
        (buffer[position + 3] ?? 0)) >>>
      0;
    magnitude = (magnitude << 32n) | BigInt(word);
  }
  for (; position < end; position++) magnitude = (magnitude << 8n) | BigInt(buffer[position] ?? 0);
  return isNegative ? magnitude - (1n << BigInt(8 * length)) : magnitude;
};
export const decodeInteger = (node: DerNode) =>
  decodeUniversal(node, UNIVERSAL_TAG.integer, 'INTEGER', readInteger);

/** The arcs nearly every OID in a certificate sits under, prebuilt so those cost no string work. */
const ATTRIBUTE_TYPE_OIDS = Array.from({ length: 128 }, (_, arc) => `2.5.4.${arc}`);
const CERTIFICATE_EXTENSION_OIDS = Array.from({ length: 128 }, (_, arc) => `2.5.29.${arc}`);
const PKCS1_OIDS = Array.from({ length: 32 }, (_, arc) => `1.2.840.113549.1.1.${arc}`);
const PKCS1_PREFIX = Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01);

const prebuiltOid = (buffer: Uint8Array, start: number, length: number): string | undefined => {
  const lastArc = buffer[start + length - 1] ?? 0x80;
  if (length === 3 && buffer[start] === 0x55) {
    const secondOctet = buffer[start + 1];
    if (secondOctet === 0x04) return ATTRIBUTE_TYPE_OIDS[lastArc];
    return secondOctet === 0x1d ? CERTIFICATE_EXTENSION_OIDS[lastArc] : undefined;
  }
  if (length !== PKCS1_PREFIX.length + 1) return undefined;
  for (let i = 0; i < PKCS1_PREFIX.length; i++) {
    if (buffer[start + i] !== PKCS1_PREFIX[i]) return undefined;
  }
  return PKCS1_OIDS[lastArc];
};

/** The first subidentifier packs `40 * arc1 + arc2`; from 80 up only the second arc keeps growing. */
const firstTwoArcs = (packed: number | bigint): string => {
  if (typeof packed === 'bigint') return `2.${packed - 80n}`;
  const firstArc = Math.min(2, Math.floor(packed / 40));
  return `${firstArc}.${packed - firstArc * 40}`;
};

const readOid: ContentReader<string> = (buffer, start, end, offset) => {
  const length = end - start;
  if (length <= 0) fail('malformed-value', offset, 'empty OID');
  const prebuilt = prebuiltOid(buffer, start, length);
  if (prebuilt !== undefined) return prebuilt;

  let dotted = '';
  let arcOctets = 0;
  let smallArc = 0;
  // From the fifth octet on: a double would round a long arc into a different OID.
  let bigArc: bigint | null = null;
  for (let i = start; i < end; i++) {
    const octet = buffer[i] ?? 0;
    if (arcOctets === 0 && octet === 0x80) fail('malformed-value', offset, 'leading 0x80 in OID');
    if (++arcOctets > MAX_OID_ARC_OCTETS) fail('malformed-value', offset, 'OID arc too long');
    const digit = octet & 0x7f;
    if (arcOctets <= 4) {
      smallArc = smallArc * 128 + digit;
    } else {
      bigArc = ((bigArc ?? BigInt(smallArc)) << 7n) | BigInt(digit);
    }
    if ((octet & 0x80) !== 0) continue;
    const arc = bigArc ?? smallArc;
    dotted = dotted === '' ? firstTwoArcs(arc) : `${dotted}.${arc}`;
    arcOctets = 0;
    smallArc = 0;
    bigArc = null;
  }
  if (arcOctets !== 0) fail('malformed-value', offset, 'unterminated OID');
  return dotted;
};
export const decodeOid = (node: DerNode) =>
  decodeUniversal(node, UNIVERSAL_TAG.oid, 'OID', readOid);

type BitString = { readonly bytes: Uint8Array; readonly unusedBits: number };
const readBitString: ContentReader<BitString> = (buffer, start, end, offset) => {
  const unusedBits = end > start ? (buffer[start] ?? 8) : 8;
  if (unusedBits > 7) fail('malformed-value', offset, 'unused bits');
  const bitsStart = start + 1;
  if (unusedBits > 0 && bitsStart === end) {
    fail('malformed-value', offset, 'unused bits over empty');
  }
  if (bitsStart < end && ((buffer[end - 1] ?? 0) & ((1 << unusedBits) - 1)) !== 0) {
    fail('malformed-value', offset, 'non-zero trailing bits');
  }
  return { bytes: buffer.subarray(bitsStart, end), unusedBits };
};
export const decodeBitString = (node: DerNode) =>
  decodeUniversal(node, UNIVERSAL_TAG.bitString, 'BIT_STRING', readBitString);

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const daysInMonth = (year: number, month: number): number => {
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return month === 2 && isLeapYear ? 29 : (DAYS_IN_MONTH[month] ?? 0);
};
/** Days from 1970-01-01, counting years from March so a leap day falls last (Hinnant's algorithm). */
const daysFromEpoch = (year: number, month: number, day: number): number => {
  const marchYear = month <= 2 ? year - 1 : year;
  const marchMonth = month > 2 ? month - 3 : month + 9;
  const era = Math.floor(marchYear / 400);
  const yearOfEra = marchYear - era * 400;
  const dayOfYear = Math.floor((153 * marchMonth + 2) / 5) + day - 1;
  return (
    era * 146_097 +
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear -
    719_468
  );
};

const twoDigitsAt = (buffer: Uint8Array, position: number, offset: number): number => {
  const tens = (buffer[position] ?? 0) - 0x30;
  const units = (buffer[position + 1] ?? 0) - 0x30;
  if (tens < 0 || tens > 9 || units < 0 || units > 9) {
    fail('malformed-value', offset, 'invalid time');
  }
  return tens * 10 + units;
};

/** RFC 5280 §4.1.2.5: fixed width, seconds mandatory, `Z` only. */
const readTime = (
  buffer: Uint8Array,
  start: number,
  end: number,
  tagNumber: number,
  offset: number,
): Temporal.Instant => {
  const isUtcTime = tagNumber === UNIVERSAL_TAG.utcTime;
  if (!isUtcTime && tagNumber !== UNIVERSAL_TAG.generalizedTime) {
    fail('unexpected-tag', offset, 'expected time');
  }
  if (end - start !== (isUtcTime ? 13 : 15) || buffer[end - 1] !== 0x5a) {
    fail('malformed-value', offset, 'time');
  }
  const leadingDigits = twoDigitsAt(buffer, start, offset);
  const monthStart = start + (isUtcTime ? 2 : 4);
  const year = (() => {
    if (!isUtcTime) return leadingDigits * 100 + twoDigitsAt(buffer, start + 2, offset);
    // RFC 5280 §4.1.2.5.1: 49 is 2049, 50 is 1950.
    return leadingDigits + (leadingDigits < 50 ? 2000 : 1900);
  })();
  const month = twoDigitsAt(buffer, monthStart, offset);
  const day = twoDigitsAt(buffer, monthStart + 2, offset);
  const hour = twoDigitsAt(buffer, monthStart + 4, offset);
  const minute = twoDigitsAt(buffer, monthStart + 6, offset);
  const second = twoDigitsAt(buffer, monthStart + 8, offset);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    fail('malformed-value', offset, 'out-of-range time');
  }
  return Temporal.Instant.fromEpochMilliseconds(
    (daysFromEpoch(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second) * 1000,
  );
};
export const decodeTime = (node: DerNode): Temporal.Instant => {
  if (node.tagClass !== 'universal') fail('unexpected-tag', node.offset, 'expected time');
  return readTime(node.content, 0, node.content.length, node.tagNumber, node.offset);
};
