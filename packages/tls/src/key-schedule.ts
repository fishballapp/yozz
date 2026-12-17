import {
  asU8,
  concat,
  EMPTY_BYTES,
  type HashName,
  NODE_HASH_NAMES,
  nodeCrypto,
  toBufferSource,
  utf8Encoder,
} from './bytes.ts';

export type CipherSuite = 'TLS_AES_128_GCM_SHA256' | 'TLS_AES_256_GCM_SHA384';
export type TrafficKeys = { readonly key: Uint8Array; readonly iv: Uint8Array };

/** In offer order. `posteo.de` takes only the second. No ChaCha20: WebCrypto has none. */
export const CIPHER_SUITES: Readonly<
  Record<
    CipherSuite,
    {
      readonly code: number;
      readonly hash: HashName;
      readonly hashLength: number;
      readonly keyLength: number;
      readonly ivLength: number;
    }
  >
> = {
  TLS_AES_128_GCM_SHA256: {
    code: 0x1301,
    hash: 'SHA-256',
    hashLength: 32,
    keyLength: 16,
    ivLength: 12,
  },
  TLS_AES_256_GCM_SHA384: {
    code: 0x1302,
    hash: 'SHA-384',
    hashLength: 48,
    keyLength: 32,
    ivLength: 12,
  },
};

const SUITES_BY_CODE = new Map<number, CipherSuite>(
  (Object.keys(CIPHER_SUITES) as CipherSuite[]).map(suite => [CIPHER_SUITES[suite].code, suite]),
);
export const tls13SuiteFromCode = (code: number): CipherSuite | undefined =>
  SUITES_BY_CODE.get(code);

