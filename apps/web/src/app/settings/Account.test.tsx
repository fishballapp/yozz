// @vitest-environment jsdom
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AccountPasskey,
  addPasskeyToSession,
  confirmIdentity,
  deleteAccount,
  listPasskeys,
} from '../../vault/unlock';
import { Account } from './Account';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sessionOf = (userId: string, email: string, mode: 'password' | 'passkey' = 'password') => ({
  userId,
  email,
  mode,
  vaultCreatedAt: 1000,
  unlockVersion: 1,
  store: { owner: userId },
});

/** A session a test can end or replace; each held step is resolved by hand. */
const mocks = vi.hoisted(() => ({
  generation: 0,
  session: null as unknown,
  setSession: vi.fn(),
  lock: vi.fn(async () => {}),
  navigate: vi.fn(async (_options: unknown) => {}),
  signingOut: Promise.withResolvers<{ error: null }>(),
  createPairing: vi.fn(),
  getPairingStatus: vi.fn(),
  approveDevicePairing: vi.fn(),
  rejectPairing: vi.fn(async () => {}),
  cancelPairing: vi.fn(async () => {}),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  Link: ({
    children,
    to,
    className,
    'aria-label': label,
  }: {
    children: React.ReactNode;
    to: string;
    className?: string;
    'aria-label'?: string;
  }) => (
    <a href={to} className={className} aria-label={label}>
      {children}
    </a>
  ),
}));
vi.mock('../../vault/session', () => ({
  useVault: () => ({ session: mocks.session, setSession: mocks.setSession, lock: mocks.lock }),
}));
vi.mock('../../store/MailProvider', () => ({
  useMail: () => ({
    watchSession: () => {
      const taken = mocks.generation;
      return () => mocks.generation === taken;
    },
  }),
}));
vi.mock('../../vault/unlock', () => ({
  MIN_PASSWORD_LENGTH: 12,
  UnlockError: class UnlockError extends Error {},
  needsFreshSession: (error: unknown) => error === 'not fresh',
  switchModeToPasskey: vi.fn(),
  switchModeToPassword: vi.fn(),
  addPasskeyToSession: vi.fn(),
  confirmIdentity: vi.fn(async () => {}),
  deleteAccount: vi.fn(async () => {}),
  listPasskeys: vi.fn(async () => []),
  removePasskey: vi.fn(async () => 2),
  renamePasskey: vi.fn(async () => {}),
}));
vi.mock('../../vault/api', () => ({
  vaultApi: {
    forAccount: () => ({
      createPairing: (...args: unknown[]) => mocks.createPairing(...args),
      getPairingStatus: (...args: unknown[]) => mocks.getPairingStatus(...args),
      rejectPairing: () => mocks.rejectPairing(),
      cancelPairing: () => mocks.cancelPairing(),
    }),
  },
}));
vi.mock('../../vault/pairing', async importOriginal => {
  const actual = await importOriginal<typeof import('../../vault/pairing')>();
  return {
    ...actual,
    approveDevicePairing: (...args: unknown[]) => mocks.approveDevicePairing(...args),
  };
});
vi.mock('../../vault/cli-keys', () => ({
  listCliKeys: vi.fn(async () => []),
  revokeCliKey: vi.fn(async () => {}),
}));
vi.mock('../../vault/auth-client', () => ({ signOut: () => mocks.signingOut.promise }));
vi.mock('../../vault/passkey-prf', async importOriginal => ({
  ...(await importOriginal<typeof import('../../vault/passkey-prf')>()),
  checkPasskeyPrfCapability: async () => 'supported',
}));
vi.mock('../../vault/api-base-url', () => ({
  isApiConfigured: () => true,
  getApiBaseUrl: () => 'http://api.test',
}));
// The real one is a Base UI portal; modelled as its two shapes: a trigger, or a controlled question.
vi.mock('../../ui/ConfirmDialog', async () => {
  const { useState } = await import('react');
  return {
    ConfirmDialog: ({
      title,
      description,
      children,
      confirmLabel,
      cancelLabel = 'Cancel',
      triggerLabel,
      trigger,
      open,
      onOpenChange,
      isConfirmEnabled = true,
      onConfirm,
    }: {
      title: string;
      description: string;
      children?: React.ReactNode;
      confirmLabel?: string;
      cancelLabel?: string;
      triggerLabel?: string;
      trigger?: unknown;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      isConfirmEnabled?: boolean;
      onConfirm?: () => Promise<void>;
    }) => {
      const [openHere, setOpenHere] = useState(false);
      const isOpen = open ?? openHere;
      const setOpen = (next: boolean) => {
        setOpenHere(next);
        onOpenChange?.(next);
      };
      return (
        <>
          {trigger !== undefined && (
            <button type="button" onClick={() => setOpen(true)}>
              {triggerLabel}
            </button>
          )}
          {isOpen && (
            <div role="alertdialog">
              <h2>{title}</h2>
              <p>{description}</p>
              {children}
              <button type="button" onClick={() => setOpen(false)}>
                {cancelLabel}
              </button>
              {confirmLabel !== undefined && onConfirm !== undefined && (
                <button
                  type="button"
                  disabled={!isConfirmEnabled}
                  onClick={() =>
                    void onConfirm().then(
                      () => setOpen(false),
                      () => {},
                    )
                  }
                >
                  {confirmLabel}
                </button>
              )}
            </div>
          )}
        </>
      );
    },
  };
});

