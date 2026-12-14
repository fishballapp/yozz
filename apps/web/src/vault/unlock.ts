import { VaultApiError } from '@yozz.app/mail/vault/api';
import { createFileStore, type FileStore } from '@yozz.app/mail/vault/file-store';
import {
  createVault,
  deriveAccountKeys,
  derivePasskeyEncKey,
  openVault,
  rewrapDek,
  type Vault,
  VaultError,
} from '@yozz.app/vault';
import type { UnlockStatusV2Response } from '@yozz.app/vault-contract';
import { type AccountVaultApi, type VaultApiClient, vaultApi } from './api';
import {
  addPasskeyAuthenticator as authAddPasskey,
  signInWithPasskey as authSignInPasskey,
  signInWithPassword as authSignInPassword,
  deletePasskeyAuthenticator,
  getSession,
  listPasskeyAuthenticators,
  renamePasskeyAuthenticator,
} from './auth-client';
import { type DeviceRecordStore, openDeviceRecordStore } from './device-record-store';
import { automaticPasskeyName, normalizePasskeyName } from './passkey-name';
import {
  AUTHENTICATOR_LACKS_PRF,
  BROWSER_LACKS_PRF,
  checkPasskeyPrfCapability,
  evaluatePrfForCredential,
  extractPrfOutput,
  getPrfEnableInput,
  getPrfEvalInput,
  isPrfEnabled,
  PasskeyCancelledError,
  PasskeyPrfError,
} from './passkey-prf';
import { forgetRevisionMarks } from './revision-marks';
import { forgetUnlockKeys, loadUnlockKeys, saveUnlockKeys, type UnlockKeys } from './unlock-keys';

/**
 * The password is the only entropy in password mode, so this floor plus PBKDF2's 650,000 iterations
 * is what stands between a leaked `wrappedDek` and the vault. The server never sees it, so this is
 * the only place to refuse.
 */
export const MIN_PASSWORD_LENGTH = 12;

const refuseShortPassword = (password: string) => {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new UnlockError(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
};

export class UnlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnlockError';
  }
}

/** The current password of a password account was not the one typed: from the keys it derives, or from the Worker. */
export class WrongPasswordError extends UnlockError {
  constructor() {
    super('That is not your current password.');
    this.name = 'WrongPasswordError';
  }
}

/**
 * What the authenticator already holding a passkey means where it happens. In Settings the account
 * has a working passkey there; at enrolment there is no vault yet, so it can only be one an earlier
 * setup left unfinished.
 */
const ALREADY_REGISTERED: Record<'session' | 'enrolment', string> = {
  session:
    'This authenticator already has a passkey for this account. Choose a different authenticator or device.',
  enrolment:
    'This authenticator already has an unfinished passkey for this account. Delete the YOZZ passkey from your authenticator and try again, or use a password.',
};

/** The authenticator or password manager already holds a passkey for this account (`excludeCredentials` matched). */
export class PasskeyAlreadyRegisteredError extends UnlockError {
  constructor(context: keyof typeof ALREADY_REGISTERED = 'session') {
    super(ALREADY_REGISTERED[context]);
    this.name = 'PasskeyAlreadyRegisteredError';
  }
}

/** The account already has a vault, so creating another would strand every record under the first one's key. */
export class AlreadyEnrolledError extends UnlockError {
  constructor(mode: 'password' | 'passkey') {
    super(
      `This account already logs in with a ${mode}. Log in with it instead: creating another would leave every saved record unreadable.`,
    );
    this.name = 'AlreadyEnrolledError';
  }
}

/** Who a vault belongs to; every request names `userId`, so the Worker refuses it for anyone else. */
export type VaultAccount = {
  readonly userId: string;
  readonly email: string;
};

export type UnlockedVaultSession = VaultAccount & {
  readonly mode: 'password' | 'passkey';
  /** `vault_account.created_at` of the vault generation this session opened. */
  readonly vaultCreatedAt: number;
  /** Server-controlled `vault_account.unlock_version`, bumped on revocation and mode switches. */
  readonly unlockVersion: number;
  /** What wraps the DEK on this device; `rewrapDek` needs it to change mode. */
  readonly encKey: CryptoKey;
  readonly wrappedDek: string;
  readonly vault: Vault;
  readonly store: DeviceRecordStore;
  readonly files: FileStore;
  /** True when this session created the vault, so it started with no records. */
  readonly isNewVault?: boolean;
};

/** A vault answer that arrived after its session ended; it belongs to that user, so nobody hears it. */
export type SessionEnded = { readonly outcome: 'ended' };

