import { VaultApiError } from '@yozz.app/mail/vault/api';
import {
  derivePairingApprovalKeys,
  derivePairingDeviceKeys,
  openVault,
  type PairingDirection,
  type PairingKeyPair,
  rewrapDek,
} from '@yozz.app/vault';
import { PairingIdSchema, X25519PublicKeySchema } from '@yozz.app/vault-contract';
import { type PairingApiClient, pairingApi, type VaultApiClient, vaultApi } from './api';
import {
  openPairedSession,
  type SessionEnded,
  UnlockError,
  type UnlockedVaultSession,
} from './unlock';
import { saveUnlockKeys } from './unlock-keys';

/** Polling cadence for both the waiting device and the unlocked device awaiting a peer claim. */
export const PAIRING_POLL_INTERVAL_MS = 1500;

/** Parsed Direction B fragment (`#<pairingId>.<devicePublicKey>`). */
export type PairApproveFragment = {
  readonly pairingId: string;
  readonly devicePublicKey: string;
};

/** Direction A link opened on the new device (`#<pairingId>`, never a query string). */
export const pairLinkUrl = (origin: string, pairingId: string): string =>
  `${origin.replace(/\/+$/, '')}/pair#${pairingId}`;

/** Direction B link opened on the unlocked device (`#<pairingId>.<devicePublicKey>`, never a query string). */
export const pairApproveLinkUrl = (
  origin: string,
  pairingId: string,
  devicePublicKey: string,
): string => `${origin.replace(/\/+$/, '')}/pair/approve#${pairingId}.${devicePublicKey}`;

/** Hash fragment passed to `/login` when a locked device opens `/pair/approve`. */
export const loginPairApproveHash = ({ pairingId, devicePublicKey }: PairApproveFragment): string =>
  `pair-approve=${pairingId}.${devicePublicKey}`;

const stripHash = (hash: string): string => (hash.startsWith('#') ? hash.slice(1) : hash);

