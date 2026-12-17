import { VaultApiError } from '@yozz.app/mail/vault/api';
import { createFileStore, type FileStore } from '@yozz.app/mail/vault/file-store';
import * as vaultCrypto from '@yozz.app/vault';
import type {
  FinalizePasskeyIntent,
  UnlockStatusV2Response,
} from '@yozz.app/vault-contract/unlock';
import { type AccountVaultApi, type VaultApiClient, vaultApi } from './api';
import * as authClient from './auth-client';
import { type DeviceRecordStore, openDeviceRecordStore } from './device-record-store';
import { automaticPasskeyName, normalizePasskeyName } from './passkey-name';
import * as passkeyPrf from './passkey-prf';
import { forgetRevisionMarks } from './revision-marks';
import * as unlockKeysDb from './unlock-keys';

/**
 * In password mode the password is the only entropy, so this floor and PBKDF2's 650,000 iterations are
 * what stand between a leaked `wrappedDek` and the vault. The server never sees the password, so this
 * is the only place to refuse a short one.
 */
export const MIN_PASSWORD_LENGTH = 12;

type UnlockMode = 'password' | 'passkey';
/**
 * Where a passkey is made. At `enrolment` there is no vault yet, so one the authenticator already holds
 * can only be what an earlier setup left unfinished; in a `session` it works.
 */
type PasskeyContext = 'session' | 'enrolment';
type VaultApiOptions = { api?: VaultApiClient; idbFactory?: IDBFactory };

export class UnlockError extends Error {
  override name = 'UnlockError';
}
/** The current password typed was not the account's, by the keys it derives or by the Worker. */
export class WrongPasswordError extends UnlockError {
  override name = 'WrongPasswordError';
  constructor() {
    super('That is not your current password.');
  }
}
/** The authenticator already holds a passkey for this account (`excludeCredentials` matched). */
export class PasskeyAlreadyRegisteredError extends UnlockError {
  override name = 'PasskeyAlreadyRegisteredError';
  constructor(context: PasskeyContext = 'session') {
    super(
      context === 'enrolment'
        ? 'This authenticator already has an unfinished passkey for this account. Delete the YOZZ passkey from your authenticator and try again, or use a password.'
        : 'This authenticator already has a passkey for this account. Choose a different authenticator or device.',
    );
  }
}
/** Creating another vault would strand every record under the first one's key. */
export class AlreadyEnrolledError extends UnlockError {
  override name = 'AlreadyEnrolledError';
  constructor(mode: UnlockMode) {
    super(
      `This account already logs in with a ${mode}. Log in with it instead: creating another would leave every saved record unreadable.`,
    );
  }
}

/** Who a vault belongs to; every request names `userId`, so the Worker refuses it for anyone else. */
export type VaultAccount = { readonly userId: string; readonly email: string };
export type UnlockedVaultSession = VaultAccount & {
  readonly mode: UnlockMode;
  /** Which generation of the vault this session opened. */
  readonly vaultCreatedAt: number;
  /** The server's counter, bumped when a way to log in is revoked or the mode changes. */
  readonly unlockVersion: number;
  /** What wraps the DEK on this device; changing how the vault opens rewraps it. */
  readonly encKey: CryptoKey;
  readonly wrappedDek: string;
  readonly vault: vaultCrypto.Vault;
  readonly store: DeviceRecordStore;
  readonly files: FileStore;
  /** This session created the vault, so it started with no records. */
  readonly isNewVault?: boolean;
};
/** A vault answer that arrived after its session ended; it belongs to that user, so nobody hears it. */
export type SessionEnded = { readonly outcome: 'ended' };
export type AccountPasskey = {
  /** Better Auth's row id, which `renamePasskey` takes. */
  readonly id: string;
  /** The WebAuthn credential id, which `removePasskey` takes. */
  readonly credentialId: string;
  readonly name: string | null;
  readonly addedAt: number;
};
export type VaultStampInput =
  | { readonly mode: null }
  | { readonly mode: 'password'; readonly updatedAt: number }
  | { readonly mode: 'passkey'; readonly createdAt: number; readonly unlockVersion: number };