const SESSION_ENDED: SessionEnded = { outcome: 'ended' };

/**
 * The account a sign-in answered for, never the cookie read back afterwards: another tab can sign in
 * between, and this tab would open its own keys over that account's vault.
 */
const accountOf = (user: { readonly id: string; readonly email: string }): VaultAccount => ({
  userId: user.id,
  email: user.email,
});

/**
 * The tail every unlock shares. Opening the store can still refuse (no IndexedDB), so it runs last.
 * The store names its account on every request.
 */
const openSession = async ({
  account,
  mode,
  vaultCreatedAt,
  unlockVersion,
  encKey,
  wrappedDek,
  vault,
  api,
  idbFactory,
  isNewVault = false,
}: {
  readonly account: VaultAccount;
  readonly mode: 'password' | 'passkey';
  readonly vaultCreatedAt: number;
  readonly unlockVersion: number;
  readonly encKey: CryptoKey;
  readonly wrappedDek: string;
  readonly vault: Vault;
  readonly api: VaultApiClient;
  readonly idbFactory?: IDBFactory;
  readonly isNewVault?: boolean;
}): Promise<UnlockedVaultSession> => {
  const accountApi = api.forAccount(account.userId);
  const store = await openDeviceRecordStore({
    userId: account.userId,
    vault,
    api: accountApi,
    idbFactory,
  });
  const files = createFileStore({ vault, api: accountApi });
  return {
    ...account,
    mode,
    vaultCreatedAt,
    unlockVersion,
    encKey,
    wrappedDek,
    vault,
    store,
    files,
    ...(isNewVault && { isNewVault: true }),
  };
};

/** Opens an already-unwrapped vault obtained through cross-device pairing. */
export const openPairedSession = openSession;

/** `account` is the one the screen showed; the vault is created for it or not at all. */
export const createPasswordVault = async ({
  account,
  password,
  api = vaultApi,
  idbFactory,
}: {
  readonly account: VaultAccount;
  readonly password: string;
  readonly api?: VaultApiClient;
  readonly idbFactory?: IDBFactory;
}): Promise<UnlockedVaultSession> => {
  refuseShortPassword(password);
  const named = api.forAccount(account.userId);
  await refuseIfAlreadyEnrolled(named);

  const keys = await deriveAccountKeys({ email: account.email, password });

  const { vault, wrappedDek } = await createVault(keys);
  // The Worker sets the Better Auth credential inside this call: its `setPassword` is serverOnly.
  const finalized = await named.finalizePasswordUnlock({
    isNewVault: true,
    wrappedDek,
    authValue: keys.authValue,
  });

  return openSession({
    account,
    mode: 'password',
    vaultCreatedAt: finalized.createdAt,
    unlockVersion: finalized.unlockVersion,
    encKey: keys.encKey,
    wrappedDek,
    vault,
    api,
    idbFactory,
    isNewVault: true,
  });
};

export const loginWithPassword = async ({
  email,
  password,
  api = vaultApi,
  idbFactory,
}: {
  readonly email: string;
  readonly password: string;
  readonly api?: VaultApiClient;
  readonly idbFactory?: IDBFactory;
}): Promise<UnlockedVaultSession> => {
  const keys = await deriveAccountKeys({ email, password });

  const signinRes = await authSignInPassword(email, keys.authValue);
  if (signinRes.error) {
    throw new UnlockError(signinRes.error.message || 'Logging in with the password failed.');
  }
  const account = accountOf(signinRes.data.user);

  const status = await api.forAccount(account.userId).getUnlockStatus();
  if (status.mode !== 'password') {
    throw new UnlockError(`Account is not in password mode, found: ${status.mode}`);
  }

  const vault = await openVault(keys, status.wrappedDek);
  return openSession({
    account,
    mode: 'password',
    vaultCreatedAt: status.createdAt,
    unlockVersion: status.unlockVersion,
    encKey: keys.encKey,
    wrappedDek: status.wrappedDek,
    vault,
    api,
    idbFactory,
  });
};

/**
 * `createVault()` mints a fresh DEK, and every existing ciphertext is bound to the previous one;
 * the server cannot tell a new DEK from a rewrap. This check only gives the message: `isNewVault:
 * true` on the finalisation is the guarantee (a plain INSERT, so one creator commits).
 */
const refuseIfAlreadyEnrolled = async (api: AccountVaultApi): Promise<void> => {
  const status = await api.getUnlockStatus();
  if (status.mode !== null) throw new AlreadyEnrolledError(status.mode);
};

const AUTHENTICATOR_LACKS_PRF_ENROLMENT =
  "This authenticator doesn't support passkey encryption. Try another authenticator, or use a password.";

