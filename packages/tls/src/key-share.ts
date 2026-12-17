import { concat, toBufferSource } from './bytes.ts';
import type { NamedGroup } from './wire.ts';

const B64URL = { alphabet: 'base64url' } as const;
const GROUPS: Readonly<
  Record<
    NamedGroup,
    {
      readonly alg: EcKeyGenParams | Algorithm;
      readonly bits: number;
      readonly publicKeyLength: number;
      readonly pkcs8Prefix: Uint8Array<ArrayBuffer>;
    }
  >
> = {
  x25519: {
    alg: { name: 'X25519' },
    bits: 256,
    publicKeyLength: 32,
    pkcs8Prefix: Uint8Array.fromHex('302e020100300506032b656e04220420'),
  },
  secp256r1: {
    alg: { name: 'ECDH', namedCurve: 'P-256' },
    bits: 256,
    publicKeyLength: 65,
    pkcs8Prefix: Uint8Array.fromHex(
      '3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420',
    ),
  },
  secp384r1: {
    alg: { name: 'ECDH', namedCurve: 'P-384' },
    bits: 384,
    publicKeyLength: 97,
    pkcs8Prefix: Uint8Array.fromHex(
      '304e020100301006072a8648ce3d020106052b81040022043730350201010430',
    ),
  },
};

export type KeySharePair = { readonly privateKey: CryptoKey; readonly publicKey: Uint8Array };

const UNCOMPRESSED_POINT = 0x04;
/** Checked before WebCrypto sees it, so a bad share is a typed failure rather than a throw. */
export const isWellFormedPublicKey = (group: NamedGroup, publicKey: Uint8Array): boolean =>
  publicKey.length === GROUPS[group].publicKeyLength &&
  (group === 'x25519' || publicKey[0] === UNCOMPRESSED_POINT);

export const generateKeyShare = async (group: NamedGroup): Promise<KeySharePair> => {
  const generated = await crypto.subtle.generateKey(GROUPS[group].alg, true, ['deriveBits']);
  if (!('privateKey' in generated)) {
    throw new Error(`WebCrypto returned a single key for ${group}, not a pair`);
  }
  return {
    privateKey: generated.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', generated.publicKey)),
  };
};

export const importPrivateShare = async (
  group: NamedGroup,
  privateKeyBytes: Uint8Array,
): Promise<KeySharePair> => {
  const { alg, bits, pkcs8Prefix } = GROUPS[group];
  const size = bits / 8;
  const scalar =
    privateKeyBytes.length === size
      ? privateKeyBytes
      : (() => {
          const buf = new Uint8Array(size);
          buf.set(privateKeyBytes, size - privateKeyBytes.length);
          return buf;
        })();
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    concat(pkcs8Prefix, scalar),
    alg,
    true,
    ['deriveBits'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  if (jwk.x === undefined) throw new Error(`Failed to export ${group} public key`);
  const x = Uint8Array.fromBase64(jwk.x, B64URL);
  if (group === 'x25519') return { privateKey, publicKey: x };
  if (jwk.y === undefined) throw new Error(`Failed to export ${group} Y coordinate`);
  return {
    privateKey,
    publicKey: concat(Uint8Array.of(UNCOMPRESSED_POINT), x, Uint8Array.fromBase64(jwk.y, B64URL)),
  };
};

export const deriveSharedSecret = async (
  group: NamedGroup,
  privateKey: CryptoKey,
  peerPublicKeyBytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> => {
  const { alg, bits } = GROUPS[group];
  const peerKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(peerPublicKeyBytes),
    alg,
    false,
    [],
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: alg.name, public: peerKey }, privateKey, bits),
  );
};
