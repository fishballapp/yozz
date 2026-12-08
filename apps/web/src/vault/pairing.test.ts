import 'fake-indexeddb/auto';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { createVault, generatePairingKeyPair } from '@yozz.app/vault';
import type { ApprovePairingRequest, PairingDirection } from '@yozz.app/vault-contract';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { AccountVaultApi, PairingApiClient, VaultApiClient } from './api';
import {
  approveDevicePairing,
  completeDevicePairing,
  formatCountdown,
  loginPairApproveHash,
  pairApproveLinkUrl,
  pairLinkUrl,
  parseLoginPairApproveHash,
  parsePairApproveFragment,
  parsePairFragment,
} from './pairing';
import type { UnlockedVaultSession } from './unlock';
import { loadUnlockKeys } from './unlock-keys';

const VALID_ID = `${'A'.repeat(42)}A`;
const VALID_POLL = `${'B'.repeat(42)}A`;

const makeApproverSession = async (
  mode: 'passkey' | 'password',
  vaultCreatedAt = 1_700_000_000_000,
  unlockVersion = 1,
): Promise<UnlockedVaultSession> => {
  const encKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'wrapKey',
    'unwrapKey',
  ]);
  const { vault, wrappedDek } = await createVault({ encKey });
  return {
    userId: 'user-alice',
    email: 'alice@example.com',
    mode,
    vaultCreatedAt,
    unlockVersion,
    encKey,
    wrappedDek,
    vault,
    store: {} as UnlockedVaultSession['store'],
    files: {} as UnlockedVaultSession['files'],
  };
};

describe('pairing URL builders and fragment parsers', () => {
  it('builds and parses Direction A fragments without query strings', () => {
    const url = new URL(pairLinkUrl('https://mail.yozz.app/', VALID_ID));
    expect(url.pathname).toBe('/pair');
    expect(url.search).toBe('');
    expect(url.hash).toBe(`#${VALID_ID}`);
    expect(parsePairFragment(url.hash)).toBe(VALID_ID);
    expect(parsePairFragment(VALID_ID)).toBe(VALID_ID);
    expect(parsePairFragment('')).toBeNull();
    expect(parsePairFragment('#too-short')).toBeNull();
  });

  it('builds and parses Direction B and /login bounce fragments', async () => {
    const { publicKey } = await generatePairingKeyPair();
    const url = new URL(pairApproveLinkUrl('https://mail.yozz.app', VALID_ID, publicKey));
    expect(url.pathname).toBe('/pair/approve');
    expect(url.search).toBe('');
    expect(parsePairApproveFragment(url.hash)).toEqual({
      pairingId: VALID_ID,
      devicePublicKey: publicKey,
    });
    expect(parsePairApproveFragment(`#${VALID_ID}.${publicKey}.extra`)).toBeNull();
    expect(parsePairApproveFragment(`#${VALID_ID}`)).toBeNull();

    const loginHash = loginPairApproveHash({ pairingId: VALID_ID, devicePublicKey: publicKey });
    expect(parseLoginPairApproveHash(`#${loginHash}`)).toEqual({
      pairingId: VALID_ID,
      devicePublicKey: publicKey,
    });
    expect(parseLoginPairApproveHash('#other=foo')).toBeNull();
  });

  it('formats countdowns as m:ss', () => {
    expect(formatCountdown(180_000)).toBe('3:00');
    expect(formatCountdown(61_001)).toBe('1:02');
    expect(formatCountdown(5_000)).toBe('0:05');
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(-500)).toBe('0:00');
  });
});

