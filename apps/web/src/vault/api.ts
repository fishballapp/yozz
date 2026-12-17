import { type VaultApi, VaultApiError } from '@yozz.app/mail/vault/api';
import type { EncryptedRecord } from '@yozz.app/vault';
import { ApiErrorCodeSchema, ApiErrorResponseSchema } from '@yozz.app/vault-contract';
import {
  type CreateCliKeyRequest,
  CreateCliKeyResponseSchema,
  ListCliKeysResponseSchema,
} from '@yozz.app/vault-contract/cli-keys';
import { ACCOUNT_HEADER } from '@yozz.app/vault-contract/constants';
import {
  type ApprovePairingRequest,
  ApproverPairingStatusResponseSchema,
  type ClaimPairingRequest,
  ClaimPairingResponseSchema,
  CreateFromNewDevicePairingResponseSchema,
  CreateFromUnlockedPairingResponseSchema,
  type PollPairingRequest,
  PollPairingResponseSchema,
  type RedeemPairingRequest,
  RedeemPairingResponseSchema,
} from '@yozz.app/vault-contract/pairing';
import {
  ListFilesResponseSchema,
  ListRecordsResponseSchema,
  type PutPrecondition,
  type VaultRecordEnvelope,
  VaultRecordEnvelopeSchema,
} from '@yozz.app/vault-contract/records';
import {
  type ChangePasswordRequest,
  type FinalizeUnlockRequest,
  FinalizeUnlockResponseSchema,
  PasskeyWrapResponseSchema,
  RemovePasskeyResponseSchema,
  UnlockStatusV2ResponseSchema,
} from '@yozz.app/vault-contract/unlock';
import { getApiBaseUrl } from './api-base-url';

type ResponseParser<T> = { parse: (data: unknown) => T };
type PasswordFinalizeInput = Omit<Extract<FinalizeUnlockRequest, { mode: 'password' }>, 'mode'>;
type PasskeyFinalizeInput = Omit<Extract<FinalizeUnlockRequest, { mode: 'passkey' }>, 'mode'>;

const VAULT_API_PREFIX = '/api/v1/vault';
const PAIRING_API_PREFIX = '/api/v1/pairings';
const OCTET_STREAM_HEADERS = { 'Content-Type': 'application/octet-stream' };

const afterQuery = (after?: string) =>
  after === undefined ? '' : `?after=${encodeURIComponent(after)}`;

const parseErrorResponse = async (response: Response): Promise<VaultApiError> => {
  try {
    const body = (await response.json()) as { code?: unknown; message?: unknown } | null;
    const structuredError = ApiErrorResponseSchema.safeParse(body).data;
    if (structuredError) {
      return new VaultApiError(
        structuredError.error.code,
        structuredError.error.message,
        response.status,
      );
    }
    const code =
      body && typeof body === 'object' ? ApiErrorCodeSchema.safeParse(body.code).data : null;
    const message = typeof body?.message === 'string' ? body.message : code;
    if (code && message) return new VaultApiError(code, message, response.status);
  } catch {}
  return new VaultApiError(
    'INTERNAL_ERROR',
    `HTTP request failed with status ${response.status}`,
    response.status,
  );
};

const createRequester = (baseUrl: string, customFetch: typeof fetch, accountId?: string) => {
  const rootUrl = baseUrl.replace(/\/+$/, '');

  const send = async (method: string, path: string, body?: BodyInit, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('Content-Type') && body) headers.set('Content-Type', 'application/json');
    if (accountId !== undefined) headers.set(ACCOUNT_HEADER, accountId);
    let response: Response;
    try {
      const requestInit: RequestInit = { credentials: 'include', ...init, method, headers };
      if (body !== undefined) requestInit.body = body;
      response = await customFetch(`${rootUrl}${path}`, requestInit);
    } catch (error) {
      throw new VaultApiError('NETWORK_ERROR', `Network error: ${String(error)}`, 0);
    }
    if (!response.ok) throw await parseErrorResponse(response);
    return response;
  };

  const serializeBody = (payload?: unknown) =>
    payload === undefined ? undefined : JSON.stringify(payload);

  const requestJson = async <T>(
    method: string,
    path: string,
    schema: ResponseParser<T>,
    payload?: unknown,
    credentials?: RequestCredentials,
  ) =>
    schema.parse(
      await (
        await send(method, path, serializeBody(payload), credentials ? { credentials } : undefined)
      ).json(),
    );

  const requestEmpty = async (method: string, path: string, payload?: unknown) => {
    await send(method, path, serializeBody(payload));
  };

  return { send, requestJson, requestEmpty };
};

