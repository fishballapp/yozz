/**
 * Encoding rules only; trust is `validate.ts`. Every `*Der` field is a view of the input, never
 * rebuilt: signatures cover those exact bytes.
 */
import { sameBytes } from './bytes.ts';
import { DerError, DerScanner, failStructure, UNIVERSAL_TAG } from './der.ts';
import { type Name, parseName } from './distinguished-name.ts';
import { EMPTY_EXTENSIONS, type Extensions, parseExtensions } from './extensions.ts';

export type AlgorithmIdentifier = {
  readonly oid: string;
  /** `null` when absent, which differs from an ASN.1 NULL. */
  readonly parametersDer: Uint8Array | null;
};
export type SubjectPublicKeyInfo = {
  readonly der: Uint8Array;
  readonly algorithm: AlgorithmIdentifier;
  readonly subjectPublicKey: Uint8Array;
  readonly unusedBits: number;
};
type CertificateVersion = 1 | 2 | 3;
export type Certificate = {
  readonly der: Uint8Array;
  readonly tbsCertificateDer: Uint8Array;
  readonly version: CertificateVersion;
  readonly serialNumber: bigint;
  /** Encoded width, which `bigint` forgets. */
  readonly serialNumberOctets: number;
  readonly signatureAlgorithm: AlgorithmIdentifier;
  readonly issuer: Name;
  readonly notBefore: Temporal.Instant;
  readonly notAfter: Temporal.Instant;
  readonly subject: Name;
  readonly subjectPublicKeyInfo: SubjectPublicKeyInfo;
  readonly extensions: Extensions;
  readonly signature: Uint8Array;
};

/** RFC 5280 §4.1.2.2. */
const MAX_SERIAL_NUMBER_OCTETS = 20;

// Every parser below reads the element at `position` and leaves the scanner at its end (see
// `DerScanner`). One for an OPTIONAL element leaves it at `position` when that is absent.

const parseAlgorithmIdentifier = (
  scanner: DerScanner,
  position: number,
  end: number,
  depth: number,
): AlgorithmIdentifier => {
  scanner.expectUniversal(position, end, depth, UNIVERSAL_TAG.sequence, 'AlgorithmIdentifier');
  const sequenceEnd = scanner.contentEnd;
  scanner.expectUniversal(scanner.contentStart, sequenceEnd, depth + 1, UNIVERSAL_TAG.oid, 'OID');
  const oid = scanner.readOid();
  const parametersStart = scanner.contentEnd;
  if (parametersStart === sequenceEnd) return { oid, parametersDer: null };
  const parametersEnd = scanner.validateTlv(parametersStart, sequenceEnd, depth + 1);
  if (parametersEnd < sequenceEnd) failStructure(position, 'AlgorithmIdentifier trailing');
  return { oid, parametersDer: scanner.buffer.subarray(parametersStart, parametersEnd) };
};

const isSameAlgorithm = (left: AlgorithmIdentifier, right: AlgorithmIdentifier): boolean => {
  if (left.oid !== right.oid) return false;
  if (left.parametersDer === null || right.parametersDer === null) {
    return left.parametersDer === right.parametersDer;
  }
  return sameBytes(left.parametersDer, right.parametersDer);
};

const parseVersion = (
  scanner: DerScanner,
  position: number,
  tbsEnd: number,
): CertificateVersion => {
  if (position < tbsEnd) scanner.scanTlv(position, tbsEnd, 2);
  if (position >= tbsEnd || !scanner.isAtContext(0)) {
    scanner.endAt(position);
    return 1;
  }
  if (!scanner.isConstructed) failStructure(position, 'Version constructed');
  const versionEnd = scanner.contentEnd;
  scanner.expectUniversal(scanner.contentStart, versionEnd, 3, UNIVERSAL_TAG.integer, 'INTEGER');
  if (scanner.contentEnd !== versionEnd) failStructure(position, 'Version wraps 1 INTEGER');
  const encodedVersion = scanner.readInteger();
  // DER omits a DEFAULT.
  if (encodedVersion === 0n) failStructure(position, 'v1 DEFAULT');
  if (encodedVersion !== 1n && encodedVersion !== 2n) {
    throw new DerError('malformed-value', position, `version ${encodedVersion}`);
  }
  return encodedVersion === 1n ? 2 : 3;
};

const parseValidity = (
  scanner: DerScanner,
  position: number,
  tbsEnd: number,
): Pick<Certificate, 'notBefore' | 'notAfter'> => {
  scanner.expectUniversal(position, tbsEnd, 2, UNIVERSAL_TAG.sequence, 'Validity');
  const validityEnd = scanner.contentEnd;
  const parseTime = (timeStart: number): Temporal.Instant => {
    if (timeStart >= validityEnd) failStructure(timeStart, 'Validity missing date');
    scanner.scanTlv(timeStart, validityEnd, 3);
    return scanner.readTime();
  };
  const notBefore = parseTime(scanner.contentStart);
  const notAfter = parseTime(scanner.contentEnd);
  if (scanner.contentEnd !== validityEnd) failStructure(validityEnd, 'Validity needs 2 dates');
  return { notBefore, notAfter };
};

