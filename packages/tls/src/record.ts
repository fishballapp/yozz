import { asU8, nodeCrypto, toBufferSource, uint16At } from './bytes.ts';
import {
  type AlertDescription,
  CONTENT_TYPE_BY_CODE,
  CONTENT_TYPES,
  type ContentType,
  LEGACY_RECORD_VERSION,
} from './wire.ts';

/** RFC 9846 §5.1. */
export const MAX_RECORD_PLAINTEXT = 16_384;
/** §5.2: what protection may add, padding included. */
export const MAX_RECORD_CIPHERTEXT = MAX_RECORD_PLAINTEXT + 256;
/** Content type, legacy version, length. */
export const RECORD_HEADER_LENGTH = 5;
export const NONCE_LENGTH = 12;
const SEQUENCE_LENGTH = 8;
const TAG_LENGTH = 16;
/** The octet after a TLS 1.3 plaintext that says what it is. */
const INNER_TYPE_LENGTH = 1;
/** What TLS 1.3 adds to each record we seal, which we never pad. */
export const TLS_1_3_RECORD_OVERHEAD = RECORD_HEADER_LENGTH + INNER_TYPE_LENGTH + TAG_LENGTH;
/** RFC 5288 §3: a TLS 1.2 nonce is four octets from the key block and eight sent in the record. */
const IMPLICIT_IV_LENGTH = 4;
const EXPLICIT_NONCE_LENGTH = 8;
const TLS_1_2_OVERHEAD = EXPLICIT_NONCE_LENGTH + TAG_LENGTH;

export type OpenRecordResult =
  | { readonly ok: true; readonly type: ContentType; readonly payload: Uint8Array }
  | { readonly ok: false; readonly description: AlertDescription };

/** A record as the AEAD saw it: what it was sealed or opened under. */
export type AeadRecordEvent = {
  readonly direction: 'seal' | 'open';
  readonly key: Uint8Array | CryptoKey;
  readonly nonce: Uint8Array;
  readonly seq: bigint;
  /** The inner content type, so a test can assert no application data was ever sent. */
  readonly type: ContentType;
};
/** Test-only: told of each record once the AEAD has run, without changing how it runs. */
export type AeadObserver = (event: AeadRecordEvent) => void;
export type AeadOptions = { readonly onAeadRecord?: AeadObserver };
type Tls13SealOptions = AeadOptions & { readonly paddingLength?: number };
/**
 * Somewhere to write each nonce, saving an allocation per record. Synchronous calls alone may share
 * one: an awaited seal could see the next record's nonce written over its own.
 */
type SyncOptions = { readonly nonceBuffer?: Uint8Array<ArrayBuffer> };

/** Whether raw keys can be used through `node:crypto`, synchronously and without an import. */
export const hasSyncAesGcm = nodeCrypto !== null;
const syncAlgorithm = (key: Uint8Array | CryptoKey): string | null => {
  if (nodeCrypto === null || !(key instanceof Uint8Array)) return null;
  if (key.length === 16) return 'aes-128-gcm';
  return key.length === 32 ? 'aes-256-gcm' : null;
};
export const importAesGcmKey = (key: Uint8Array, usage: 'encrypt' | 'decrypt') =>
  crypto.subtle.importKey('raw', toBufferSource(key), 'AES-GCM', false, [usage]);
const resolveKey = (key: Uint8Array | CryptoKey, usage: 'encrypt' | 'decrypt') =>
  key instanceof CryptoKey ? key : importAesGcmKey(key, usage);

const failed = (description: AlertDescription): OpenRecordResult => ({ ok: false, description });

const contentTypeCode = (type: ContentType): number => {
  const typeCode = CONTENT_TYPES[type];
  if (typeCode === undefined) throw new Error(`Unknown content type: ${type}`);
  return typeCode;
};

const writeRecordHeader = (
  target: Uint8Array,
  offset: number,
  typeCode: number,
  length: number,
  legacyVersion: number = LEGACY_RECORD_VERSION.STANDARD,
): void => {
  target[offset] = typeCode;
  target[offset + 1] = (legacyVersion >>> 8) & 0xff;
  target[offset + 2] = legacyVersion & 0xff;
  target[offset + 3] = (length >>> 8) & 0xff;
  target[offset + 4] = length & 0xff;
};
const declaredLength = (record: Uint8Array): number => uint16At(record, 3);
const isStandardVersion = (record: Uint8Array): boolean =>
  uint16At(record, 1) === LEGACY_RECORD_VERSION.STANDARD;