const PASSKEY_LOGIN_LACKS_PRF =
  "This passkey can't unlock YOZZ on this device. Log in on a device where it works, then link this browser from Settings.";

/**
 * An orphaned credential stays in the chooser and is refused at sign-in for having no wrap. Better
 * Auth rejects only on transport failure, so the resolved `{ error }` is checked too. Takes the
 * passkey row id: `/passkey/delete-passkey` deletes by `field: 'id'`.
 */
const discardProvisionalPasskey = async ({
  userId,
  passkeyId,
  cause,
  context,
  isFinalizing,
}: {
  readonly userId: string;
  readonly passkeyId: string;
  readonly cause: unknown;
  readonly context: 'session' | 'enrolment';
  readonly isFinalizing: boolean;
}): Promise<never> => {
  if (!passkeyId) throw cause;
  const result = await deletePasskeyAuthenticator({ userId, passkeyId }).catch(err => ({
    error: err,
  }));
  const err = (result as { error?: { status?: number; code?: string } } | undefined)?.error;
  // A 404 / PASSKEY_NOT_FOUND means the server already discarded the unwrapped provisional row.
  if (err && err.status !== 404 && err.code !== 'PASSKEY_NOT_FOUND') {
    if (err.code === 'PASSKEY_IN_USE') {
      if (context === 'enrolment') throw new AlreadyEnrolledError('passkey');
      throw new PasskeyPrfError(
        'This passkey finished setting up on your account. Reload to continue.',
      );
    }
    if (isFinalizing) {
      throw new PasskeyPrfError(
        "Couldn't confirm whether passkey setup finished. Reload and try logging in before removing the passkey from your authenticator.",
      );
    }
    throw new PasskeyPrfError(
      context === 'enrolment'
        ? "Passkey setup didn't finish, and the unfinished passkey couldn't be removed. Delete the YOZZ passkey from your authenticator before trying again, or use a password."
        : "Passkey setup didn't finish, and the unfinished passkey couldn't be removed. Delete the YOZZ passkey from your authenticator before trying again.",
    );
  }
  throw cause;
};

/**
 * A tab closed between the two enrolment prompts leaves a passkey row with no wrap. While the account
 * has no vault every row is such a leftover, and its id in `excludeCredentials` would refuse the
 * authenticator that holds it, so they go before a new one is registered. Best-effort: one that
 * stays is refused at registration with a message that says what to do.
 * ponytail: a second tab enrolling a passkey at the same moment loses its provisional row here and
 * fails its finalisation; un-park when seen.
 */
const discardUnfinishedPasskeys = async (userId: string): Promise<void> => {
  const listed = await Promise.try(() => listPasskeyAuthenticators(userId)).catch(() => null);
  await Promise.allSettled(
    (listed?.data ?? []).map(({ id }) => deletePasskeyAuthenticator({ userId, passkeyId: id })),
  );
};

/**
 * With `returnWebAuthnResponse` the WebAuthn half lives on `webauthn`, not `data` (the server's
 * verify response). `response.id` is the base64url credential id every wrap lookup takes; `data.id`
 * on registration is Better Auth's row id, which only deletion wants.
 */
type PasskeyCeremony = {
  /** base64url WebAuthn credential id: `allowCredentials`, and wrap lookup. */
  readonly credentialId: string;
  /** Better Auth's passkey row id, for `/passkey/delete-passkey`. The Worker matches each id only in its own column. */
  readonly rowId: string;
  readonly clientExtensionResults: unknown;
};

const readCeremony = (result: unknown): PasskeyCeremony => {
  const webauthn = (
    result as { webauthn?: { response?: { id?: string }; clientExtensionResults?: unknown } }
  )?.webauthn;
  const rowId = (result as { data?: { id?: string } })?.data?.id ?? '';
  if (!webauthn) {
    throw new PasskeyPrfError(
      'The passkey client returned no WebAuthn response; returnWebAuthnResponse must be set',
    );
  }
  const credentialId = webauthn.response?.id;
  if (!credentialId) {
    throw new PasskeyPrfError('The passkey ceremony returned no credential id');
  }
  return { credentialId, rowId, clientExtensionResults: webauthn.clientExtensionResults };
};

