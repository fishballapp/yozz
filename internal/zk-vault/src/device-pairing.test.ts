/**
 * Re-derives the device pairing key schedule with node:crypto from RFC 7748's vector and live pairs,
 * pinning salt order, domain-separated HKDF info (direction + pairingId), non-extractability, and
 * cross-direction / cross-slot replay rejection.
 */

import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
} from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { devicePairing, generatePairingKeyPair, type PairingDirection } from './device-pairing.ts';
import { type AccountKeys, vaultKeys } from './keys.ts';
import { vaults } from './vault.ts';
import { importPrivateKey, pairingCode } from './x25519.ts';

const { derivePairingApprovalKeys, derivePairingDeviceKeys } = devicePairing('yozz');
const { deriveAccountKeys } = vaultKeys('yozz');
const { createVault, openVault, rewrapDek } = vaults({ namespace: 'yozz' });

/** RFC 7748 §6.1. */
const RFC7748 = {
  alicePrivate: '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a',
  alicePublic: '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a',
  bobPublic: 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f',
  shared: '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
};

const PKCS8_X25519_PREFIX = '302e020100300506032b656e04220420';
const PAIRING_ID = 'A'.repeat(42) + 'A';
const OTHER_PAIRING_ID = 'B'.repeat(42) + 'A';

const base64Url = (hex: string): string => Buffer.from(hex, 'hex').toString('base64url');

const controlTransferKey = (
  shared: Buffer,
  ephemeral: Buffer,
  device: Buffer,
  direction: PairingDirection,
  pairingId: string,
): Buffer =>
  Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.concat([ephemeral, device]),
      `yozz-device-pairing-dek:${direction}:${pairingId}`,
      32,
    ),
  );

const controlOpen = (sealedText: string, key: Buffer): Buffer => {
  const sealed = Buffer.from(sealedText, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([
    decipher.update(sealed.subarray(12, sealed.length - 16)),
    decipher.final(),
  ]);
};

const flipLastByte = (base64: string): string => {
  const bytes = Uint8Array.fromBase64(base64);
  return bytes.map((byte, index) => (index === bytes.length - 1 ? byte ^ 0x01 : byte)).toBase64();
};

const generateLocalEncKey = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);

let account: AccountKeys;
let wrappedDek: string;

beforeAll(async () => {
  account = await deriveAccountKeys({ email: 'jason@example.com', password: 'correct horse' });
  ({ wrappedDek } = await createVault(account));
});

