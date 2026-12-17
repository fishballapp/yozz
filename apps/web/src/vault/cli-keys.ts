import { VaultApiError } from '@yozz.app/mail/vault/api';
import * as V from '@yozz.app/vault';
import {
  type CliApproveQuery,
  CliApproveQuerySchema,
  type CliKeySummary,
  type CliLoginCallback,
} from '@yozz.app/vault-contract/cli-keys';
import { type VaultApiClient, vaultApi } from './api';
import { type SessionEnded, UnlockError, type UnlockedVaultSession } from './unlock';

export type AccountCliKey = CliKeySummary & { readonly pairingCode: string };

export const parseCliApproveQuery = (search: string): CliApproveQuery | null =>
  CliApproveQuerySchema.safeParse(Object.fromEntries(new URLSearchParams(search))).data ?? null;

export const cliCallbackUrl = (port: number, callback: CliLoginCallback): string =>
  `http://127.0.0.1:${port}/callback?${new URLSearchParams(callback)}`;

const onApiCode = <T>(p: Promise<T>, code: VaultApiError['code'], msg: string) =>
  p.catch((err: unknown) => {
    if (err instanceof VaultApiError && err.code === code) throw new UnlockError(msg);
    throw err;
  });

type ApproveCliOpts = {
  session: UnlockedVaultSession;
  query: CliApproveQuery;
  isCurrent: () => boolean;
  api?: VaultApiClient;
};

export const approveCliLogin = async (o: ApproveCliOpts) => {
  const { session: s, query, isCurrent, api = vaultApi } = o;
  const { port, state, publicKey, name } = query;
  const { userId, email } = s;
  const keys = await V.deriveApprovalKeys(publicKey);
  const wrappedDek = await V.rewrapDek(s, keys, s.wrappedDek);
  if (!isCurrent()) return { outcome: 'ended' as const } satisfies SessionEnded;
  const eph = keys.ephemeralPublicKey;
  const body = { name, publicKey, ephemeralPublicKey: eph, wrappedDek };
  const { token } = await onApiCode(
    api.forAccount(userId).createCliKey(body),
    'CONFLICT',
    'This account has no vault to open. Reload the page and try again.',
  );
  const sealedLogin = await V.sealCliLogin(keys.tokenKey, {
    state,
    payload: { token, userId, email },
  });
  const callbackUrl = cliCallbackUrl(port, { state, ephemeralPublicKey: eph, sealedLogin });
  return { outcome: 'approved' as const, callbackUrl };
};

export const listCliKeys = async (
  userId: string,
  api = vaultApi,
): Promise<readonly AccountCliKey[]> => {
  const list = await api.forAccount(userId).listCliKeys();
  return Promise.all(
    list.map(async k => ({ ...k, pairingCode: await V.pairingCode(k.publicKey) })),
  );
};

export const revokeCliKey = (o: { userId: string; keyId: string; api?: VaultApiClient }) =>
  onApiCode(
    (o.api ?? vaultApi).forAccount(o.userId).revokeCliKey(o.keyId),
    'NOT_FOUND',
    'That key is already revoked.',
  );