const unmounts: (() => Promise<void>)[] = [];
const realSetTimeout = globalThis.setTimeout;

const PINNED_NOW = Temporal.Instant.from('2026-12-12T12:00:00Z').epochMilliseconds;
const PAIRING_LIFETIME_MS = 180_000;

let rerender = async () => {};

const mount = async (notice?: 'changed') => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  rerender = () => act(async () => root.render(<Account notice={notice} />));
  await rerender();
};

/** The last match: a dialog's own button comes after the trigger that opened it. */
const button = (label: string) =>
  [...document.body.querySelectorAll('button')].findLast(
    candidate => candidate.textContent === label,
  );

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

/**
 * Waits while fake timers are installed without advancing them (`vi.waitFor` and `vi.waitUntil`
 * both call `vi.advanceTimersByTime` on every tick).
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

const click = async (label: string) => {
  const found = button(label);
  if (found === undefined) throw new Error(`no "${label}" button`);
  await act(async () => found.click());
};

/** Types into the delete question's field. */
const typeConfirmation = async (value: string) => {
  const input = document.getElementById('delete-account-confirm');
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!(input instanceof HTMLInputElement) || setValue === undefined) {
    throw new Error('no confirmation field');
  }
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

/** A sign-in as someone else over this session, in this tab: the page stays mounted. */
const replaceSession = async () => {
  mocks.generation += 1;
  mocks.session = sessionOf('user-bob', 'bob@example.com');
  await rerender();
};

beforeEach(() => {
  mocks.session = sessionOf('user-alice', 'alice@example.com');
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  // Reset, not cleared: a test whose held retry never ran must not hand it to the next.
  vi.resetAllMocks();
});