/** Parses `/pair#<pairingId>` (with or without leading `#`). Returns `null` if invalid or empty. */
export const parsePairFragment = (hash: string): string | null => {
  const value = stripHash(hash);
  if (value === '') return null;
  const parsed = PairingIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

/** Parses `/pair/approve#<pairingId>.<devicePublicKey>` (with or without leading `#`). */
export const parsePairApproveFragment = (hash: string): PairApproveFragment | null => {
  const value = stripHash(hash);
  const dot = value.indexOf('.');
  if (dot <= 0 || value.indexOf('.', dot + 1) !== -1) return null;
  const pairingId = PairingIdSchema.safeParse(value.slice(0, dot));
  const devicePublicKey = X25519PublicKeySchema.safeParse(value.slice(dot + 1));
  if (!pairingId.success || !devicePublicKey.success) return null;
  return { pairingId: pairingId.data, devicePublicKey: devicePublicKey.data };
};

const LOGIN_PAIR_APPROVE_PREFIX = 'pair-approve=';

/** Parses `/login#pair-approve=<pairingId>.<devicePublicKey>` (with or without leading `#`). */
export const parseLoginPairApproveHash = (hash: string): PairApproveFragment | null => {
  const value = stripHash(hash);
  if (!value.startsWith(LOGIN_PAIR_APPROVE_PREFIX)) return null;
  return parsePairApproveFragment(value.slice(LOGIN_PAIR_APPROVE_PREFIX.length));
};

/**
 * Scrubs the URL fragment in place without losing TanStack Router's history state so pairing IDs
 * and public keys do not linger in the address bar or browser history after capture into state.
 */
export const scrubLocationHash = (): void => {
  if (typeof window === 'undefined' || window.location.hash === '') return;
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}`,
  );
};

/** Formats remaining milliseconds as `m:ss` (e.g. `3:00`, `0:45`, `0:00`). */
export const formatCountdown = (remainingMs: number): string => {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
};

/**
 * Approves a claimed pairing slot by re-wrapping the vault DEK under a domain-separated ephemeral
 * X25519 key bound to `(direction, pairingId, devicePublicKey)` and posting it to the Worker.
 */
export const approveDevicePairing = async ({
  session,
  direction,
  pairingId,
  devicePublicKey,
  isCurrent,
  api = vaultApi,
}: {
  readonly session: UnlockedVaultSession;
  readonly direction: PairingDirection;
  readonly pairingId: string;
  readonly devicePublicKey: string;
  readonly isCurrent: () => boolean;
  readonly api?: VaultApiClient;
}): Promise<{ readonly outcome: 'approved' } | SessionEnded> => {
  const { ephemeralPublicKey, encKey } = await derivePairingApprovalKeys({
    direction,
    pairingId,
    devicePublicKey,
  });
  const wrappedDek = await rewrapDek(session, { encKey }, session.wrappedDek);
  if (!isCurrent()) return { outcome: 'ended' };

  try {
    await api.forAccount(session.userId).approvePairing({
      pairingId,
      devicePublicKey,
      ephemeralPublicKey,
      wrappedDek,
      vaultMode: session.mode,
      vaultCreatedAt: session.vaultCreatedAt,
      vaultUnlockVersion: session.unlockVersion,
    });
  } catch (error) {
    if (error instanceof VaultApiError && error.code === 'NOT_FOUND') {
      throw new UnlockError(
        'This pairing request expired or was cancelled. Start a new code on the other device.',
      );
    }
    if (error instanceof VaultApiError && error.code === 'CONFLICT') {
      throw new UnlockError(
        'Your account changed while approving. Reload this page and try again.',
      );
    }
    throw error;
  }

  return { outcome: 'approved' };
};

/**
 * Redeems an approved pairing slot on the new device: exchanges the single-use `pollToken` for a
 * Better Auth session cookie and the transfer-wrapped DEK, re-wraps the DEK under a fresh local
 * non-extractable AES-GCM-256 key independent of the handshake, opens the vault and store, and
 * persists the local keys to IndexedDB directly from the guarded redemption response (no second
 * status round trip). Returns `null` without persisting if `shouldPersist` reports the flow was
 * cancelled or superseded.
 */
export const completeDevicePairing = async ({
  pairingId,
  pollToken,
  keyPair,
  shouldPersist,
  pairingClient = pairingApi,
  api = vaultApi,
  idbFactory,
}: {
  readonly pairingId: string;
  readonly pollToken: string;
  readonly keyPair: PairingKeyPair;
  readonly shouldPersist?: () => boolean;
  readonly pairingClient?: PairingApiClient;
  readonly api?: VaultApiClient;
  readonly idbFactory?: IDBFactory;
}): Promise<UnlockedVaultSession | null> => {
  const redeemed = await pairingClient.redeemPairing({ pairingId, pollToken });
  if (shouldPersist !== undefined && !shouldPersist()) return null;

  const { encKey: transferKey } = await derivePairingDeviceKeys({
    direction: redeemed.direction,
    pairingId,
    privateKey: keyPair.privateKey,
    ephemeralPublicKey: redeemed.ephemeralPublicKey,
  });

  // Fresh local non-extractable key so persisted IndexedDB keys stay independent of the pairing handshake.
  const localEncKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'wrapKey',
    'unwrapKey',
  ]);
  const localWrappedDek = await rewrapDek(
    { encKey: transferKey },
    { encKey: localEncKey },
    redeemed.wrappedDek,
  );
  if (shouldPersist !== undefined && !shouldPersist()) return null;

  const vault = await openVault({ encKey: localEncKey }, localWrappedDek);
  const session = await openPairedSession({
    account: { userId: redeemed.userId, email: redeemed.email },
    mode: redeemed.mode,
    vaultCreatedAt: redeemed.vaultCreatedAt,
    unlockVersion: redeemed.unlockVersion,
    encKey: localEncKey,
    wrappedDek: localWrappedDek,
    vault,
    api,
    idbFactory,
  });

  if (shouldPersist !== undefined && !shouldPersist()) {
    session.store.close();
    return null;
  }

  const stamp =
    redeemed.mode === 'passkey'
      ? `passkey:v2:${redeemed.vaultCreatedAt}:${redeemed.unlockVersion}`
      : `password:${redeemed.vaultUpdatedAt}`;

  await saveUnlockKeys(
    {
      userId: redeemed.userId,
      mode: redeemed.mode,
      encKey: localEncKey,
      wrappedDek: localWrappedDek,
      stamp,
    },
    idbFactory,
  );

  return session;
};