/**
 * What a change to an open session is handed. `isCurrent` is asked before each step, so a session the
 * tab closed meanwhile prompts and writes nothing more; every write names the session's account, so
 * one another tab replaced is refused by the Worker.
 */
type SessionChangeContext = {
  currentSession: UnlockedVaultSession;
  isCurrent: () => boolean;
  api?: VaultApiClient;
};
type OpenSessionInput = Omit<UnlockedVaultSession, 'userId' | 'email' | 'store' | 'files'> &
  VaultApiOptions & { account: VaultAccount };
type VaultVersionMetadata = { createdAt: number; unlockVersion: number };
type OpenedVaultKey = {
  encKey: CryptoKey;
  wrappedDek: string;
  vault: vaultCrypto.Vault;
  isNewVault?: boolean;
};
/**
 * `credentialId` is WebAuthn's, which every wrap lookup takes; `rowId` is Better Auth's, which only its
 * own rename and delete take.
 */
type PasskeyCeremony = { credentialId: string; rowId: string; clientExtensions: unknown };
type PasskeyUnlockStatus = Extract<UnlockStatusV2Response, { readonly mode: 'passkey' }>;
type PasswordCommitFn = (
  accountApi: AccountVaultApi,
  authValue: string,
  wrappedDek: string,
) => Promise<{ unlockVersion: number }>;
type ApiErrorMap = Partial<Record<VaultApiError['code'], string | (() => Error)>>;
type RenamePasskeyOptions = { userId: string; passkeyId: string; name: string };
type RemovePasskeyOptions = { userId: string; credentialId: string; api?: VaultApiClient };
type RawPasskeyCeremony = {
  webauthn?: { response?: { id?: string }; clientExtensionResults?: unknown };
  data?: { id?: string };
};

const SESSION_ENDED: SessionEnded = { outcome: 'ended' };
const { PasskeyPrfError } = passkeyPrf;
const PASSKEY_LOGIN_FAILED = 'Logging in with the passkey failed.';
const MISSING_WEBAUTHN_RESPONSE =
  'The passkey client returned no WebAuthn response; returnWebAuthnResponse must be set';
const ADD_PASSKEY_IN_PASSWORD_MODE =
  'This account is in password mode; use switchModeToPasskey to change mode, not addPasskeyToSession';
const ENROL_LACKS_PRF =
  "This authenticator doesn't support passkey encryption. Try another authenticator, or use a password.";
const LOGIN_LACKS_PRF =
  "This passkey can't unlock YOZZ on this device. Log in on a device where it works, then link this browser from Settings.";
export const PASSKEY_DERIVES_ANOTHER_KEY =
  'This passkey signed you in, but on this device it derives a different key from the one it was set up with, which synced passkeys can do. Log in on a device where it works, or with your password, then add a passkey on this device from Settings.';

const PASSWORD_CHANGE_ERRORS: ApiErrorMap = {
  WRONG_PASSWORD: () => new WrongPasswordError(),
  CONFLICT:
    'Your password was changed somewhere else a moment ago. Reload this page and try again.',
};
const REMOVE_PASSKEY_ERRORS: ApiErrorMap = {
  CONFLICT: 'This is the only passkey that can log in. Add another before you remove it.',
  NOT_FOUND: 'That passkey is already gone.',
};

const accountApiFor = (userId: string, api = vaultApi) => api.forAccount(userId);
/**
 * The account a sign-in answered for, never the cookie read back afterwards: another tab can sign in
 * between, and this tab would open its own keys over that account's vault.
 */