const createAccountVaultApi = (baseUrl: string, customFetch: typeof fetch, accountId: string) => {
  const { send, requestJson, requestEmpty } = createRequester(baseUrl, customFetch, accountId);

  const getOptional = (path: string) =>
    send('GET', path).catch(error =>
      error instanceof VaultApiError && error.status === 404 ? null : Promise.reject(error),
    );
  const recordPath = (type: string, recordId: string) =>
    `${VAULT_API_PREFIX}/records/${encodeURIComponent(type)}/${encodeURIComponent(recordId)}`;
  const filePath = (fileId: string) => `${VAULT_API_PREFIX}/files/${encodeURIComponent(fileId)}`;
  const passkeyPath = (credentialId: string) =>
    `/unlock/passkey/${encodeURIComponent(credentialId)}`;
  const vaultGet = <T>(subpath: string, schema: ResponseParser<T>) =>
    requestJson('GET', `${VAULT_API_PREFIX}${subpath}`, schema);
  const vaultPost = <T>(subpath: string, schema: ResponseParser<T>, payload?: unknown) =>
    requestJson('POST', `${VAULT_API_PREFIX}${subpath}`, schema, payload);
  const vaultSend = (method: string, subpath: string, payload?: unknown) =>
    requestEmpty(method, `${VAULT_API_PREFIX}${subpath}`, payload);
  const finalizeUnlock = (payload: FinalizeUnlockRequest) =>
    requestJson('PUT', `${VAULT_API_PREFIX}/unlock`, FinalizeUnlockResponseSchema, payload);

  async function* list(type: string, after?: string): AsyncGenerator<VaultRecordEnvelope> {
    const page = await vaultGet(
      `/records/${encodeURIComponent(type)}${afterQuery(after)}`,
      ListRecordsResponseSchema,
    );
    yield* page.records;
    if (page.nextCursor !== null) yield* list(type, page.nextCursor);
  }

  const api = {
    get: async (type: string, recordId: string) => {
      const response = await getOptional(recordPath(type, recordId));
      return response && VaultRecordEnvelopeSchema.parse(await response.json());
    },
    list,
    put: (record: EncryptedRecord, revision: number, precondition?: PutPrecondition) => {
      const body = {
        ciphertext: record.ciphertext,
        revision,
        ...(precondition && { precondition }),
      };
      return requestEmpty('PUT', recordPath(record.type, record.id), body);
    },
    remove: (type: string, recordId: string, ifRevision?: number) =>
      requestEmpty(
        'DELETE',
        `${recordPath(type, recordId)}${ifRevision === undefined ? '' : `?ifRevision=${ifRevision}`}`,
      ),
    putFile: async (fileId: string, body: Uint8Array<ArrayBuffer>) => {
      await send('PUT', filePath(fileId), body, { headers: OCTET_STREAM_HEADERS });
    },
    getFile: async (fileId: string): Promise<Uint8Array<ArrayBuffer> | null> => {
      const response = await getOptional(filePath(fileId));
      if (response === null) return null;
      try {
        return new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw new VaultApiError('NETWORK_ERROR', `Network error: ${String(error)}`, 0);
      }
    },
    listFiles: (after?: string) => vaultGet(`/files${afterQuery(after)}`, ListFilesResponseSchema),
    removeFile: (fileId: string) => requestEmpty('DELETE', filePath(fileId)),
    getUnlockStatus: () => vaultGet('/unlock?v=2', UnlockStatusV2ResponseSchema),
    getPasskeyWrap: async (credentialId: string) =>
      (await vaultGet(passkeyPath(credentialId), PasskeyWrapResponseSchema)).wrappedDek,
    finalizePasswordUnlock: (input: PasswordFinalizeInput) =>
      finalizeUnlock({ mode: 'password', ...input }),
    changePassword: (input: ChangePasswordRequest) =>
      requestJson(
        'PUT',
        `${VAULT_API_PREFIX}/unlock/password`,
        FinalizeUnlockResponseSchema,
        input,
      ),
    finalizePasskeyUnlock: (input: PasskeyFinalizeInput) =>
      finalizeUnlock({ mode: 'passkey', ...input }),
    removePasskey: (credentialId: string) =>
      requestJson(
        'DELETE',
        `${VAULT_API_PREFIX}${passkeyPath(credentialId)}`,
        RemovePasskeyResponseSchema,
      ),
    resetVault: () => vaultSend('DELETE', ''),
    createCliKey: (input: CreateCliKeyRequest) =>
      vaultPost('/cli-keys', CreateCliKeyResponseSchema, input),
    listCliKeys: async () => (await vaultGet('/cli-keys', ListCliKeysResponseSchema)).keys,
    revokeCliKey: (keyId: string) => vaultSend('DELETE', `/cli-keys/${encodeURIComponent(keyId)}`),
    createPairing: () => vaultPost('/pairings', CreateFromUnlockedPairingResponseSchema),
    getPairingStatus: (pairingId: string) =>
      vaultPost('/pairings/status', ApproverPairingStatusResponseSchema, { pairingId }),
    approvePairing: (input: ApprovePairingRequest) => vaultSend('POST', '/pairings/approve', input),
    rejectPairing: (pairingId: string) => vaultSend('POST', '/pairings/reject', { pairingId }),
    cancelPairing: (pairingId: string) => vaultSend('POST', '/pairings/cancel', { pairingId }),
    deleteAccount: () => requestEmpty('DELETE', '/api/v1/account'),
  };
  return api satisfies VaultApi;
};

