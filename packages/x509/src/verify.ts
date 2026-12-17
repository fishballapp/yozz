import type { AlgorithmIdentifier, SubjectPublicKeyInfo } from './certificate.ts';
import { DerError, DerScanner, failStructure, UNIVERSAL_TAG } from './der.ts';

const SIGNATURE_ALGORITHMS: Readonly<
  Record<string, { readonly name: 'RSASSA-PKCS1-v1_5' | 'ECDSA'; readonly hash: string }>
> = {
  '1.2.840.113549.1.1.11': { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
  '1.2.840.113549.1.1.12': { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' },
  '1.2.840.113549.1.1.13': { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' },
  '1.2.840.10045.4.3.2': { name: 'ECDSA', hash: 'SHA-256' },
  '1.2.840.10045.4.3.3': { name: 'ECDSA', hash: 'SHA-384' },
  '1.2.840.10045.4.3.4': { name: 'ECDSA', hash: 'SHA-512' },
};
const CURVES: Readonly<
  Record<string, { readonly namedCurve: string; readonly scalarLength: number }>
> = {
  '1.2.840.10045.3.1.7': { namedCurve: 'P-256', scalarLength: 32 },
  '1.3.132.0.34': { namedCurve: 'P-384', scalarLength: 48 },
  '1.3.132.0.35': { namedCurve: 'P-521', scalarLength: 66 },
};
const RSA_OID = '1.2.840.113549.1.1.1';
const EC_OID = '1.2.840.10045.2.1';

export const CERTIFICATE_SIGNATURE_ALGORITHM_OIDS: readonly string[] =
  Object.keys(SIGNATURE_ALGORITHMS);
export const CERTIFICATE_CURVE_OIDS: readonly string[] = Object.keys(CURVES);

const toBufferSource = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);

/**
 * `ECDSA-Sig-Value` to the fixed-width `r || s` WebCrypto takes, each scalar in `scalarLength`
 * octets. Throws `DerError` for a malformed signature or a scalar that does not fit.
 */
export const ecdsaDerToP1363 = (
  signatureDer: Uint8Array,
  scalarLength: number,
): Uint8Array<ArrayBuffer> => {
  const scanner = new DerScanner(signatureDer);
  scanner.expectContained(0, signatureDer.length, UNIVERSAL_TAG.sequence, 'ECDSA-Sig-Value');
  const sequenceEnd = scanner.contentEnd;
  const concatenated = new Uint8Array(scalarLength * 2);
  let position = scanner.contentStart;
  for (const scalarStart of [0, scalarLength]) {
    scanner.expectUniversal(position, sequenceEnd, 1, UNIVERSAL_TAG.integer, 'ECDSA scalar');
    const isPositive = scanner.readInteger() > 0n;
    const { contentStart, contentEnd } = scanner;
    const hasSignOctet = signatureDer[contentStart] === 0;
    const magnitude = signatureDer.subarray(contentStart + (hasSignOctet ? 1 : 0), contentEnd);
    if (!isPositive || magnitude.length > scalarLength) {
      throw new DerError('malformed-value', position, 'ECDSA scalar out of range');
    }
    concatenated.set(magnitude, scalarStart + scalarLength - magnitude.length);
    position = contentEnd;
  }
  if (position !== sequenceEnd) failStructure(position, 'ECDSA-Sig-Value trailing');
  return concatenated;
};

/** Read off the modulus octets: no bigint is built for a key that may be refused. */
const rsaModulusBits = (subjectPublicKey: Uint8Array): number | null => {
  const scanner = new DerScanner(subjectPublicKey);
  try {
    scanner.expectContained(0, subjectPublicKey.length, UNIVERSAL_TAG.sequence, 'RSAPublicKey');
    const { contentStart, contentEnd } = scanner;
    scanner.expectUniversal(contentStart, contentEnd, 1, UNIVERSAL_TAG.integer, 'modulus');
  } catch {
    return null;
  }
  const modulus = subjectPublicKey.subarray(scanner.contentStart, scanner.contentEnd);
  const [first, second] = modulus;
  if (first === undefined) return null;
  const isNegative = first >= 0x80;
  const hasNeedlessZero = first === 0 && second !== undefined && second < 0x80;
  if (isNegative || hasNeedlessZero) return null;
  const magnitude = first === 0 ? modulus.subarray(1) : modulus;
  const leading = magnitude[0];
  return leading === undefined ? null : magnitude.length * 8 - (Math.clz32(leading) - 24);
};

const decodeOidDer = (der: Uint8Array | null): string | null => {
  if (der === null) return null;
  try {
    const scanner = new DerScanner(der);
    scanner.expectContained(0, der.length, UNIVERSAL_TAG.oid, 'OID');
    return scanner.readOid();
  } catch {
    return null;
  }
};

export type KeyRejection = 'unsupported' | 'too-weak';
export const rejectKey = (spki: SubjectPublicKeyInfo): KeyRejection | null => {
  if (spki.algorithm.oid === EC_OID) {
    const curveOid = decodeOidDer(spki.algorithm.parametersDer);
    if (curveOid === null) return 'unsupported';
    return CURVES[curveOid] === undefined ? 'too-weak' : null;
  }
  if (spki.algorithm.oid === RSA_OID) {
    const modulusBits = rsaModulusBits(spki.subjectPublicKey);
    if (modulusBits === null) return 'unsupported';
    return modulusBits < 2048 || modulusBits % 8 !== 0 ? 'too-weak' : null;
  }
  return 'unsupported';
};

export type SignatureVerdict = 'valid' | 'invalid' | 'unsupported-algorithm' | 'unusable-key';
export const verifySignature = async ({
  signedDer,
  signature,
  algorithm,
  issuerKey,
}: {
  signedDer: Uint8Array;
  signature: Uint8Array;
  algorithm: AlgorithmIdentifier;
  issuerKey: SubjectPublicKeyInfo;
}): Promise<SignatureVerdict> => {
  const signatureAlgorithm = SIGNATURE_ALGORITHMS[algorithm.oid];
  if (signatureAlgorithm === undefined) return 'unsupported-algorithm';
  if (rejectKey(issuerKey) !== null) return 'unusable-key';
  const { name, hash } = signatureAlgorithm;
  const isEcdsa = name === 'ECDSA';
  if (isEcdsa !== (issuerKey.algorithm.oid === EC_OID)) return 'invalid';
  const curve = isEcdsa ? CURVES[decodeOidDer(issuerKey.algorithm.parametersDer) ?? ''] : undefined;
  if (isEcdsa && curve === undefined) return 'unusable-key';
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      toBufferSource(issuerKey.der),
      isEcdsa ? { name, namedCurve: curve?.namedCurve ?? '' } : { name, hash },
      false,
      ['verify'],
    );
    const signatureBytes = isEcdsa
      ? ecdsaDerToP1363(signature, curve?.scalarLength ?? 0)
      : toBufferSource(signature);
    const isValid = await crypto.subtle.verify(
      isEcdsa ? { name, hash } : { name },
      key,
      signatureBytes,
      toBufferSource(signedDer),
    );
    return isValid ? 'valid' : 'invalid';
  } catch {
    return 'invalid';
  }
};