/** The record sequence number as a big-endian uint64. */
const writeSequence = (target: Uint8Array, offset: number, sequence: bigint | number): void => {
  const isSafeNumber = typeof sequence === 'number' && Number.isSafeInteger(sequence);
  const high = isSafeNumber
    ? Math.floor(sequence / 0x1_0000_0000)
    : Number((BigInt(sequence) >> 32n) & 0xffff_ffffn);
  const low = isSafeNumber ? sequence >>> 0 : Number(BigInt(sequence) & 0xffff_ffffn);
  target[offset] = (high >>> 24) & 0xff;
  target[offset + 1] = (high >>> 16) & 0xff;
  target[offset + 2] = (high >>> 8) & 0xff;
  target[offset + 3] = high & 0xff;
  target[offset + 4] = (low >>> 24) & 0xff;
  target[offset + 5] = (low >>> 16) & 0xff;
  target[offset + 6] = (low >>> 8) & 0xff;
  target[offset + 7] = low & 0xff;
};

/** RFC 9846 §5.3: the sequence number, left-padded to the IV's length, XORed with the IV. */
export const buildNonce = (
  iv: Uint8Array,
  sequence: bigint | number,
  nonce = new Uint8Array(NONCE_LENGTH),
): Uint8Array<ArrayBuffer> => {
  if (iv.length !== NONCE_LENGTH) {
    throw new Error(`AEAD IV must be ${NONCE_LENGTH} octets, got ${iv.length}`);
  }
  nonce.fill(0, 0, NONCE_LENGTH - SEQUENCE_LENGTH);
  writeSequence(nonce, NONCE_LENGTH - SEQUENCE_LENGTH, sequence);
  for (let i = 0; i < NONCE_LENGTH; i++) nonce[i] = (nonce[i] ?? 0) ^ (iv[i] ?? 0);
  return nonce;
};

export const sealPlain = (
  type: ContentType,
  payload: Uint8Array,
  legacyVersion: number = LEGACY_RECORD_VERSION.STANDARD,
): Uint8Array<ArrayBuffer> => {
  if (payload.length > MAX_RECORD_PLAINTEXT) throw new Error('record_overflow');
  const record = new Uint8Array(RECORD_HEADER_LENGTH + payload.length);
  writeRecordHeader(record, 0, contentTypeCode(type), payload.length, legacyVersion);
  record.set(payload, RECORD_HEADER_LENGTH);
  return record;
};

/** The version is not checked: RFC 9846 §5.1 says it must be ignored. */
export const openPlain = (record: Uint8Array): OpenRecordResult => {
  if (record.length < RECORD_HEADER_LENGTH) return failed('decode_error');
  const type = CONTENT_TYPE_BY_CODE[record[0] ?? -1];
  const length = declaredLength(record);
  if (length > MAX_RECORD_PLAINTEXT) return failed('record_overflow');
  if (record.length !== RECORD_HEADER_LENGTH + length || type === undefined) {
    return failed('decode_error');
  }
  return { ok: true, type, payload: record.subarray(RECORD_HEADER_LENGTH) };
};

const aesGcmDecryptSync = (
  algorithm: string,
  key: Uint8Array,
  nonce: Uint8Array,
  additionalData: Uint8Array,
  ciphertextAndTag: Uint8Array,
): Uint8Array | null => {
  if (nodeCrypto === null) return null;
  const tagStart = ciphertextAndTag.length - TAG_LENGTH;
  try {
    const decipher = nodeCrypto.createDecipheriv(algorithm, key, nonce);
    decipher.setAAD(additionalData);
    decipher.setAuthTag(ciphertextAndTag.subarray(tagStart));
    const plaintext = asU8(decipher.update(ciphertextAndTag.subarray(0, tagStart)));
    decipher.final();
    return plaintext;
  } catch {
    return null;
  }
};

const aesGcmDecrypt = async (
  key: Uint8Array | CryptoKey,
  nonce: Uint8Array<ArrayBuffer>,
  additionalData: Uint8Array<ArrayBuffer>,
  ciphertextAndTag: Uint8Array,
): Promise<Uint8Array | null> => {
  const algorithm = syncAlgorithm(key);
  if (algorithm !== null && key instanceof Uint8Array) {
    return aesGcmDecryptSync(algorithm, key, nonce, additionalData, ciphertextAndTag);
  }
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, additionalData, tagLength: TAG_LENGTH * 8 },
        await resolveKey(key, 'decrypt'),
        toBufferSource(ciphertextAndTag),
      ),
    );
  } catch {
    return null;
  }
};

