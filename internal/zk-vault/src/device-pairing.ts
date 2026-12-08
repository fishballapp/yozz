/**
 * Cross-device QR pairing: one-shot DEK transfer from an unlocked browser to a new browser.
 * `<ns>` is the product's namespace (`devicePairing`).
 *
 * ```
 * new device   ephemeral non-extractable X25519 pair (devPriv, devPub)   → memory only
 * approver     ephemeral non-extractable X25519 pair (ephPriv, ephPub)   → dropped after wrap
 * shared       = X25519(ephPriv, devPub) = X25519(devPriv, ephPub)
 * salt         = ephPub ‖ devPub
 * info         = "<ns>-device-pairing-dek:<direction>:<pairingId>"
 * encKey       = HKDF(shared, salt, info)                                → a one-shot VaultKey
 * code         = the first 40 bits of SHA-256(devPub), Crockford base32, XXXX-XXXX
 * ```
 */

import { concat, toBase64Url, VaultError } from './bytes.ts';
import { hkdf, type VaultKey } from './keys.ts';
import { agree, decodePublicKey, generateEphemeralKeyPair } from './x25519.ts';

export type PairingDirection = 'from-unlocked' | 'from-new-device';

export type PairingKeyPair = {
  /** Non-extractable X25519 private key held in memory only; reloading drops it. */
  readonly privateKey: CryptoKey;
  /** Raw 32-byte X25519 public key, base64url without padding. */
  readonly publicKey: string;
};

/** Binds each generated non-extractable private key to its raw public key bytes without exposing them. */
const pairingPublicKeyBytes = new WeakMap<CryptoKey, Uint8Array<ArrayBuffer>>();

const areEqualBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/** Generates an in-memory, non-extractable ephemeral X25519 key pair for one pairing attempt. */
export const generatePairingKeyPair = async (): Promise<PairingKeyPair> => {
  const { privateKey, publicKey } = await generateEphemeralKeyPair();
  pairingPublicKeyBytes.set(privateKey, publicKey);
  return { privateKey, publicKey: toBase64Url(publicKey) };
};

export const devicePairing = (namespace: string) => {
  /** Binds direction, pairingId, and ordered public keys so no transfer ciphertext can be replayed across directions or slots. */
  const deriveTransferKey = async (
    privateKey: CryptoKey,
    peerPublicKey: Uint8Array<ArrayBuffer>,
    {
      direction,
      pairingId,
      ephemeral,
      device,
    }: {
      readonly direction: PairingDirection;
      readonly pairingId: string;
      readonly ephemeral: Uint8Array;
      readonly device: Uint8Array;
    },
  ): Promise<VaultKey> => {
    if (pairingId.length === 0) {
      throw new VaultError('malformed', 'the pairing id must not be empty');
    }
    const material = await agree(privateKey, peerPublicKey);
    const salt = concat(ephemeral, device);
    const encKey = await hkdf(
      material,
      `${namespace}-device-pairing-dek:${direction}:${pairingId}`,
      { name: 'AES-GCM', length: 256 },
      ['wrapKey', 'unwrapKey'],
      salt,
    );
    return { encKey };
  };

  return {
    /** The approving browser's side. The ephemeral private key never leaves this call. */
    derivePairingApprovalKeys: async ({
      direction,
      pairingId,
      devicePublicKey,
    }: {
      readonly direction: PairingDirection;
      readonly pairingId: string;
      readonly devicePublicKey: string;
    }): Promise<VaultKey & { readonly ephemeralPublicKey: string }> => {
      const device = decodePublicKey(devicePublicKey, 'the device public key');
      const ephemeral = await generateEphemeralKeyPair();
      return {
        ephemeralPublicKey: toBase64Url(ephemeral.publicKey),
        ...(await deriveTransferKey(ephemeral.privateKey, device, {
          direction,
          pairingId,
          ephemeral: ephemeral.publicKey,
          device,
        })),
      };
    },

    /**
     * The new browser's side. Looks up the public key paired with `privateKey` when created via
     * `generatePairingKeyPair`; an imported private key (e.g. a test vector) supplies `devicePublicKey`.
     */
    derivePairingDeviceKeys: async ({
      direction,
      pairingId,
      privateKey,
      ephemeralPublicKey,
      devicePublicKey,
    }: {
      readonly direction: PairingDirection;
      readonly pairingId: string;
      readonly privateKey: CryptoKey;
      readonly ephemeralPublicKey: string;
      readonly devicePublicKey?: string;
    }): Promise<VaultKey> => {
      const ephemeral = decodePublicKey(ephemeralPublicKey, 'the ephemeral public key');
      const known = pairingPublicKeyBytes.get(privateKey);
      const explicit =
        devicePublicKey === undefined
          ? undefined
          : decodePublicKey(devicePublicKey, 'the device public key');
      if (known !== undefined && explicit !== undefined && !areEqualBytes(known, explicit)) {
        throw new VaultError(
          'malformed',
          'the device public key does not match the pairing private key',
        );
      }
      const device = known ?? explicit;
      if (device === undefined) {
        throw new VaultError(
          'malformed',
          'the device public key is required when the private key was not generated by generatePairingKeyPair',
        );
      }
      return deriveTransferKey(privateKey, ephemeral, { direction, pairingId, ephemeral, device });
    },
  };
};