/** `create()` associates the PRF key but does not reliably return PRF output; `derivePasskeyKey` gets it. */
const registerPrfPasskey = async (
  userId: string,
  context: 'session' | 'enrolment',
): Promise<PasskeyCeremony> => {
  if ((await checkPasskeyPrfCapability()) === 'unsupported') {
    throw new PasskeyPrfError(BROWSER_LACKS_PRF);
  }

  let regRes: Awaited<ReturnType<typeof authAddPasskey>>;
  try {
    regRes = await authAddPasskey({ userId, extensions: getPrfEnableInput() });
  } catch (err) {
    if (err instanceof Error && err.name === 'InvalidStateError') {
      throw new PasskeyAlreadyRegisteredError(context);
    }
    throw err;
  }
  // The error union only sometimes carries a `code`; the vault's own refusals always do.
  const code = regRes.error && 'code' in regRes.error ? regRes.error.code : undefined;
  if (code === 'SESSION_NOT_FRESH' || code === 'ACCOUNT_MISMATCH') {
    throw new VaultApiError(code, regRes.error?.message ?? code, 403);
  }
  if (
    code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' ||
    regRes.error?.message === 'Previously registered'
  ) {
    throw new PasskeyAlreadyRegisteredError(context);
  }
  if (code === 'ERROR_CEREMONY_ABORTED' || regRes.error?.message === 'Registration cancelled') {
    throw new PasskeyCancelledError();
  }
  if (regRes.error || !regRes.data) {
    throw new PasskeyPrfError(regRes.error?.message || 'Passkey registration failed');
  }

  return readCeremony(regRes);
};

/** From a scoped assertion after `create()`, on every hardware. A failure deletes the provisional passkey. */
const derivePasskeyKey = async (
  userId: string,
  { credentialId, rowId, clientExtensionResults }: PasskeyCeremony,
  context: 'session' | 'enrolment',
): Promise<CryptoKey> => {
  const lacksPrfMessage =
    context === 'enrolment' ? AUTHENTICATOR_LACKS_PRF_ENROLMENT : AUTHENTICATOR_LACKS_PRF;
  try {
    if (!isPrfEnabled(clientExtensionResults)) {
      throw new PasskeyPrfError(lacksPrfMessage);
    }
    return await derivePasskeyEncKey(await evaluatePrfForCredential(credentialId));
  } catch (err) {
    const cause =
      err instanceof PasskeyPrfError && err.message === AUTHENTICATOR_LACKS_PRF
        ? new PasskeyPrfError(lacksPrfMessage)
        : err;
    return discardProvisionalPasskey({
      userId,
      passkeyId: rowId,
      cause,
      context,
      isFinalizing: false,
    });
  }
};

/** `account` is the one the screen showed; the vault is created for it or not at all. */
export const createPasskeyVault = async ({
  account,
  api = vaultApi,
  idbFactory,
}: {
  readonly account: VaultAccount;
  readonly api?: VaultApiClient;
  readonly idbFactory?: IDBFactory;
}): Promise<UnlockedVaultSession> => {
  const named = api.forAccount(account.userId);
  await refuseIfAlreadyEnrolled(named);
  await discardUnfinishedPasskeys(account.userId);

  const passkey = await registerPrfPasskey(account.userId, 'enrolment');
  const encKey = await derivePasskeyKey(account.userId, passkey, 'enrolment');
  const { vault, wrappedDek } = await createVault({ encKey });

  let finalized: { readonly createdAt: number; readonly unlockVersion: number };
  try {
    finalized = await named.finalizePasskeyUnlock({
      isNewVault: true,
      intent: 'create',
      credentialId: passkey.credentialId,
      wrappedDek,
    });
  } catch (err) {
    return discardProvisionalPasskey({
      userId: account.userId,
      passkeyId: passkey.rowId,
      cause: err,
      context: 'enrolment',
      isFinalizing: true,
    });
  }

  await nameNewPasskey(account.userId, passkey.rowId);
  return openSession({
    account,
    mode: 'passkey',
    vaultCreatedAt: finalized.createdAt,
    unlockVersion: finalized.unlockVersion,
    encKey,
    wrappedDek,
    vault,
    api,
    idbFactory,
    isNewVault: true,
  });
};

export const PASSKEY_DERIVES_ANOTHER_KEY =
  'This passkey signed you in, but on this device it derives a different key from the one it was set up with, which synced passkeys can do. Log in on a device where it works, or with your password, then add a passkey on this device from Settings.';