const parseSubjectPublicKeyInfo = (
  scanner: DerScanner,
  position: number,
  tbsEnd: number,
): SubjectPublicKeyInfo => {
  scanner.expectUniversal(position, tbsEnd, 2, UNIVERSAL_TAG.sequence, 'SPKI');
  const spkiEnd = scanner.contentEnd;
  const algorithm = parseAlgorithmIdentifier(scanner, scanner.contentStart, spkiEnd, 3);
  scanner.expectUniversal(
    scanner.contentEnd,
    spkiEnd,
    3,
    UNIVERSAL_TAG.bitString,
    'subjectPublicKey',
  );
  const { bytes: subjectPublicKey, unusedBits } = scanner.readBitString();
  if (scanner.contentEnd !== spkiEnd) failStructure(position, 'SPKI trailing');
  return {
    der: scanner.buffer.subarray(position, spkiEnd),
    algorithm,
    subjectPublicKey,
    unusedBits,
  };
};

/** issuerUniqueID [1] and subjectUniqueID [2]: checked and stepped over, never read. */
const skipUniqueIdentifiers = (
  scanner: DerScanner,
  position: number,
  tbsEnd: number,
  version: CertificateVersion,
): void => {
  let nextPosition = position;
  for (const tagNumber of [1, 2]) {
    if (nextPosition >= tbsEnd) break;
    scanner.scanTlv(nextPosition, tbsEnd, 2);
    if (!scanner.isAtContext(tagNumber)) continue;
    if (version === 1) failStructure(nextPosition, 'UniqueIdentifier requires v2+');
    nextPosition = scanner.validateTlv(nextPosition, tbsEnd, 2);
  }
  scanner.endAt(nextPosition);
};

const parseOptionalExtensions = (
  scanner: DerScanner,
  position: number,
  tbsEnd: number,
  version: CertificateVersion,
): Extensions => {
  if (position < tbsEnd) scanner.scanTlv(position, tbsEnd, 2);
  if (position >= tbsEnd || !scanner.isAtContext(3)) {
    scanner.endAt(position);
    return EMPTY_EXTENSIONS;
  }
  if (version !== 3 || !scanner.isConstructed) failStructure(position, 'Extensions');
  const wrapperEnd = scanner.contentEnd;
  scanner.expectUniversal(
    scanner.contentStart,
    wrapperEnd,
    3,
    UNIVERSAL_TAG.sequence,
    'Extensions',
  );
  const { contentStart, contentEnd } = scanner;
  // RFC 5280 §4.1.2.9: SEQUENCE SIZE (1..MAX).
  if (contentEnd !== wrapperEnd || contentStart === contentEnd) {
    failStructure(position, 'invalid Extensions');
  }
  return parseExtensions(scanner, contentStart, contentEnd, 3);
};

export const decodeCertificate = (der: Uint8Array): Certificate => {
  const scanner = new DerScanner(der);
  scanner.expectContained(0, der.length, UNIVERSAL_TAG.sequence, 'Certificate');
  const certificateEnd = scanner.contentEnd;
  scanner.expectUniversal(
    scanner.contentStart,
    certificateEnd,
    1,
    UNIVERSAL_TAG.sequence,
    'TBSCertificate',
  );
  const { offset: tbsStart, contentStart: tbsContentStart, contentEnd: tbsEnd } = scanner;
  const signatureAlgorithm = parseAlgorithmIdentifier(scanner, tbsEnd, certificateEnd, 1);
  scanner.expectUniversal(
    scanner.contentEnd,
    certificateEnd,
    1,
    UNIVERSAL_TAG.bitString,
    'signatureValue',
  );
  const { bytes: signature } = scanner.readBitString();
  if (scanner.contentEnd !== certificateEnd) failStructure(0, 'Certificate trailing');

  const version = parseVersion(scanner, tbsContentStart, tbsEnd);
  scanner.expectUniversal(scanner.contentEnd, tbsEnd, 2, UNIVERSAL_TAG.integer, 'serialNumber');
  const serialNumberOctets = scanner.contentEnd - scanner.contentStart;
  // Before decoding, which grows a bigint with the encoded width.
  if (serialNumberOctets > MAX_SERIAL_NUMBER_OCTETS) {
    throw new DerError('malformed-value', scanner.offset, 'serial > 20');
  }
  const serialNumber = scanner.readInteger();
  const signedAlgorithm = parseAlgorithmIdentifier(scanner, scanner.contentEnd, tbsEnd, 2);
  const issuer = parseName(scanner, scanner.contentEnd, tbsEnd, 2);
  const { notBefore, notAfter } = parseValidity(scanner, scanner.contentEnd, tbsEnd);
  const subject = parseName(scanner, scanner.contentEnd, tbsEnd, 2);
  const subjectPublicKeyInfo = parseSubjectPublicKeyInfo(scanner, scanner.contentEnd, tbsEnd);
  skipUniqueIdentifiers(scanner, scanner.contentEnd, tbsEnd, version);
  const extensions = parseOptionalExtensions(scanner, scanner.contentEnd, tbsEnd, version);
  if (scanner.contentEnd !== tbsEnd) failStructure(tbsStart, 'TBSCertificate trailing');

  // RFC 5280 §4.1.1.2: the unsigned outer algorithm must match the signed inner one.
  if (!isSameAlgorithm(signatureAlgorithm, signedAlgorithm)) {
    failStructure(0, 'outer and inner signatureAlgorithm differ');
  }

  return {
    der,
    tbsCertificateDer: der.subarray(tbsStart, tbsEnd),
    version,
    serialNumber,
    serialNumberOctets,
    signatureAlgorithm,
    issuer,
    notBefore,
    notAfter,
    subject,
    subjectPublicKeyInfo,
    extensions,
    signature,
  };
};
