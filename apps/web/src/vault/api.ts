import { type VaultApi, VaultApiError } from '@yozz.app/mail/vault/api';
import type { EncryptedRecord } from '@yozz.app/vault';
import {
  ACCOUNT_HEADER,
  ApiErrorCodeSchema,
  ApiErrorResponseSchema,
  type ApprovePairingRequest,
  type ApproverPairingStatusResponse,
  ApproverPairingStatusResponseSchema,
  type ClaimPairingRequest,
  type ClaimPairingResponse,
  ClaimPairingResponseSchema,
  type CliKeySummary,
  type CreateCliKeyRequest,
  type CreateCliKeyResponse,
  CreateCliKeyResponseSchema,
  type CreateFromNewDevicePairingResponse,
  CreateFromNewDevicePairingResponseSchema,
  type CreateFromUnlockedPairingResponse,
  CreateFromUnlockedPairingResponseSchema,
  type FinalizePasskeyIntent,
  type FinalizeUnlockResponse,
  FinalizeUnlockResponseSchema,
  ListCliKeysResponseSchema,
  ListFilesResponseSchema,
  ListRecordsResponseSchema,
  PasskeyWrapResponseSchema,
  type PollPairingRequest,
  type PollPairingResponse,
  PollPairingResponseSchema,
  type PutPrecondition,
  type RedeemPairingRequest,
  type RedeemPairingResponse,
  RedeemPairingResponseSchema,
  type RemovePasskeyResponse,
  RemovePasskeyResponseSchema,
  type UnlockStatusV2Response,
  UnlockStatusV2ResponseSchema,
  type VaultRecordEnvelope,
  VaultRecordEnvelopeSchema,
} from '@yozz.app/vault-contract';
import { getApiBaseUrl } from './api-base-url';

/** Every request names `account`, which the Worker refuses under any other account's session or none. */
export type AccountVaultApi = VaultApi & {
  readonly getUnlockStatus: () => Promise<UnlockStatusV2Response>;
  readonly getPasskeyWrap: (credentialId: string) => Promise<string>;
  readonly finalizePasswordUnlock: (input: {
    readonly isNewVault: boolean;
    readonly wrappedDek: string;
    readonly authValue: string;
  }) => Promise<FinalizeUnlockResponse>;
  /** `currentAuthValue` proves the current password; the Worker changes the credential and the wrap together. */
  readonly changePassword: (input: {
    readonly currentAuthValue: string;
    readonly newAuthValue: string;
    readonly wrappedDek: string;
  }) => Promise<FinalizeUnlockResponse>;
  readonly finalizePasskeyUnlock: (input: {
    readonly isNewVault: boolean;
    readonly intent?: FinalizePasskeyIntent;
    readonly expectedVaultCreatedAt?: number;
    readonly credentialId: string;
    readonly wrappedDek: string;
  }) => Promise<FinalizeUnlockResponse>;
  /** The passkey and its wrap of the DEK, together; refused for the last passkey that can sign in. Needs a fresh session. */
  readonly removePasskey: (credentialId: string) => Promise<RemovePasskeyResponse>;
  readonly resetVault: () => Promise<void>;
  /** The DEK wrapped to a CLI's key; the bearer is answered this once. Needs a fresh session. */
  readonly createCliKey: (input: CreateCliKeyRequest) => Promise<CreateCliKeyResponse>;
  readonly listCliKeys: () => Promise<readonly CliKeySummary[]>;
  /** Needs a fresh session. */
  readonly revokeCliKey: (keyId: string) => Promise<void>;
  /** Direction A: opens a short-lived pairing slot bound to this session. Needs a fresh session. */
  readonly createPairing: () => Promise<CreateFromUnlockedPairingResponse>;
  /** Checks status of this session's Direction A slot or a Direction B slot being approved. */
  readonly getPairingStatus: (pairingId: string) => Promise<ApproverPairingStatusResponse>;
  /** Approves a claimed Direction A or Direction B pairing slot with a wrapped DEK. Needs a fresh session. */
  readonly approvePairing: (input: ApprovePairingRequest) => Promise<void>;
  /** Denies a claimed Direction A or Direction B pairing slot. */
  readonly rejectPairing: (pairingId: string) => Promise<void>;
  /** Cancels this session's own Direction A pairing slot before approval. */
  readonly cancelPairing: (pairingId: string) => Promise<void>;
  /** The signed-in user and everything stored for them; needs a fresh session. */
  readonly deleteAccount: () => Promise<void>;
};

/** Unauthenticated new-device endpoints used while pairing a browser before it has a session. */
export type PairingApiClient = {
  readonly createAnonymousPairing: (
    devicePublicKey: string,
  ) => Promise<CreateFromNewDevicePairingResponse>;
  readonly claimPairing: (input: ClaimPairingRequest) => Promise<ClaimPairingResponse>;
  readonly pollPairing: (input: PollPairingRequest) => Promise<PollPairingResponse>;
  readonly redeemPairing: (input: RedeemPairingRequest) => Promise<RedeemPairingResponse>;
};

