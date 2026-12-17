import { VaultApiError } from '@yozz.app/mail/vault/api';
import * as vaultCrypto from '@yozz.app/vault';
import { X25519PublicKeySchema } from '@yozz.app/vault-contract';
import { PairingIdSchema } from '@yozz.app/vault-contract/pairing';
import { type PairingApiClient, pairingApi, type VaultApiClient, vaultApi } from './api';
import {
  openPairedSession,
  type SessionEnded,
  UnlockError,
  type UnlockedVaultSession,
  vaultStampOf,
} from './unlock';
import { saveUnlockKeys } from './unlock-keys';

export const PAIRING_POLL_INTERVAL_MS = 1500;
export type PairApproveFragment = { readonly pairingId: string; readonly devicePublicKey: string };

const PAIR_APPROVE_PREFIX = 'pair-approve=';
const AES_GCM_PARAMS = { name: 'AES-GCM', length: 256 };

const trimTrailingSlashes = (origin: string) => origin.replace(/\/+$/, '');
const stripLeadingHash = (hash: string) => (hash.startsWith('#') ? hash.slice(1) : hash);

export const pairLinkUrl = (origin: string, pairingId: string) =>
  `${trimTrailingSlashes(origin)}/pair#${pairingId}`;

export const pairApproveLinkUrl = (origin: string, pairingId: string, devicePublicKey: string) =>
  `${trimTrailingSlashes(origin)}/pair/approve#${pairingId}.${devicePublicKey}`;

export const loginPairApproveHash = (fragment: PairApproveFragment) =>
  `${PAIR_APPROVE_PREFIX}${fragment.pairingId}.${fragment.devicePublicKey}`;

export const parsePairFragment = (hash: string) =>
  PairingIdSchema.safeParse(stripLeadingHash(hash)).data ?? null;

export const parsePairApproveFragment = (hash: string): PairApproveFragment | null => {
  const parts = stripLeadingHash(hash).split('.');
  if (parts.length !== 2) return null;
  const pairingId = PairingIdSchema.safeParse(parts[0]).data;
  const devicePublicKey = X25519PublicKeySchema.safeParse(parts[1]).data;
  return pairingId && devicePublicKey ? { pairingId, devicePublicKey } : null;
};

export const parseLoginPairApproveHash = (hash: string) => {
  const hashValue = stripLeadingHash(hash);
  return hashValue.startsWith(PAIR_APPROVE_PREFIX)
    ? parsePairApproveFragment(hashValue.slice(PAIR_APPROVE_PREFIX.length))
    : null;
};

export const scrubLocationHash = () => {
  if (typeof window === 'undefined' || !window.location.hash) return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', `${pathname}${search}`);
};

export const formatCountdown = (remainingMs: number) => {
  const remainingSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${Math.floor(remainingSeconds / 60)}:${String(remainingSeconds % 60).padStart(2, '0')}`;
};

const APPROVE_ERRORS: Partial<Record<VaultApiError['code'], string>> = {
  NOT_FOUND: 'This pairing request expired or was cancelled. Start a new code on the other device.',
  CONFLICT: 'Your account changed while approving. Reload this page and try again.',
};

type ApprovePairingOptions = {
  session: UnlockedVaultSession;
  direction: vaultCrypto.PairingDirection;
  pairingId: string;
  devicePublicKey: string;
  isCurrent: () => boolean;
  api?: VaultApiClient;
};

export const approveDevicePairing = async ({
  session,
  direction,
  pairingId,
  devicePublicKey,
  isCurrent,
  api = vaultApi,
}: ApprovePairingOptions) => {
  const approvalKeys = await vaultCrypto.derivePairingApprovalKeys({
    direction,
    pairingId,
    devicePublicKey,
  });
  const wrappedDek = await vaultCrypto.rewrapDek(session, approvalKeys, session.wrappedDek);
  if (!isCurrent()) return { outcome: 'ended' as const } satisfies SessionEnded;
  const approveRequest = api.forAccount(session.userId).approvePairing({
    pairingId,
    devicePublicKey,
    ephemeralPublicKey: approvalKeys.ephemeralPublicKey,
    wrappedDek,
    vaultMode: session.mode,
    vaultCreatedAt: session.vaultCreatedAt,
    vaultUnlockVersion: session.unlockVersion,
  });
  await approveRequest.catch((error: unknown) => {
    const errorMessage = error instanceof VaultApiError ? APPROVE_ERRORS[error.code] : undefined;
    if (errorMessage) throw new UnlockError(errorMessage);
    throw error;
  });
  return { outcome: 'approved' as const };
};

type CompletePairingOptions = {
  pairingId: string;
  pollToken: string;
  keyPair: vaultCrypto.PairingKeyPair;
  shouldPersist?: () => boolean;
  pairingClient?: PairingApiClient;
  api?: VaultApiClient;
  idbFactory?: IDBFactory;
};

export const completeDevicePairing = async ({
  pairingId,
  pollToken,
  keyPair,
  shouldPersist,
  pairingClient = pairingApi,
  api = vaultApi,
  idbFactory,
}: CompletePairingOptions): Promise<UnlockedVaultSession | null> => {
  const isStillActive = () => shouldPersist?.() ?? true;
  const redeemed = await pairingClient.redeemPairing({ pairingId, pollToken });
  if (!isStillActive()) return null;
  const {
    direction,
    ephemeralPublicKey,
    userId,
    email,
    mode,
    vaultCreatedAt,
    vaultUpdatedAt,
    unlockVersion,
  } = redeemed;
  const transferKeys = await vaultCrypto.derivePairingDeviceKeys({
    direction,
    pairingId,
    privateKey: keyPair.privateKey,
    ephemeralPublicKey,
  });
  const encKey = await crypto.subtle.generateKey(AES_GCM_PARAMS, false, ['wrapKey', 'unwrapKey']);
  const wrappedDek = await vaultCrypto.rewrapDek(transferKeys, { encKey }, redeemed.wrappedDek);
  if (!isStillActive()) return null;
  const vault = await vaultCrypto.openVault({ encKey }, wrappedDek);
  const session = await openPairedSession({
    account: { userId, email },
    mode,
    vaultCreatedAt,
    unlockVersion,
    encKey,
    wrappedDek,
    vault,
    api,
    idbFactory,
  });
  if (!isStillActive()) {
    session.store.close();
    return null;
  }
  const stamp = vaultStampOf(
    mode === 'passkey'
      ? { mode: 'passkey', createdAt: vaultCreatedAt, unlockVersion }
      : { mode: 'password', updatedAt: vaultUpdatedAt },
  );
  await saveUnlockKeys({ userId, mode, encKey, wrappedDek, stamp }, idbFactory);
  return session;
};