const webCryptoEncrypt = async (
  key: Uint8Array | CryptoKey,
  nonce: Uint8Array<ArrayBuffer>,
  additionalData: Uint8Array<ArrayBuffer>,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData, tagLength: TAG_LENGTH * 8 },
      await resolveKey(key, 'encrypt'),
      plaintext,
    ),
  );

const rejectTls13Record = (record: Uint8Array): AlertDescription | null => {
  if (
    record.length < RECORD_HEADER_LENGTH ||
    record[0] !== CONTENT_TYPES.application_data ||
    // §5.2: unlike the plaintext field §5.1 ignores, a TLSCiphertext's version is always 0x0303.
    !isStandardVersion(record)
  ) {
    return 'decode_error';
  }
  const length = declaredLength(record);
  if (length > MAX_RECORD_CIPHERTEXT) return 'record_overflow';
  if (record.length !== RECORD_HEADER_LENGTH + length) return 'decode_error';
  // §5.2: too short to hold a type and a tag, so the decryption could only fail: `bad_record_mac`.
  return length < INNER_TYPE_LENGTH + TAG_LENGTH ? 'bad_record_mac' : null;
};

/** §5.4: the last non-zero octet is the content type, and everything after it padding. */
const unwrapInnerPlaintext = (innerPlaintext: Uint8Array): OpenRecordResult => {
  if (innerPlaintext.length > MAX_RECORD_PLAINTEXT + INNER_TYPE_LENGTH) {
    return failed('record_overflow');
  }
  let typeOffset = innerPlaintext.length - 1;
  while (typeOffset >= 0 && innerPlaintext[typeOffset] === 0) typeOffset--;
  const type = CONTENT_TYPE_BY_CODE[innerPlaintext[typeOffset] ?? -1];
  return type === undefined
    ? failed('unexpected_message')
    : { ok: true, type, payload: innerPlaintext.subarray(0, typeOffset) };
};

const INNER_TYPE_OCTETS: Readonly<Record<number, Uint8Array>> = Object.fromEntries(
  Object.values(CONTENT_TYPES).map(typeCode => [typeCode, Uint8Array.of(typeCode)]),
);
const innerTypeAndPadding = (typeCode: number, paddingLength: number): Uint8Array => {
  const typeOctet = paddingLength === 0 ? INNER_TYPE_OCTETS[typeCode] : undefined;
  if (typeOctet !== undefined) return typeOctet;
  const padded = new Uint8Array(INNER_TYPE_LENGTH + paddingLength);
  padded[0] = typeCode;
  return padded;
};

/** Seals a TLS 1.3 record into `target` (`hasSyncAesGcm` only); returns the octets written. */
export const sealAeadSyncInto = (
  key: Uint8Array,
  iv: Uint8Array,
  sequence: bigint | number,
  type: ContentType,
  payload: Uint8Array,
  target: Uint8Array,
  targetOffset: number,
  { paddingLength = 0, onAeadRecord, nonceBuffer }: Tls13SealOptions & SyncOptions = {},
): number => {
  const algorithm = syncAlgorithm(key);
  if (algorithm === null || nodeCrypto === null) throw new Error('sync AES-GCM unavailable');
  const typeCode = contentTypeCode(type);
  const length = payload.length + INNER_TYPE_LENGTH + paddingLength + TAG_LENGTH;
  writeRecordHeader(target, targetOffset, CONTENT_TYPES.application_data, length);
  const payloadStart = targetOffset + RECORD_HEADER_LENGTH;
  const nonce = buildNonce(iv, sequence, nonceBuffer);
  const cipher = nodeCrypto.createCipheriv(algorithm, key, nonce);
  cipher.setAAD(target.subarray(targetOffset, payloadStart));
  // GCM is a stream: each update returns as many octets as it was given.
  target.set(cipher.update(payload), payloadStart);
  const typeStart = payloadStart + payload.length;
  target.set(cipher.update(innerTypeAndPadding(typeCode, paddingLength)), typeStart);
  cipher.final();
  target.set(cipher.getAuthTag(), typeStart + INNER_TYPE_LENGTH + paddingLength);
  onAeadRecord?.({ direction: 'seal', key, nonce: nonce.slice(), seq: BigInt(sequence), type });
  return RECORD_HEADER_LENGTH + length;
};

