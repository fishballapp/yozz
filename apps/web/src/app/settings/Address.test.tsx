// @vitest-environment jsdom

import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Address } from './Address';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SEND_ONLY: AddressRecord = {
  address: 'alice@example.com',
  senderName: 'Alice',
  smtp: { host: 'smtp.example.com', port: 465, username: 'alice', password: 'pw' },
};
const INBOUND: AddressRecord = {
  ...SEND_ONLY,
  imap: { host: 'imap.example.com', port: 993, username: 'alice', password: 'pw' },
};

/**
 * The store's addresses, re-rendering the page when they change, as `useMail` would, and a session a
 * test can end, as a lock or a sign-in would.
 */
const mocks = vi.hoisted(() => ({
  generation: 0,
  address: 'alice@example.com',
  identities: [] as readonly AddressRecord[],
  listeners: new Set<() => void>(),
  removeAddress: vi.fn<(address: string) => Promise<void>>(),
  replaceAddress: vi.fn<(record: AddressRecord) => Promise<void>>(),
  setSenderName: vi.fn<(address: string, senderName: string) => Promise<void>>(),
  navigate: vi.fn(async (_options: unknown) => {}),
  testImap: vi.fn<(imap: unknown) => Promise<Result<void, MailConnectionFailure>>>(),
  testSmtp: vi.fn<(smtp: unknown) => Promise<Result<void, MailConnectionFailure>>>(),
}));

const setIdentities = (identities: readonly AddressRecord[]) => {
  mocks.identities = identities;
  for (const listener of mocks.listeners) listener();
};

vi.mock('../../store/MailProvider', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useMail: () => ({
      identities: useSyncExternalStore(
        listener => {
          mocks.listeners.add(listener);
          return () => mocks.listeners.delete(listener);
        },
        () => mocks.identities,
      ),
      isDemo: false,
      removeAddress: mocks.removeAddress,
      replaceAddress: mocks.replaceAddress,
      setSenderName: mocks.setSenderName,
      watchSession: () => {
        const taken = mocks.generation;
        return () => mocks.generation === taken;
      },
    }),
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ address: mocks.address }),
  useNavigate: () => mocks.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
}));

vi.mock('../../relay/probe', () => ({ testImap: mocks.testImap, testSmtp: mocks.testSmtp }));

const OK = { ok: true, value: undefined } as const;
const REFUSED = (error: MailConnectionFailure) => ({ ok: false, error }) as const;

const unmounts: (() => Promise<void>)[] = [];

const mount = async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Address />));
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  return host;
};

const button = (label: string) => {
  const found = [...document.body.querySelectorAll('button')].findLast(
    candidate => candidate.textContent === label,
  );
  if (found === undefined) throw new Error(`no "${label}" button`);
  return found;
};

const section = (label: string) => {
  const found = [...document.body.querySelectorAll('section')].find(
    candidate => candidate.querySelector('h3')?.textContent === label,
  );
  if (found === undefined) throw new Error(`no "${label}" section`);
  return found;
};

const field = (id: string) => {
  const found = document.getElementById(id);
  if (!(found instanceof HTMLInputElement)) throw new Error(`no #${id} field`);
  return found;
};

const typeInto = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const submit = async (form: Element | null) => {
  await act(async () =>
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
};

beforeEach(() => {
  mocks.address = SEND_ONLY.address;
  mocks.testImap.mockResolvedValue(OK);
  mocks.testSmtp.mockResolvedValue(OK);
  mocks.replaceAddress.mockResolvedValue();
  mocks.setSenderName.mockResolvedValue();
  setIdentities([SEND_ONLY]);
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  vi.clearAllMocks();
});

describe('Servers', () => {
  beforeEach(() => {
    setIdentities([INBOUND]);
    mocks.address = INBOUND.address;
  });

  it('tests both servers, naming each, then stores the record, keeping a blank password', async () => {
    const imap = Promise.withResolvers<Result<void, MailConnectionFailure>>();
    mocks.testImap.mockReturnValue(imap.promise);
    await mount();
    await act(async () => button('Edit').click());
    await typeInto(field('address-imap-host'), 'imap.other.example');
    await typeInto(field('address-username'), 'alice2');
    await submit(section('Servers').querySelector('form'));

    expect(button('Testing imap.other.example…').disabled).toBe(true);
    expect(button('Cancel').disabled).toBe(true);
    expect(mocks.replaceAddress).not.toHaveBeenCalled();

    await act(async () => imap.resolve(OK));
    expect(mocks.testSmtp).toHaveBeenCalled();
    expect(mocks.replaceAddress).toHaveBeenCalledWith({
      ...INBOUND,
      imap: { host: 'imap.other.example', port: 993, username: 'alice2', password: 'pw' },
      smtp: { ...INBOUND.smtp, username: 'alice2' },
    });
    expect(section('Servers').querySelector('form')).toBeNull();
  });

  it('keeps a failed IMAP test in the form, under the IMAP server, and stores nothing', async () => {
    mocks.testImap.mockResolvedValue(REFUSED({ kind: 'auth', text: 'AUTHENTICATIONFAILED' }));
    await mount();
    await act(async () => button('Edit').click());
    await typeInto(field('address-password'), 'wrong');
    await submit(section('Servers').querySelector('form'));

    const alert = section('Servers').querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('imap.example.com rejected the username or password');
    expect(alert?.previousElementSibling?.contains(field('address-imap-host'))).toBe(true);
    expect(mocks.testSmtp).not.toHaveBeenCalled();
    expect(mocks.replaceAddress).not.toHaveBeenCalled();
    expect(button('Save').disabled).toBe(false);
    expect(field('address-password').value).toBe('wrong');
  });

  it('stores nothing and shows nothing once the session ended under the tests', async () => {
    const imap = Promise.withResolvers<Result<void, MailConnectionFailure>>();
    mocks.testImap.mockReturnValue(imap.promise);
    await mount();
    await act(async () => button('Edit').click());
    await typeInto(field('address-password'), 'fresh');
    await submit(section('Servers').querySelector('form'));

    mocks.generation += 1;
    await act(async () => imap.resolve(OK));
    expect(mocks.testSmtp).not.toHaveBeenCalled();
    expect(mocks.replaceAddress).not.toHaveBeenCalled();
  });
});
