import {
  asU8,
  concat,
  NODE_HASH_NAMES,
  nodeCrypto,
  toBufferSource,
  utf8Encoder,
  writeUint16,
} from './bytes.ts';
import { TLS_1_2_CIPHER_SUITES, type Tls12CipherSuite } from './wire.ts';

const MASTER_SECRET_LENGTH = 48;
const VERIFY_DATA_LENGTH = 12;

export type Tls12KeyBlock = {
  readonly clientWriteKey: Uint8Array<ArrayBuffer>;
  readonly serverWriteKey: Uint8Array<ArrayBuffer>;
  readonly clientWriteIv: Uint8Array<ArrayBuffer>;
  readonly serverWriteIv: Uint8Array<ArrayBuffer>;
};

/** RFC 5705 §4, RFC 7627: exporting under a handshake label would hand out handshake secrets. */
const RESERVED_EXPORTER_LABELS = new Set([
  'client finished',
  'server finished',
  'master secret',
  'key expansion',
  'extended master secret',
]);

/** RFC 5246 §5's `P_hash`, under the suite's own hash (RFC 5289 §3), never SHA-1 or MD5. */
export const tls12Prf = async (
  suite: Tls12CipherSuite,
  secret: Uint8Array,
  label: string,
  seed: Uint8Array,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> => {
  // A fractional or NaN length would be coerced into key material of the wrong size.
  if (!Number.isInteger(length) || length < 0) {
    throw new Error(`TLS 1.2 PRF cannot produce ${length} octets`);
  }
  const output = new Uint8Array(length);
  if (length === 0) return output;
  const labelledSeed = concat(utf8Encoder.encode(label), seed);
  if (nodeCrypto !== null) {
    const algorithm = NODE_HASH_NAMES[TLS_1_2_CIPHER_SUITES[suite].hash];
    let chained: Uint8Array = labelledSeed;
    for (let offset = 0; offset < length; ) {
      const chainMac = nodeCrypto.createHmac(algorithm, secret);
      chainMac.update(chained);
      chained = asU8(chainMac.digest());
      const blockMac = nodeCrypto.createHmac(algorithm, secret);
      blockMac.update(chained);
      blockMac.update(labelledSeed);
      const block = blockMac.digest();
      const copiedLength = Math.min(block.length, length - offset);
      output.set(block.subarray(0, copiedLength), offset);
      offset += copiedLength;
    }
    return output;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    toBufferSource(secret),
    { name: 'HMAC', hash: TLS_1_2_CIPHER_SUITES[suite].hash },
    false,
    ['sign'],
  );
  let chained: Uint8Array<ArrayBuffer> = labelledSeed;
  for (let offset = 0; offset < length; ) {
    chained = new Uint8Array(await crypto.subtle.sign('HMAC', key, chained));
    const block = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, concat(chained, labelledSeed)),
    );
    const copiedLength = Math.min(block.length, length - offset);
    output.set(block.subarray(0, copiedLength), offset);
    offset += copiedLength;
  }
  return output;
};

export const tls12TranscriptHash = async (
  suite: Tls12CipherSuite,
  ...messages: readonly Uint8Array[]
): Promise<Uint8Array<ArrayBuffer>> => {
  if (nodeCrypto !== null) {
    const digest = nodeCrypto.createHash(NODE_HASH_NAMES[TLS_1_2_CIPHER_SUITES[suite].hash]);
    for (const message of messages) digest.update(message);
    return asU8(digest.digest());
  }
  return new Uint8Array(
    await crypto.subtle.digest(TLS_1_2_CIPHER_SUITES[suite].hash, concat(...messages)),
  );
};

/** RFC 5246 §8.1. Only for a server that refuses `extended_master_secret`. */
export const tls12MasterSecret = (
  suite: Tls12CipherSuite,
  premaster: Uint8Array,
  clientRandom: Uint8Array,
  serverRandom: Uint8Array,
) =>
  tls12Prf(
    suite,
    premaster,
    'master secret',
    concat(clientRandom, serverRandom),
    MASTER_SECRET_LENGTH,
  );

/** RFC 7627 §4: binds the master secret to the whole handshake up to ClientKeyExchange. */
export const tls12ExtendedMasterSecret = (
  suite: Tls12CipherSuite,
  premaster: Uint8Array,
  sessionHash: Uint8Array,
) => tls12Prf(suite, premaster, 'extended master secret', sessionHash, MASTER_SECRET_LENGTH);

/** RFC 5246 §6.3. Server random first, the reverse of the master secret's; AEAD suites have no MAC keys. */
export const tls12KeyBlock = async (
  suite: Tls12CipherSuite,
  masterSecret: Uint8Array,
  clientRandom: Uint8Array,
  serverRandom: Uint8Array,
): Promise<Tls12KeyBlock> => {
  const { keyLength, implicitIvLength } = TLS_1_2_CIPHER_SUITES[suite];
  const keyBlock = await tls12Prf(
    suite,
    masterSecret,
    'key expansion',
    concat(serverRandom, clientRandom),
    2 * (keyLength + implicitIvLength),
  );
  const ivsStart = 2 * keyLength;
  return {
    clientWriteKey: keyBlock.slice(0, keyLength),
    serverWriteKey: keyBlock.slice(keyLength, ivsStart),
    clientWriteIv: keyBlock.slice(ivsStart, ivsStart + implicitIvLength),
    serverWriteIv: keyBlock.slice(ivsStart + implicitIvLength),
  };
};

export const tls12VerifyData = (
  suite: Tls12CipherSuite,
  masterSecret: Uint8Array,
  role: 'client' | 'server',
  handshakeHash: Uint8Array,
) => tls12Prf(suite, masterSecret, `${role} finished`, handshakeHash, VERIFY_DATA_LENGTH);

export const isTls12VerifyDataValid = async (
  suite: Tls12CipherSuite,
  masterSecret: Uint8Array,
  role: 'client' | 'server',
  handshakeHash: Uint8Array,
  received: Uint8Array,
): Promise<boolean> => {
  if (received.length !== VERIFY_DATA_LENGTH) return false;
  const expected = await tls12VerifyData(suite, masterSecret, role, handshakeHash);
  // Constant time: every octet is compared, whatever the first difference.
  let difference = 0;
  for (let i = 0; i < VERIFY_DATA_LENGTH; i++) {
    difference |= (expected[i] ?? 0) ^ (received[i] ?? 0);
  }
  return difference === 0;
};

/** RFC 5705 §4. A `null` context and an empty one differ: the empty one still appends its zero length. */
export const tls12ExportKeyingMaterial = (
  suite: Tls12CipherSuite,
  masterSecret: Uint8Array,
  clientRandom: Uint8Array,
  serverRandom: Uint8Array,
  label: string,
  context: Uint8Array | null,
  length: number,
) => {
  if (RESERVED_EXPORTER_LABELS.has(label)) {
    throw new Error(`TLS 1.2 exporter label ${JSON.stringify(label)} is reserved`);
  }
  return tls12Prf(
    suite,
    masterSecret,
    label,
    context === null
      ? concat(clientRandom, serverRandom)
      : concat(clientRandom, serverRandom, writeUint16(context.length), context),
    length,
  );
};