export const loginWithPasskey = async ({
  api = vaultApi,
  idbFactory,
}: {
  readonly api?: VaultApiClient;
  readonly idbFactory?: IDBFactory;
} = {}): Promise<UnlockedVaultSession> => {
  const authRes = await authSignInPasskey(getPrfEvalInput());
  if (authRes.error || !authRes.data) {
    throw new PasskeyPrfError(authRes.error?.message || 'Logging in with the passkey failed.');
  }

  const account = accountOf(authRes.data.user);
  const { credentialId, clientExtensionResults } = readCeremony(authRes);
  const prfOutput = (() => {
    try {
      return extractPrfOutput(clientExtensionResults);
    } catch (err) {
      if (err instanceof PasskeyPrfError) throw new PasskeyPrfError(PASSKEY_LOGIN_LACKS_PRF);
      throw err;
    }
  })();
  const encKey = await derivePasskeyEncKey(prfOutput);

  const named = api.forAccount(account.userId);
  const [status, wrappedDek] = await Promise.all([
    named.getUnlockStatus(),
    named.getPasskeyWrap(credentialId),
  ]);
  if (status.mode !== 'passkey') {
    throw new UnlockError(`Account is not in passkey mode, found: ${status.mode}`);
  }
  const vault = await openVault({ encKey }, wrappedDek).catch((error: unknown) => {
    // The server accepted the passkey, so a wrap that will not open means this device's PRF
    // output differs from the one it was enrolled with: synced passkeys need not agree
    // (docs/knowledge/webauthn-prf.md). The generic copy blamed a passphrase.
    if (error instanceof VaultError && error.code === 'unreadable') {
      throw new PasskeyPrfError(PASSKEY_DERIVES_ANOTHER_KEY);
    }
    throw error;
  });
  return openSession({
    account,
    mode: 'passkey',
    vaultCreatedAt: status.createdAt,
    unlockVersion: status.unlockVersion,
    encKey,
    wrappedDek,
    vault,
    api,
    idbFactory,
  });
};

/**
 * What a change to an open session is handed. `isCurrent` is asked before each step after the
 * first, so a session the tab closed meanwhile prompts and writes nothing more; every write names
 * the session's account, so a session another tab replaced is refused by the Worker.
 */
type SessionChange = {
  readonly currentSession: UnlockedVaultSession;
  readonly isCurrent: () => boolean;
  readonly api?: VaultApiClient;
};

/** Adding a passkey and switching to one share registration + DEK rewrap, with explicit server intent. */
const wrapUnderNewPasskey = async (
  { currentSession, isCurrent, api = vaultApi }: SessionChange,
  intent: 'add' | 'switch-to-passkey',
): Promise<
  | {
      readonly outcome: 'wrapped';
      readonly encKey: CryptoKey;
      readonly wrappedDek: string;
      readonly passkeyId: string;
      readonly name: string;
      readonly unlockVersion: number;
    }
  | SessionEnded
> => {
  const { userId } = currentSession;
  const passkey = await registerPrfPasskey(userId, 'session');
  // An ended session leaves the provisional passkey: what ended it took the cookie that could delete it.
  if (!isCurrent()) return SESSION_ENDED;
  const encKey = await derivePasskeyKey(userId, passkey, 'session');
  const wrappedDek = await rewrapDek(currentSession, { encKey }, currentSession.wrappedDek);
  if (!isCurrent()) return SESSION_ENDED;

  let finalized: { readonly unlockVersion: number };
  try {
    finalized = await api.forAccount(userId).finalizePasskeyUnlock({
      isNewVault: false,
      intent,
      expectedVaultCreatedAt: currentSession.vaultCreatedAt,
      credentialId: passkey.credentialId,
      wrappedDek,
    });
  } catch (err) {
    return discardProvisionalPasskey({
      userId,
      passkeyId: passkey.rowId,
      cause: err,
      context: 'session',
      isFinalizing: true,
    });
  }
  if (!isCurrent()) return SESSION_ENDED;
  const name = await nameNewPasskey(userId, passkey.rowId);
  // The tab may have signed out or moved to another account while the name was being written.
  if (!isCurrent()) return SESSION_ENDED;
  return {
    outcome: 'wrapped',
    encKey,
    wrappedDek,
    passkeyId: passkey.rowId,
    name,
    unlockVersion: finalized.unlockVersion,
  };
};

export const addPasskeyToSession = async (
  change: SessionChange,
): Promise<
  | {
      readonly outcome: 'added';
      /** The row id and the automatic name it already carries, for the dialog that offers a better one. */
      readonly passkeyId: string;
      readonly name: string;
    }
  | SessionEnded
> => {
  // Not a mode switch: the server rejects `intent: 'add'` unless the vault is still in passkey mode
  // with the exact `created_at` generation this session unlocked.
  if (change.currentSession.mode !== 'passkey') {
    throw new PasskeyPrfError(
      'This account is in password mode; use switchModeToPasskey to change mode, not addPasskeyToSession',
    );
  }

  const wrapped = await wrapUnderNewPasskey(change, 'add');
  if (wrapped.outcome === 'ended') return wrapped;
  return { outcome: 'added', passkeyId: wrapped.passkeyId, name: wrapped.name };
};

