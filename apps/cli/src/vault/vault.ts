import {
  ADDRESS_RECORD_TYPE,
  type AddressRecord,
  parseAddressRecord,
} from '@yozz.app/mail/addresses/record';
import { SEND_LEASE_RECORD_TYPE } from '@yozz.app/mail/compose/draft-record';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { createFileStore, type FileStore } from '@yozz.app/mail/vault/file-store';
import {
  createRecordStore,
  type RecordStore,
  VaultStoreDisagreementError,
} from '@yozz.app/mail/vault/record-store';
import { deriveCliKeys, openVault, VaultError } from '@yozz.app/vault';
import { CliKeyWrapResponseSchema } from '@yozz.app/vault-contract/cli-keys';
import * as Console from 'effect/Console';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Err from '../errors.ts';
import { Settings } from '../settings.ts';
import { fileRevisionMarks } from './revision-marks.ts';
import { bearerVaultApi, withCliKey } from './vault-api.ts';

/** Rewritten as a send beats, and worth nothing once it ends, so no device keeps a mark of one. */
const UNVERSIONED_RECORD_TYPES: ReadonlySet<string> = new Set([SEND_LEASE_RECORD_TYPE]);

const keyRevoked = (reason: string) =>
  new Err.KeyRevoked({ message: `${reason}: run \`yozz login\` again` });

/** What a vault call rejected with, as the CLI's error; undefined for a defect. */
export const toCliError = (cause: unknown) => {
  if (cause instanceof Err.UsageError || cause instanceof Err.VaultUnreadable) return cause;
  if (cause instanceof VaultError || cause instanceof VaultStoreDisagreementError) {
    return Err.vaultUnreadable(cause.message);
  }
  if (!(cause instanceof VaultApiError)) return undefined;
  const { code, message, status } = cause;
  if (code === 'NETWORK_ERROR') return Err.networkError(message);
  if (code === 'STORAGE_FULL') {
    return new Err.StorageFull({
      message: 'Failed to upload: your file storage is full (1 GB).',
    });
  }
  if (status === 401) return keyRevoked('This CLI key was revoked');
  return Err.apiError(`The YOZZ API refused the request (${code}): ${message}`, status);
};

const makeVault = Effect.gen(function* () {
  const settings = yield* Settings;
  if (Option.isNone(settings.login)) {
    return yield* new Err.NotLoggedIn({
      message: 'Not logged in: run `yozz login`, or set YOZZ_CLI_KEY',
    });
  }
  const { credentials, source } = settings.login.value;
  const { userId, email, keyId, token, privateKey } = credentials;
  const client = withCliKey({ apiUrl: settings.apiUrl, token, userId })(
    yield* HttpClient.HttpClient,
  );
  const response = yield* client
    .get('/api/v1/vault/cli-key')
    .pipe(Effect.mapError(({ message }) => Err.networkError(message)));
  if (response.status === 401) return yield* keyRevoked('This CLI key was revoked');
  if (response.status !== 200) {
    return yield* Err.apiError(
      `The YOZZ API answered ${response.status} to opening the vault`,
      response.status,
    );
  }
  const { ephemeralPublicKey, wrappedDek } = CliKeyWrapResponseSchema.parse(
    yield* response.json.pipe(Effect.orDie),
  );
  const vault = yield* Effect.tryPromise({
    try: async () =>
      openVault(
        await deriveCliKeys({ privateKey: Redacted.value(privateKey), ephemeralPublicKey }),
        wrappedDek,
      ),
    catch: () => keyRevoked('This CLI key no longer opens the vault'),
  });
  const api = bearerVaultApi(client);
  const files = createFileStore({ vault, api });
  const marks = yield* fileRevisionMarks(settings.stateDir(userId));
  const records = createRecordStore({
    vault,
    api,
    marks,
    unversionedTypes: UNVERSIONED_RECORD_TYPES,
  });
  return {
    account: { userId, email, keyId, source },
    cacheKey: vault.localKey('yozz-cli-cache'),
    use: <Answer>(work: (records: RecordStore, files: FileStore) => Promise<Answer>) =>
      Effect.tryPromise(() => work(records, files)).pipe(
        Effect.catchTag('UnknownError', ({ cause }) => {
          const error = toCliError(cause);
          return error === undefined ? Effect.die(cause) : Effect.fail(error);
        }),
      ),
  };
});

export class Vault extends Context.Service<Vault, Effect.Success<typeof makeVault>>()(
  '@yozz.app/cli/Vault',
) {
  static readonly layer = Layer.effect(Vault, Err.reportFailure(makeVault));
}

/** Every address the vault holds, in address order; one this version can't read is skipped aloud. */
export const listAddresses = Effect.gen(function* () {
  const vault = yield* Vault;
  const rows = yield* vault.use(records => records.list(ADDRESS_RECORD_TYPE));
  const addresses = rows
    .map(({ plaintext }) => parseAddressRecord(plaintext))
    .filter((record): record is AddressRecord => record !== null)
    .toSorted((left, right) => left.address.localeCompare(right.address));
  const skippedCount = rows.length - addresses.length;
  if (skippedCount > 0) {
    yield* Console.error(
      `Skipped ${skippedCount} address record(s) this version of yozz cannot read.`,
    );
  }
  return addresses;
});
