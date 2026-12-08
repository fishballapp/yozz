// @vitest-environment jsdom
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
      rejectPairing: vi.fn(async () => {}),
      cancelPairing: vi.fn(async () => {}),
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
vi.mock('../../vault/passkey-prf', () => ({
  checkPasskeyPrfCapability: async () => 'supported',
  PasskeyPrfError: class PasskeyPrfError extends Error {},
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

let rerender = async () => {};

const mount = async (notice?: 'changed') => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  rerender = () => act(async () => root.render(<Account notice={notice} />));
  await rerender();
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
};

/** The last match: a dialog's own button comes after the trigger that opened it. */
const button = (label: string) =>
  [...document.body.querySelectorAll('button')].findLast(
    candidate => candidate.textContent === label,
  );

/** Drains microtasks inside the act scope so a rejected check and its render land before reads. */
const click = async (label: string) => {
  const found = button(label);
  if (found === undefined) throw new Error(`no "${label}" button`);
  await act(async () => {
    found.click();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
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
      expect(document.body.textContent).toContain('Confirm it’s you');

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
        expect(document.body.textContent).toContain('Confirm it’s you');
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
    it('shows Link a device on both password and passkey accounts', async () => {
      mocks.session = sessionOf('user-alice', 'alice@example.com', 'password');
      await mount();
      expect(document.body.textContent).toContain('Other devices');
      expect(button('Link a device')).toBeDefined();

      mocks.session = sessionOf('user-alice', 'alice@example.com', 'passkey');
      await rerender();
      expect(document.body.textContent).toContain('Other devices');
      expect(button('Link a device')).toBeDefined();
    });

    it('starts a fresh code instead of 404ing on the old session slot if Approve hits SESSION_NOT_FRESH', async () => {
      const originalPk = globalThis.PublicKeyCredential;
      const realSetTimeout = globalThis.setTimeout;
      Object.defineProperty(globalThis, 'PublicKeyCredential', {
        value: class {},
        configurable: true,
      });
      vi.useFakeTimers();
      try {
        const firstId = `${'A'.repeat(42)}A`;
        const freshId = `${'B'.repeat(42)}A`;
        const peerPub = `${'C'.repeat(42)}A`;
        mocks.session = sessionOf('user-alice', 'alice@example.com', 'passkey');
        mocks.createPairing
          .mockResolvedValueOnce({
            pairingId: firstId,
            expiresAt: Date.now() + 180_000,
            expiresInMs: 180_000,
          })
          .mockResolvedValueOnce({
            pairingId: freshId,
            expiresAt: Date.now() + 180_000,
            expiresInMs: 180_000,
          });
        mocks.getPairingStatus.mockResolvedValueOnce({
          status: 'claimed',
          direction: 'from-unlocked',
          devicePublicKey: peerPub,
          expiresAt: Date.now() + 180_000,
          expiresInMs: 180_000,
        });
        mocks.approveDevicePairing.mockRejectedValueOnce('not fresh');

        await mount();
        await click('Link a device');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
        });
        for (let i = 0; i < 200; i++) {
          const approveBtn = button('Approve');
          if (approveBtn !== undefined && !approveBtn.disabled) break;
          await act(async () => {
            await new Promise<void>(resolve => realSetTimeout(resolve, 10));
          });
        }
        expect(document.body.textContent).toContain('Approve another browser');
        expect(button('Approve')?.disabled).toBe(false);

        // Approving hits SESSION_NOT_FRESH -> Confirm it’s you opens -> confirming starts a fresh code!
        await click('Approve');
        expect(document.body.textContent).toContain('Confirm it’s you');
        await click('Confirm with your passkey');
        await act(async () => {
          for (let i = 0; i < 8; i++) await Promise.resolve();
        });

        expect(mocks.approveDevicePairing).toHaveBeenCalledTimes(1);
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
      expect(mocks.setSession).toHaveBeenCalledWith(expect.objectContaining({ unlockVersion: 2 }));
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
      expect(mocks.navigate).not.toHaveBeenCalled();

      await act(async () => forgetting.resolve());
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/login', search: { deleted: true } });
    });
  });
});