/** One of this account's passkeys, as Settings lists it. */
export type AccountPasskey = {
  /** Better Auth's row id, which `renamePasskey` takes. */
  readonly id: string;
  /** The WebAuthn credential id, which `removePasskey` takes. */
  readonly credentialId: string;
  /** What the passkey was named when it was added; most are not named. */
  readonly name: string | null;
  /** Epoch ms. */
  readonly addedAt: number;
};

/** This account's passkeys, oldest first. A passkey the Worker lists is not necessarily one that signs in; see `removePasskey`. */
export const listPasskeys = async (userId: string): Promise<readonly AccountPasskey[]> => {
  const res = await listPasskeyAuthenticators(userId);
  if (res.error || !res.data) {
    const code = res.error && 'code' in res.error ? res.error.code : undefined;
    if (code === 'ACCOUNT_MISMATCH') {
      throw new VaultApiError(code, res.error?.message ?? code, 403);
    }
    throw new UnlockError('Your passkeys could not be listed. Reload the page to try again.');
  }
  return res.data
    .map(({ id, credentialID, name, createdAt }) => ({
      id,
      credentialId: credentialID,
      name: name?.trim() || null,
      // Typed `Date` by Better Auth, but a JSON response carries a string; `new Date` reads either.
      // biome-ignore lint/plugin/no-date: Better Auth types a passkey's createdAt as Date; a JSON response carries it as a string.
      addedAt: new Date(createdAt).getTime(),
    }))
    .toSorted((a, b) => a.addedAt - b.addedAt);
};

/** The name goes in our own row; the Worker refuses a longer one and one that is not this account's. */
export const renamePasskey = async ({
  userId,
  passkeyId,
  name,
}: {
  readonly userId: string;
  readonly passkeyId: string;
  readonly name: string;
}): Promise<void> => {
  const res = await renamePasskeyAuthenticator({
    userId,
    passkeyId,
    name: normalizePasskeyName(name),
  });
  if (!res.error) return;
  const code = 'code' in res.error ? res.error.code : undefined;
  if (code === 'ACCOUNT_MISMATCH') throw new VaultApiError(code, res.error.message ?? code, 403);
  throw new UnlockError('That name could not be saved. Try again.');
};

/**
 * A passkey is never left nameless, so the list can tell them apart: it gets this browser's name as
 * soon as it can sign in. A failure leaves it nameless for **Rename**, which is rare and harmless.
 */
const nameNewPasskey = async (userId: string, passkeyId: string): Promise<string> => {
  const name = automaticPasskeyName();
  if (passkeyId) await renamePasskey({ userId, passkeyId, name }).catch(() => {});
  return name;
};

/**
 * The Worker deletes the passkey with its wrap and keeps the last one that can sign in, bumping
 * `unlock_version` so revoked browsers can never revive cached keys. Returns the new `unlockVersion`
 * so the calling browser refreshes its own IndexedDB stamp and stays logged in across reloads.
 */
export const removePasskey = async ({
  userId,
  credentialId,
  api = vaultApi,
}: {
  readonly userId: string;
  readonly credentialId: string;
  readonly api?: VaultApiClient;
}): Promise<number> => {
  try {
    return (await api.forAccount(userId).removePasskey(credentialId)).unlockVersion;
  } catch (error) {
    if (error instanceof VaultApiError && error.code === 'CONFLICT') {
      throw new UnlockError(
        'This is the only passkey that can log in. Add another before you remove it.',
      );
    }
    if (error instanceof VaultApiError && error.code === 'NOT_FOUND') {
      throw new UnlockError('That passkey is already gone.');
    }
    throw error;
  }
};

/** The session as it opens after the switch, over the same store. */
type ModeSwitched = { readonly outcome: 'switched'; readonly session: UnlockedVaultSession };

export const switchModeToPassword = async ({
  currentSession,
  isCurrent,
  password,
  api = vaultApi,
}: SessionChange & { readonly password: string }): Promise<ModeSwitched | SessionEnded> => {
  refuseShortPassword(password);

  const newKeys = await deriveAccountKeys({ email: currentSession.email, password });
  const newWrappedDek = await rewrapDek(currentSession, newKeys, currentSession.wrappedDek);
  if (!isCurrent()) return SESSION_ENDED;

  const finalized = await api.forAccount(currentSession.userId).finalizePasswordUnlock({
    isNewVault: false,
    wrappedDek: newWrappedDek,
    authValue: newKeys.authValue,
  });
  if (!isCurrent()) return SESSION_ENDED;

  return {
    outcome: 'switched',
    session: {
      ...currentSession,
      mode: 'password',
      unlockVersion: finalized.unlockVersion,
      encKey: newKeys.encKey,
      wrappedDek: newWrappedDek,
    },
  };
};