/** Names no account, so all it can do is hand out a client that does. */
export type VaultApiClient = {
  readonly forAccount: (userId: string) => AccountVaultApi;
};

const parseErrorResponse = async (res: Response): Promise<VaultApiError> => {
  try {
    const json: unknown = await res.json();
    const parsed = ApiErrorResponseSchema.safeParse(json);
    if (parsed.success) {
      return new VaultApiError(parsed.data.error.code, parsed.data.error.message, res.status);
    }
    // Better Auth plugin endpoints return `{ code, message }` at the top level.
    if (json !== null && typeof json === 'object' && 'code' in json) {
      const code = ApiErrorCodeSchema.safeParse((json as { code: unknown }).code);
      if (code.success) {
        const message =
          'message' in json && typeof (json as { message: unknown }).message === 'string'
            ? (json as { message: string }).message
            : code.data;
        return new VaultApiError(code.data, message, res.status);
      }
    }
  } catch {}
  return new VaultApiError(
    'INTERNAL_ERROR',
    `HTTP request failed with status ${res.status}`,
    res.status,
  );
};

const createAccountVaultApi = (
  baseUrl: string,
  customFetch: typeof fetch,
  account: string,
): AccountVaultApi => {
  const request = async (path: string, init?: RequestInit): Promise<Response> => {
    const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
    const headers = new Headers(init?.headers);
    if (!headers.has('Content-Type') && init?.body) {
      headers.set('Content-Type', 'application/json');
    }
    headers.set(ACCOUNT_HEADER, account);

    try {
      return await customFetch(url, {
        ...init,
        headers,
        credentials: 'include',
      });
    } catch (err) {
      throw new VaultApiError('NETWORK_ERROR', `Network error: ${String(err)}`, 0);
    }
  };

  const get = async (type: string, id: string): Promise<VaultRecordEnvelope | null> => {
    const res = await request(
      `/api/v1/vault/records/${encodeURIComponent(type)}/${encodeURIComponent(id)}`,
      { method: 'GET' },
    );

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }

    const json = await res.json();
    return VaultRecordEnvelopeSchema.parse(json);
  };

  /** The cursor is the recursion. */
  const list = async function* (type: string, after?: string): AsyncGenerator<VaultRecordEnvelope> {
    const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`;
    const res = await request(`/api/v1/vault/records/${encodeURIComponent(type)}${query}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }

    const page = ListRecordsResponseSchema.parse(await res.json());
    yield* page.records;
    if (page.nextCursor !== null) {
      yield* list(type, page.nextCursor);
    }
  };

  const put = async (
    record: EncryptedRecord,
    revision: number,
    precondition?: PutPrecondition,
  ): Promise<void> => {
    const res = await request(
      `/api/v1/vault/records/${encodeURIComponent(record.type)}/${encodeURIComponent(record.id)}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          ciphertext: record.ciphertext,
          revision,
          ...(precondition === undefined ? {} : { precondition }),
        }),
      },
    );

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const remove = async (type: string, id: string, ifRevision?: number): Promise<void> => {
    const query = ifRevision === undefined ? '' : `?ifRevision=${ifRevision}`;
    const res = await request(
      `/api/v1/vault/records/${encodeURIComponent(type)}/${encodeURIComponent(id)}${query}`,
      { method: 'DELETE' },
    );

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const filePath = (fileId: string) => `/api/v1/vault/files/${encodeURIComponent(fileId)}`;

  const putFile: AccountVaultApi['putFile'] = async (fileId, ciphertext) => {
    const res = await request(filePath(fileId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: ciphertext,
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const getFile: AccountVaultApi['getFile'] = async fileId => {
    const res = await request(filePath(fileId), { method: 'GET' });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      throw new VaultApiError('NETWORK_ERROR', `Network error: ${String(err)}`, 0);
    }
  };

  const listFiles: AccountVaultApi['listFiles'] = async after => {
    const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`;
    const res = await request(`/api/v1/vault/files${query}`, { method: 'GET' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return ListFilesResponseSchema.parse(await res.json());
  };

  const removeFile: AccountVaultApi['removeFile'] = async fileId => {
    const res = await request(filePath(fileId), { method: 'DELETE' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const getUnlockStatus = async (): Promise<UnlockStatusV2Response> => {
    const res = await request('/api/v1/vault/unlock?v=2', { method: 'GET' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const json = await res.json();
    return UnlockStatusV2ResponseSchema.parse(json);
  };

  const getPasskeyWrap = async (credentialId: string): Promise<string> => {
    const res = await request(`/api/v1/vault/unlock/passkey/${encodeURIComponent(credentialId)}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const json = await res.json();
    const parsed = PasskeyWrapResponseSchema.parse(json);
    return parsed.wrappedDek;
  };

  const finalizePasswordUnlock: AccountVaultApi['finalizePasswordUnlock'] = async input => {
    const res = await request('/api/v1/vault/unlock', {
      method: 'PUT',
      body: JSON.stringify({ mode: 'password', ...input }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return FinalizeUnlockResponseSchema.parse(await res.json());
  };

  const changePassword: AccountVaultApi['changePassword'] = async input => {
    const res = await request('/api/v1/vault/unlock/password', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return FinalizeUnlockResponseSchema.parse(await res.json());
  };

  const finalizePasskeyUnlock: AccountVaultApi['finalizePasskeyUnlock'] = async input => {
    const res = await request('/api/v1/vault/unlock', {
      method: 'PUT',
      body: JSON.stringify({ mode: 'passkey', ...input }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return FinalizeUnlockResponseSchema.parse(await res.json());
  };

  const removePasskey = async (credentialId: string): Promise<RemovePasskeyResponse> => {
    const res = await request(`/api/v1/vault/unlock/passkey/${encodeURIComponent(credentialId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return RemovePasskeyResponseSchema.parse(await res.json());
  };

  const resetVault = async (): Promise<void> => {
    const res = await request('/api/v1/vault', { method: 'DELETE' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const createCliKey: AccountVaultApi['createCliKey'] = async input => {
    const res = await request('/api/v1/vault/cli-keys', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return CreateCliKeyResponseSchema.parse(await res.json());
  };

  const listCliKeys = async (): Promise<readonly CliKeySummary[]> => {
    const res = await request('/api/v1/vault/cli-keys', { method: 'GET' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return ListCliKeysResponseSchema.parse(await res.json()).keys;
  };

  const revokeCliKey = async (keyId: string): Promise<void> => {
    const res = await request(`/api/v1/vault/cli-keys/${encodeURIComponent(keyId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const createPairing = async (): Promise<CreateFromUnlockedPairingResponse> => {
    const res = await request('/api/v1/vault/pairings', { method: 'POST' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return CreateFromUnlockedPairingResponseSchema.parse(await res.json());
  };

  const getPairingStatus = async (pairingId: string): Promise<ApproverPairingStatusResponse> => {
    const res = await request('/api/v1/vault/pairings/status', {
      method: 'POST',
      body: JSON.stringify({ pairingId }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return ApproverPairingStatusResponseSchema.parse(await res.json());
  };

  const approvePairing: AccountVaultApi['approvePairing'] = async input => {
    const res = await request('/api/v1/vault/pairings/approve', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const rejectPairing = async (pairingId: string): Promise<void> => {
    const res = await request('/api/v1/vault/pairings/reject', {
      method: 'POST',
      body: JSON.stringify({ pairingId }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const cancelPairing = async (pairingId: string): Promise<void> => {
    const res = await request('/api/v1/vault/pairings/cancel', {
      method: 'POST',
      body: JSON.stringify({ pairingId }),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  const deleteAccount = async (): Promise<void> => {
    const res = await request('/api/v1/account', { method: 'DELETE' });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
  };

  return {
    get,
    list,
    put,
    remove,
    putFile,
    getFile,
    listFiles,
    removeFile,
    getUnlockStatus,
    getPasskeyWrap,
    finalizePasswordUnlock,
    changePassword,
    finalizePasskeyUnlock,
    removePasskey,
    resetVault,
    createCliKey,
    listCliKeys,
    revokeCliKey,
    createPairing,
    getPairingStatus,
    approvePairing,
    rejectPairing,
    cancelPairing,
    deleteAccount,
  };
};

export const createVaultApiClient = (
  baseUrl = getApiBaseUrl(),
  customFetch: typeof fetch = fetch,
): VaultApiClient => ({
  forAccount: userId => createAccountVaultApi(baseUrl, customFetch, userId),
});

export const vaultApi = createVaultApiClient();

export const createPairingApiClient = (
  baseUrl = getApiBaseUrl(),
  customFetch: typeof fetch = fetch,
): PairingApiClient => {
  const postJson = async (
    path: string,
    body: unknown,
    credentials: RequestCredentials,
  ): Promise<Response> => {
    const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
    try {
      return await customFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials,
      });
    } catch (err) {
      throw new VaultApiError('NETWORK_ERROR', `Network error: ${String(err)}`, 0);
    }
  };

  return {
    createAnonymousPairing: async devicePublicKey => {
      const res = await postJson('/api/v1/pairings', { devicePublicKey }, 'omit');
      if (!res.ok) throw await parseErrorResponse(res);
      return CreateFromNewDevicePairingResponseSchema.parse(await res.json());
    },
    claimPairing: async input => {
      const res = await postJson('/api/v1/pairings/claim', input, 'omit');
      if (!res.ok) throw await parseErrorResponse(res);
      return ClaimPairingResponseSchema.parse(await res.json());
    },
    pollPairing: async input => {
      const res = await postJson('/api/v1/pairings/poll', input, 'omit');
      if (!res.ok) throw await parseErrorResponse(res);
      return PollPairingResponseSchema.parse(await res.json());
    },
    redeemPairing: async input => {
      const res = await postJson('/api/auth/device-pairing/redeem', input, 'include');
      if (!res.ok) throw await parseErrorResponse(res);
      return RedeemPairingResponseSchema.parse(await res.json());
    },
  };
};

export const pairingApi = createPairingApiClient();