describe('Account', () => {
  it('locks nothing and goes nowhere once the session ended under the sign-out', async () => {
    await mount();
    await click('Log out');

    mocks.generation += 1;
    await act(async () => mocks.signingOut.resolve({ error: null }));
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  describe('a change that needs a fresh sign-in', () => {
    beforeEach(() => {
      mocks.session = sessionOf('user-alice', 'alice@example.com', 'passkey');
    });

    it('is not offered to the account that signed in over the session it was refused in', async () => {
      vi.mocked(addPasskeyToSession).mockRejectedValueOnce('not fresh');
      await mount();
      await click('Add passkey');
      await eventually(() => expect(document.body.textContent).toContain('Confirm it’s you'));

      await replaceSession();
      expect(document.body.textContent).not.toContain('Confirm it’s you');
      expect(confirmIdentity).not.toHaveBeenCalled();
    });

    it('omits the passkey confirmation button when PublicKeyCredential is unavailable', async () => {
      const original = globalThis.PublicKeyCredential;
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        value: undefined,
        configurable: true,
      });
      try {
        vi.mocked(addPasskeyToSession).mockRejectedValueOnce('not fresh');
        await mount();
        await click('Add passkey');
        await eventually(() => expect(document.body.textContent).toContain('Confirm it’s you'));
        expect(button('Confirm with your passkey')).toBeUndefined();
        expect(document.body.textContent).toContain(
          "This browser cannot use a passkey to confirm it's you.",
        );
      } finally {
        Object.defineProperty(globalThis, 'PublicKeyCredential', {
          value: original,
          configurable: true,
        });
      }
    });
  });

  describe('other devices', () => {
    it('lets a password account start a pairing slot from Link a device', async () => {
      mocks.session = sessionOf('user-alice', 'alice@example.com', 'password');
      mocks.createPairing.mockResolvedValueOnce({
        pairingId: `${'D'.repeat(42)}A`,
        expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
        expiresInMs: PAIRING_LIFETIME_MS,
      });

      await mount();
      await click('Link a device');
      await eventually(() => expect(button('Copy link')).toBeDefined());
      expect(mocks.createPairing).toHaveBeenCalledTimes(1);
    });

    it('starts a fresh code instead of 404ing on the old session slot if Approve hits SESSION_NOT_FRESH', async () => {
      const originalPk = globalThis.PublicKeyCredential;
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        value: class {},
        configurable: true,
      });
      // What the pairing poll reads; `setImmediate` stays real so React and the mocks can settle.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      vi.setSystemTime(PINNED_NOW);
      try {
        const firstId = `${'A'.repeat(42)}A`;
        const freshId = `${'B'.repeat(42)}A`;
        const peerPub = `${'C'.repeat(42)}A`;
        mocks.session = sessionOf('user-alice', 'alice@example.com', 'passkey');
        mocks.createPairing
          .mockResolvedValueOnce({
            pairingId: firstId,
            expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
            expiresInMs: PAIRING_LIFETIME_MS,
          })
          .mockResolvedValueOnce({
            pairingId: freshId,
            expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
            expiresInMs: PAIRING_LIFETIME_MS,
          });
        mocks.getPairingStatus.mockResolvedValueOnce({
          status: 'claimed',
          direction: 'from-unlocked',
          devicePublicKey: peerPub,
          expiresAt: PINNED_NOW + PAIRING_LIFETIME_MS,
          expiresInMs: PAIRING_LIFETIME_MS,
        });
        mocks.approveDevicePairing.mockRejectedValueOnce('not fresh');

        await mount();
        await click('Link a device');
        await waitForRender(() => button('Copy link') !== undefined, 'initial pairing link');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
        });
        await waitForRender(
          () =>
            document.body.textContent?.includes('Approve another browser') === true &&
            button('Approve')?.disabled === false,
          'claimed approval state',
        );

        // Approving hits SESSION_NOT_FRESH -> Confirm it’s you opens -> confirming starts a fresh code!
        await click('Approve');
        await waitForRender(
          () => document.body.textContent?.includes('Confirm it’s you') === true,
          'fresh sign-in prompt',
        );
        await click('Confirm with your passkey');
        await waitForRender(
          () =>
            mocks.createPairing.mock.calls.length === 2 &&
            document.body.textContent?.includes('Copy link') === true,
          'fresh pairing code',
        );

        expect(mocks.approveDevicePairing).toHaveBeenCalledTimes(1);
        expect(mocks.getPairingStatus).toHaveBeenCalledTimes(1);
        expect(mocks.createPairing).toHaveBeenCalledTimes(2);
        expect(document.body.textContent).toContain('Copy link');
      } finally {
        vi.useRealTimers();
        Object.defineProperty(globalThis, 'PublicKeyCredential', {
          value: originalPk,
          configurable: true,
        });
      }
    });
  });

  describe('a pairing poll still in flight when the pairing is settled here', () => {
    const PAIRING_ID = `${'A'.repeat(42)}A`;
    const CLAIMED = {
      status: 'claimed',
      direction: 'from-unlocked',
      devicePublicKey: `${'C'.repeat(42)}A`,
      expiresInMs: 2_000,
    };
    const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const text = () => document.body.textContent ?? '';

    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      vi.setSystemTime(PINNED_NOW);
      mocks.createPairing.mockResolvedValue({
        pairingId: PAIRING_ID,
        expiresInMs: PAIRING_LIFETIME_MS,
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Both answers land before React renders the first: only the order they came in tells them apart. */
    const answerTogether = (settled: PromiseWithResolvers<void>, answerPoll: () => void) =>
      act(async () => {
        settled.resolve();
        for (let turn = 0; turn < 25; turn += 1) await Promise.resolve();
        answerPoll();
      });

    it.each([
      {
        answer: 'a claim',
        answerPoll: (poll: PromiseWithResolvers<unknown>) => poll.resolve(CLAIMED),
      },
      {
        answer: 'a slot that is gone',
        answerPoll: (poll: PromiseWithResolvers<unknown>) =>
          poll.reject(new VaultApiError('NOT_FOUND', 'gone', 404)),
      },
    ])('leaves Cancel standing over $answer', async ({ answerPoll }) => {
      const poll = Promise.withResolvers<unknown>();
      const cancelled = Promise.withResolvers<void>();
      mocks.getPairingStatus.mockReturnValueOnce(poll.promise);
      mocks.cancelPairing.mockReturnValueOnce(cancelled.promise);
      await mount();
      await click('Link a device');
      await waitForRender(() => button('Copy link') !== undefined, 'the pairing link');
      await advance(1_500);
      expect(mocks.getPairingStatus).toHaveBeenCalledTimes(1);

      await click('Cancel');
      await answerTogether(cancelled, () => answerPoll(poll));
      await waitForRender(() => button('Link a device')?.disabled === false, 'the idle section');
      expect(text()).not.toContain('Approve another browser');
      expect(text()).not.toContain('This code expired');
      await advance(5_000);
      expect(mocks.getPairingStatus).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: 'Approve', outcome: 'Approved. The other browser takes it from here.' },
      { label: 'Deny', outcome: 'Denied. The other browser was not logged in.' },
    ])('leaves $label standing', async ({ label, outcome }) => {
      const poll = Promise.withResolvers<unknown>();
      const settled = Promise.withResolvers<void>();
      mocks.getPairingStatus.mockResolvedValueOnce(CLAIMED).mockReturnValueOnce(poll.promise);
      mocks.approveDevicePairing.mockImplementation(async () => {
        await settled.promise;
        return { outcome: 'approved' };
      });
      mocks.rejectPairing.mockReturnValueOnce(settled.promise);
      await mount();
      await click('Link a device');
      await waitForRender(() => button('Copy link') !== undefined, 'the pairing link');
      await advance(1_500);
      await waitForRender(() => button(label)?.disabled === false, 'the approval');
      // The countdown ends, which asks the server once more.
      await advance(2_000);
      expect(mocks.getPairingStatus).toHaveBeenCalledTimes(2);

      await click(label);
      await answerTogether(settled, () => poll.resolve(CLAIMED));
      await waitForRender(() => text().includes(outcome), 'the outcome');
      expect(button('Approve')).toBeUndefined();
    });
  });

  describe('passkeys', () => {
    const LAPTOP: AccountPasskey = {
      id: 'pk-laptop',
      credentialId: 'cred-laptop',
      name: 'MacBook',
      addedAt: Temporal.Instant.from('2026-09-01T12:00:00Z').epochMilliseconds,
    };
    const PHONE: AccountPasskey = {
      id: 'pk-phone',
      credentialId: 'cred-phone',
      name: null,
      addedAt: Temporal.Instant.from('2026-10-05T12:00:00Z').epochMilliseconds,
    };

    beforeEach(() => {
      mocks.session = sessionOf('user-alice', 'alice@example.com', 'passkey');
      vi.mocked(listPasskeys).mockResolvedValue([LAPTOP, PHONE]);
    });

    it('shows the account that signed in over the pane none of the one before', async () => {
      await mount();
      const bobsList = Promise.withResolvers<readonly AccountPasskey[]>();
      vi.mocked(listPasskeys).mockReturnValueOnce(bobsList.promise);
      mocks.session = sessionOf('user-bob', 'bob@example.com', 'passkey');
      mocks.generation += 1;
      await rerender();

      expect(document.body.querySelectorAll('li')).toHaveLength(0);
      expect(listPasskeys).toHaveBeenLastCalledWith('user-bob');
      await act(async () => bobsList.resolve([PHONE]));
      expect(document.body.textContent).toContain('Passkey');
    });

    it('updates session unlockVersion after removing a passkey so this browser stays logged in', async () => {
      await mount();
      const removeBtn = document.body.querySelector<HTMLButtonElement>(
        'button[aria-label^="Remove MacBook"]',
      );
      if (!removeBtn) throw new Error('expected Remove MacBook button');
      await act(async () => {
        removeBtn.click();
      });
      await click('Remove passkey');
      await eventually(() =>
        expect(mocks.setSession).toHaveBeenCalledWith(
          expect.objectContaining({ unlockVersion: 2 }),
        ),
      );
    });
  });

  describe('delete account', () => {
    it('says it cannot be undone and keeps Delete account off until DELETE is typed', async () => {
      await mount();
      await click('Delete account');
      expect(document.body.textContent).toContain('This cannot be undone.');
      expect(document.body.textContent).toContain('alice@example.com');
      expect(button('Delete account')?.disabled).toBe(true);

      await typeConfirmation('delete');
      expect(button('Delete account')?.disabled).toBe(true);
      await typeConfirmation('DELETE');
      expect(button('Delete account')?.disabled).toBe(false);
      expect(deleteAccount).not.toHaveBeenCalled();
    });

    it('is closed and empty for the account that signed in over the pane, who is never deleted by it', async () => {
      await mount();
      await click('Delete account');
      await typeConfirmation('DELETE');
      expect(button('Delete account')?.disabled).toBe(false);

      await replaceSession();
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();

      await click('Delete account');
      expect(document.body.textContent).toContain('bob@example.com');
      expect(button('Delete account')?.disabled).toBe(true);
      expect(deleteAccount).not.toHaveBeenCalled();
    });

    it('lands on the signed-out screen only once this device has forgotten its keys', async () => {
      const forgetting = Promise.withResolvers<void>();
      mocks.lock.mockReturnValueOnce(forgetting.promise);
      await mount();
      await click('Delete account');
      await typeConfirmation('DELETE');
      await click('Delete account');
      await eventually(() => expect(mocks.lock).toHaveBeenCalledTimes(1));
      expect(mocks.navigate).not.toHaveBeenCalled();

      await act(async () => forgetting.resolve());
      await eventually(() =>
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/login', search: { deleted: true } }),
      );
    });
  });
});