/** The session as it opens after the change: the same DEK, the same store, the new password's keys. */
type PasswordChanged = { readonly outcome: 'changed'; readonly session: UnlockedVaultSession };

/**
 * The DEK stays, so no record is re-encrypted: it is unwrapped under this device's active wrap key
 * (which may be a paired browser's local key as well as a password-derived key) and wrapped under
 * the new password's keys. The Worker verifies `currentAuthValue`, updates the credential and wrap
 * in one batch, bumps `unlock_version`, and signs every other device out.
 */
export const changePasswordOfSession = async ({
  currentSession,
  isCurrent,
  currentPassword,
  newPassword,
  api = vaultApi,
}: SessionChange & {
  readonly currentPassword: string;
  readonly newPassword: string;
}): Promise<PasswordChanged | SessionEnded> => {
  if (currentSession.mode !== 'password') {
    throw new UnlockError('This account signs in with a passkey, so it has no password to change.');
  }
  refuseShortPassword(newPassword);

  const { email, userId } = currentSession;
  const currentKeys = await deriveAccountKeys({ email, password: currentPassword });
  const newKeys = await deriveAccountKeys({ email, password: newPassword });
  if (!isCurrent()) return SESSION_ENDED;

  const wrappedDek = await rewrapDek(currentSession, newKeys, currentSession.wrappedDek);
  let changed: { readonly unlockVersion: number };
  try {
    changed = await api.forAccount(userId).changePassword({
      currentAuthValue: currentKeys.authValue,
      newAuthValue: newKeys.authValue,
      wrappedDek,
    });
  } catch (error) {
    if (error instanceof VaultApiError && error.code === 'WRONG_PASSWORD') {
      throw new WrongPasswordError();
    }
    if (error instanceof VaultApiError && error.code === 'CONFLICT') {
      throw new UnlockError(
        'Your password was changed somewhere else a moment ago. Reload this page and try again.',
      );
    }
    throw error;
  }
  if (!isCurrent()) return SESSION_ENDED;

  return {
    outcome: 'changed',
    session: {
      ...currentSession,
      unlockVersion: changed.unlockVersion,
      encKey: newKeys.encKey,
      wrappedDek,
    },
  };
};

export const switchModeToPasskey = async (
  change: SessionChange,
): Promise<ModeSwitched | SessionEnded> => {
  const wrapped = await wrapUnderNewPasskey(change, 'switch-to-passkey');
  if (wrapped.outcome === 'ended') return wrapped;
  return {
    outcome: 'switched',
    session: {
      ...change.currentSession,
      mode: 'passkey',
      unlockVersion: wrapped.unlockVersion,
      encKey: wrapped.encKey,
      wrappedDek: wrapped.wrappedDek,
    },
  };
};

/**
 * The server refuses to change how a vault opens from a session older than a day, so a stolen
 * cookie cannot plant a credential of its own. Better Auth's passkey registration and our own
 * routes both say so as `SESSION_NOT_FRESH`.
 */
export const needsFreshSession = (error: unknown): boolean =>
  error instanceof VaultApiError && error.code === 'SESSION_NOT_FRESH';

const signInAgain = async (
  { mode, email }: UnlockedVaultSession,
  password: string | undefined,
): Promise<VaultAccount> => {
  if (mode === 'passkey') {
    const res = await authSignInPasskey();
    if (res.error || !res.data) {
      throw new PasskeyPrfError(res.error?.message || 'Logging in with the passkey failed.');
    }
    return accountOf(res.data.user);
  }
  if (password === undefined || password === '') {
    throw new UnlockError('Enter your current password.');
  }
  const keys = await deriveAccountKeys({ email, password });
  const res = await authSignInPassword(email, keys.authValue);
  if (res.error) throw new UnlockError('That is not your current password.');
  return accountOf(res.data.user);
};

/**
 * A new sign-in by the vault's own method, which gives the server a fresh session; the keys this
 * tab holds are untouched. With a session open, the passkey prompt offers only this account's
 * passkeys; the account is checked anyway.
 */
export const confirmIdentity = async ({
  currentSession,
  password,
}: {
  readonly currentSession: UnlockedVaultSession;
  readonly password?: string;
}): Promise<void> => {
  const { userId } = await signInAgain(currentSession, password);
  if (userId !== currentSession.userId) {
    throw new UnlockError('That logged in to a different account.');
  }
};