describe('device pairing key schedule', () => {
  it('derives from RFC 7748 vector the exact HKDF transfer key node:crypto derives', async () => {
    const imported = await importPrivateKey(
      base64Url(PKCS8_X25519_PREFIX + RFC7748.alicePrivate),
      'RFC 7748 alice',
    );
    const direction: PairingDirection = 'from-unlocked';
    const transferKey = await derivePairingDeviceKeys({
      direction,
      pairingId: PAIRING_ID,
      privateKey: imported.key,
      devicePublicKey: base64Url(RFC7748.alicePublic),
      ephemeralPublicKey: base64Url(RFC7748.bobPublic),
    });

    const control = controlTransferKey(
      Buffer.from(RFC7748.shared, 'hex'),
      Buffer.from(RFC7748.bobPublic, 'hex'),
      Buffer.from(RFC7748.alicePublic, 'hex'),
      direction,
      PAIRING_ID,
    );
    const dek = controlOpen(await rewrapDek(account, transferKey, wrappedDek), control);
    expect(dek).toHaveLength(32);
  });

  it('derives on the approving side the exact key node:crypto derives from the device private key', async () => {
    const imported = await importPrivateKey(
      base64Url(PKCS8_X25519_PREFIX + RFC7748.alicePrivate),
      'RFC 7748 alice',
    );
    const devicePublicKey = base64Url(RFC7748.alicePublic);
    const direction: PairingDirection = 'from-new-device';
    const approval = await derivePairingApprovalKeys({
      direction,
      pairingId: PAIRING_ID,
      devicePublicKey,
    });
    const pairingWrappedDek = await rewrapDek(account, approval, wrappedDek);

    const shared = diffieHellman({
      privateKey: createPrivateKey({
        key: Buffer.from(PKCS8_X25519_PREFIX + RFC7748.alicePrivate, 'hex'),
        format: 'der',
        type: 'pkcs8',
      }),
      publicKey: createPublicKey({
        key: { kty: 'OKP', crv: 'X25519', x: approval.ephemeralPublicKey },
        format: 'jwk',
      }),
    });
    const control = controlTransferKey(
      shared,
      Buffer.from(approval.ephemeralPublicKey, 'base64url'),
      Buffer.from(devicePublicKey, 'base64url'),
      direction,
      PAIRING_ID,
    );

    expect(controlOpen(pairingWrappedDek, control)).toHaveLength(32);

    const deviceTransferKey = await derivePairingDeviceKeys({
      direction,
      pairingId: PAIRING_ID,
      privateKey: imported.key,
      devicePublicKey,
      ephemeralPublicKey: approval.ephemeralPublicKey,
    });
    const opened = await openVault(deviceTransferKey, pairingWrappedDek);
    const original = await openVault(account, wrappedDek);
    expect(await opened.recordId('address', 'a@b.c')).toBe(
      await original.recordId('address', 'a@b.c'),
    );
  });

  it.each(['from-unlocked', 'from-new-device'] as const)(
    'round-trips %s into a fresh local non-extractable key and decrypts vault records',
    async direction => {
      const approverVault = await openVault(account, wrappedDek);
      const record = await approverVault.encryptRecord({
        type: 'address',
        naturalKey: 'alice@posteo.de',
        revision: 1,
        plaintext: '{"password":"app-password"}',
      });

      const devicePair = await generatePairingKeyPair();
      expect(devicePair.privateKey.extractable).toBe(false);
      expect(await pairingCode(devicePair.publicKey)).toMatch(
        /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
      );

      const approval = await derivePairingApprovalKeys({
        direction,
        pairingId: PAIRING_ID,
        devicePublicKey: devicePair.publicKey,
      });
      expect(approval.encKey.extractable).toBe(false);
      expect(approval.encKey.usages.toSorted()).toEqual(['unwrapKey', 'wrapKey']);

      const pairingWrappedDek = await rewrapDek(account, approval, wrappedDek);

      const transferKey = await derivePairingDeviceKeys({
        direction,
        pairingId: PAIRING_ID,
        privateKey: devicePair.privateKey,
        ephemeralPublicKey: approval.ephemeralPublicKey,
      });
      expect(transferKey.encKey.extractable).toBe(false);
      expect(transferKey.encKey.usages.toSorted()).toEqual(['unwrapKey', 'wrapKey']);

      const localEncKey = await generateLocalEncKey();
      const localWrappedDek = await rewrapDek(
        transferKey,
        { encKey: localEncKey },
        pairingWrappedDek,
      );
      const pairedVault = await openVault({ encKey: localEncKey }, localWrappedDek);

      expect(
        await pairedVault.decryptRecord({
          type: 'address',
          naturalKey: 'alice@posteo.de',
          ciphertext: record.ciphertext,
        }),
      ).toEqual({ revision: 1, plaintext: '{"password":"app-password"}' });
    },
  );

  it('rejects wrong direction, wrong pairingId, wrong peer key, wrong private key, and tampered ciphertext', async () => {
    const devicePair = await generatePairingKeyPair();
    const otherPair = await generatePairingKeyPair();
    const approval = await derivePairingApprovalKeys({
      direction: 'from-unlocked',
      pairingId: PAIRING_ID,
      devicePublicKey: devicePair.publicKey,
    });
    const otherApproval = await derivePairingApprovalKeys({
      direction: 'from-unlocked',
      pairingId: PAIRING_ID,
      devicePublicKey: devicePair.publicKey,
    });
    const pairingWrappedDek = await rewrapDek(account, approval, wrappedDek);
    const localEncKey = await generateLocalEncKey();

    // Direction A ciphertext replayed as Direction B
    const wrongDirection = await derivePairingDeviceKeys({
      direction: 'from-new-device',
      pairingId: PAIRING_ID,
      privateKey: devicePair.privateKey,
      ephemeralPublicKey: approval.ephemeralPublicKey,
    });
    await expect(
      rewrapDek(wrongDirection, { encKey: localEncKey }, pairingWrappedDek),
    ).rejects.toMatchObject({ code: 'unreadable' });

    // Replayed under another pairing slot id
    const wrongPairingId = await derivePairingDeviceKeys({
      direction: 'from-unlocked',
      pairingId: OTHER_PAIRING_ID,
      privateKey: devicePair.privateKey,
      ephemeralPublicKey: approval.ephemeralPublicKey,
    });
    await expect(
      rewrapDek(wrongPairingId, { encKey: localEncKey }, pairingWrappedDek),
    ).rejects.toMatchObject({ code: 'unreadable' });

    // Wrong ephemeral peer key
    const wrongPeerKey = await derivePairingDeviceKeys({
      direction: 'from-unlocked',
      pairingId: PAIRING_ID,
      privateKey: devicePair.privateKey,
      ephemeralPublicKey: otherApproval.ephemeralPublicKey,
    });
    await expect(
      rewrapDek(wrongPeerKey, { encKey: localEncKey }, pairingWrappedDek),
    ).rejects.toMatchObject({ code: 'unreadable' });

    // Wrong device private key
    const wrongPrivateKey = await derivePairingDeviceKeys({
      direction: 'from-unlocked',
      pairingId: PAIRING_ID,
      privateKey: otherPair.privateKey,
      ephemeralPublicKey: approval.ephemeralPublicKey,
    });
    await expect(
      rewrapDek(wrongPrivateKey, { encKey: localEncKey }, pairingWrappedDek),
    ).rejects.toMatchObject({ code: 'unreadable' });

    // Tampered ciphertext
    const rightKey = await derivePairingDeviceKeys({
      direction: 'from-unlocked',
      pairingId: PAIRING_ID,
      privateKey: devicePair.privateKey,
      ephemeralPublicKey: approval.ephemeralPublicKey,
    });
    await expect(
      rewrapDek(rightKey, { encKey: localEncKey }, flipLastByte(pairingWrappedDek)),
    ).rejects.toMatchObject({ code: 'unreadable' });
  });

  it('rejects low-order public keys, empty pairingId, and mismatched explicit devicePublicKey', async () => {
    const zero = base64Url('00'.repeat(32));
    const devicePair = await generatePairingKeyPair();
    const otherPair = await generatePairingKeyPair();

    await expect(
      derivePairingApprovalKeys({
        direction: 'from-unlocked',
        pairingId: PAIRING_ID,
        devicePublicKey: zero,
      }),
    ).rejects.toMatchObject({ code: 'malformed' });

    await expect(
      derivePairingApprovalKeys({
        direction: 'from-unlocked',
        pairingId: '',
        devicePublicKey: devicePair.publicKey,
      }),
    ).rejects.toMatchObject({ code: 'malformed' });

    await expect(
      derivePairingDeviceKeys({
        direction: 'from-unlocked',
        pairingId: PAIRING_ID,
        privateKey: devicePair.privateKey,
        ephemeralPublicKey: zero,
      }),
    ).rejects.toMatchObject({ code: 'malformed' });

    await expect(
      derivePairingDeviceKeys({
        direction: 'from-unlocked',
        pairingId: PAIRING_ID,
        privateKey: devicePair.privateKey,
        devicePublicKey: otherPair.publicKey,
        ephemeralPublicKey: otherPair.publicKey,
      }),
    ).rejects.toMatchObject({ code: 'malformed' });
  });
});
