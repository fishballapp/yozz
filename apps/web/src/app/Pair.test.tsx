// @vitest-environment jsdom
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { generatePairingKeyPair, pairingCode } from '@yozz.app/vault';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrfCapability } from '../vault/passkey-prf';
import type { UnlockedVaultSession } from '../vault/unlock';
import { Pair } from './Pair';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const VALID_ID = `${'A'.repeat(42)}A`;
const VALID_POLL = `${'B'.repeat(42)}A`;

const mocks = vi.hoisted(() => ({
  session: null as UnlockedVaultSession | null,
  isResuming: false,
  locationHash: '',
  setSession: vi.fn(),
  navigate: vi.fn(async (_opts: unknown) => {}),
  prf: 'supported' as PrfCapability,
  createAnonymousPairing: vi.fn(),
  claimPairing: vi.fn(),
  pollPairing: vi.fn(),
  completeDevicePairing: vi.fn(),
  addPasskeyToSession: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useLocation: ({ select }: { select?: (location: { hash: string }) => unknown } = {}) =>
    select ? select({ hash: mocks.locationHash }) : { hash: mocks.locationHash },
  Navigate: ({ to }: { to: string }) => <div data-navigate={to} />,
  Link: ({
    children,
    to,
    className,
  }: {
    children: React.ReactNode;
    to: string;
    className?: string;
  }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));

vi.mock('../vault/session', () => ({
  useVault: () => ({
    session: mocks.session,
    isResuming: mocks.isResuming,
    setSession: mocks.setSession,
    lock: vi.fn(),
  }),
}));

vi.mock('../store/MailProvider', () => ({
  useMail: () => ({ watchSession: () => () => true }),
}));

vi.mock('../feedback/FeedbackProvider', () => ({
  useFeedback: () => ({ isEnabled: false, openFeedback: vi.fn() }),
}));

vi.mock('../vault/api-base-url', () => ({
  isApiConfigured: () => true,
  getApiBaseUrl: () => 'http://api.test',
}));

vi.mock('../vault/passkey-prf', () => ({
  checkPasskeyPrfCapability: async () => mocks.prf,
  PasskeyPrfError: class PasskeyPrfError extends Error {},
}));

vi.mock('../vault/api', () => ({
  pairingApi: {
    createAnonymousPairing: (...args: unknown[]) => mocks.createAnonymousPairing(...args),
    claimPairing: (...args: unknown[]) => mocks.claimPairing(...args),
    pollPairing: (...args: unknown[]) => mocks.pollPairing(...args),
    redeemPairing: vi.fn(),
  },
}));

vi.mock('../vault/pairing', async importOriginal => {
  const actual = await importOriginal<typeof import('../vault/pairing')>();
  return {
    ...actual,
    completeDevicePairing: (...args: unknown[]) => mocks.completeDevicePairing(...args),
  };
});

vi.mock('../vault/unlock', async importOriginal => {
  const actual = await importOriginal<typeof import('../vault/unlock')>();
  return {
    ...actual,
    addPasskeyToSession: (...args: unknown[]) => mocks.addPasskeyToSession(...args),
  };
});

const unmounts: (() => Promise<void>)[] = [];
const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise<void>(resolve => realSetImmediate(resolve));
    }
  });
};

const waitUntil = async (predicate: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>(resolve => realSetTimeout(resolve, 10));
    });
  }
  throw new Error(`Timed out waiting for ${what}`);
};

const mount = async (initialHash?: string) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Pair initialHash={initialHash} />));
  await waitUntil(
    () =>
      !document.body.textContent?.includes('Connecting…') &&
      (!document.body.textContent?.includes('Pairing code') ||
        /[0-9A-Z]{4}-[0-9A-Z]{4}/.test(document.body.textContent ?? '')),
    'Pair to finish initializing',
  );
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
};

