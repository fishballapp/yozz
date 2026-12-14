// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Enrol } from './Enrol';
import type { PrfCapability } from './passkey-prf';
import { AlreadyEnrolledError } from './unlock';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The screen over a signed-in account with no vault yet. What these guard: a vault another tab
 * created first sends this one to log in (the check once matched a message that no longer existed),
 * a cancelled passkey prompt gives both choices back, and the password path never hides.
 */
const mocks = vi.hoisted(() => ({
  prf: 'supported' as PrfCapability,
  navigate: vi.fn(async (_options: unknown) => {}),
  setSession: vi.fn(),
  createPasskeyVault: vi.fn(),
  createPasswordVault: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useSearch: () => ({}),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock('./session', () => ({
  useVault: () => ({ setSession: mocks.setSession, lock: vi.fn() }),
}));

vi.mock('./api-base-url', () => ({
  isApiConfigured: () => true,
  getApiBaseUrl: () => 'http://api.test',
}));

vi.mock('./auth-client', () => ({
  getSession: async () => ({ data: { user: { id: 'user-1', email: 'alice@example.com' } } }),
}));

vi.mock('./api', () => ({
  vaultApi: { forAccount: () => ({ getUnlockStatus: async () => ({ mode: null }) }) },
}));

vi.mock('./passkey-prf', async importOriginal => ({
  ...(await importOriginal<typeof import('./passkey-prf')>()),
  checkPasskeyPrfCapability: async () => mocks.prf,
}));

vi.mock('./unlock', async importOriginal => ({
  ...(await importOriginal<typeof import('./unlock')>()),
  createPasskeyVault: (...args: unknown[]) => mocks.createPasskeyVault(...args),
  createPasswordVault: (...args: unknown[]) => mocks.createPasswordVault(...args),
}));

const unmounts: (() => Promise<void>)[] = [];

const mount = async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Enrol />));
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector('#enrol-password')).not.toBeNull());
  return host;
};

const buttonNamed = (page: HTMLElement, name: string) =>
  [...page.querySelectorAll('button')].find(button => button.textContent === name);

beforeEach(() => {
  mocks.prf = 'supported';
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  vi.clearAllMocks();
});

describe('Enrol', () => {
  it('offers a passkey and an open password form side by side, without focusing the password', async () => {
    const page = await mount();

    expect(buttonNamed(page, 'Create passkey')).toBeDefined();
    expect(buttonNamed(page, 'Create password')).toBeDefined();
    // A focused field raises a phone's keyboard over the passkey choice.
    expect(document.activeElement).toBe(document.body);
    const guide = page.querySelector<HTMLAnchorElement>(
      'a[href="https://yozz.app/blog/passkey-or-password"]',
    );
    expect(guide?.target).toBe('_blank');
  });

  it('still offers the passkey when the browser does not say whether it can', async () => {
    mocks.prf = 'unknown';
    const page = await mount();

    expect(buttonNamed(page, 'Create passkey')).toBeDefined();
  });

  it('offers only the password when the browser cannot do passkey encryption', async () => {
    mocks.prf = 'unsupported';
    const page = await mount();

    expect(buttonNamed(page, 'Create passkey')).toBeUndefined();
    expect(page.querySelector('h1')?.textContent).toBe('Set a password');
    expect(page.querySelector('h2')).toBeNull();
    expect(
      page.querySelector<HTMLAnchorElement>('a[href="https://yozz.app/blog/passkey-or-password"]'),
    ).not.toBeNull();
  });

  it('sends the person to log in when another tab created the vault first', async () => {
    mocks.createPasskeyVault.mockRejectedValueOnce(new AlreadyEnrolledError('password'));
    const page = await mount();

    await act(async () => buttonNamed(page, 'Create passkey')?.click());

    expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/login' }));
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it('gives both choices back after a cancelled passkey prompt, and says it was cancelled', async () => {
    const dismissed = new Error('The operation either timed out or was not allowed.');
    dismissed.name = 'NotAllowedError';
    const prompt = Promise.withResolvers<never>();
    mocks.createPasskeyVault.mockReturnValueOnce(prompt.promise);
    const page = await mount();

    await act(async () => buttonNamed(page, 'Create passkey')?.click());
    expect(buttonNamed(page, 'Create password')?.disabled).toBe(true);

    await act(async () => prompt.reject(dismissed));

    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      'The passkey prompt was cancelled or timed out. Try again.',
    );
    expect(buttonNamed(page, 'Create passkey')?.disabled).toBe(false);
    expect(buttonNamed(page, 'Create password')?.disabled).toBe(false);
    expect(mocks.setSession).not.toHaveBeenCalled();
  });
});
