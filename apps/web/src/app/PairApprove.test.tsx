// @vitest-environment jsdom
import { generatePairingKeyPair, pairingCode } from '@yozz.app/vault';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnlockedVaultSession } from '../vault/unlock';
import { PairApprove } from './PairApprove';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const VALID_ID = `${'A'.repeat(42)}A`;

const mocks = vi.hoisted(() => ({
  session: null as UnlockedVaultSession | null,
  isResuming: false,
  locationHash: '',
  getPairingStatus: vi.fn(),
  rejectPairing: vi.fn(),
  approveDevicePairing: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useLocation: ({ select }: { select?: (location: { hash: string }) => unknown } = {}) =>
    select ? select({ hash: mocks.locationHash }) : { hash: mocks.locationHash },
  Navigate: ({ to, hash }: { to: string; hash?: string }) => (
    <div data-navigate={to} data-hash={hash ?? ''} />
  ),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock('../vault/session', () => ({
  useVault: () => ({
    session: mocks.session,
    isResuming: mocks.isResuming,
    setSession: vi.fn(),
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

vi.mock('../vault/api', () => ({
  vaultApi: {
    forAccount: () => ({
      getPairingStatus: (...args: unknown[]) => mocks.getPairingStatus(...args),
      rejectPairing: (...args: unknown[]) => mocks.rejectPairing(...args),
    }),
  },
}));

vi.mock('../vault/pairing', async importOriginal => {
  const actual = await importOriginal<typeof import('../vault/pairing')>();
  return {
    ...actual,
    approveDevicePairing: (...args: unknown[]) => mocks.approveDevicePairing(...args),
  };
});

const unmounts: (() => Promise<void>)[] = [];

const PINNED_NOW = Temporal.Instant.from('2026-12-12T12:00:00Z').epochMilliseconds;
const PAIRING_LIFETIME_MS = 180_000;

/**
 * Waits for what an async handler leaves on screen. React's act environment is off while waiting,
 * as Testing Library does, so commits that land between two checks are not reported as unwrapped.
 */
const eventually = async (assertion: () => void) => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', false);
  try {
    await vi.waitFor(assertion, { timeout: 2_000 });
  } finally {
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  }
};

const bodyText = () => document.body.textContent ?? '';

const mount = async (initialHash?: string) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () => root.render(<PairApprove initialHash={initialHash} />));
  await eventually(() => {
    expect(bodyText()).not.toContain('Checking pairing request…');
    if (bodyText().includes('Pairing code')) expect(bodyText()).toMatch(/[0-9A-Z]{4}-[0-9A-Z]{4}/);
  });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(PINNED_NOW);
  mocks.session = null;
  mocks.isResuming = false;
  mocks.locationHash = '';
  window.history.replaceState(null, '', '/pair/approve');
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('PairApprove', () => {
  it('bounces locked sessions to /login via hash (never search) and scrubs the URL fragment', async () => {
    const { publicKey } = await generatePairingKeyPair();
    window.history.replaceState(null, '', `/pair/approve#${VALID_ID}.${publicKey}`);

    await mount();
    expect(window.location.hash).toBe('');
    const nav = document.querySelector('[data-navigate="/login"]');
    expect(nav?.getAttribute('data-hash')).toBe(`pair-approve=${VALID_ID}.${publicKey}`);
  });

  it('derives the pairing code from the fragment, checks liveness, and approves on click', async () => {
    const { publicKey } = await generatePairingKeyPair();
    const expectedCode = await pairingCode(publicKey);
    mocks.session = {
      userId: 'user-alice',
      email: 'alice@example.com',
      mode: 'passkey',
      vaultCreatedAt: 1000,
      unlockVersion: 1,
      store: { owner: 'alice' },
    } as unknown as UnlockedVaultSession;
    mocks.getPairingStatus.mockResolvedValue({
      status: 'claimed',
      direction: 'from-new-device',
      devicePublicKey: publicKey,
      expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
      expiresInMs: PAIRING_LIFETIME_MS,
    });
    mocks.approveDevicePairing.mockResolvedValue({ outcome: 'approved' });

    await mount(`#${VALID_ID}.${publicKey}`);

    expect(document.body.textContent).toContain('Approve another browser');
    expect(document.body.textContent).toContain(expectedCode);
    expect(document.body.textContent).toContain('If someone sent you this link, deny it.');
    expect(document.body.textContent).toContain('alice@example.com');

    const approveBtn = [...document.body.querySelectorAll('button')].find(
      el => el.textContent === 'Approve',
    );
    if (approveBtn === undefined) throw new Error('expected Approve button');
    await act(async () => approveBtn.click());

    await eventually(() =>
      expect(bodyText()).toContain('Approved. The other browser takes it from here.'),
    );
    expect(mocks.approveDevicePairing).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'from-new-device',
        pairingId: VALID_ID,
        devicePublicKey: publicKey,
      }),
    );
  });

  it.each([
    { order: 'before the approval answers', isPollFirst: true },
    { order: 'after the approval answers', isPollFirst: false },
  ])(
    'keeps the approval when the last check finds the slot gone $order',
    async ({ isPollFirst }) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const { publicKey } = await generatePairingKeyPair();
      mocks.session = {
        userId: 'user-alice',
        email: 'alice@example.com',
        store: { owner: 'alice' },
      } as unknown as UnlockedVaultSession;
      const lastCheck = Promise.withResolvers<unknown>();
      const approval = Promise.withResolvers<unknown>();
      mocks.getPairingStatus
        .mockResolvedValueOnce({
          status: 'claimed',
          direction: 'from-new-device',
          devicePublicKey: publicKey,
          expiresInMs: PAIRING_LIFETIME_MS,
        })
        .mockReturnValueOnce(lastCheck.promise);
      mocks.approveDevicePairing.mockReturnValue(approval.promise);
      await mount(`#${VALID_ID}.${publicKey}`);
      await act(async () => void (await vi.advanceTimersByTimeAsync(PAIRING_LIFETIME_MS)));
      expect(mocks.getPairingStatus).toHaveBeenCalledTimes(2);

      const approveButton = [...document.body.querySelectorAll('button')].find(
        ({ textContent }) => textContent === 'Approve',
      );
      if (approveButton === undefined) throw new Error('expected Approve button');
      await act(async () => approveButton.click());
      const answers = [
        () => lastCheck.resolve({ status: 'approved' }),
        () => approval.resolve({ outcome: 'approved' }),
      ];
      for (const answer of isPollFirst ? answers : answers.toReversed()) {
        await act(async () => answer());
      }

      await eventually(() =>
        expect(bodyText()).toContain('Approved. The other browser takes it from here.'),
      );
      expect(bodyText()).not.toContain('no longer active');
    },
  );

  it('shows Back to logging in on an invalid link when logged out, and handles hashchange while mounted', async () => {
    await mount('#not-valid');
    expect(document.body.textContent).toContain('Back to logging in');
    expect(document.body.textContent).not.toContain('Open YOZZ');

    // Now log in and receive a second valid link via hashchange while already mounted!
    const { publicKey } = await generatePairingKeyPair();
    mocks.session = {
      userId: 'user-alice',
      email: 'alice@example.com',
      mode: 'passkey',
      vaultCreatedAt: 1000,
      unlockVersion: 1,
      store: { owner: 'alice' },
    } as unknown as UnlockedVaultSession;
    mocks.getPairingStatus.mockResolvedValue({
      status: 'claimed',
      direction: 'from-new-device',
      devicePublicKey: publicKey,
      expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
      expiresInMs: PAIRING_LIFETIME_MS,
    });

    window.history.replaceState(null, '', `/pair/approve#${VALID_ID}.${publicKey}`);
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await eventually(() => expect(bodyText()).toContain('Approve another browser'));

    expect(window.location.hash).toBe('');
    expect(mocks.getPairingStatus).toHaveBeenCalledWith(VALID_ID);
    expect(document.body.textContent).toContain('Approve another browser');
  });
});