const clickButton = async (label: string) => {
  const btn = [...document.body.querySelectorAll('button')].find(el => el.textContent === label);
  if (btn === undefined) throw new Error(`button not found: ${label}`);
  await act(async () => {
    btn.click();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

const fakeSession = (mode: 'passkey' | 'password' = 'passkey'): UnlockedVaultSession =>
  ({
    userId: 'user-alice',
    email: 'alice@example.com',
    mode,
    vaultCreatedAt: 1000,
    unlockVersion: 1,
    store: { close: vi.fn() },
  }) as unknown as UnlockedVaultSession;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  mocks.session = null;
  mocks.isResuming = false;
  mocks.locationHash = '';
  mocks.prf = 'supported';
  mocks.navigate.mockResolvedValue(undefined);
  window.history.replaceState(null, '', '/pair');
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('Pair', () => {
  it('Direction A: scrubs the hash immediately, claims the slot, and displays the pairing code', async () => {
    window.history.replaceState(null, '', `/pair#${VALID_ID}`);
    let claimedPublicKey = '';
    mocks.claimPairing.mockImplementation(
      async ({ devicePublicKey }: { devicePublicKey: string }) => {
        claimedPublicKey = devicePublicKey;
        return { pollToken: VALID_POLL, expiresAt: Date.now() + 180_000, expiresInMs: 180_000 };
      },
    );

    await mount();
    expect(window.location.hash).toBe('');
    expect(mocks.claimPairing).toHaveBeenCalledTimes(1);
    const expectedCode = await pairingCode(claimedPublicKey);
    expect(document.body.textContent).toContain(expectedCode);
    expect(document.body.textContent).toContain('Keep this tab open. Reloading cancels this code.');
  });

  it('Direction A: shows Already logged in without overwriting an unlocked session', async () => {
    mocks.session = fakeSession('passkey');
    await mount(`#${VALID_ID}`);
    expect(document.body.textContent).toContain('Already logged in');
    expect(document.body.textContent).toContain('alice@example.com');
    expect(mocks.claimPairing).not.toHaveBeenCalled();
  });

  it('Direction B: renders QR SVG + pairing code and transitions to the Final Step across async redemption', async () => {
    const paired = fakeSession('passkey');
    const redeeming = Promise.withResolvers<UnlockedVaultSession>();
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockReturnValue(redeeming.promise);

    await mount('');
    expect(document.body.querySelector('svg[role="img"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Copy link');
    expect(document.body.textContent).toContain('Back to logging in');
    expect(document.body.textContent).toContain('Keep this tab open. Reloading starts a new code.');

    // Transition into `redeeming` first so React commits the polling-effect cleanup before redeem settles.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    await flush();
    expect(document.body.textContent).toContain('Logging in…');
    // Footer navigation is hidden while redemption is in flight.
    expect(document.body.textContent).not.toContain('Back to logging in');

    await act(async () => {
      redeeming.resolve(paired);
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });

    expect(mocks.setSession).toHaveBeenCalledWith(paired, { hasPersistedKeys: true });
    expect(document.body.textContent).toContain('Logged in as alice@example.com');
    expect(document.body.textContent).toContain('Save passkey');
    expect(document.body.textContent).toContain('Skip');
  });

  it('Final step: handles ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED without dropping the session', async () => {
    const { PasskeyAlreadyRegisteredError } = await import('../vault/unlock');
    const paired = fakeSession('passkey');
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);
    mocks.addPasskeyToSession.mockRejectedValueOnce(new PasskeyAlreadyRegisteredError());

    await mount('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    await flush();
    await clickButton('Save passkey');

    expect(document.body.textContent).toContain(
      "A passkey for this account is already in this device's password manager, so a second one was not saved. You're logged in here now.",
    );
    expect(document.body.textContent).toContain('Continue to inbox');
  });

  it('Final step: handles SESSION_NOT_FRESH without dropping the paired session', async () => {
    const paired = fakeSession('passkey');
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);
    mocks.addPasskeyToSession.mockRejectedValueOnce(
      new VaultApiError('SESSION_NOT_FRESH', 'stale', 403),
    );

    await mount('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    await flush();
    await clickButton('Save passkey');

    expect(document.body.textContent).toContain(
      "You're logged in, but the window to add a passkey here has passed. You can add one later in Settings → Account.",
    );
    expect(document.body.textContent).toContain('Continue to inbox');
  });

  it('Final step: shows calm non-PRF copy with Continue to inbox on unsupported browsers', async () => {
    mocks.prf = 'unsupported';
    const paired = fakeSession('passkey');
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);

    await mount('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    await flush();

    expect(document.body.textContent).toContain(
      'This browser cannot save a passkey for YOZZ. You will stay logged in while you use it (up to 7 days of inactivity, or until you log out, remove a passkey, or switch to a password), and you can link again from another device when needed.',
    );
    expect(document.body.textContent).not.toContain('Save passkey');
    expect(document.body.textContent).toContain('Continue to inbox');
  });

  it('navigates straight to /m/unified on a password account without showing the passkey step', async () => {
    const { publicKey } = await generatePairingKeyPair();
    expect(publicKey.length).toBe(43);
    const paired = fakeSession('password');
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);

    await mount('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    await flush();

    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/m/$view', params: { view: 'unified' } }),
    );
  });

  it('server-authoritative boundary expiry poll catches an approval landing right at the 3-minute cutoff', async () => {
    const paired = fakeSession('passkey');
    // Skewed server `expiresAt` in the past proves countdown uses `expiresInMs`, not client clock!
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() - 60_000,
      expiresInMs: 2_000,
    });
    // Regular poll at t=1.5s sees claimed; boundary poll at t=2.0s (before t=3.0s interval) sees approved!
    mocks.pollPairing
      .mockResolvedValueOnce({ status: 'claimed' })
      .mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);

    await mount('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await flush();
    expect(mocks.pollPairing).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('This code expired');

    // Advance just 500ms more to t=2.0s so countdown hits 0 BEFORE the next 1.5s regular poll (t=3.0s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await flush();

    expect(mocks.pollPairing).toHaveBeenCalledTimes(2);
    expect(mocks.completeDevicePairing).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Logged in as alice@example.com');
  });

  it('passes a shouldPersist guard that returns false if /pair unmounts mid-redemption', async () => {
    let capturedShouldPersist: (() => boolean) | undefined;
    const redeeming = Promise.withResolvers<UnlockedVaultSession | null>();
    mocks.createAnonymousPairing.mockResolvedValue({
      pairingId: VALID_ID,
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockImplementation(
      ({ shouldPersist }: { shouldPersist?: () => boolean }) => {
        capturedShouldPersist = shouldPersist;
        return redeeming.promise;
      },
    );

    await mount('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await flush();

    expect(capturedShouldPersist?.()).toBe(true);
    // Unmount /pair while redemption is still in flight.
    const unmount = unmounts.pop();
    if (unmount) await unmount();
    expect(capturedShouldPersist?.()).toBe(false);
  });

  it('handles hash-only navigation to a second Direction A pairing link while already mounted', async () => {
    const secondId = `${'C'.repeat(42)}A`;
    mocks.claimPairing.mockResolvedValue({
      pollToken: VALID_POLL,
      expiresAt: Date.now() + 180_000,
      expiresInMs: 180_000,
    });

    await mount(`#${VALID_ID}`);
    expect(mocks.claimPairing).toHaveBeenCalledWith(
      expect.objectContaining({ pairingId: VALID_ID }),
    );

    // Navigate via hashchange while still on `/pair`.
    window.history.replaceState(null, '', `/pair#${secondId}`);
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitUntil(() => mocks.claimPairing.mock.calls.length >= 2, 'second claimPairing call');

    expect(window.location.hash).toBe('');
    expect(mocks.claimPairing).toHaveBeenCalledWith(
      expect.objectContaining({ pairingId: secondId }),
    );
  });
});