/** Opens a TLS 1.3 record (`hasSyncAesGcm` only). */
export const openAeadSync = (
  key: Uint8Array,
  iv: Uint8Array,
  sequence: bigint | number,
  record: Uint8Array,
  { onAeadRecord, nonceBuffer }: AeadOptions & SyncOptions = {},
): OpenRecordResult => {
  const rejection = rejectTls13Record(record);
  if (rejection !== null) return failed(rejection);
  const algorithm = syncAlgorithm(key);
  if (algorithm === null) throw new Error('sync AES-GCM unavailable');
  const nonce = buildNonce(iv, sequence, nonceBuffer);
  const innerPlaintext = aesGcmDecryptSync(
    algorithm,
    key,
    nonce,
    record.subarray(0, RECORD_HEADER_LENGTH),
    record.subarray(RECORD_HEADER_LENGTH),
  );
  if (innerPlaintext === null) return failed('bad_record_mac');
  const opened = unwrapInnerPlaintext(innerPlaintext);
  if (opened.ok) {
    onAeadRecord?.({
      direction: 'open',
      key,
      nonce: nonce.slice(),
      seq: BigInt(sequence),
      type: opened.type,
    });
  }
  return opened;
};

export const sealAead = async (
  key: Uint8Array | CryptoKey,
  iv: Uint8Array,
  sequence: bigint | number,
  type: ContentType,
  payload: Uint8Array,
  { paddingLength = 0, onAeadRecord }: Tls13SealOptions = {},
): Promise<Uint8Array<ArrayBuffer>> => {
  const innerLength = payload.length + INNER_TYPE_LENGTH + paddingLength;
  const length = innerLength + TAG_LENGTH;
  if (payload.length > MAX_RECORD_PLAINTEXT || length > MAX_RECORD_CIPHERTEXT) {
    throw new Error('record_overflow');
  }
  const record = new Uint8Array(RECORD_HEADER_LENGTH + length);
  if (syncAlgorithm(key) !== null && key instanceof Uint8Array) {
    const options = { paddingLength, onAeadRecord };
    sealAeadSyncInto(key, iv, sequence, type, payload, record, 0, options);
    return record;
  }
  const nonce = buildNonce(iv, sequence);
  writeRecordHeader(record, 0, CONTENT_TYPES.application_data, length);
  const innerPlaintext = new Uint8Array(innerLength);
  innerPlaintext.set(payload, 0);
  innerPlaintext[payload.length] = contentTypeCode(type);
  record.set(
    await webCryptoEncrypt(key, nonce, record.slice(0, RECORD_HEADER_LENGTH), innerPlaintext),
    RECORD_HEADER_LENGTH,
  );
  onAeadRecord?.({ direction: 'seal', key, nonce, seq: BigInt(sequence), type });
  return record;
};

export const openAead = async (
  key: Uint8Array | CryptoKey,
  iv: Uint8Array,
  sequence: bigint | number,
  record: Uint8Array,
  { onAeadRecord }: AeadOptions = {},
): Promise<OpenRecordResult> => {
  if (syncAlgorithm(key) !== null && key instanceof Uint8Array) {
    return openAeadSync(key, iv, sequence, record, { onAeadRecord });
  }
  const rejection = rejectTls13Record(record);
  if (rejection !== null) return failed(rejection);
  const nonce = buildNonce(iv, sequence);
  const innerPlaintext = await aesGcmDecrypt(
    key,
    nonce,
    toBufferSource(record.subarray(0, RECORD_HEADER_LENGTH)),
    record.subarray(RECORD_HEADER_LENGTH),
  );
  if (innerPlaintext === null) return failed('bad_record_mac');
  const opened = unwrapInnerPlaintext(innerPlaintext);
  if (opened.ok) {
    onAeadRecord?.({ direction: 'open', key, nonce, seq: BigInt(sequence), type: opened.type });
  }
  return opened;
};

/** RFC 5246 §6.2.3.3: `seq_num || type || version || length`, the length being the plaintext's. */
const tls12AdditionalData = (
  sequence: bigint | number,
  typeCode: number,
  plaintextLength: number,
): Uint8Array<ArrayBuffer> => {
  const additionalData = new Uint8Array(SEQUENCE_LENGTH + RECORD_HEADER_LENGTH);
  writeSequence(additionalData, 0, sequence);
  writeRecordHeader(additionalData, SEQUENCE_LENGTH, typeCode, plaintextLength);
  return additionalData;
};

