import 'fake-indexeddb/auto';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { deriveAccountKeys } from '@yozz.app/vault';
import type { UnlockStatusV2Response } from '@yozz.app/vault-contract/unlock';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountVaultApi, VaultApiClient } from './api';
import { AUTHENTICATOR_LACKS_PRF } from './passkey-prf';
import { createIndexedDbRevisionMarks } from './revision-marks';
import { vaultFailureOf } from './screen-policy';
import {
  AlreadyEnrolledError,
  addPasskeyToSession,
  changePasswordOfSession,
  confirmIdentity,
  createPasskeyVault,
  createPasswordVault,
  deleteAccount,
  legacyPasskeyStamp,
  listPasskeys,
  loginWithPasskey,
  loginWithPassword,
  needsFreshSession,
  PASSKEY_DERIVES_ANOTHER_KEY,
  PasskeyAlreadyRegisteredError,
  removePasskey,
  renamePasskey,
  resumeSession,
  switchModeToPasskey,
  switchModeToPassword,
  type UnlockedVaultSession,
  unlockKeysOf,
  vaultStamp,
  WrongPasswordError,
} from './unlock';
import { loadUnlockKeys, saveUnlockKeys } from './unlock-keys';

const mocks = vi.hoisted(() => ({
  signInEmail: vi.fn(),
  signInPasskey: vi.fn(),
  addPasskey: vi.fn(),
  deletePasskey: vi.fn(),
  listPasskeys: vi.fn(),
  renamePasskey: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('./auth-client', () => ({
  signInWithPassword: mocks.signInEmail,
  signInWithPasskey: mocks.signInPasskey,
  addPasskeyAuthenticator: mocks.addPasskey,
  deletePasskeyAuthenticator: mocks.deletePasskey,
  listPasskeyAuthenticators: mocks.listPasskeys,
  renamePasskeyAuthenticator: mocks.renamePasskey,
  getSession: mocks.getSession,
}));

vi.mock('./passkey-prf', async importOriginal => {
  const actual = await importOriginal<typeof import('./passkey-prf')>();
  return {
    ...actual,
    checkPasskeyPrfCapability: vi.fn().mockResolvedValue('supported'),
  };
});

const ALICE = { userId: 'user-123', email: 'alice@example.com' };
const BOB = { userId: 'user-bob', email: 'bob@example.com' };
/** As Better Auth answers a sign-in or a session read. */
const userOf = ({ userId, email }: typeof ALICE) => ({ id: userId, email });

type AccountCall = keyof AccountVaultApi;

/**
 * The Worker as one browser sees it: a vault per account, and one cookie naming whoever signed in
 * last, in any tab. A client named for anyone else is refused, as the Worker refuses it.
 */
const createMockWorker = () => {
  let cookie: typeof ALICE | null = ALICE;
  const afterAnswers = new Map<AccountCall, () => void>();

  const createVault = (account: typeof ALICE): AccountVaultApi => {
    let mode: 'password' | 'passkey' | null = null;
    let wrappedDek = '';
    let authValue = '';
    /** The server's clock for the vault row: `createdAt` changes only on a fresh vault, `updatedAt` on every change. */
    let createdAt = 1000;
    let updatedAt = 1000;
    let unlockVersion = 1;
    const passkeyWraps = new Map<string, string>();

    const answer = async <T>(call: AccountCall, run: () => T): Promise<T> => {
      if (cookie?.userId !== account.userId) {
        throw new VaultApiError('ACCOUNT_MISMATCH', 'Signed in to another account', 403);
      }
      const result = run();
      afterAnswers.get(call)?.();
      afterAnswers.delete(call);
      return result;
    };

    return {
      get: vi.fn(async () => answer('get', () => null)),
      list: vi.fn(() => (async function* () {})()),
      put: vi.fn(async () => answer('put', () => undefined)),
      remove: vi.fn(async () => answer('remove', () => undefined)),
      putFile: vi.fn(async () => answer('putFile', () => undefined)),
      getFile: vi.fn(async () => answer('getFile', () => null)),
      listFiles: vi.fn(async () =>
        answer('listFiles', () => ({ files: [], nextCursor: null, usedBytes: 0, capBytes: 1 })),
      ),
      removeFile: vi.fn(async () => answer('removeFile', () => undefined)),
      getUnlockStatus: vi.fn(async () =>
        answer('getUnlockStatus', (): UnlockStatusV2Response => {
          if (mode === 'password') {
            return { mode: 'password', wrappedDek, createdAt, updatedAt, unlockVersion };
          }
          if (mode === 'passkey') {
            return {
              mode: 'passkey',
              passkeys: [...passkeyWraps.keys()].map(passkeyId => ({ passkeyId, createdAt: 1000 })),
              createdAt,
              unlockVersion,
            };
          }
          return { mode: null };
        }),
      ),
      getPasskeyWrap: vi.fn(async (credentialId: string) =>
        answer('getPasskeyWrap', () => {
          // The wrap is stored under the WebAuthn credential id, so Better Auth's row id must fail.
          const wrap = passkeyWraps.get(credentialId);
          if (!wrap) throw new Error(`no wrap for credential ${credentialId}`);
          return wrap;
        }),
      ),
      finalizePasswordUnlock: vi.fn(
        async (input: { isNewVault: boolean; wrappedDek: string; authValue: string }) =>
          answer('finalizePasswordUnlock', () => {
            if (input.isNewVault && mode !== null) throw new Error('409 CONFLICT');
            if (input.isNewVault) {
              createdAt += 100;
              unlockVersion = 1;
            } else {
              unlockVersion += 1;
            }
            mode = 'password';
            wrappedDek = input.wrappedDek;
            authValue = input.authValue;
            updatedAt += 1;
            passkeyWraps.clear();
            return { ok: true as const, createdAt, updatedAt, unlockVersion };
          }),
      ),
      changePassword: vi.fn(
        async (input: { currentAuthValue: string; newAuthValue: string; wrappedDek: string }) =>
          answer('changePassword', () => {
            if (mode !== 'password') throw new VaultApiError('INVALID_MODE', 'Not a password', 403);
            if (input.currentAuthValue !== authValue) {
              throw new VaultApiError('WRONG_PASSWORD', 'Not the current password', 403);
            }
            authValue = input.newAuthValue;
            wrappedDek = input.wrappedDek;
            updatedAt += 1;
            unlockVersion += 1;
            return { ok: true as const, createdAt, updatedAt, unlockVersion };
          }),
      ),
      finalizePasskeyUnlock: vi.fn(
        async (input: {
          isNewVault: boolean;
          intent?: 'create' | 'add' | 'switch-to-passkey';
          expectedVaultCreatedAt?: number;
          credentialId: string;
          wrappedDek: string;
        }) =>
          answer('finalizePasskeyUnlock', () => {
            if (input.isNewVault && mode !== null) throw new Error('409 CONFLICT');
            if (
              input.intent === 'add' &&
              (mode !== 'passkey' || input.expectedVaultCreatedAt !== createdAt)
            ) {
              throw new VaultApiError('CONFLICT', 'Vault changed', 409);
            }
            if (
              input.intent === 'switch-to-passkey' &&
              (mode !== 'password' || input.expectedVaultCreatedAt !== createdAt)
            ) {
              throw new VaultApiError('CONFLICT', 'Vault changed', 409);
            }
            if (input.isNewVault) {
              createdAt += 100;
              unlockVersion = 1;
            } else if (input.intent === 'switch-to-passkey' || mode === 'password') {
              unlockVersion += 1;
            }
            mode = 'passkey';
            wrappedDek = input.wrappedDek;
            updatedAt += 1;
            passkeyWraps.set(input.credentialId, input.wrappedDek);
            return { ok: true as const, createdAt, updatedAt, unlockVersion };
          }),
      ),
      removePasskey: vi.fn(async (credentialId: string) =>
        answer('removePasskey', () => {
          if (!passkeyWraps.has(credentialId)) {
            throw new VaultApiError('NOT_FOUND', 'Passkey not found', 404);
          }
          if (passkeyWraps.size === 1) {
            throw new VaultApiError('CONFLICT', 'The last passkey that can sign in', 409);
          }
          passkeyWraps.delete(credentialId);
          unlockVersion += 1;
          return { ok: true as const, unlockVersion };
        }),
      ),
      resetVault: vi.fn(async () =>
        answer('resetVault', () => {
          mode = null;
          wrappedDek = '';
          passkeyWraps.clear();
        }),
      ),
      // The unlock flows never reach the CLI keys; `cli-keys.test.ts` drives them.
      createCliKey: vi.fn(async () => {
        throw new Error('not modelled');
      }),
      listCliKeys: vi.fn(async () => answer('listCliKeys', () => [])),
      revokeCliKey: vi.fn(async () => answer('revokeCliKey', () => undefined)),
      createPairing: vi.fn(async () => {
        throw new Error('not modelled');
      }),
      getPairingStatus: vi.fn(async () => {
        throw new Error('not modelled');
      }),
      approvePairing: vi.fn(async () => {
        throw new Error('not modelled');
      }),
      rejectPairing: vi.fn(async () => {
        throw new Error('not modelled');
      }),
      cancelPairing: vi.fn(async () => {
        throw new Error('not modelled');
      }),
      deleteAccount: vi.fn(async () =>
        answer('deleteAccount', () => {
          mode = null;
          wrappedDek = '';
          passkeyWraps.clear();
        }),
      ),
    };
  };

  const vaults = new Map([ALICE, BOB].map(account => [account.userId, createVault(account)]));
  const vaultOf = (userId: string): AccountVaultApi => {
    const vault = vaults.get(userId);
    if (vault === undefined) throw new Error(`no account ${userId}`);
    return vault;
  };

  return {
    api: { forAccount: vi.fn(vaultOf) } satisfies VaultApiClient,
    /** The same client `api.forAccount` hands out, without counting as a call to it. */
    vaultOf,
    signInAs: (account: typeof ALICE | null) => {
      cookie = account;
    },
    /** What `getSession` reads: the cookie, as it is now. */
    session: () => ({ data: cookie === null ? null : { user: userOf(cookie) } }),
    /** Runs `effect` once, right after the server answers the next `call`. */
    afterAnswer: (call: AccountCall, effect: () => void) => {
      afterAnswers.set(call, effect);
    },
  };
};

/** Two ceremonies: `create()` reports `enabled`, then a `get()` pinned to that credential produces the bytes. */
const mockPrfAssertion = (expectedCredentialId: string, prfBytes: Uint8Array) => {
  const get = vi.fn(async (options: CredentialRequestOptions) => {
    const allow = options.publicKey?.allowCredentials ?? [];
    expect(allow).toHaveLength(1);
    expect(new Uint8Array(allow[0]?.id as ArrayBuffer).toBase64({ alphabet: 'base64url' })).toBe(
      expectedCredentialId,
    );
    return {
      getClientExtensionResults: () => ({ prf: { results: { first: prfBytes.buffer } } }),
    } as unknown as Credential;
  });
  vi.stubGlobal('navigator', { credentials: { get } });
  return get;
};

describe('Vault unlock and session orchestration', () => {
  let idbFactory: IDBFactory;
  let worker: ReturnType<typeof createMockWorker>;
  let api: VaultApiClient;
  let alice: AccountVaultApi;

  beforeEach(() => {
    idbFactory = new IDBFactory();
    worker = createMockWorker();
    api = worker.api;
    alice = worker.vaultOf(ALICE.userId);
    vi.clearAllMocks();
    mocks.renamePasskey.mockResolvedValue({ data: {}, error: null });

    mocks.getSession.mockImplementation(async () => worker.session());
    mocks.signInEmail.mockImplementation(async (email: string) => {
      const account = email === BOB.email ? BOB : ALICE;
      worker.signInAs(account);
      return { data: { user: userOf(account) }, error: null };
    });
  });

  it('creates and unlocks a password vault from the password alone', async () => {
    const session = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });

    expect(session.userId).toBe('user-123');
    expect(session.email).toBe('alice@example.com');
    expect(session.mode).toBe('password');
    expect(session.isNewVault).toBe(true);
    expect(session.wrappedDek.length).toBeGreaterThan(0);
    // Credential and mode are finalised in one call carrying `authValue`; `/api/auth/set-password` is not mounted.
    expect(alice.finalizePasswordUnlock).toHaveBeenCalledTimes(1);
    const [sent] = vi.mocked(alice.finalizePasswordUnlock).mock.calls[0] ?? [];
    expect(sent?.isNewVault).toBe(true);
    expect(sent?.wrappedDek).toBe(session.wrappedDek);
    expect(sent?.authValue).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    // Only the derived authValue leaves the browser.
    expect(sent?.authValue).not.toBe('password123456');

    const loginSession = await loginWithPassword({
      email: 'alice@example.com',
      password: 'password123456',
      api,
      idbFactory,
    });

    expect(loginSession.userId).toBe('user-123');
    expect(loginSession.mode).toBe('password');
    expect(loginSession.isNewVault).toBeUndefined();

    session.store.close();
    loginSession.store.close();
  });

  it('creates and unlocks passkey vault with PRF extension', async () => {
    const dummyPrfBytes = new Uint8Array(32).fill(99);
    // The real Better Auth shape: `data` is the passkey row, the WebAuthn half is under `webauthn`,
    // and registration reports `enabled` with no results.
    mocks.addPasskey.mockResolvedValue({
      data: { id: 'pk-row-id' },
      webauthn: {
        response: { id: 'pk-registered-id' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });
    const prfGet = mockPrfAssertion('pk-registered-id', dummyPrfBytes);

    const session = await createPasskeyVault({
      account: ALICE,
      api,
      idbFactory,
    });

    expect(session.mode).toBe('passkey');
    expect(session.isNewVault).toBe(true);
    expect(prfGet).toHaveBeenCalledTimes(1);
    // The first passkey is named too, by the row id (not the credential id), once it can sign in.
    expect(mocks.renamePasskey).toHaveBeenCalledWith({
      userId: 'user-123',
      passkeyId: 'pk-row-id',
      name: 'Passkey',
    });
    expect(alice.finalizePasskeyUnlock).toHaveBeenCalledWith({
      isNewVault: true,
      intent: 'create',
      credentialId: 'pk-registered-id',
      wrappedDek: session.wrappedDek,
    });

    mocks.signInPasskey.mockResolvedValue({
      data: { session: {}, user: userOf(ALICE) },
      webauthn: {
        response: { id: 'pk-registered-id' },
        clientExtensionResults: {
          prf: {
            results: { first: dummyPrfBytes.buffer },
          },
        },
      },
    });

    const loginSession = await loginWithPasskey({
      api,
      idbFactory,
    });

    expect(loginSession.mode).toBe('passkey');
    expect(loginSession.userId).toBe('user-123');
    expect(loginSession.isNewVault).toBeUndefined();

    session.store.close();
    loginSession.store.close();
  });

  describe('a login another tab signs in under', () => {
    const RECORD = { type: 'account', naturalKey: 'imap.example.com', plaintext: 'Alice’s' };

    /** Alice's keys are this tab's whatever the cookie says now, so its writes must reach Alice only. */
    const expectBoundToAlice = async (session: Awaited<ReturnType<typeof loginWithPassword>>) => {
      expect(session).toMatchObject({ userId: ALICE.userId, email: ALICE.email });
      await expect(session.store.put(RECORD)).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });
      expect(api.forAccount).not.toHaveBeenCalledWith(BOB.userId);
      session.store.close();
    };

    it('opens a password login for the account that signed in, not the cookie’s', async () => {
      (
        await createPasswordVault({ account: ALICE, password: 'password123456', api, idbFactory })
      ).store.close();
      vi.mocked(api.forAccount).mockClear();
      worker.afterAnswer('getUnlockStatus', () => worker.signInAs(BOB));

      await expectBoundToAlice(
        await loginWithPassword({
          email: ALICE.email,
          password: 'password123456',
          api,
          idbFactory,
        }),
      );
    });

    it('opens a passkey login for the account that signed in, not the cookie’s', async () => {
      const prfBytes = new Uint8Array(32).fill(42);
      mocks.addPasskey.mockResolvedValue({
        data: { id: 'pk-row-id' },
        webauthn: {
          response: { id: 'pk-registered-id' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-registered-id', prfBytes);
      (await createPasskeyVault({ account: ALICE, api, idbFactory })).store.close();
      vi.mocked(api.forAccount).mockClear();
      mocks.signInPasskey.mockImplementationOnce(async () => {
        worker.signInAs(ALICE);
        return {
          data: { session: {}, user: userOf(ALICE) },
          webauthn: {
            response: { id: 'pk-registered-id' },
            clientExtensionResults: { prf: { results: { first: prfBytes.buffer } } },
          },
        };
      });
      worker.afterAnswer('getPasskeyWrap', () => worker.signInAs(BOB));

      await expectBoundToAlice(await loginWithPasskey({ api, idbFactory }));
    });
  });

  it('says a synced passkey derived another key here, rather than blaming a passphrase', async () => {
    mocks.addPasskey.mockResolvedValue({
      data: { id: 'pk-row-id' },
      webauthn: {
        response: { id: 'pk-registered-id' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });
    mockPrfAssertion('pk-registered-id', new Uint8Array(32).fill(99));
    const enrolled = await createPasskeyVault({ account: ALICE, api, idbFactory });

    // The same credential on a second device: the server accepts it, the PRF output differs.
    mocks.signInPasskey.mockResolvedValue({
      data: { session: {}, user: userOf(ALICE) },
      webauthn: {
        response: { id: 'pk-registered-id' },
        clientExtensionResults: { prf: { results: { first: new Uint8Array(32).fill(7).buffer } } },
      },
    });
    await expect(loginWithPasskey({ api, idbFactory })).rejects.toThrow(
      PASSKEY_DERIVES_ANOTHER_KEY,
    );

    // A browser or authenticator that returns no PRF output at login is pointed to pairing, not a password.
    mocks.signInPasskey.mockResolvedValueOnce({
      data: { session: {}, user: userOf(ALICE) },
      webauthn: {
        response: { id: 'pk-registered-id' },
        clientExtensionResults: {},
      },
    });
    const loginErr = await loginWithPasskey({ api, idbFactory }).catch((err: unknown) => err);
    expect(loginErr).toBeInstanceOf(Error);
    expect((loginErr as Error).message).toContain('link this browser from Settings');
    expect((loginErr as Error).message).not.toContain('password');

    enrolled.store.close();
  });

  it('reports a provisional passkey it could not clean up, rather than only the cause', async () => {
    // Enrolment must fail and remove the credential; if that also fails, the caller has to be told.
    mocks.addPasskey.mockResolvedValue({
      data: { id: 'pk-row' },
      webauthn: {
        response: { id: 'pk-orphan' },
        clientExtensionResults: { prf: { enabled: false } },
      },
    });
    mocks.deletePasskey.mockResolvedValue({ error: { message: 'network down' } });

    await expect(createPasskeyVault({ account: ALICE, api, idbFactory })).rejects.toThrow(
      "Passkey setup didn't finish, and the unfinished passkey couldn't be removed. Delete the YOZZ passkey from your authenticator before trying again, or use a password.",
    );
    // The row id: `/passkey/delete-passkey` resolves `where: [{ field: 'id' }]`.
    expect(mocks.deletePasskey).toHaveBeenCalledWith({ userId: 'user-123', passkeyId: 'pk-row' });
  });

  it('refuses to create a second vault over an enrolled account, which would strand every record', async () => {
    // `createVault()` mints a fresh DEK, and the server cannot tell a new DEK from a rewrap.
    const pw = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });
    pw.store.close();

    mocks.addPasskey.mockResolvedValue({
      data: { id: 'pk-row-2' },
      webauthn: {
        response: { id: 'pk-cred-2' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });

    // Its own type, which the enrol screen takes as "log in instead".
    await expect(createPasskeyVault({ account: ALICE, api, idbFactory })).rejects.toBeInstanceOf(
      AlreadyEnrolledError,
    );
    // Before registering anything.
    expect(mocks.addPasskey).not.toHaveBeenCalled();
  });

  it('refuses addPasskeyToSession from a password session — that is a mode switch', async () => {
    // The finalisation nulls the password wrap; from a password session the next reload could not unlock.
    const pw = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });

    await expect(
      addPasskeyToSession({ currentSession: pw, isCurrent: () => true, api }),
    ).rejects.toThrow(/use switchModeToPasskey/);
    expect(mocks.addPasskey).not.toHaveBeenCalled();
    pw.store.close();
  });

  it('switches mode between password and passkey while re-wrapping DEK seamlessly', async () => {
    const dummyPrfBytes = new Uint8Array(32).fill(77);
    mocks.addPasskey.mockResolvedValue({
      data: { id: 'pk-switch-row-id' },
      webauthn: {
        response: { id: 'pk-switch-id' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });
    mockPrfAssertion('pk-switch-id', dummyPrfBytes);

    const pwSession = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });

    await pwSession.store.put({
      type: 'account',
      naturalKey: 'bank-acc',
      plaintext: 'Bank Details',
    });

    const toPasskey = await switchModeToPasskey({
      currentSession: pwSession,
      isCurrent: () => true,
      api,
    });
    if (toPasskey.outcome !== 'switched') throw new Error('the switch to a passkey ended');

    expect(toPasskey.session.mode).toBe('passkey');
    expect(alice.finalizePasskeyUnlock).toHaveBeenCalled();

    const toPassword = await switchModeToPassword({
      currentSession: toPasskey.session,
      isCurrent: () => true,
      password: 'newpassword456789',
      api,
    });
    if (toPassword.outcome !== 'switched') throw new Error('the switch to a password ended');

    expect(toPassword.session.mode).toBe('password');
    expect(alice.finalizePasswordUnlock).toHaveBeenCalled();

    pwSession.store.close();
  });

  it('names a passkey it adds to an open session, and hands back what it called it', async () => {
    mocks.addPasskey.mockResolvedValueOnce({
      data: { id: 'pk-first-row' },
      webauthn: {
        response: { id: 'firstcred123' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });
    mockPrfAssertion('firstcred123', new Uint8Array(32).fill(1));
    const session = await createPasskeyVault({ account: ALICE, api, idbFactory });
    mocks.renamePasskey.mockClear();

    mocks.addPasskey.mockResolvedValueOnce({
      data: { id: 'pk-second-row' },
      webauthn: {
        response: { id: 'secondcred12' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });
    mockPrfAssertion('secondcred12', new Uint8Array(32).fill(2));
    const added = await addPasskeyToSession({
      currentSession: session,
      isCurrent: () => true,
      api,
    });

    expect(added).toEqual({ outcome: 'added', passkeyId: 'pk-second-row', name: 'Passkey' });
    expect(mocks.renamePasskey).toHaveBeenCalledTimes(1);
    expect(mocks.renamePasskey).toHaveBeenCalledWith({
      userId: 'user-123',
      passkeyId: 'pk-second-row',
      name: 'Passkey',
    });
    session.store.close();
  });

  it.each([
    ['adding a passkey', 'add'],
    ['switching to a passkey', 'switch'],
  ] as const)(
    'reports the session as ended when it ended while %s was being named',
    async (_label, flow) => {
      let baseSession: UnlockedVaultSession;
      if (flow === 'add') {
        mocks.addPasskey.mockResolvedValueOnce({
          data: { id: 'pk-init' },
          webauthn: {
            response: { id: 'initcred1234' },
            clientExtensionResults: { prf: { enabled: true } },
          },
        });
        mockPrfAssertion('initcred1234', new Uint8Array(32).fill(3));
        baseSession = await createPasskeyVault({ account: ALICE, api, idbFactory });
      } else {
        baseSession = await createPasswordVault({
          account: ALICE,
          password: 'password123456',
          api,
          idbFactory,
        });
      }
      mocks.addPasskey.mockResolvedValue({
        data: { id: 'pk-row' },
        webauthn: {
          response: { id: 'oncecred1234' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('oncecred1234', new Uint8Array(32).fill(4));
      // The naming request is held; the tab moves to another account while it is pending.
      const naming = Promise.withResolvers<{ data: object; error: null }>();
      mocks.renamePasskey.mockReturnValue(naming.promise);
      mocks.renamePasskey.mockClear();
      let isCurrent = true;
      const change = { currentSession: baseSession, isCurrent: () => isCurrent, api };

      const outcome = flow === 'add' ? addPasskeyToSession(change) : switchModeToPasskey(change);
      await vi.waitFor(() => expect(mocks.renamePasskey).toHaveBeenCalled());
      isCurrent = false;
      naming.resolve({ data: {}, error: null });

      expect(await outcome).toEqual({ outcome: 'ended' });
      baseSession.store.close();
    },
  );

  it('adds the passkey even when the automatic name could not be saved', async () => {
    mocks.renamePasskey.mockRejectedValue(new Error('offline'));
    mocks.addPasskey.mockResolvedValue({
      data: { id: 'pk-row' },
      webauthn: {
        response: { id: 'oncecred1234' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });
    mockPrfAssertion('oncecred1234', new Uint8Array(32).fill(3));

    const session = await createPasskeyVault({ account: ALICE, api, idbFactory });

    expect(session.mode).toBe('passkey');
    session.store.close();
  });

  it('reports a refused passkey registration from an old session as the one that needs confirming', async () => {
    const pw = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });
    mocks.addPasskey.mockResolvedValue({
      data: null,
      error: { code: 'SESSION_NOT_FRESH', message: 'Session is not fresh', status: 403 },
    });

    const refused = await switchModeToPasskey({ currentSession: pw, isCurrent: () => true }).catch(
      (error: unknown) => error,
    );
    expect(needsFreshSession(refused)).toBe(true);
    // Refused before any authenticator prompt, so nothing provisional was created to clean up.
    expect(mocks.deletePasskey).not.toHaveBeenCalled();
    pw.store.close();
  });

  it('confirms identity by the vault’s own method, and only as the same account', async () => {
    const pw = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });
    mocks.signInEmail.mockClear();

    await confirmIdentity({ currentSession: pw, password: 'password123456' });
    expect(mocks.signInEmail).toHaveBeenCalledTimes(1);
    expect(mocks.signInEmail.mock.calls[0]?.[0]).toBe('alice@example.com');
    // The auth value, never the password itself, leaves the tab.
    expect(mocks.signInEmail.mock.calls[0]?.[1]).not.toBe('password123456');

    mocks.signInEmail.mockResolvedValueOnce({ error: { message: 'Invalid password' } });
    await expect(
      confirmIdentity({ currentSession: pw, password: 'wrong-password-1' }),
    ).rejects.toThrow(/not your current password/);

    const asPasskey = { ...pw, mode: 'passkey' as const };
    mocks.signInPasskey.mockResolvedValue({ data: { session: {}, user: userOf(ALICE) } });
    await confirmIdentity({ currentSession: asPasskey });
    expect(mocks.signInPasskey).toHaveBeenCalledTimes(1);

    // The chooser offered a passkey of Bob's.
    mocks.signInPasskey.mockResolvedValueOnce({ data: { session: {}, user: userOf(BOB) } });
    await expect(confirmIdentity({ currentSession: asPasskey })).rejects.toThrow(
      /different account/,
    );
    pw.store.close();
  });

  describe('a change to an open session', () => {
    const passwordSession = async () => {
      const session = await createPasswordVault({
        account: ALICE,
        password: 'password123456',
        api,
        idbFactory,
      });
      vi.mocked(alice.finalizePasswordUnlock).mockClear();
      return session;
    };

    const registersPasskey = () => ({
      data: { id: 'pk-row' },
      webauthn: {
        response: { id: 'pk-added-key' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });

    describe('changing the password', () => {
      const change = (
        pw: Awaited<ReturnType<typeof passwordSession>>,
        overrides: Partial<Parameters<typeof changePasswordOfSession>[0]> = {},
      ) =>
        changePasswordOfSession({
          currentSession: pw,
          isCurrent: () => true,
          currentPassword: 'password123456',
          newPassword: 'newpassword456789',
          api,
          ...overrides,
        });

      it('wraps the same DEK under the new password, so the new one opens it and the old one does not', async () => {
        const pw = await passwordSession();
        const changed = await change(pw);
        if (changed.outcome !== 'changed') throw new Error('the change ended');

        expect(changed.session.mode).toBe('password');
        expect(changed.session.wrappedDek).not.toBe(pw.wrappedDek);
        expect(changed.session.store).toBe(pw.store);

        const reopened = await loginWithPassword({
          email: ALICE.email,
          password: 'newpassword456789',
          api,
          idbFactory,
        });
        // Record ids come off the DEK: the same ids mean no record needs re-encrypting.
        expect(await reopened.vault.recordId('account', 'x')).toBe(
          await pw.vault.recordId('account', 'x'),
        );
        await expect(
          loginWithPassword({ email: ALICE.email, password: 'password123456', api, idbFactory }),
        ).rejects.toMatchObject({ name: 'VaultError', code: 'unreadable' });
        pw.store.close();
        reopened.store.close();
      });

      it('refuses a wrong current password via the server and maps WRONG_PASSWORD to WrongPasswordError', async () => {
        const pw = await passwordSession();

        await expect(change(pw, { currentPassword: 'not-the-password-1' })).rejects.toBeInstanceOf(
          WrongPasswordError,
        );
        expect(alice.changePassword).toHaveBeenCalledTimes(1);
        pw.store.close();
      });

      it('works on a paired password-mode browser whose wrappedDek uses a local random encKey', async () => {
        const pw = await passwordSession();
        // Simulate a paired password browser: same DEK wrapped under a random local AES-GCM key.
        const localEncKey = await crypto.subtle.generateKey(
          { name: 'AES-GCM', length: 256 },
          false,
          ['wrapKey', 'unwrapKey'],
        );
        const { rewrapDek } = await import('@yozz.app/vault');
        const localWrappedDek = await rewrapDek(pw, { encKey: localEncKey }, pw.wrappedDek);
        const pairedPw: UnlockedVaultSession = {
          ...pw,
          encKey: localEncKey,
          wrappedDek: localWrappedDek,
        };

        // Wrong current password is rejected by the server as WrongPasswordError.
        await expect(
          change(pairedPw, { currentPassword: 'wrong-password-123' }),
        ).rejects.toBeInstanceOf(WrongPasswordError);

        // Right current password succeeds and rewraps the same DEK under the new password!
        const changed = await change(pairedPw);
        if (changed.outcome !== 'changed') throw new Error('expected changed outcome');
        expect(changed.session.unlockVersion).toBe(pw.unlockVersion + 1);

        const reopened = await loginWithPassword({
          email: ALICE.email,
          password: 'newpassword456789',
          api,
          idbFactory,
        });
        expect(await reopened.vault.recordId('account', 'x')).toBe(
          await pw.vault.recordId('account', 'x'),
        );
        pw.store.close();
        reopened.store.close();
      });

      it('sends the current password’s authValue, which is what the server checks it by', async () => {
        const pw = await passwordSession();
        const keys = await deriveAccountKeys({ email: ALICE.email, password: 'password123456' });

        await change(pw);

        expect(alice.changePassword).toHaveBeenCalledWith(
          expect.objectContaining({ currentAuthValue: keys.authValue }),
        );
        pw.store.close();
      });

      it('hears the server say the current password is wrong, as the same thing', async () => {
        const pw = await passwordSession();
        vi.mocked(alice.changePassword).mockRejectedValueOnce(
          new VaultApiError('WRONG_PASSWORD', 'Not the current password', 403),
        );

        await expect(change(pw)).rejects.toBeInstanceOf(WrongPasswordError);
        pw.store.close();
      });

      it('says a password changed elsewhere first as that, not as a failed setup', async () => {
        const pw = await passwordSession();
        vi.mocked(alice.changePassword).mockRejectedValueOnce(
          new VaultApiError('CONFLICT', 'The password changed somewhere else first', 409),
        );

        await expect(change(pw)).rejects.toThrow(/changed somewhere else/);
        pw.store.close();
      });

      it('lets a stale session through to the confirmation, which asks for a fresh one', async () => {
        const pw = await passwordSession();
        vi.mocked(alice.changePassword).mockRejectedValueOnce(
          new VaultApiError('SESSION_NOT_FRESH', 'Sign in again', 403),
        );

        const refused = await change(pw).catch((error: unknown) => error);

        expect(needsFreshSession(refused)).toBe(true);
        pw.store.close();
      });

      it('refuses a short new password before deriving anything', async () => {
        const pw = await passwordSession();

        await expect(change(pw, { newPassword: 'short' })).rejects.toThrow(/at least 12/);
        expect(alice.changePassword).not.toHaveBeenCalled();
        pw.store.close();
      });

      it('writes nothing once the session ended under the key derivation', async () => {
        const pw = await passwordSession();
        let isOpen = true;

        const changing = change(pw, { isCurrent: () => isOpen });
        isOpen = false;

        expect(await changing).toEqual({ outcome: 'ended' });
        expect(alice.changePassword).not.toHaveBeenCalled();
        pw.store.close();
      });

      it('hands back no session once its own ended under the write', async () => {
        const pw = await passwordSession();
        let isOpen = true;
        vi.mocked(alice.changePassword).mockImplementationOnce(async () => {
          isOpen = false;
          return {
            ok: true as const,
            createdAt: pw.vaultCreatedAt,
            updatedAt: 2000,
            unlockVersion: 2,
          };
        });

        expect(await change(pw, { isCurrent: () => isOpen })).toEqual({ outcome: 'ended' });
        pw.store.close();
      });

      it('has no password to change for a passkey session', async () => {
        const pw = await passwordSession();

        await expect(change({ ...pw, mode: 'passkey' })).rejects.toThrow(/passkey/);
        expect(alice.changePassword).not.toHaveBeenCalled();
        pw.store.close();
      });

      it('resumes after a reload from the new wrap, because the saved keys carry the new stamp', async () => {
        const pw = await passwordSession();
        const changed = await change(pw);
        if (changed.outcome !== 'changed') throw new Error('the change ended');
        const changedKeys = await unlockKeysOf(changed.session, api);
        if (changedKeys === null) throw new Error('expected unlock keys');
        await saveUnlockKeys(changedKeys, idbFactory);
        pw.store.close();

        const resumed = await resumeSession({ api, idbFactory });

        expect(resumed?.wrappedDek).toBe(changed.session.wrappedDek);
        resumed?.store.close();
      });

      it('leaves a device that saved its keys before the change with nothing to resume from', async () => {
        const pw = await passwordSession();
        const pwKeys = await unlockKeysOf(pw, api);
        if (pwKeys === null) throw new Error('expected unlock keys');
        await saveUnlockKeys(pwKeys, idbFactory);
        await change(pw);
        pw.store.close();

        expect(await resumeSession({ api, idbFactory })).toBeNull();
        expect(await loadUnlockKeys(ALICE.userId, idbFactory)).toBeNull();
      });
    });

    it('names the session’s account on every write it makes', async () => {
      const pw = await passwordSession();
      mocks.addPasskey.mockResolvedValueOnce(registersPasskey());
      mockPrfAssertion('pk-added-key', new Uint8Array(32).fill(5));

      await switchModeToPasskey({ currentSession: pw, isCurrent: () => true, api });

      expect(mocks.addPasskey).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-123' }),
      );
      expect(new Set(vi.mocked(api.forAccount).mock.calls.flat())).toEqual(new Set(['user-123']));
      expect(alice.finalizePasskeyUnlock).toHaveBeenCalledTimes(1);
      pw.store.close();
    });

    it('reports a registration refused for another account’s session, and writes nothing', async () => {
      const pw = await passwordSession();
      mocks.addPasskey.mockResolvedValueOnce({
        data: null,
        error: { code: 'ACCOUNT_MISMATCH', message: 'Signed in to another account', status: 403 },
      });

      const refused = await switchModeToPasskey({
        currentSession: pw,
        isCurrent: () => true,
        api,
      }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(VaultApiError);
      expect(refused).toMatchObject({ code: 'ACCOUNT_MISMATCH' });
      expect(alice.finalizePasskeyUnlock).not.toHaveBeenCalled();
      pw.store.close();
    });

    it('writes nothing once the session ended under the key derivation', async () => {
      const pw = await passwordSession();
      let isOpen = true;

      const switching = switchModeToPassword({
        currentSession: pw,
        isCurrent: () => isOpen,
        password: 'newpassword456789',
        api,
      });
      // PBKDF2's 650,000 rounds are still running.
      isOpen = false;

      expect(await switching).toEqual({ outcome: 'ended' });
      expect(alice.finalizePasswordUnlock).not.toHaveBeenCalled();
      pw.store.close();
    });

    it('asks for no second passkey gesture once the session ended under the first', async () => {
      const pw = await passwordSession();
      let isOpen = true;
      mocks.addPasskey.mockImplementationOnce(async () => {
        isOpen = false;
        return registersPasskey();
      });
      const prfGet = mockPrfAssertion('pk-added-key', new Uint8Array(32).fill(5));

      expect(
        await switchModeToPasskey({ currentSession: pw, isCurrent: () => isOpen, api }),
      ).toEqual({ outcome: 'ended' });
      expect(prfGet).not.toHaveBeenCalled();
      expect(alice.finalizePasskeyUnlock).not.toHaveBeenCalled();
      pw.store.close();
    });

    it('hands back no session once its own ended under the finalisation', async () => {
      // Written for this account, which is right; the tab is showing the next session by now.
      const pw = await passwordSession();
      let isOpen = true;
      vi.mocked(alice.finalizePasswordUnlock).mockImplementationOnce(async () => {
        isOpen = false;
        return {
          ok: true as const,
          createdAt: pw.vaultCreatedAt,
          updatedAt: 2000,
          unlockVersion: 2,
        };
      });

      expect(
        await switchModeToPassword({
          currentSession: pw,
          isCurrent: () => isOpen,
          password: 'newpassword456789',
          api,
        }),
      ).toEqual({ outcome: 'ended' });
      pw.store.close();
    });
  });

  /** Alice's password vault, with the keys a reload resumes from saved on this device. */
  const savedPasswordVault = async () => {
    const created = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });
    const keys = await unlockKeysOf(created, api);
    if (keys === null) throw new Error('expected unlock keys');
    await saveUnlockKeys(keys, idbFactory);
    created.store.close();
    vi.mocked(api.forAccount).mockClear();
    vi.mocked(alice.getUnlockStatus).mockClear();
    return created;
  };

  it('resumes a reload, asking for the stamp of the account the session names', async () => {
    const created = await savedPasswordVault();

    const { promise: session, resolve } = Promise.withResolvers<unknown>();
    mocks.getSession.mockReturnValueOnce(session);
    const resuming = resumeSession({ api, idbFactory });
    // Until the session says whose it is, there is no account to ask for.
    expect(api.forAccount).not.toHaveBeenCalled();
    resolve(worker.session());

    const resumed = await resuming;
    expect(api.forAccount).toHaveBeenCalledWith('user-123');
    expect(alice.getUnlockStatus).toHaveBeenCalledTimes(1);
    expect(resumed?.userId).toBe('user-123');
    expect(resumed?.wrappedDek).toBe(created.wrappedDek);
    resumed?.store.close();
  });

  it('resumes nothing, and keeps the keys, when another tab signs in under the session read', async () => {
    await savedPasswordVault();
    mocks.getSession.mockImplementationOnce(async () => {
      const aliceSession = worker.session();
      worker.signInAs(BOB);
      return aliceSession;
    });

    expect(await resumeSession({ api, idbFactory })).toBeNull();
    expect(await loadUnlockKeys('user-123', idbFactory)).not.toBeNull();
  });

  it('keeps the keys when the stamp cannot be read, and forgets them once it has changed', async () => {
    const created = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });
    const keys = await unlockKeysOf(created, api);
    if (keys === null) throw new Error('expected unlock keys');
    await saveUnlockKeys(keys, idbFactory);
    created.store.close();

    vi.mocked(alice.getUnlockStatus).mockRejectedValueOnce(new Error('offline'));
    expect(await resumeSession({ api, idbFactory })).toBeNull();
    expect(await loadUnlockKeys('user-123', idbFactory)).not.toBeNull();

    await alice.resetVault();
    expect(await resumeSession({ api, idbFactory })).toBeNull();
    expect(await loadUnlockKeys('user-123', idbFactory)).toBeNull();
  });

  it('resumes nothing when signed out, and asks for no stamp', async () => {
    worker.signInAs(null);
    expect(await resumeSession({ api, idbFactory })).toBeNull();
    expect(api.forAccount).not.toHaveBeenCalled();
  });

  describe('vaultStamp v2 and legacy passkey migration', () => {
    it('keeps a passkey device signed in when another device adds a passkey', async () => {
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(11));
      const first = await createPasskeyVault({ account: ALICE, api, idbFactory });
      const keys = await unlockKeysOf(first, api);
      if (keys === null) throw new Error('expected unlock keys');
      expect(keys.stamp).toBe(`passkey:v2:${first.vaultCreatedAt}:${first.unlockVersion}`);
      await saveUnlockKeys(keys, idbFactory);

      // Adding a second passkey changes the passkey list but not `vault_account.created_at`.
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-2' },
        webauthn: {
          response: { id: 'pk-cred-0002' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(22));
      await addPasskeyToSession({ currentSession: first, isCurrent: () => true, api });
      first.store.close();

      const resumed = await resumeSession({ api, idbFactory });
      expect(resumed).not.toBeNull();
      expect(resumed?.vaultCreatedAt).toBe(first.vaultCreatedAt);
      resumed?.store.close();
    });

    it('accepts a legacy passkey stamp once on resume and upgrades it in place to v2', async () => {
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(33));
      const created = await createPasskeyVault({ account: ALICE, api, idbFactory });
      const status = await alice.getUnlockStatus();
      if (status.mode !== 'passkey') throw new Error('expected passkey status');
      const oldStamp = legacyPasskeyStamp(status);
      expect(oldStamp).toBe('passkey:pk-cred-0001');
      expect(vaultStamp(status)).toBe(`passkey:v2:${status.createdAt}:${status.unlockVersion}`);

      await saveUnlockKeys(
        {
          userId: ALICE.userId,
          mode: 'passkey',
          encKey: created.encKey,
          wrappedDek: created.wrappedDek,
          stamp: oldStamp,
        },
        idbFactory,
      );
      created.store.close();

      const resumed = await resumeSession({ api, idbFactory });
      expect(resumed).not.toBeNull();
      expect(resumed?.vaultCreatedAt).toBe(status.createdAt);
      expect(resumed?.unlockVersion).toBe(status.unlockVersion);
      resumed?.store.close();

      const upgraded = await loadUnlockKeys(ALICE.userId, idbFactory);
      expect(upgraded?.stamp).toBe(`passkey:v2:${status.createdAt}:${status.unlockVersion}`);
    });

    it('rejects resume after a vault reset gives a new passkey vault createdAt', async () => {
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(44));
      const first = await createPasskeyVault({ account: ALICE, api, idbFactory });
      const firstKeys = await unlockKeysOf(first, api);
      if (firstKeys === null) throw new Error('expected unlock keys');
      await saveUnlockKeys(firstKeys, idbFactory);
      first.store.close();

      await alice.resetVault();
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-2' },
        webauthn: {
          response: { id: 'pk-cred-0002' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(55));
      const second = await createPasskeyVault({ account: ALICE, api, idbFactory });
      expect(second.vaultCreatedAt).not.toBe(first.vaultCreatedAt);
      second.store.close();

      expect(await resumeSession({ api, idbFactory })).toBeNull();
      expect(await loadUnlockKeys(ALICE.userId, idbFactory)).toBeNull();
    });

    it('unlock_version bump on removePasskey blocks revival of old IDB keys on another browser while caller stays logged in', async () => {
      const revokedIdb = new IDBFactory();
      const callerIdb = new IDBFactory();

      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(11));
      const caller = await createPasskeyVault({ account: ALICE, api, idbFactory: callerIdb });
      const initialKeys = await unlockKeysOf(caller, api);
      if (initialKeys === null) throw new Error('expected initial unlock keys');
      // Both the calling browser and another browser hold IDB keys stamped at unlockVersion 1.
      await saveUnlockKeys(initialKeys, callerIdb);
      await saveUnlockKeys(initialKeys, revokedIdb);

      // Add a 2nd passkey so one can be removed (unlockVersion stays 1).
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-2' },
        webauthn: {
          response: { id: 'pk-cred-0002' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(22));
      await addPasskeyToSession({ currentSession: caller, isCurrent: () => true, api });

      // Caller removes pk-cred-0001 -> server bumps unlock_version to 2 and returns it.
      const nextUnlockVersion = await removePasskey({
        userId: ALICE.userId,
        credentialId: 'pk-cred-0001',
        api,
      });
      expect(nextUnlockVersion).toBe(2);

      // Stale session (still carrying unlockVersion 1) refuses to re-stamp keys with the new status!
      expect(await unlockKeysOf(caller, api)).toBeNull();

      // Caller updates its session with the returned unlockVersion and persists the updated stamp.
      const updatedCaller: UnlockedVaultSession = { ...caller, unlockVersion: nextUnlockVersion };
      const refreshedKeys = await unlockKeysOf(updatedCaller, api);
      if (refreshedKeys === null) throw new Error('expected refreshed unlock keys');
      expect(refreshedKeys.stamp).toBe(`passkey:v2:${caller.vaultCreatedAt}:2`);
      await saveUnlockKeys(refreshedKeys, callerIdb);
      caller.store.close();

      // Revoked browser opens a recovery link later -> resumeSession rejects its old v1 IDB keys and clears them!
      expect(await resumeSession({ api, idbFactory: revokedIdb })).toBeNull();
      expect(await loadUnlockKeys(ALICE.userId, revokedIdb)).toBeNull();

      // Calling browser reloads -> stays logged in cleanly!
      const callerResumed = await resumeSession({ api, idbFactory: callerIdb });
      expect(callerResumed).not.toBeNull();
      expect(callerResumed?.unlockVersion).toBe(2);
      callerResumed?.store.close();
    });

    it('unlockKeysOf returns null when server mode or createdAt no longer matches the session', async () => {
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(19));
      const first = await createPasskeyVault({ account: ALICE, api, idbFactory });

      // Another device resets and creates a fresh passkey vault (new createdAt).
      await alice.resetVault();
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-2' },
        webauthn: {
          response: { id: 'pk-cred-0002' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(29));
      const second = await createPasskeyVault({ account: ALICE, api, idbFactory });

      expect(await unlockKeysOf(first, api)).toBeNull();
      expect(await unlockKeysOf(second, api)).not.toBeNull();
      first.store.close();
      second.store.close();
    });
  });

  describe('already-registered passkey detection', () => {
    it('surfaces PasskeyAlreadyRegisteredError for ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED', async () => {
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(66));
      const session = await createPasskeyVault({ account: ALICE, api, idbFactory });

      mocks.addPasskey.mockResolvedValueOnce({
        data: null,
        error: {
          code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED',
          message: 'Previously registered',
          status: 400,
        },
      });

      const refusal = addPasskeyToSession({ currentSession: session, isCurrent: () => true, api });
      await expect(refusal).rejects.toBeInstanceOf(PasskeyAlreadyRegisteredError);
      // In Settings the account has a working passkey there, not an unfinished one.
      await expect(refusal).rejects.toThrow(
        'This authenticator already has a passkey for this account. Choose a different authenticator or device.',
      );
      session.store.close();
    });

    it('surfaces PasskeyAlreadyRegisteredError for InvalidStateError thrown by WebAuthn', async () => {
      mocks.addPasskey.mockResolvedValueOnce({
        data: { id: 'pk-row-1' },
        webauthn: {
          response: { id: 'pk-cred-0001' },
          clientExtensionResults: { prf: { enabled: true } },
        },
      });
      mockPrfAssertion('pk-cred-0001', new Uint8Array(32).fill(77));
      const session = await createPasskeyVault({ account: ALICE, api, idbFactory });

      const invalidState = new Error('The authenticator was previously registered');
      invalidState.name = 'InvalidStateError';
      mocks.addPasskey.mockRejectedValueOnce(invalidState);

      await expect(
        addPasskeyToSession({ currentSession: session, isCurrent: () => true, api }),
      ).rejects.toBeInstanceOf(PasskeyAlreadyRegisteredError);
      session.store.close();
    });
  });
});

describe('creating a passkey vault, when a prompt or the authenticator says no', () => {
  const CANCELLED = 'The passkey prompt was cancelled or timed out. Try again.';
  let idbFactory: IDBFactory;
  let worker: ReturnType<typeof createMockWorker>;
  let alice: AccountVaultApi;

  /** Prompt 1 succeeds: a provisional passkey row exists from here on. */
  const registered = () =>
    mocks.addPasskey.mockResolvedValueOnce({
      data: { id: 'pk-row' },
      webauthn: {
        response: { id: 'pk-cred-0002' },
        clientExtensionResults: { prf: { enabled: true } },
      },
    });

  const failureOfEnrolment = async () => {
    const thrown = await createPasskeyVault({ account: ALICE, api: worker.api, idbFactory }).then(
      () => {
        throw new Error('the enrolment was expected to fail');
      },
      (error: unknown) => error,
    );
    return vaultFailureOf(thrown);
  };

  beforeEach(() => {
    idbFactory = new IDBFactory();
    worker = createMockWorker();
    alice = worker.vaultOf(ALICE.userId);
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mocks.listPasskeys.mockResolvedValue({ data: [], error: null });
    mocks.deletePasskey.mockResolvedValue({ data: { status: true }, error: null });
    mocks.renamePasskey.mockResolvedValue({ data: {}, error: null });
  });

  it('says a first prompt Better Auth reports as aborted was cancelled, and leaves nothing to discard', async () => {
    mocks.addPasskey.mockResolvedValueOnce({
      data: null,
      error: { code: 'ERROR_CEREMONY_ABORTED', message: 'Registration cancelled', status: 400 },
    });

    expect(await failureOfEnrolment()).toEqual({ message: CANCELLED, isReportable: false });
    expect(mocks.deletePasskey).not.toHaveBeenCalled();
    expect(alice.finalizePasskeyUnlock).not.toHaveBeenCalled();
  });

  it('says a first prompt dismissed with NotAllowedError was cancelled', async () => {
    const dismissed = new Error('The operation either timed out or was not allowed.');
    dismissed.name = 'NotAllowedError';
    mocks.addPasskey.mockRejectedValueOnce(dismissed);

    expect(await failureOfEnrolment()).toEqual({ message: CANCELLED, isReportable: false });
    expect(alice.finalizePasskeyUnlock).not.toHaveBeenCalled();
  });

  it('says a second prompt that resolved to nothing was cancelled, and discards the provisional passkey', async () => {
    registered();
    vi.stubGlobal('navigator', { credentials: { get: vi.fn(async () => null) } });

    expect(await failureOfEnrolment()).toEqual({ message: CANCELLED, isReportable: false });
    expect(mocks.deletePasskey).toHaveBeenCalledWith({ userId: ALICE.userId, passkeyId: 'pk-row' });
    expect(alice.finalizePasskeyUnlock).not.toHaveBeenCalled();
  });

  it('says a second prompt aborted with AbortError was cancelled, and discards the provisional passkey', async () => {
    registered();
    const aborted = new Error('The operation was aborted.');
    aborted.name = 'AbortError';
    vi.stubGlobal('navigator', {
      credentials: {
        get: vi.fn(async () => {
          throw aborted;
        }),
      },
    });

    expect(await failureOfEnrolment()).toEqual({ message: CANCELLED, isReportable: false });
    expect(mocks.deletePasskey).toHaveBeenCalledWith({ userId: ALICE.userId, passkeyId: 'pk-row' });
  });

  it('says an authenticator without PRF cannot do passkey encryption, and discards its passkey', async () => {
    mocks.addPasskey.mockResolvedValueOnce({
      data: { id: 'pk-row' },
      webauthn: {
        response: { id: 'pk-cred-0002' },
        clientExtensionResults: { prf: { enabled: false } },
      },
    });

    expect(await failureOfEnrolment()).toEqual({
      message: `${AUTHENTICATOR_LACKS_PRF.slice(0, -1)}, or use a password.`,
      isReportable: false,
    });
    expect(mocks.deletePasskey).toHaveBeenCalledWith({ userId: ALICE.userId, passkeyId: 'pk-row' });
  });

  it('redirects to login instead of advising deletion when a lost finalisation response already wrapped the passkey', async () => {
    registered();
    mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(14));
    const failingApi: VaultApiClient = {
      ...worker.api,
      forAccount: userId => ({
        ...worker.api.forAccount(userId),
        finalizePasskeyUnlock: async () => {
          throw new Error('connection dropped');
        },
      }),
    };
    mocks.deletePasskey.mockResolvedValueOnce({
      error: {
        status: 403,
        code: 'PASSKEY_IN_USE',
        message: 'Cannot delete active wrapped passkey',
      },
    });

    await expect(
      createPasskeyVault({ account: ALICE, api: failingApi, idbFactory }),
    ).rejects.toBeInstanceOf(AlreadyEnrolledError);
  });

  it('does not advise deleting a passkey when cleanup fails after an ambiguous finalisation error', async () => {
    registered();
    mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(15));
    const failingApi: VaultApiClient = {
      ...worker.api,
      forAccount: userId => ({
        ...worker.api.forAccount(userId),
        finalizePasskeyUnlock: async () => {
          throw new Error('connection dropped');
        },
      }),
    };
    mocks.deletePasskey.mockResolvedValueOnce({ error: { message: 'network down' } });

    const err = await createPasskeyVault({ account: ALICE, api: failingApi, idbFactory }).catch(
      (caught: unknown) => caught,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Couldn't confirm whether passkey setup finished");
    expect((err as Error).message).toContain('try logging in before removing');
  });

  it('removes passkeys an unfinished setup left before registering, so their authenticator is not refused', async () => {
    mocks.listPasskeys.mockResolvedValueOnce({
      data: [{ id: 'pk-left-row', credentialID: 'pk-left', name: null, createdAt: '2026-12-01' }],
      error: null,
    });
    registered();
    mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(12));

    const session = await createPasskeyVault({ account: ALICE, api: worker.api, idbFactory });

    expect(mocks.deletePasskey).toHaveBeenCalledWith({
      userId: ALICE.userId,
      passkeyId: 'pk-left-row',
    });
    const [deleteOrder] = mocks.deletePasskey.mock.invocationCallOrder;
    const [registerOrder] = mocks.addPasskey.mock.invocationCallOrder;
    expect(deleteOrder).toBeLessThan(registerOrder ?? 0);
    expect(session.mode).toBe('passkey');
    session.store.close();
  });

  it('still registers when the leftover passkeys cannot be listed', async () => {
    mocks.listPasskeys.mockRejectedValueOnce(new Error('network down'));
    registered();
    mockPrfAssertion('pk-cred-0002', new Uint8Array(32).fill(13));

    const session = await createPasskeyVault({ account: ALICE, api: worker.api, idbFactory });

    expect(session.mode).toBe('passkey');
    session.store.close();
  });

  it('removes nothing from an account that already has a vault', async () => {
    (
      await createPasswordVault({
        account: ALICE,
        password: 'password123456',
        api: worker.api,
        idbFactory,
      })
    ).store.close();

    await expect(
      createPasskeyVault({ account: ALICE, api: worker.api, idbFactory }),
    ).rejects.toBeInstanceOf(AlreadyEnrolledError);
    expect(mocks.listPasskeys).not.toHaveBeenCalled();
    expect(mocks.deletePasskey).not.toHaveBeenCalled();
  });

  it('says an authenticator still holding an unfinished passkey is one to clear at enrolment', async () => {
    const previously = new Error('The authenticator was previously registered');
    previously.name = 'InvalidStateError';
    mocks.addPasskey.mockRejectedValueOnce(previously);

    expect(await failureOfEnrolment()).toEqual({
      message:
        'This authenticator already has an unfinished passkey for this account. Delete the YOZZ passkey from your authenticator and try again, or use a password.',
      isReportable: false,
    });
  });
});

describe('deleteAccount', () => {
  let idbFactory: IDBFactory;

  beforeEach(() => {
    idbFactory = new IDBFactory();
  });

  /** What this device keeps for `account`: persisted unlock keys and a revision mark. */
  const keepOnDevice = async (account: typeof ALICE) => {
    await saveUnlockKeys(
      {
        userId: account.userId,
        mode: 'password',
        encKey: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
          'wrapKey',
          'unwrapKey',
        ]),
        wrappedDek: 'wrap',
        stamp: 'password:1000',
      },
      idbFactory,
    );
    const marks = createIndexedDbRevisionMarks(account.userId, idbFactory);
    await marks.raiseTo('rec-1', 7);
    marks.close();
  };

  const markOf = async (account: typeof ALICE) => {
    const marks = createIndexedDbRevisionMarks(account.userId, idbFactory);
    const mark = await marks.highWaterMark('rec-1');
    marks.close();
    return mark;
  };

  it('asks the server for the signed-in account, then forgets only that account’s keys and marks', async () => {
    const { api, vaultOf } = createMockWorker();
    await keepOnDevice(ALICE);
    await keepOnDevice(BOB);

    await deleteAccount(ALICE.userId, { api, idbFactory });

    expect(vaultOf(ALICE.userId).deleteAccount).toHaveBeenCalledTimes(1);
    expect(await loadUnlockKeys(ALICE.userId, idbFactory)).toBeNull();
    expect(await markOf(ALICE)).toBeUndefined();
    expect(await loadUnlockKeys(BOB.userId, idbFactory)).not.toBeNull();
    expect(await markOf(BOB)).toBe(7);
  });

  it('forgets nothing while the server has not deleted the account, and says the session needs confirming', async () => {
    const { api, vaultOf } = createMockWorker();
    await keepOnDevice(ALICE);
    vi.mocked(vaultOf(ALICE.userId).deleteAccount).mockRejectedValueOnce(
      new VaultApiError('SESSION_NOT_FRESH', 'Sign in again to make this change', 403),
    );

    const refused = await deleteAccount(ALICE.userId, { api, idbFactory }).catch(
      (error: unknown) => error,
    );

    expect(needsFreshSession(refused)).toBe(true);
    expect(await loadUnlockKeys(ALICE.userId, idbFactory)).not.toBeNull();
    expect(await markOf(ALICE)).toBe(7);
  });

  it('is refused under another account’s session', async () => {
    const { api, signInAs } = createMockWorker();
    await keepOnDevice(ALICE);
    signInAs(BOB);

    await expect(deleteAccount(ALICE.userId, { api, idbFactory })).rejects.toMatchObject({
      code: 'ACCOUNT_MISMATCH',
    });
    expect(await loadUnlockKeys(ALICE.userId, idbFactory)).not.toBeNull();
  });
});

describe('this account’s passkeys', () => {
  /** A passkey as Better Auth lists it: `createdAt` arrives as an ISO string, not a `Date`. */
  const listed = (credentialID: string, createdAt: string, name?: string) => ({
    id: `row-${credentialID}`,
    credentialID,
    createdAt,
    ...(name === undefined ? {} : { name }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists them oldest first, an unnamed one without a name', async () => {
    mocks.listPasskeys.mockResolvedValue({
      data: [
        listed('cred-new', '2026-10-11T09:00:00.000Z', 'YubiKey'),
        listed('cred-old', '2026-09-01T09:00:00.000Z'),
        listed('cred-blank', '2026-10-01T09:00:00.000Z', '  '),
      ],
      error: null,
    });

    expect(await listPasskeys(ALICE.userId)).toEqual([
      {
        id: 'row-cred-old',
        credentialId: 'cred-old',
        name: null,
        addedAt: Temporal.Instant.from('2026-09-01T09:00:00Z').epochMilliseconds,
      },
      {
        id: 'row-cred-blank',
        credentialId: 'cred-blank',
        name: null,
        addedAt: Temporal.Instant.from('2026-10-01T09:00:00Z').epochMilliseconds,
      },
      {
        id: 'row-cred-new',
        credentialId: 'cred-new',
        name: 'YubiKey',
        addedAt: Temporal.Instant.from('2026-10-11T09:00:00Z').epochMilliseconds,
      },
    ]);
    expect(mocks.listPasskeys).toHaveBeenCalledWith(ALICE.userId);
  });

  it('says another sign-in replaced the account as that, and any other refusal as a sentence', async () => {
    mocks.listPasskeys.mockResolvedValueOnce({
      data: null,
      error: {
        code: 'ACCOUNT_MISMATCH',
        message: 'This browser is signed in to another account now',
      },
    });
    await expect(listPasskeys(ALICE.userId)).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });

    mocks.listPasskeys.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(listPasskeys(ALICE.userId)).rejects.toThrow('Your passkeys could not be listed');
  });

  describe('naming one', () => {
    it('trims and caps the name, and sends it for the passkey row', async () => {
      mocks.renamePasskey.mockResolvedValue({ data: {}, error: null });

      await renamePasskey({
        userId: ALICE.userId,
        passkeyId: 'pk-row',
        name: `  ${'x'.repeat(80)} `,
      });

      expect(mocks.renamePasskey).toHaveBeenCalledWith({
        userId: ALICE.userId,
        passkeyId: 'pk-row',
        name: 'x'.repeat(60),
      });
    });

    it('says another sign-in replaced the account as that, and any other refusal as a sentence', async () => {
      mocks.renamePasskey.mockResolvedValueOnce({
        data: null,
        error: {
          code: 'ACCOUNT_MISMATCH',
          message: 'This browser is signed in to another account now',
        },
      });
      await expect(
        renamePasskey({ userId: ALICE.userId, passkeyId: 'pk-row', name: 'x' }),
      ).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });

      mocks.renamePasskey.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
      await expect(
        renamePasskey({ userId: ALICE.userId, passkeyId: 'pk-row', name: 'x' }),
      ).rejects.toThrow('That name could not be saved');
    });
  });

  describe('removing one', () => {
    const accountWith = async (...credentialIds: string[]) => {
      const { api, vaultOf } = createMockWorker();
      for (const credentialId of credentialIds) {
        await vaultOf(ALICE.userId).finalizePasskeyUnlock({
          isNewVault: false,
          credentialId,
          wrappedDek: `wrap-${credentialId}`,
        });
      }
      return { api, vaultOf };
    };

    it('asks the Worker to remove it, for the account it names', async () => {
      const { api, vaultOf } = await accountWith('cred-1', 'cred-2');

      await removePasskey({ userId: ALICE.userId, credentialId: 'cred-1', api });

      expect(vaultOf(ALICE.userId).removePasskey).toHaveBeenCalledWith('cred-1');
      expect(api.forAccount).toHaveBeenCalledWith(ALICE.userId);
    });

    it('says the last passkey cannot go, and that one already gone is gone', async () => {
      const { api } = await accountWith('cred-1');

      await expect(
        removePasskey({ userId: ALICE.userId, credentialId: 'cred-1', api }),
      ).rejects.toThrow('only passkey that can log in');
      await expect(
        removePasskey({ userId: ALICE.userId, credentialId: 'cred-none', api }),
      ).rejects.toThrow('already gone');
    });

    it('leaves a stale session for the caller to confirm', async () => {
      const { api, vaultOf } = await accountWith('cred-1', 'cred-2');
      vi.mocked(vaultOf(ALICE.userId).removePasskey).mockRejectedValueOnce(
        new VaultApiError('SESSION_NOT_FRESH', 'Sign in again to make this change', 403),
      );

      const refused = await removePasskey({
        userId: ALICE.userId,
        credentialId: 'cred-1',
        api,
      }).catch((error: unknown) => error);

      expect(needsFreshSession(refused)).toBe(true);
    });
  });
});