const accountOf = (user: { id: string; email: string }): VaultAccount => ({
  userId: user.id,
  email: user.email,
});
const refuseShortPassword = (password: string) => {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new UnlockError(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
};
/** Better Auth's error union only sometimes carries a `code`; the vault's own refusals always do. */
const authErrorCode = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
const rethrowAuthError = (
  error: { message?: string } | null | undefined,
  requiresFreshSession = false,
) => {
  const code = authErrorCode(error);
  if (code === 'ACCOUNT_MISMATCH' || (requiresFreshSession && code === 'SESSION_NOT_FRESH')) {
    throw new VaultApiError(code, error?.message ?? code, 403);
  }
};
const mapApiErrors = <T>(promise: Promise<T>, errorMap: ApiErrorMap) =>
  promise.catch((error: unknown) => {
    const mapped = error instanceof VaultApiError ? errorMap[error.code] : undefined;
    if (mapped) throw typeof mapped === 'string' ? new UnlockError(mapped) : mapped();
    throw error;
  });
/**
 * A new vault mints a new DEK, which no existing record opens with. This check only gives the message:
 * `isNewVault: true` on the finalisation is the guarantee (a plain INSERT, so one creator commits).
 */
const refuseAlreadyEnrolled = async (accountApi: AccountVaultApi) => {
  const { mode } = await accountApi.getUnlockStatus();
  if (mode !== null) throw new AlreadyEnrolledError(mode);
};

function assertUnlockMode<Mode extends UnlockMode>(
  status: UnlockStatusV2Response,
  expectedMode: Mode,
): asserts status is Extract<UnlockStatusV2Response, { readonly mode: Mode }> {
  if (status.mode !== expectedMode) {
    throw new UnlockError(`Account is not in ${expectedMode} mode, found: ${status.mode}`);
  }
}

const withUpdatedCredentials = (
  session: UnlockedVaultSession,
  mode: UnlockMode,
  unlockVersion: number,
  encKey: CryptoKey,
  wrappedDek: string,
): UnlockedVaultSession => ({
  ...session,
  mode,
  unlockVersion,
  encKey,
  wrappedDek,
});

/** Opens a vault already unwrapped: the tail every unlock shares, and all of one that was paired. */
export const openPairedSession = async (input: OpenSessionInput): Promise<UnlockedVaultSession> => {
  const { account, api = vaultApi, idbFactory, isNewVault, ...rest } = input;
  const accountApi = api.forAccount(account.userId);
  const { vault } = rest;
  // Last, because opening the store can still refuse (no IndexedDB).
  const store = await openDeviceRecordStore({
    userId: account.userId,
    vault,
    api: accountApi,
    idbFactory,
  });
  const files = createFileStore({ vault, api: accountApi });
  return { ...account, ...rest, store, files, ...(isNewVault && { isNewVault }) };
};

const openSession = (
  options: VaultApiOptions,
  account: VaultAccount,
  mode: UnlockMode,
  metadata: VaultVersionMetadata,
  keyMaterial: OpenedVaultKey,
) => {
  const { createdAt: vaultCreatedAt, unlockVersion } = metadata;
  return openPairedSession({
    ...options,
    account,
    mode,
    vaultCreatedAt,
    unlockVersion,
    ...keyMaterial,
  });
};

const signInWithPasskeyOrThrow = async (extensions?: AuthenticationExtensionsClientInputs) => {
  const response = await authClient.signInWithPasskey(extensions);
  if (response.error || !response.data) {
    throw new PasskeyPrfError(response.error?.message || PASSKEY_LOGIN_FAILED);
  }
  return response;
};

const signInWithPasswordOrThrow = async (
  email: string,
  password: string,
  failureMessage?: string,
) => {
  const accountKeys = await vaultCrypto.deriveAccountKeys({ email, password });
  const response = await authClient.signInWithPassword(email, accountKeys.authValue);
  if (response.error) {
    throw new UnlockError(
      failureMessage ?? (response.error.message || 'Logging in with the password failed.'),
    );
  }
  return { accountKeys, user: response.data.user };
};

export const createPasswordVault = async (
  options: VaultApiOptions & { account: VaultAccount; password: string },
) => {
  refuseShortPassword(options.password);
  const accountApi = accountApiFor(options.account.userId, options.api);
  await refuseAlreadyEnrolled(accountApi);
  const accountKeys = await vaultCrypto.deriveAccountKeys({
    email: options.account.email,
    password: options.password,
  });
  const { vault, wrappedDek } = await vaultCrypto.createVault(accountKeys);
  const { encKey, authValue } = accountKeys;
  // The Worker sets the Better Auth credential inside this call: its `setPassword` is serverOnly.
  const finalized = await accountApi.finalizePasswordUnlock({
    isNewVault: true,
    wrappedDek,
    authValue,
  });
  return openSession(options, options.account, 'password', finalized, {
    encKey,
    wrappedDek,
    vault,
    isNewVault: true,
  });
};

export const loginWithPassword = async (
  options: VaultApiOptions & { email: string; password: string },
) => {
  const { accountKeys, user } = await signInWithPasswordOrThrow(options.email, options.password);
  const account = accountOf(user);
  const unlockStatus = await accountApiFor(account.userId, options.api).getUnlockStatus();
  assertUnlockMode(unlockStatus, 'password');
  const { wrappedDek } = unlockStatus;
  const vault = await vaultCrypto.openVault(accountKeys, wrappedDek);
  return openSession(options, account, 'password', unlockStatus, {
    encKey: accountKeys.encKey,
    wrappedDek,
    vault,
  });
};

const readPasskeyCeremony = (result: unknown): PasskeyCeremony => {
  const { webauthn, data } = (result ?? {}) as RawPasskeyCeremony;
  if (!webauthn) throw new PasskeyPrfError(MISSING_WEBAUTHN_RESPONSE);
  const credentialId = webauthn.response?.id;
  if (!credentialId) throw new PasskeyPrfError('The passkey ceremony returned no credential id');
  return { credentialId, rowId: data?.id ?? '', clientExtensions: webauthn.clientExtensionResults };
};

/** `create()` enables PRF but does not reliably return its output; a scoped assertion afterwards does. */
const registerPasskey = async (
  userId: string,
  context: PasskeyContext,
): Promise<PasskeyCeremony> => {
  const capability = await passkeyPrf.checkPasskeyPrfCapability();
  if (capability === 'unsupported') throw new PasskeyPrfError(passkeyPrf.BROWSER_LACKS_PRF);
  const registrationPromise = authClient.addPasskeyAuthenticator({
    userId,
    extensions: passkeyPrf.getPrfEnableInput(),
  });
  const registration = await registrationPromise.catch((error: unknown) => {
    if (error instanceof Error && error.name === 'InvalidStateError') {
      throw new PasskeyAlreadyRegisteredError(context);
    }
    throw error;
  });
  rethrowAuthError(registration.error, true);
  const code = authErrorCode(registration.error);
  const errorMessage = registration.error?.message;
  const isDuplicate =
    code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' ||
    errorMessage === 'Previously registered';
  if (isDuplicate) throw new PasskeyAlreadyRegisteredError(context);
  const isCancelled =
    code === 'ERROR_CEREMONY_ABORTED' || errorMessage === 'Registration cancelled';
  if (isCancelled) throw new passkeyPrf.PasskeyCancelledError();
  if (registration.error || !registration.data) {
    throw new PasskeyPrfError(errorMessage || 'Passkey registration failed');
  }
  return readPasskeyCeremony(registration);
};

const provisionPasskey = async (
  accountApi: AccountVaultApi,
  intent: FinalizePasskeyIntent,
  userId: string,
  change?: SessionChangeContext,
) => {
  const existingSession = change?.currentSession ?? null;
  const isCurrent = change?.isCurrent ?? (() => true);
  const context: PasskeyContext = existingSession === null ? 'enrolment' : 'session';
  const ceremony = await registerPasskey(userId, context);
  // An ended session leaves the unfinished passkey: what ended it took the cookie that could delete it.
  if (!isCurrent()) return SESSION_ENDED;
  const passkeyId = ceremony.rowId;
  /**
   * A passkey with no wrap stays in the chooser and is refused at login, so a failure removes it. Better
   * Auth rejects only when the transport fails, so the `{ error }` it resolves with is read too.
   */
  const discardUnfinishedPasskey = async (
    cause: unknown,
    isFinalizing: boolean,
  ): Promise<never> => {
    if (!passkeyId) throw cause;
    const deletion = authClient
      .deletePasskeyAuthenticator({ userId, passkeyId })
      .catch(error => ({ error }));
    const deleteError = (
      (await deletion) as { error?: { status?: number; code?: string } } | undefined
    )?.error;
    // Not found means the server has already dropped it.
    if (!deleteError || deleteError.status === 404 || deleteError.code === 'PASSKEY_NOT_FOUND') {
      throw cause;
    }
    if (deleteError.code === 'PASSKEY_IN_USE') {
      const finishedMessage =
        'This passkey finished setting up on your account. Reload to continue.';
      throw context === 'enrolment'
        ? new AlreadyEnrolledError('passkey')
        : new PasskeyPrfError(finishedMessage);
    }
    const suffix = context === 'enrolment' ? ', or use a password.' : '.';
    throw new PasskeyPrfError(
      isFinalizing
        ? "Couldn't confirm whether passkey setup finished. Reload and try logging in before removing the passkey from your authenticator."
        : `Passkey setup didn't finish, and the unfinished passkey couldn't be removed. Delete the YOZZ passkey from your authenticator before trying again${suffix}`,
    );
  };
  const lacksPrfMessage =
    context === 'enrolment' ? ENROL_LACKS_PRF : passkeyPrf.AUTHENTICATOR_LACKS_PRF;
  let encKey: CryptoKey;
  try {
    if (!passkeyPrf.isPrfEnabled(ceremony.clientExtensions)) {
      throw new PasskeyPrfError(lacksPrfMessage);
    }
    encKey = await vaultCrypto.derivePasskeyEncKey(
      await passkeyPrf.evaluatePrfForCredential(ceremony.credentialId),
    );
  } catch (error) {
    const isLackingPrf =
      error instanceof PasskeyPrfError && error.message === passkeyPrf.AUTHENTICATOR_LACKS_PRF;
    return discardUnfinishedPasskey(
      isLackingPrf ? new PasskeyPrfError(lacksPrfMessage) : error,
      false,
    );
  }
  const { vault, wrappedDek } = existingSession
    ? {
        vault: undefined,
        wrappedDek: await vaultCrypto.rewrapDek(
          existingSession,
          { encKey },
          existingSession.wrappedDek,
        ),
      }
    : await vaultCrypto.createVault({ encKey });
  if (!isCurrent()) return SESSION_ENDED;
  const { credentialId } = ceremony;
  const finalizeBody = {
    isNewVault: !existingSession,
    intent,
    ...(existingSession && { expectedVaultCreatedAt: existingSession.vaultCreatedAt }),
    credentialId,
    wrappedDek,
  };
  const finalized = await accountApi
    .finalizePasskeyUnlock(finalizeBody)
    .catch((error: unknown) => discardUnfinishedPasskey(error, true));
  if (!isCurrent()) return SESSION_ENDED;
  const name = automaticPasskeyName();
  if (passkeyId) await renamePasskey({ userId, passkeyId, name }).catch(() => {});
  if (!isCurrent()) return SESSION_ENDED;
  return { outcome: 'wrapped' as const, encKey, wrappedDek, passkeyId, name, finalized, vault };
};

export const createPasskeyVault = async (options: VaultApiOptions & { account: VaultAccount }) => {
  const { account } = options;
  const { userId } = account;
  const accountApi = accountApiFor(userId, options.api);
  await refuseAlreadyEnrolled(accountApi);
  // A tab closed between the two enrolment prompts leaves a passkey with no wrap, and its id would have
  // the authenticator refuse a new one. With no vault yet, every passkey here is such a leftover.
  // ponytail: a second tab enrolling at this moment loses its own and fails; un-park when seen.
  const listed = await Promise.try(() => authClient.listPasskeyAuthenticators(userId)).catch(
    () => null,
  );
  await Promise.allSettled(
    (listed?.data ?? []).map(passkey =>
      authClient.deletePasskeyAuthenticator({ userId, passkeyId: passkey.id }),
    ),
  );
  const provisioned = await provisionPasskey(accountApi, 'create', userId);
  if (provisioned.outcome === 'ended' || !provisioned.vault) {
    throw new UnlockError('Passkey enrolment ended.');
  }
  const { encKey, wrappedDek, vault, finalized } = provisioned;
  return openSession(options, account, 'passkey', finalized, {
    encKey,
    wrappedDek,
    vault,
    isNewVault: true,
  });
};

export const loginWithPasskey = async (options: VaultApiOptions = {}) => {
  const response = await signInWithPasskeyOrThrow(passkeyPrf.getPrfEvalInput());
  const account = accountOf(response.data.user);
  const { credentialId, clientExtensions } = readPasskeyCeremony(response);
  const prfOutput = await Promise.try(() => passkeyPrf.extractPrfOutput(clientExtensions)).catch(
    (error: unknown) => {
      throw error instanceof PasskeyPrfError ? new PasskeyPrfError(LOGIN_LACKS_PRF) : error;
    },
  );
  const encKey = await vaultCrypto.derivePasskeyEncKey(prfOutput);
  const accountApi = accountApiFor(account.userId, options.api);
  const [unlockStatus, wrappedDek] = await Promise.all([
    accountApi.getUnlockStatus(),
    accountApi.getPasskeyWrap(credentialId),
  ]);
  assertUnlockMode(unlockStatus, 'passkey');
  const vault = await vaultCrypto.openVault({ encKey }, wrappedDek).catch((error: unknown) => {
    // The server accepted the passkey, so this device's PRF output differs from the one it was enrolled
    // with: synced passkeys need not agree (docs/knowledge/webauthn-prf.md).
    const isWrongKey = error instanceof vaultCrypto.VaultError && error.code === 'unreadable';
    if (isWrongKey) throw new PasskeyPrfError(PASSKEY_DERIVES_ANOTHER_KEY);
    throw error;
  });
  return openSession(options, account, 'passkey', unlockStatus, { encKey, wrappedDek, vault });
};

export const addPasskeyToSession = async (options: SessionChangeContext) => {
  const { currentSession } = options;
  // Not a mode switch: the server takes `add` only while the vault is still in passkey mode.
  if (currentSession.mode !== 'passkey') throw new PasskeyPrfError(ADD_PASSKEY_IN_PASSWORD_MODE);
  const provisioned = await provisionPasskey(
    accountApiFor(currentSession.userId, options.api),
    'add',
    currentSession.userId,
    options,
  );
  return provisioned.outcome === 'ended'
    ? provisioned
    : { outcome: 'added' as const, passkeyId: provisioned.passkeyId, name: provisioned.name };
};

export const switchModeToPasskey = async (options: SessionChangeContext) => {
  const { currentSession } = options;
  const provisioned = await provisionPasskey(
    accountApiFor(currentSession.userId, options.api),
    'switch-to-passkey',
    currentSession.userId,
    options,
  );
  if (provisioned.outcome === 'ended') return provisioned;
  const session = withUpdatedCredentials(
    currentSession,
    'passkey',
    provisioned.finalized.unlockVersion,
    provisioned.encKey,
    provisioned.wrappedDek,
  );
  return { outcome: 'switched' as const, session };
};

/** This account's passkeys, oldest first. */
export const listPasskeys = async (userId: string): Promise<readonly AccountPasskey[]> => {
  const { data, error } = await authClient.listPasskeyAuthenticators(userId);
  if (error || !data) {
    rethrowAuthError(error);
    throw new UnlockError('Your passkeys could not be listed. Reload the page to try again.');
  }
  const toAccountPasskey = ({
    id,
    credentialID: credentialId,
    name,
    createdAt,
  }: (typeof data)[number]) => ({
    id,
    credentialId,
    name: name?.trim() || null,
    // biome-ignore lint/plugin/no-date: Better Auth types createdAt as Date; JSON responses carry a string.
    addedAt: new Date(createdAt).getTime(),
  });
  return data.map(toAccountPasskey).toSorted((a, b) => a.addedAt - b.addedAt);
};

export const renamePasskey = async ({ userId, passkeyId, name }: RenamePasskeyOptions) => {
  const normalized = normalizePasskeyName(name);
  const { error } = await authClient.renamePasskeyAuthenticator({
    userId,
    passkeyId,
    name: normalized,
  });
  if (!error) return;
  rethrowAuthError(error);
  throw new UnlockError('That name could not be saved. Try again.');
};

/**
 * The Worker deletes the passkey with its wrap, keeps the last one that can log in, and bumps
 * `unlock_version` so a revoked browser's saved keys never open again. Returns the new version, which
 * this browser must save to stay logged in.
 */
export const removePasskey = async ({ userId, credentialId, api }: RemovePasskeyOptions) =>
  (
    await mapApiErrors(
      accountApiFor(userId, api).removePasskey(credentialId),
      REMOVE_PASSKEY_ERRORS,
    )
  ).unlockVersion;

/** The DEK stays, so no record is encrypted again: it is rewrapped under the new password's keys. */
const applyPasswordUpdate = async <Outcome extends 'switched' | 'changed'>(
  options: SessionChangeContext,
  password: string,
  outcome: Outcome,
  commit: PasswordCommitFn,
) => {
  const { currentSession, isCurrent } = options;
  refuseShortPassword(password);
  const nextKeys = await vaultCrypto.deriveAccountKeys({ email: currentSession.email, password });
  if (!isCurrent()) return SESSION_ENDED;
  const wrappedDek = await vaultCrypto.rewrapDek(
    currentSession,
    nextKeys,
    currentSession.wrappedDek,
  );
  if (!isCurrent()) return SESSION_ENDED;
  const { unlockVersion } = await commit(
    accountApiFor(currentSession.userId, options.api),
    nextKeys.authValue,
    wrappedDek,
  );
  if (!isCurrent()) return SESSION_ENDED;
  return {
    outcome,
    session: withUpdatedCredentials(
      currentSession,
      'password',
      unlockVersion,
      nextKeys.encKey,
      wrappedDek,
    ),
  };
};

export const switchModeToPassword = (options: SessionChangeContext & { password: string }) =>
  applyPasswordUpdate(options, options.password, 'switched', (accountApi, authValue, wrappedDek) =>
    accountApi.finalizePasswordUnlock({ isNewVault: false, wrappedDek, authValue }),
  );

export const changePasswordOfSession = async (
  options: SessionChangeContext & { currentPassword: string; newPassword: string },
) => {
  const { currentSession, currentPassword, newPassword } = options;
  if (currentSession.mode !== 'password') {
    throw new UnlockError('This account signs in with a passkey, so it has no password to change.');
  }
  refuseShortPassword(newPassword);
  const currentKeys = await vaultCrypto.deriveAccountKeys({
    email: currentSession.email,
    password: currentPassword,
  });
  return applyPasswordUpdate(
    options,
    newPassword,
    'changed',
    (accountApi, newAuthValue, wrappedDek) =>
      mapApiErrors(
        accountApi.changePassword({
          currentAuthValue: currentKeys.authValue,
          newAuthValue,
          wrappedDek,
        }),
        PASSWORD_CHANGE_ERRORS,
      ),
  );
};

/**
 * The server refuses to change how a vault opens from a session older than a day, so a stolen cookie
 * cannot plant a credential of its own.
 */
export const needsFreshSession = (error: unknown): boolean =>
  error instanceof VaultApiError && error.code === 'SESSION_NOT_FRESH';

/**
 * A new login by the vault's own method, which gives the server a fresh session; the keys this tab holds
 * are untouched. A passkey prompt offers only this account's, but the account is checked anyway.
 */
export const confirmIdentity = async ({
  currentSession,
  password,
}: {
  currentSession: UnlockedVaultSession;
  password?: string;
}) => {
  let userId: string;
  if (currentSession.mode === 'passkey') {
    userId = (await signInWithPasskeyOrThrow()).data.user.id;
  } else {
    if (!password) throw new UnlockError('Enter your current password.');
    userId = (
      await signInWithPasswordOrThrow(
        currentSession.email,
        password,
        'That is not your current password.',
      )
    ).user.id;
  }
  if (userId !== currentSession.userId) {
    throw new UnlockError('That logged in to a different account.');
  }
};

/** The passkey stamp before v2, accepted once on resume and upgraded in place. */
export const legacyPasskeyStamp = (status: PasskeyUnlockStatus) => {
  const passkeyIds = status.passkeys.map(passkey => passkey.passkeyId);
  return `passkey:${passkeyIds.toSorted().join(',')}`;
};

/** The server's view of the vault as one string, which a reset, a switch or a revocation changes. */
export const vaultStampOf = (status: VaultStampInput): string => {
  if (status.mode === null) return 'none';
  return status.mode === 'password'
    ? `password:${status.updatedAt}`
    : `passkey:v2:${status.createdAt}:${status.unlockVersion}`;
};

export const vaultStamp = (status: UnlockStatusV2Response): string => vaultStampOf(status);

/**
 * What is saved to this device after an unlock; `null` if the server now describes another vault, so a
 * stale DEK is never stamped under a newer one.
 */
export const unlockKeysOf = async (
  session: UnlockedVaultSession,
  api = vaultApi,
): Promise<unlockKeysDb.UnlockKeys | null> => {
  const { userId, mode, vaultCreatedAt, unlockVersion, encKey, wrappedDek } = session;
  const unlockStatus = await api.forAccount(userId).getUnlockStatus();
  const matchesSession =
    unlockStatus.mode === mode &&
    unlockStatus.createdAt === vaultCreatedAt &&
    unlockStatus.unlockVersion === unlockVersion;
  return matchesSession
    ? { userId, mode, encKey, wrappedDek, stamp: vaultStampOf(unlockStatus) }
    : null;
};

/** Reopens with the saved keys if the server still describes the vault they were saved against. */
export const resumeSession = async (
  options: VaultApiOptions = {},
): Promise<UnlockedVaultSession | null> => {
  const { idbFactory } = options;
  const user = (await authClient.getSession())?.data?.user;
  if (!user) return null;
  const accountApi = accountApiFor(user.id, options.api);
  // Asked for the account the session names, so it is refused if another login has replaced the cookie
  // since. A status that could not be read resumes nothing, but forgets nothing either.
  const [unlockStatus, savedKeys] = await Promise.all([
    accountApi.getUnlockStatus().catch(() => null),
    unlockKeysDb.loadUnlockKeys(user.id, idbFactory),
  ]);
  if (!unlockStatus || !savedKeys) return null;
  const expectedStamp = vaultStampOf(unlockStatus);
  const isLegacyStamp =
    unlockStatus.mode === 'passkey' &&
    savedKeys.stamp !== expectedStamp &&
    savedKeys.stamp === legacyPasskeyStamp(unlockStatus);
  if (unlockStatus.mode === null || (savedKeys.stamp !== expectedStamp && !isLegacyStamp)) {
    await unlockKeysDb.forgetUnlockKeys(user.id, idbFactory);
    return null;
  }
  if (isLegacyStamp) {
    await unlockKeysDb
      .saveUnlockKeys({ ...savedKeys, stamp: expectedStamp }, idbFactory)
      .catch(() => {});
  }
  const { encKey, wrappedDek } = savedKeys;
  const vault = await vaultCrypto.openVault(savedKeys, wrappedDek);
  return openSession(options, accountOf(user), savedKeys.mode, unlockStatus, {
    encKey,
    wrappedDek,
    vault,
  });
};

export const resetVaultAccount = (userId: string, api = vaultApi) =>
  accountApiFor(userId, api).resetVault();

/**
 * Needs a fresh session. The session dies with the account, so there is no sign-out to make; and once
 * the server has answered, what this device fails to forget belongs to a user id nobody will have again.
 */
export const deleteAccount = async (userId: string, { api, idbFactory }: VaultApiOptions = {}) => {
  await accountApiFor(userId, api).deleteAccount();
  await Promise.allSettled([
    unlockKeysDb.forgetUnlockKeys(userId, idbFactory),
    forgetRevisionMarks(userId, idbFactory),
  ]);
};
