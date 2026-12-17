/**
 * YOZZ's vault: `@internal/zk-vault` under YOZZ's namespace. The namespace is in every
 * key-derivation label, so it never changes (`compat.test.ts`).
 */

import {
  openCliLogin as openSealedLogin,
  type Vault as SchemeVault,
  sealCliLogin as sealLogin,
  VaultError,
  zkVault,
} from '@internal/zk-vault';
import { type CliLoginPayload, CliLoginPayloadSchema } from '@yozz.app/vault-contract/cli-keys';

export {
  type AccountKeys,
  type CliKeys,
  type EncodedKeyPair as CliKeyPair,
  type EncryptedRecord,
  foldEmail,
  freshVault,
  generateKeyPair as generateCliKeyPair,
  generatePairingKeyPair,
  inMemoryRevisionMarks,
  type OpenedRecord,
  type PairingDirection,
  type PairingKeyPair,
  pairingCode,
  type RevisionMarks,
  VaultError,
  type VaultFailureCode,
  type VaultKey,
} from '@internal/zk-vault';

/** What a client keeps on its own device, each under its own key. */
export type LocalKeyPurpose = 'yozz-cli-cache';

export type Vault = SchemeVault<LocalKeyPurpose>;

export const {
  createVault,
  deriveAccountKeys,
  deriveApprovalKeys,
  deriveCliKeys,
  derivePairingApprovalKeys,
  derivePairingDeviceKeys,
  derivePasskeyEncKey,
  openVault,
  rewrapDek,
} = zkVault({ namespace: 'yozz', localKeyPurposes: ['yozz-cli-cache'] });

const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const SEALED_RECORD_OVERHEAD_BYTES = AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;
const UTF8_ENCODER = new TextEncoder();

/**
 * Base64 ciphertext length produced by `vault.encryptRecord` for the given record framing.
 * Exact when `revision` is specified; defaults to `Number.MAX_SAFE_INTEGER` so pre-write byte-cap
 * checks get a safe upper bound regardless of the final revision number.
 */
export const estimateSealedRecordBytes = ({
  naturalKey,
  plaintext,
  revision = Number.MAX_SAFE_INTEGER,
}: {
  readonly naturalKey: string;
  readonly plaintext: string;
  readonly revision?: number;
}): number => {
  const plaintextBytes = UTF8_ENCODER.encode(
    JSON.stringify([String(revision), naturalKey, plaintext]),
  ).length;
  return Math.ceil((SEALED_RECORD_OVERHEAD_BYTES + plaintextBytes) / 3) * 4;
};

export const sealCliLogin = (
  tokenKey: CryptoKey,
  login: { readonly state: string; readonly payload: CliLoginPayload },
): Promise<string> => sealLogin(tokenKey, login);

export const openCliLogin = async (
  tokenKey: CryptoKey,
  sealed: { readonly state: string; readonly sealedLogin: string },
): Promise<CliLoginPayload> => {
  const payload = CliLoginPayloadSchema.safeParse(await openSealedLogin(tokenKey, sealed));
  if (!payload.success) {
    throw new VaultError('unreadable', 'the sealed login authenticated but is not a login');
  }
  return payload.data;
};