/** Pre-v2 passkey stamp (`passkey:<sorted ids>`), accepted once on resume and upgraded in place. */
export const legacyPasskeyStamp = (
  status: Extract<UnlockStatusV2Response, { readonly mode: 'passkey' }>,
): string =>
  `passkey:${status.passkeys
    .map(p => p.passkeyId)
    .sort()
    .join(',')}`;

/** The server's view of the vault as one string; notices reset, mode switch, passkey removal, or password change. */
export const vaultStamp = (status: UnlockStatusV2Response): string => {
  switch (status.mode) {
    case null:
      return 'none';
    case 'password':
      return `password:${status.updatedAt}`;
    case 'passkey':
      return `passkey:v2:${status.createdAt}:${status.unlockVersion}`;
  }
};

/**
 * What `VaultProvider` persists after an unlock; `null` if the server now describes a different
 * vault generation or mode so a stale DEK is never stamped under a newer vault.
 */
export const unlockKeysOf = async (
  session: UnlockedVaultSession,
  api: VaultApiClient = vaultApi,
): Promise<UnlockKeys | null> => {
  const status = await api.forAccount(session.userId).getUnlockStatus();
  if (
    status.mode !== session.mode ||
    status.createdAt !== session.vaultCreatedAt ||
    status.unlockVersion !== session.unlockVersion
  ) {
    return null;
  }
  return {
    userId: session.userId,
    mode: session.mode,
    encKey: session.encKey,
    wrappedDek: session.wrappedDek,
    stamp: vaultStamp(status),
  };
};

/**
 * Reopen with persisted keys if the server still describes the vault they were saved against; stale
 * keys are forgotten. The stamp waits for the session, a round trip of its own, because it is asked
 * for the account the session names: refused if another sign-in has replaced the cookie since, and
 * a stamp that could not be read resumes nothing but forgets nothing either.
 */
export const resumeSession = async ({
  api = vaultApi,
  idbFactory,
}: {
  readonly api?: VaultApiClient;
  readonly idbFactory?: IDBFactory;
} = {}): Promise<UnlockedVaultSession | null> => {
  const user = (await getSession())?.data?.user;
  if (!user) return null;

  const [status, keys] = await Promise.all([
    api
      .forAccount(user.id)
      .getUnlockStatus()
      .catch(() => null),
    loadUnlockKeys(user.id, idbFactory),
  ]);
  if (status === null || keys === null) return null;

  const expectedStamp = vaultStamp(status);
  const isLegacyPasskeyMatch =
    status.mode === 'passkey' &&
    keys.stamp !== expectedStamp &&
    keys.stamp === legacyPasskeyStamp(status);

  if (status.mode === null || (keys.stamp !== expectedStamp && !isLegacyPasskeyMatch)) {
    await forgetUnlockKeys(user.id, idbFactory);
    return null;
  }

  if (isLegacyPasskeyMatch) {
    await saveUnlockKeys({ ...keys, stamp: expectedStamp }, idbFactory).catch(() => {});
  }

  const vault = await openVault({ encKey: keys.encKey }, keys.wrappedDek);
  const accountApi = api.forAccount(user.id);
  const store = await openDeviceRecordStore({
    userId: user.id,
    vault,
    api: accountApi,
    idbFactory,
  });
  const files = createFileStore({ vault, api: accountApi });
  return {
    ...keys,
    email: user.email,
    vaultCreatedAt: status.createdAt,
    unlockVersion: status.unlockVersion,
    vault,
    store,
    files,
  };
};

export const resetVaultAccount = async (
  userId: string,
  api: VaultApiClient = vaultApi,
): Promise<void> => {
  await api.forAccount(userId).resetVault();
};

/**
 * Deletes the account on the server, then forgets what this device keeps for it. The session dies
 * with the account (the response expires its cookies), so there is no Better Auth sign-out to make:
 * it would be refused. Needs a fresh session; `needsFreshSession` recognises the refusal. Once the
 * server has answered the account is gone, so a device that cannot forget is not an error: the
 * leftovers belong to a user id no sign-in will ever have again.
 */
export const deleteAccount = async (
  userId: string,
  {
    api = vaultApi,
    idbFactory,
  }: { readonly api?: VaultApiClient; readonly idbFactory?: IDBFactory } = {},
): Promise<void> => {
  await api.forAccount(userId).deleteAccount();
  await Promise.allSettled([
    forgetUnlockKeys(userId, idbFactory),
    forgetRevisionMarks(userId, idbFactory),
  ]);
};
