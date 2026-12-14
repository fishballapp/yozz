// @vitest-environment jsdom
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { pairingCode } from '@yozz.app/vault';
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

vi.mock('../vault/passkey-prf', async importOriginal => ({
  ...(await importOriginal<typeof import('../vault/passkey-prf')>()),
  checkPasskeyPrfCapability: async () => mocks.prf,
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
const realSetTimeout = globalThis.setTimeout;

const PINNED_NOW = Temporal.Instant.from('2026-12-12T12:00:00Z').epochMilliseconds;
const PAIRING_LIFETIME_MS = 180_000;
/**
 * Lets React and async WebCrypto / mocked promises settle until `isDone`, bounded by real wall time
 * rather than turn counts. `vi.waitFor` and `vi.waitUntil` both advance fake timers on every tick,
 * and these tests pin exactly when a poll or an expiry fires.
 */
const waitForRender = async (isDone: () => boolean, what: string) => {
  const deadline = performance.now() + 2_000;
  let turn = 0;
  while (!isDone()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await act(async () => {
      if (turn < 4) {
        await new Promise<void>(resolve => setImmediate(resolve));
      } else {
        await new Promise<void>(resolve => realSetTimeout(resolve, 5));
      }
    });
    turn += 1;
  }
};

/** Waits for the promises a mock handed out, so the component has taken their results. */
const settleResultsOf = (mock: {
  readonly mock: { readonly results: readonly { value: unknown }[] };
}) =>
  act(async () => {
    await Promise.allSettled(mock.mock.results.map(({ value }) => value));
  });

const bodyText = () => document.body.textContent ?? '';

const findButton = (label: string) =>
  [...document.body.querySelectorAll('button')].find(el => el.textContent === label);

const mount = async (initialHash?: string) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () => root.render(<Pair initialHash={initialHash} />));
  await waitForRender(
    () =>
      !bodyText().includes('Connecting…') &&
      (!bodyText().includes('Pairing code') || /[0-9A-Z]{4}-[0-9A-Z]{4}/.test(bodyText())),
    'Pair to finish initializing',
  );
};

const clickButton = async (label: string) => {
  const button = findButton(label);
  if (button === undefined) throw new Error(`button not found: ${label}`);
  await act(async () => button.click());
};

const advanceClock = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const fakeSession = (mode: 'passkey' | 'password' = 'passkey'): UnlockedVaultSession =>
  ({
    userId: 'user-alice',
    email: 'alice@example.com',
    mode,
    vaultCreatedAt: 1000,
    unlockVersion: 1,
    store: { close: vi.fn() },
  }) as unknown as UnlockedVaultSession;

/** The slot the other device will approve, expiring 3 minutes after the pinned instant. */
const freshSlot = {
  pairingId: VALID_ID,
  pollToken: VALID_POLL,
  expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
  expiresInMs: PAIRING_LIFETIME_MS,
};

beforeEach(() => {
  // What Pair's polling, countdown and copy-feedback read; `setImmediate` stays real so React can settle.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  vi.setSystemTime(PINNED_NOW);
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
        return {
          pollToken: VALID_POLL,
          expiresAt: freshSlot.expiresAt,
          expiresInMs: PAIRING_LIFETIME_MS,
        };
      },
    );

    await mount();
    expect(window.location.hash).toBe('');
    expect(mocks.claimPairing).toHaveBeenCalledTimes(1);
    const expectedCode = await pairingCode(claimedPublicKey);
    expect(bodyText()).toContain(expectedCode);
  });

  it('Direction A: shows Already logged in without overwriting an unlocked session', async () => {
    mocks.session = fakeSession('passkey');
    await mount(`#${VALID_ID}`);
    expect(bodyText()).toContain('Already logged in');
    expect(bodyText()).toContain('alice@example.com');
    expect(mocks.claimPairing).not.toHaveBeenCalled();
  });

  it('Direction B: shows a QR code, then keeps the footer hidden while redemption is in flight and persists the paired session', async () => {
    const paired = fakeSession('passkey');
    const redeeming = Promise.withResolvers<UnlockedVaultSession>();
    mocks.createAnonymousPairing.mockResolvedValue(freshSlot);
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockReturnValue(redeeming.promise);

    await mount('');
    expect(document.body.querySelector('svg[role="img"]')).not.toBeNull();
    expect(bodyText()).toContain('Back to logging in');

    await advanceClock(1500);
    await waitForRender(() => bodyText().includes('Logging in…'), 'redemption to start');
    // Footer navigation is hidden while redemption is in flight.
    expect(bodyText()).not.toContain('Back to logging in');
    expect(mocks.setSession).not.toHaveBeenCalled();

    await act(async () => redeeming.resolve(paired));
    await waitForRender(() => findButton('Save passkey') !== undefined, 'the passkey step');
    expect(mocks.setSession).toHaveBeenCalledWith(paired, { hasPersistedKeys: true });

    await clickButton('Skip');
    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/m/$view', params: { view: 'unified' } }),
    );
  });

  it('Final step: keeps the paired session and stops offering Save passkey when the authenticator already holds one', async () => {
    const { PasskeyAlreadyRegisteredError } = await import('../vault/unlock');
    const paired = fakeSession('passkey');
    mocks.createAnonymousPairing.mockResolvedValue(freshSlot);
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);
    mocks.addPasskeyToSession.mockRejectedValueOnce(new PasskeyAlreadyRegisteredError());

    await mount('');
    await advanceClock(1500);
    await waitForRender(() => findButton('Save passkey') !== undefined, 'the passkey step');
    await clickButton('Save passkey');
    await waitForRender(() => findButton('Continue to inbox') !== undefined, 'the way on');

    expect(mocks.addPasskeyToSession).toHaveBeenCalledTimes(1);
    expect(findButton('Save passkey')).toBeUndefined();
    expect(mocks.setSession).toHaveBeenCalledTimes(1);
    expect(mocks.setSession).toHaveBeenCalledWith(paired, { hasPersistedKeys: true });
  });

  it('Final step: keeps the paired session and stops offering Save passkey when the session is no longer fresh', async () => {
    const paired = fakeSession('passkey');
    mocks.createAnonymousPairing.mockResolvedValue(freshSlot);
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);
    mocks.addPasskeyToSession.mockRejectedValueOnce(
      new VaultApiError('SESSION_NOT_FRESH', 'stale', 403),
    );

    await mount('');
    await advanceClock(1500);
    await waitForRender(() => findButton('Save passkey') !== undefined, 'the passkey step');
    await clickButton('Save passkey');
    await waitForRender(() => findButton('Continue to inbox') !== undefined, 'the way on');

    expect(mocks.addPasskeyToSession).toHaveBeenCalledTimes(1);
    expect(findButton('Save passkey')).toBeUndefined();
    expect(mocks.setSession).toHaveBeenCalledTimes(1);
    expect(mocks.setSession).toHaveBeenCalledWith(paired, { hasPersistedKeys: true });
  });

  it('Final step: never offers Save passkey on a browser without PRF, and keeps the paired session', async () => {
    mocks.prf = 'unsupported';
    const paired = fakeSession('passkey');
    mocks.createAnonymousPairing.mockResolvedValue(freshSlot);
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);

    await mount('');
    await advanceClock(1500);
    await waitForRender(() => findButton('Continue to inbox') !== undefined, 'the way on');

    expect(findButton('Save passkey')).toBeUndefined();
    expect(mocks.addPasskeyToSession).not.toHaveBeenCalled();
    expect(mocks.setSession).toHaveBeenCalledWith(paired, { hasPersistedKeys: true });
  });

  it('navigates straight to /m/unified on a password account without showing the passkey step', async () => {
    const paired = fakeSession('password');
    mocks.createAnonymousPairing.mockResolvedValue(freshSlot);
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);

    await mount('');
    await advanceClock(1500);
    await waitForRender(() => mocks.navigate.mock.calls.length > 0, 'navigation to the inbox');

    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/m/$view', params: { view: 'unified' } }),
    );
    expect(findButton('Save passkey')).toBeUndefined();
  });

  it('server-authoritative boundary expiry poll catches an approval landing right at the 3-minute cutoff', async () => {
    const paired = fakeSession('passkey');
    // Skewed server `expiresAt` in the past proves countdown uses `expiresInMs`, not client clock!
    mocks.createAnonymousPairing.mockResolvedValue({
      ...freshSlot,
      expiresAt: PINNED_NOW - 60_000,
      expiresInMs: 2_000,
    });
    // Regular poll at t=1.5s sees claimed; boundary poll at t=2.0s (before t=3.0s interval) sees approved!
    mocks.pollPairing
      .mockResolvedValueOnce({ status: 'claimed' })
      .mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockResolvedValue(paired);

    await mount('');
    await advanceClock(1_500);
    await settleResultsOf(mocks.pollPairing);
    expect(mocks.pollPairing).toHaveBeenCalledTimes(1);
    expect(bodyText()).not.toContain('This code expired');

    // Advance just 500ms more to t=2.0s so countdown hits 0 BEFORE the next 1.5s regular poll (t=3.0s).
    await advanceClock(500);
    await waitForRender(() => mocks.setSession.mock.calls.length > 0, 'the paired session');

    expect(mocks.pollPairing).toHaveBeenCalledTimes(2);
    expect(mocks.completeDevicePairing).toHaveBeenCalledTimes(1);
    expect(mocks.setSession).toHaveBeenCalledWith(paired, { hasPersistedKeys: true });
  });

  it('passes a shouldPersist guard that returns false if /pair unmounts mid-redemption', async () => {
    let capturedShouldPersist: (() => boolean) | undefined;
    const redeeming = Promise.withResolvers<UnlockedVaultSession | null>();
    mocks.createAnonymousPairing.mockResolvedValue(freshSlot);
    mocks.pollPairing.mockResolvedValueOnce({ status: 'approved' });
    mocks.completeDevicePairing.mockImplementation(
      ({ shouldPersist }: { shouldPersist?: () => boolean }) => {
        capturedShouldPersist = shouldPersist;
        return redeeming.promise;
      },
    );

    await mount('');
    await advanceClock(1_500);
    await waitForRender(() => capturedShouldPersist !== undefined, 'redemption to start');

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
      expiresAt: freshSlot.expiresAt,
      expiresInMs: PAIRING_LIFETIME_MS,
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
    await waitForRender(() => mocks.claimPairing.mock.calls.length >= 2, 'the second claim');

    expect(window.location.hash).toBe('');
    expect(mocks.claimPairing).toHaveBeenCalledWith(
      expect.objectContaining({ pairingId: secondId }),
    );
  });
});