export type AccountVaultApi = ReturnType<typeof createAccountVaultApi>;
export type VaultApiClient = { readonly forAccount: (userId: string) => AccountVaultApi };

export const createVaultApiClient = (
  baseUrl = getApiBaseUrl(),
  customFetch = fetch,
): VaultApiClient => ({
  forAccount: userId => createAccountVaultApi(baseUrl, customFetch, userId),
});

export const vaultApi = createVaultApiClient();

export const createPairingApiClient = (baseUrl = getApiBaseUrl(), customFetch = fetch) => {
  const { requestJson } = createRequester(baseUrl, customFetch);
  const postPairing = <T>(
    path: string,
    schema: ResponseParser<T>,
    payload: unknown,
    credentials: RequestCredentials = 'omit',
  ) => requestJson('POST', path, schema, payload, credentials);
  return {
    createAnonymousPairing: (devicePublicKey: string) =>
      postPairing(PAIRING_API_PREFIX, CreateFromNewDevicePairingResponseSchema, {
        devicePublicKey,
      }),
    claimPairing: (input: ClaimPairingRequest) =>
      postPairing(`${PAIRING_API_PREFIX}/claim`, ClaimPairingResponseSchema, input),
    pollPairing: (input: PollPairingRequest) =>
      postPairing(`${PAIRING_API_PREFIX}/poll`, PollPairingResponseSchema, input),
    redeemPairing: (input: RedeemPairingRequest) =>
      postPairing('/api/auth/device-pairing/redeem', RedeemPairingResponseSchema, input, 'include'),
  };
};

export type PairingApiClient = ReturnType<typeof createPairingApiClient>;
export const pairingApi = createPairingApiClient();