describe('createPasswordVault with a short password', () => {
  it('refuses before touching the server or the key schedule', async () => {
    const { api, vaultOf } = createMockWorker();
    const alice = vaultOf(ALICE.userId);
    await expect(
      createPasswordVault({
        account: { userId: 'user-123', email: 'a@b.c' },
        password: 'short',
        api,
        idbFactory: new IDBFactory(),
      }),
    ).rejects.toThrow(/at least 12 characters/);
    expect(alice.getUnlockStatus).not.toHaveBeenCalled();
    expect(alice.finalizePasswordUnlock).not.toHaveBeenCalled();
  });
});

describe('createPasswordVault over an enrolled account', () => {
  it('refuses before deriving anything, for the same reason the passkey path does', async () => {
    const { api, vaultOf } = createMockWorker();
    const alice = vaultOf(ALICE.userId);
    const idbFactory = new IDBFactory();

    const first = await createPasswordVault({
      account: ALICE,
      password: 'password123456',
      api,
      idbFactory,
    });
    first.store.close();

    await expect(
      createPasswordVault({
        account: ALICE,
        password: 'another-password',
        api,
        idbFactory,
      }),
    ).rejects.toThrow(/already logs in with a password/);
    expect(alice.finalizePasswordUnlock).toHaveBeenCalledTimes(1);
  });
});
