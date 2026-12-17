import { decodeCertificate } from './certificate.ts';

const utf8Encoder = new TextEncoder();

/** DER identifier octets, the constructed bit included. */
const TAG = {
  boolean: 0x01,
  integer: 0x02,
  bitString: 0x03,
  octetString: 0x04,
  oid: 0x06,
  printableString: 0x13,
  utcTime: 0x17,
  sequence: 0x30,
  set: 0x31,
} as const;
const contextPrimitive = (tagNumber: number): number => 0x80 | tagNumber;
const contextConstructed = (tagNumber: number): number => 0xa0 | tagNumber;
const DNS_NAME_TAG = contextPrimitive(2);
const KEY_IDENTIFIER_TAG = contextPrimitive(0);

const encodeLength = (length: number): readonly number[] => {
  if (length < 0x80) return [length];
  const lengthOctets: number[] = [];
  for (let remaining = length; remaining > 0; remaining >>= 8) {
    lengthOctets.unshift(remaining & 0xff);
  }
  return [0x80 | lengthOctets.length, ...lengthOctets];
};
const encodeTlv = (
  identifier: number,
  ...contentParts: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> => {
  const contentLength = contentParts.reduce((total, part) => total + part.length, 0);
  const header = [identifier, ...encodeLength(contentLength)];
  const encoded = new Uint8Array(header.length + contentLength);
  encoded.set(header);
  let position = header.length;
  for (const part of contentParts) {
    encoded.set(part, position);
    position += part.length;
  }
  return encoded;
};
const encodeSequence = (...elements: readonly Uint8Array[]) => encodeTlv(TAG.sequence, ...elements);
const encodeExplicit = (tagNumber: number, ...elements: readonly Uint8Array[]) =>
  encodeTlv(contextConstructed(tagNumber), ...elements);
const encodeText = (identifier: number, text: string) =>
  encodeTlv(identifier, utf8Encoder.encode(text));
const encodeOctetString = (content: Uint8Array) => encodeTlv(TAG.octetString, content);
/** A BIT STRING's content opens with how many of its last bits are unused. */
const encodeBitString = (unusedBits: number, bits: Uint8Array) =>
  encodeTlv(TAG.bitString, Uint8Array.of(unusedBits), bits);
const DER_TRUE = encodeTlv(TAG.boolean, Uint8Array.of(0xff));

/** Base 128, high bit set on every octet but the last. */
const encodeOidArc = (arc: number): readonly number[] => {
  const octets = [arc & 0x7f];
  for (let remaining = Math.floor(arc / 128); remaining > 0; ) {
    octets.unshift((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  return octets;
};
const encodeOid = (dotted: string) => {
  const [firstArc = 0, secondArc = 0, ...laterArcs] = dotted.split('.').map(Number);
  return encodeTlv(
    TAG.oid,
    Uint8Array.from([firstArc * 40 + secondArc, ...laterArcs.flatMap(encodeOidArc)]),
  );
};

/** Big-endian magnitude to a minimal INTEGER: no needless zeros, one kept where the sign needs it. */
const encodeUnsignedInteger = (magnitude: Uint8Array) => {
  const firstSignificant = magnitude.findIndex(octet => octet !== 0);
  const significant =
    firstSignificant === -1 ? Uint8Array.of(0) : magnitude.subarray(firstSignificant);
  const isSignBitSet = ((significant[0] ?? 0) & 0x80) !== 0;
  return isSignBitSet
    ? encodeTlv(TAG.integer, Uint8Array.of(0), significant)
    : encodeTlv(TAG.integer, significant);
};

const encodeUtcTime = (instant: Temporal.Instant) => {
  const { year, month, day, hour, minute, second } = instant.toZonedDateTimeISO('UTC');
  const digits = [year % 100, month, day, hour, minute, second]
    .map(field => String(field).padStart(2, '0'))
    .join('');
  return encodeText(TAG.utcTime, `${digits}Z`);
};

const encodeExtension = (oid: string, value: Uint8Array, isCritical = false) =>
  encodeSequence(encodeOid(oid), ...(isCritical ? [DER_TRUE] : []), encodeOctetString(value));

const ECDSA_SHA256 = encodeSequence(encodeOid('1.2.840.10045.4.3.2'));
const SUBJECT_KEY_IDENTIFIER = '2.5.29.14';
const KEY_USAGE = '2.5.29.15';
const SUBJECT_ALT_NAME = '2.5.29.17';
const BASIC_CONSTRAINTS = '2.5.29.19';
const NAME_CONSTRAINTS = '2.5.29.30';
const AUTHORITY_KEY_IDENTIFIER = '2.5.29.35';
const EXTENDED_KEY_USAGE = '2.5.29.37';
/** KeyUsage bit 5, `keyCertSign`. */
const KEY_CERT_SIGN = Uint8Array.of(0x04);
/** Version counts from zero. */
const X509_V3 = Uint8Array.of(2);

export const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const ONE_YEAR: Temporal.DurationLike = { hours: 365 * 24 };

export type IssuedCertificate = {
  readonly der: Uint8Array;
  readonly keyPair: CryptoKeyPair;
  readonly subjectKeyIdentifier: Uint8Array;
  readonly subjectDer: Uint8Array;
};
export type IssueOptions = {
  readonly commonName: string;
  readonly issuer?: IssuedCertificate;
  readonly isCa?: boolean;
  readonly pathLength?: number;
  readonly notBefore?: Temporal.Instant;
  readonly notAfter?: Temporal.Instant;
  readonly dnsNames?: readonly string[];
  readonly extendedKeyUsages?: readonly string[];
  readonly permittedDnsNames?: readonly string[];
  readonly excludedDnsNames?: readonly string[];
  readonly signWith?: CryptoKey;
  readonly keyPair?: CryptoKeyPair;
};

export const issueCertificate = async ({
  commonName,
  issuer,
  isCa = false,
  pathLength,
  notBefore = Temporal.Instant.fromEpochMilliseconds(Date.now()).subtract(ONE_YEAR),
  notAfter = Temporal.Instant.fromEpochMilliseconds(Date.now()).add(ONE_YEAR),
  dnsNames = [],
  extendedKeyUsages = [],
  permittedDnsNames,
  excludedDnsNames,
  signWith,
  keyPair: existingKeyPair,
}: IssueOptions): Promise<IssuedCertificate> => {
  const keyPair =
    existingKeyPair ??
    (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]));
  const subjectPublicKeyInfoDer = new Uint8Array(
    await crypto.subtle.exportKey('spki', keyPair.publicKey),
  );
  const subjectKeyIdentifier = new Uint8Array(
    await crypto.subtle.digest('SHA-256', subjectPublicKeyInfoDer),
  ).subarray(0, 20);
  const subjectDer = encodeSequence(
    encodeTlv(
      TAG.set,
      encodeSequence(encodeOid('2.5.4.3'), encodeText(TAG.printableString, commonName)),
    ),
  );

  const encodeDnsSubtrees = (tagNumber: number, dnsConstraints: readonly string[]) =>
    encodeExplicit(
      tagNumber,
      ...dnsConstraints.map(constraint => encodeSequence(encodeText(DNS_NAME_TAG, constraint))),
    );
  const extensions = [
    ...(isCa
      ? [
          encodeExtension(
            BASIC_CONSTRAINTS,
            encodeSequence(
              DER_TRUE,
              ...(pathLength === undefined
                ? []
                : [encodeUnsignedInteger(Uint8Array.of(pathLength))]),
            ),
            true,
          ),
          encodeExtension(KEY_USAGE, encodeBitString(1, KEY_CERT_SIGN), true),
        ]
      : []),
    encodeExtension(SUBJECT_KEY_IDENTIFIER, encodeOctetString(subjectKeyIdentifier)),
    ...(issuer
      ? [
          encodeExtension(
            AUTHORITY_KEY_IDENTIFIER,
            encodeSequence(encodeTlv(KEY_IDENTIFIER_TAG, issuer.subjectKeyIdentifier)),
          ),
        ]
      : []),
    ...(dnsNames.length > 0
      ? [
          encodeExtension(
            SUBJECT_ALT_NAME,
            encodeSequence(...dnsNames.map(dnsName => encodeText(DNS_NAME_TAG, dnsName))),
          ),
        ]
      : []),
    ...(extendedKeyUsages.length > 0
      ? [
          encodeExtension(
            EXTENDED_KEY_USAGE,
            encodeSequence(...extendedKeyUsages.map(purpose => encodeOid(purpose))),
          ),
        ]
      : []),
    ...(permittedDnsNames !== undefined || excludedDnsNames !== undefined
      ? [
          encodeExtension(
            NAME_CONSTRAINTS,
            encodeSequence(
              ...(permittedDnsNames !== undefined ? [encodeDnsSubtrees(0, permittedDnsNames)] : []),
              ...(excludedDnsNames !== undefined ? [encodeDnsSubtrees(1, excludedDnsNames)] : []),
            ),
            true,
          ),
        ]
      : []),
  ];

  const serialNumber = crypto.getRandomValues(new Uint8Array(16));
  // Positive, and never opening with a zero octet.
  serialNumber[0] = (serialNumber[0] ?? 1) & 0x7f || 1;
  const tbsCertificateDer = encodeSequence(
    encodeExplicit(0, encodeUnsignedInteger(X509_V3)),
    encodeUnsignedInteger(serialNumber),
    ECDSA_SHA256,
    issuer?.subjectDer ?? subjectDer,
    encodeSequence(encodeUtcTime(notBefore), encodeUtcTime(notAfter)),
    subjectDer,
    subjectPublicKeyInfoDer,
    encodeExplicit(3, encodeSequence(...extensions)),
  );

  // WebCrypto signs to a fixed-width `r || s`; a certificate carries the two as DER.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signWith ?? issuer?.keyPair.privateKey ?? keyPair.privateKey,
      tbsCertificateDer,
    ),
  );
  const scalarLength = signature.length / 2;
  const signatureDer = encodeSequence(
    encodeUnsignedInteger(signature.subarray(0, scalarLength)),
    encodeUnsignedInteger(signature.subarray(scalarLength)),
  );
  const der = encodeSequence(tbsCertificateDer, ECDSA_SHA256, encodeBitString(0, signatureDer));
  // A certificate the decoder refuses is a bug here, so it fails where it was made.
  decodeCertificate(der);
  return { der, keyPair, subjectKeyIdentifier, subjectDer };
};