const assertImplicitIv = (implicitIv: Uint8Array): void => {
  if (implicitIv.length !== IMPLICIT_IV_LENGTH) {
    throw new Error(`TLS 1.2 implicit IV must be ${IMPLICIT_IV_LENGTH} octets`);
  }
};

/**
 * Seals a TLS 1.2 AES-GCM record. The explicit nonce is the sequence number, which RFC 5288 §3
 * permits and which rules out a nonce reuse without a sequence reuse.
 */
export const sealTls12Aead = async (
  key: Uint8Array | CryptoKey,
  implicitIv: Uint8Array,
  sequence: bigint | number,
  type: ContentType,
  payload: Uint8Array,
  { onAeadRecord }: AeadOptions = {},
): Promise<Uint8Array<ArrayBuffer>> => {
  assertImplicitIv(implicitIv);
  if (payload.length > MAX_RECORD_PLAINTEXT) throw new Error('record_overflow');
  const typeCode = contentTypeCode(type);
  const nonce = new Uint8Array(NONCE_LENGTH);
  nonce.set(implicitIv, 0);
  writeSequence(nonce, IMPLICIT_IV_LENGTH, sequence);

  const length = payload.length + TLS_1_2_OVERHEAD;
  const record = new Uint8Array(RECORD_HEADER_LENGTH + length);
  writeRecordHeader(record, 0, typeCode, length);
  record.set(nonce.subarray(IMPLICIT_IV_LENGTH), RECORD_HEADER_LENGTH);
  const ciphertextStart = RECORD_HEADER_LENGTH + EXPLICIT_NONCE_LENGTH;
  const additionalData = tls12AdditionalData(sequence, typeCode, payload.length);
  const algorithm = syncAlgorithm(key);
  if (algorithm !== null && nodeCrypto !== null && key instanceof Uint8Array) {
    const cipher = nodeCrypto.createCipheriv(algorithm, key, nonce);
    cipher.setAAD(additionalData);
    record.set(cipher.update(payload), ciphertextStart);
    cipher.final();
    record.set(cipher.getAuthTag(), ciphertextStart + payload.length);
  } else {
    record.set(
      await webCryptoEncrypt(key, nonce, additionalData, toBufferSource(payload)),
      ciphertextStart,
    );
  }
  onAeadRecord?.({ direction: 'seal', key, nonce, seq: BigInt(sequence), type });
  return record;
};

export const openTls12Aead = async (
  key: Uint8Array | CryptoKey,
  implicitIv: Uint8Array,
  sequence: bigint | number,
  record: Uint8Array,
  { onAeadRecord }: AeadOptions = {},
): Promise<OpenRecordResult> => {
  assertImplicitIv(implicitIv);
  if (record.length < RECORD_HEADER_LENGTH) return failed('decode_error');
  const typeCode = record[0] ?? -1;
  const type = CONTENT_TYPE_BY_CODE[typeCode];
  const length = declaredLength(record);
  if (
    type === undefined ||
    !isStandardVersion(record) ||
    record.length !== RECORD_HEADER_LENGTH + length
  ) {
    return failed('decode_error');
  }
  // RFC 5246 §6.2.3 allows the cipher's expansion past 2^14, which for AES-GCM is fixed.
  if (length > MAX_RECORD_PLAINTEXT + TLS_1_2_OVERHEAD) return failed('record_overflow');
  if (length < TLS_1_2_OVERHEAD) return failed('bad_record_mac');
  const ciphertextStart = RECORD_HEADER_LENGTH + EXPLICIT_NONCE_LENGTH;
  const nonce = new Uint8Array(NONCE_LENGTH);
  nonce.set(implicitIv, 0);
  nonce.set(record.subarray(RECORD_HEADER_LENGTH, ciphertextStart), IMPLICIT_IV_LENGTH);
  const payload = await aesGcmDecrypt(
    key,
    nonce,
    tls12AdditionalData(sequence, typeCode, length - TLS_1_2_OVERHEAD),
    record.subarray(ciphertextStart),
  );
  if (payload === null) return failed('bad_record_mac');
  onAeadRecord?.({ direction: 'open', key, nonce, seq: BigInt(sequence), type });
  return { ok: true, type, payload };
};