const importHmac = (hash: HashName, key: Uint8Array, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', toBufferSource(key), { name: 'HMAC', hash }, false, [usage]);

const hmac = async (
  hash: HashName,
  key: Uint8Array,
  message: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (nodeCrypto !== null) {
    const mac = nodeCrypto.createHmac(NODE_HASH_NAMES[hash], key);
    mac.update(message);
    return asU8(mac.digest());
  }
  return new Uint8Array(
    await crypto.subtle.sign('HMAC', await importHmac(hash, key, 'sign'), toBufferSource(message)),
  );
};

// RFC 9846 §7.1. WebCrypto's `HKDF` fuses extract and expand, and TLS needs them apart, so both are
// HMAC here.

/** RFC 5869 §2.2. WebCrypto refuses a zero-length HMAC key, so an empty salt becomes HashLen zeros. */
export const hkdfExtract = (
  suite: CipherSuite,
  salt: Uint8Array,
  inputKeyingMaterial: Uint8Array,
): Promise<Uint8Array> => {
  const { hash, hashLength } = CIPHER_SUITES[suite];
  return hmac(hash, salt.length === 0 ? new Uint8Array(hashLength) : salt, inputKeyingMaterial);
};

export const hkdfExpandLabel = async (
  suite: CipherSuite,
  secret: Uint8Array,
  label: string,
  context: Uint8Array,
  length: number,
): Promise<Uint8Array> => {
  const { hash, hashLength } = CIPHER_SUITES[suite];
  // A fractional or NaN length would be coerced into key material of the wrong size.
  if (!Number.isInteger(length) || length < 0 || length > 255 * hashLength) {
    throw new Error(`HKDF-Expand cannot produce ${length} octets under ${hash}`);
  }
  const prefixed = utf8Encoder.encode(`tls13 ${label}`);
  // `HkdfLabel`: `opaque label<7..255>`, `opaque context<0..255>`.
  if (prefixed.length < 7 || prefixed.length > 255 || context.length > 255) {
    throw new Error(`HkdfLabel label must be 7..255 octets, got ${prefixed.length}: "${label}"`);
  }
  const output = new Uint8Array(length);
  if (length === 0) return output;
  const info = new Uint8Array(4 + prefixed.length + context.length);
  info[0] = (length >>> 8) & 0xff;
  info[1] = length & 0xff;
  info[2] = prefixed.length;
  info.set(prefixed, 3);
  info[3 + prefixed.length] = context.length;
  info.set(context, 4 + prefixed.length);
  if (nodeCrypto !== null) {
    const algorithm = NODE_HASH_NAMES[hash];
    const counter = new Uint8Array(1);
    let block: Uint8Array = EMPTY_BYTES;
    for (let offset = 0; offset < length; offset += hashLength) {
      counter[0] = offset / hashLength + 1;
      const mac = nodeCrypto.createHmac(algorithm, secret);
      if (block.length > 0) mac.update(block);
      mac.update(info);
      mac.update(counter);
      block = asU8(mac.digest());
      output.set(block.subarray(0, Math.min(hashLength, length - offset)), offset);
    }
    return output;
  }
  const key = await importHmac(hash, secret, 'sign');
  let block: Uint8Array = EMPTY_BYTES;
  for (let offset = 0; offset < length; offset += hashLength) {
    const input = new Uint8Array(block.length + info.length + 1);
    input.set(block, 0);
    input.set(info, block.length);
    input[block.length + info.length] = offset / hashLength + 1;
    block = new Uint8Array(await crypto.subtle.sign('HMAC', key, input));
    output.set(block.subarray(0, Math.min(hashLength, length - offset)), offset);
  }
  return output;
};

export const transcriptHash = async (
  suite: CipherSuite,
  ...messages: readonly Uint8Array[]
): Promise<Uint8Array> => {
  if (nodeCrypto !== null) {
    const digest = nodeCrypto.createHash(NODE_HASH_NAMES[CIPHER_SUITES[suite].hash]);
    for (const message of messages) digest.update(message);
    return asU8(digest.digest());
  }
  const data =
    messages.length === 1 && messages[0] !== undefined
      ? toBufferSource(messages[0])
      : concat(...messages);
  return new Uint8Array(await crypto.subtle.digest(CIPHER_SUITES[suite].hash, data));
};

/**
 * RFC 9846 §7.1 `Derive-Secret`, hashing the MESSAGES it is given; none is the empty transcript. An
 * empty context, as `finishedKey` has, is `hkdfExpandLabel`'s.
 */
export const deriveSecret = async (
  suite: CipherSuite,
  secret: Uint8Array,
  label: string,
  ...messages: readonly Uint8Array[]
): Promise<Uint8Array> =>
  hkdfExpandLabel(
    suite,
    secret,
    label,
    await transcriptHash(suite, ...messages),
    CIPHER_SUITES[suite].hashLength,
  );

export const earlySecret = (suite: CipherSuite, psk?: Uint8Array) =>
  hkdfExtract(suite, EMPTY_BYTES, psk ?? new Uint8Array(CIPHER_SUITES[suite].hashLength));

export const handshakeSecret = async (suite: CipherSuite, early: Uint8Array, shared: Uint8Array) =>
  hkdfExtract(suite, await deriveSecret(suite, early, 'derived'), shared);

export const masterSecret = async (suite: CipherSuite, handshake: Uint8Array) =>
  hkdfExtract(
    suite,
    await deriveSecret(suite, handshake, 'derived'),
    new Uint8Array(CIPHER_SUITES[suite].hashLength),
  );

/** RFC 9846 §7.5. */
export const exportKeyingMaterial = async (
  suite: CipherSuite,
  exporterMaster: Uint8Array,
  label: string,
  context: Uint8Array,
  length: number,
): Promise<Uint8Array> => {
  const [derived, contextHash] = await Promise.all([
    deriveSecret(suite, exporterMaster, label),
    transcriptHash(suite, context),
  ]);
  return hkdfExpandLabel(suite, derived, 'exporter', contextHash, length);
};

export const trafficKeys = async (suite: CipherSuite, secret: Uint8Array): Promise<TrafficKeys> => {
  const { keyLength, ivLength } = CIPHER_SUITES[suite];
  const [key, iv] = await Promise.all([
    hkdfExpandLabel(suite, secret, 'key', EMPTY_BYTES, keyLength),
    hkdfExpandLabel(suite, secret, 'iv', EMPTY_BYTES, ivLength),
  ]);
  return { key, iv };
};

export const finishedKey = (suite: CipherSuite, baseKey: Uint8Array) =>
  hkdfExpandLabel(suite, baseKey, 'finished', EMPTY_BYTES, CIPHER_SUITES[suite].hashLength);

export const verifyData = (
  suite: CipherSuite,
  key: Uint8Array,
  transcript: Uint8Array,
): Promise<Uint8Array> => hmac(CIPHER_SUITES[suite].hash, key, transcript);

/** Constant-time on both paths, so a forged Finished learns nothing from how long it took. */
export const isVerifyDataValid = async (
  suite: CipherSuite,
  key: Uint8Array,
  transcript: Uint8Array,
  received: Uint8Array,
): Promise<boolean> => {
  if (nodeCrypto !== null) {
    const expected = await hmac(CIPHER_SUITES[suite].hash, key, transcript);
    return expected.length === received.length && nodeCrypto.timingSafeEqual(expected, received);
  }
  return crypto.subtle.verify(
    'HMAC',
    await importHmac(CIPHER_SUITES[suite].hash, key, 'verify'),
    toBufferSource(received),
    toBufferSource(transcript),
  );
};