describe('approveDevicePairing + completeDevicePairing', () => {
  it.each<PairingDirection>(['from-unlocked', 'from-new-device'])(
    'round-trips %s into a fresh non-extractable local key and awaits IDB persistence',
    async direction => {
      const idbFactory = new IDBFactory();
      const approver = await makeApproverSession('passkey', 1_700_000_005_000, 3);
      const keyPair = await generatePairingKeyPair();
      expect(keyPair.privateKey.extractable).toBe(false);

      let capturedApproval: ApprovePairingRequest | null = null;
      const getUnlockStatus = vi.fn();
      const accountApi = {
        approvePairing: vi.fn(async (input: ApprovePairingRequest) => {
          capturedApproval = input;
        }),
        getUnlockStatus,
      } as unknown as AccountVaultApi;
      const api: VaultApiClient = { forAccount: () => accountApi };

      const approved = await approveDevicePairing({
        session: approver,
        direction,
        pairingId: VALID_ID,
        devicePublicKey: keyPair.publicKey,
        isCurrent: () => true,
        api,
      });
      expect(approved).toEqual({ outcome: 'approved' });
      if (capturedApproval === null) throw new Error('expected approval request');
      const approvalRequest: ApprovePairingRequest = capturedApproval;
      expect(approvalRequest.vaultMode).toBe('passkey');
      expect(approvalRequest.vaultCreatedAt).toBe(approver.vaultCreatedAt);
      expect(approvalRequest.vaultUnlockVersion).toBe(3);

      const pairingClient: PairingApiClient = {
        createAnonymousPairing: vi.fn(),
        claimPairing: vi.fn(),
        pollPairing: vi.fn(),
        redeemPairing: vi.fn(async () => ({
          userId: approver.userId,
          email: approver.email,
          direction,
          mode: 'passkey' as const,
          vaultCreatedAt: approver.vaultCreatedAt,
          vaultUpdatedAt: approver.vaultCreatedAt,
          unlockVersion: 3,
          ephemeralPublicKey: approvalRequest.ephemeralPublicKey,
          wrappedDek: approvalRequest.wrappedDek,
        })),
      };

      const paired = await completeDevicePairing({
        pairingId: VALID_ID,
        pollToken: VALID_POLL,
        keyPair,
        pairingClient,
        api,
        idbFactory,
      });
      if (paired === null) throw new Error('expected paired session');

      // Fresh local non-extractable key independent of the transfer ciphertext.
      expect(paired.encKey.extractable).toBe(false);
      expect(paired.wrappedDek).not.toBe(approvalRequest.wrappedDek);
      expect(paired.vaultCreatedAt).toBe(approver.vaultCreatedAt);
      expect(paired.unlockVersion).toBe(3);
      // Stamp came directly from the guarded redemption response — zero racy `getUnlockStatus()` calls.
      expect(getUnlockStatus).not.toHaveBeenCalled();

      // Keys are already persisted in IndexedDB with the v2 stamp before `completeDevicePairing` resolves.
      const persisted = await loadUnlockKeys(approver.userId, idbFactory);
      expect(persisted?.stamp).toBe(`passkey:v2:${approver.vaultCreatedAt}:3`);
      expect(persisted?.wrappedDek).toBe(paired.wrappedDek);

      // The paired vault decrypts records encrypted by the approver.
      const sealed = await approver.vault.encryptRecord({
        type: 'account',
        naturalKey: 'imap.example.com',
        revision: 1,
        plaintext: 'paired-secret',
      });
      const opened = await paired.vault.decryptRecord({
        type: 'account',
        naturalKey: 'imap.example.com',
        ciphertext: sealed.ciphertext,
      });
      expect(opened.plaintext).toBe('paired-secret');
      paired.store.close();
    },
  );

  it('persists the password stamp directly from guarded redemption without calling getUnlockStatus', async () => {
    const idbFactory = new IDBFactory();
    const approver = await makeApproverSession('password', 1_700_000_001_000, 2);
    const keyPair = await generatePairingKeyPair();
    let capturedApproval: ApprovePairingRequest | null = null;
    const getUnlockStatus = vi.fn();

    const accountApi = {
      approvePairing: vi.fn(async (input: ApprovePairingRequest) => {
        capturedApproval = input;
      }),
      getUnlockStatus,
    } as unknown as AccountVaultApi;
    const api: VaultApiClient = { forAccount: () => accountApi };

    await approveDevicePairing({
      session: approver,
      direction: 'from-unlocked',
      pairingId: VALID_ID,
      devicePublicKey: keyPair.publicKey,
      isCurrent: () => true,
      api,
    });
    if (capturedApproval === null) throw new Error('expected approval request');
    const approvalRequest: ApprovePairingRequest = capturedApproval;

    const paired = await completeDevicePairing({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      keyPair,
      pairingClient: {
        createAnonymousPairing: vi.fn(),
        claimPairing: vi.fn(),
        pollPairing: vi.fn(),
        redeemPairing: vi.fn(async () => ({
          userId: approver.userId,
          email: approver.email,
          direction: 'from-unlocked' as const,
          mode: 'password' as const,
          vaultCreatedAt: approver.vaultCreatedAt,
          vaultUpdatedAt: 1_700_000_099_000,
          unlockVersion: 2,
          ephemeralPublicKey: approvalRequest.ephemeralPublicKey,
          wrappedDek: approvalRequest.wrappedDek,
        })),
      },
      api,
      idbFactory,
    });
    if (paired === null) throw new Error('expected paired session');

    expect(getUnlockStatus).not.toHaveBeenCalled();
    const persisted = await loadUnlockKeys(approver.userId, idbFactory);
    expect(persisted?.stamp).toBe('password:1700000099000');
    expect(paired.unlockVersion).toBe(2);
    paired.store.close();
  });

  it('skips IndexedDB persistence and returns null when shouldPersist returns false', async () => {
    const idbFactory = new IDBFactory();
    const approver = await makeApproverSession('passkey', 1_700_000_005_000, 1);
    const keyPair = await generatePairingKeyPair();
    let capturedApproval: ApprovePairingRequest | null = null;
    const api: VaultApiClient = {
      forAccount: () =>
        ({
          approvePairing: vi.fn(async (input: ApprovePairingRequest) => {
            capturedApproval = input;
          }),
        }) as unknown as AccountVaultApi,
    };

    await approveDevicePairing({
      session: approver,
      direction: 'from-new-device',
      pairingId: VALID_ID,
      devicePublicKey: keyPair.publicKey,
      isCurrent: () => true,
      api,
    });
    if (capturedApproval === null) throw new Error('expected approval request');
    const approvalRequest: ApprovePairingRequest = capturedApproval;

    const paired = await completeDevicePairing({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      keyPair,
      shouldPersist: () => false,
      pairingClient: {
        createAnonymousPairing: vi.fn(),
        claimPairing: vi.fn(),
        pollPairing: vi.fn(),
        redeemPairing: vi.fn(async () => ({
          userId: approver.userId,
          email: approver.email,
          direction: 'from-new-device' as const,
          mode: 'passkey' as const,
          vaultCreatedAt: approver.vaultCreatedAt,
          vaultUpdatedAt: approver.vaultCreatedAt,
          unlockVersion: 1,
          ephemeralPublicKey: approvalRequest.ephemeralPublicKey,
          wrappedDek: approvalRequest.wrappedDek,
        })),
      },
      api,
      idbFactory,
    });

    expect(paired).toBeNull();
    expect(await loadUnlockKeys(approver.userId, idbFactory)).toBeNull();
  });

  it('writes nothing when the approver session ends before posting the approval', async () => {
    const approver = await makeApproverSession('passkey');
    const keyPair = await generatePairingKeyPair();
    const approvePairing = vi.fn();
    const api: VaultApiClient = {
      forAccount: () => ({ approvePairing }) as unknown as AccountVaultApi,
    };

    const result = await approveDevicePairing({
      session: approver,
      direction: 'from-unlocked',
      pairingId: VALID_ID,
      devicePublicKey: keyPair.publicKey,
      isCurrent: () => false,
      api,
    });
    expect(result).toEqual({ outcome: 'ended' });
    expect(approvePairing).not.toHaveBeenCalled();
  });

  it('translates expired and changed-vault approvals into plain UnlockErrors', async () => {
    const approver = await makeApproverSession('passkey');
    const keyPair = await generatePairingKeyPair();

    await expect(
      approveDevicePairing({
        session: approver,
        direction: 'from-new-device',
        pairingId: VALID_ID,
        devicePublicKey: keyPair.publicKey,
        isCurrent: () => true,
        api: {
          forAccount: () =>
            ({
              approvePairing: async () => {
                throw new VaultApiError('NOT_FOUND', 'missing', 404);
              },
            }) as unknown as AccountVaultApi,
        },
      }),
    ).rejects.toThrow(/expired or was cancelled/);

    await expect(
      approveDevicePairing({
        session: approver,
        direction: 'from-new-device',
        pairingId: VALID_ID,
        devicePublicKey: keyPair.publicKey,
        isCurrent: () => true,
        api: {
          forAccount: () =>
            ({
              approvePairing: async () => {
                throw new VaultApiError('CONFLICT', 'changed', 409);
              },
            }) as unknown as AccountVaultApi,
        },
      }),
    ).rejects.toThrow(/account changed while approving/);
  });
});
