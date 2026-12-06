// @vitest-environment jsdom

import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddAddress } from './AddAddress';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const FOUND = {
  status: 'found',
  config: {
    imap: { host: 'imap.example.com', port: 993 },
    smtp: { host: 'smtp.example.com', port: 465 },
    username: 'address',
    source: 'provider',
    sourceDomain: 'example.com',
  },
} as const;

/** The store as the form sees it, with a session a test can end, as a lock or a sign-in would. */
const mocks = vi.hoisted(() => ({
  generation: 0,
  identities: [] as AddressRecord[],
  putAddress: vi.fn<(record: AddressRecord) => Promise<void>>(async () => {}),
  navigate: vi.fn(async (_options: unknown) => {}),
  lookupResult: null as unknown,
  /** The IMAP credential test waits here. */
  imapTest: null as PromiseWithResolvers<void> | null,
  /** A failure for the IMAP test to report, when set. */
  imapFailure: null as MailConnectionFailure | null,
  /** The address lookup waits here, when set. */
  lookupGate: null as PromiseWithResolvers<void> | null,
}));

vi.mock('../../store/MailProvider', () => ({
  useMail: () => ({
    identities: mocks.identities,
    putAddress: mocks.putAddress,
    isDemo: false,
    watchSession: () => {
      const taken = mocks.generation;
      return () => mocks.generation === taken;
    },
  }),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <a href="/" onClick={onClick}>
      {children}
    </a>
  ),
}));

vi.mock('../../addresses/autoconfig', async importOriginal => ({
  ...(await importOriginal<typeof import('../../addresses/autoconfig')>()),
  lookupMailServers: async () => {
    await mocks.lookupGate?.promise;
    return mocks.lookupResult;
  },
}));
vi.mock('../../relay/probe', () => ({
  testImap: async () => {
    await mocks.imapTest?.promise;
    if (mocks.imapFailure !== null) return { ok: false, error: mocks.imapFailure };
    return { ok: true, value: undefined };
  },
  testSmtp: async () => ({ ok: true, value: undefined }),
}));

const endSession = () => {
  mocks.generation += 1;
};

const unmounts: (() => Promise<void>)[] = [];

vi.mock('../../vault/api-base-url', () => ({
  isApiConfigured: () => true,
  getApiBaseUrl: () => 'http://localhost',
}));

const mount = async ({ isFirst = false } = {}) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<AddAddress isFirst={isFirst} />));
  unmounts.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  return host;
};

const type = (page: HTMLElement, id: string, value: string) => {
  const input = page.querySelector<HTMLInputElement>(`#${id}`);
  if (input === null) throw new Error(`no #${id}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

/** The open step's heading, as its number and title. */
const openStepOf = (page: HTMLElement) =>
  page.querySelector('h3[aria-current="step"]')?.textContent;

/** Only the open step renders a form, so the page's one form is the step to submit. */
const submitStep = async (page: HTMLElement) => {
  const form = page.querySelector('form');
  if (form === null) throw new Error('no open step');
  await act(async () => form.requestSubmit());
};

/** The address (with no name) through its lookup, to the servers step. */
const toServers = async (page: HTMLElement, addressValue = 'alice@example.com') => {
  await act(async () => type(page, 'connect-address', addressValue));
  await submitStep(page);
  await vi.waitFor(() => expect(openStepOf(page)).toBe('2Servers'));
};

/** The whole flow to the password step, with the password typed. */
const toPassword = async (page: HTMLElement) => {
  await toServers(page);
  await submitStep(page);
  await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));
  await act(async () => type(page, 'connect-password', 'pw'));
};

const submitAll = async (page: HTMLElement) => {
  await toPassword(page);
  await submitStep(page);
};

beforeEach(() => {
  mocks.lookupResult = FOUND;
  mocks.imapTest = null;
  mocks.imapFailure = null;
  mocks.lookupGate = null;
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  mocks.identities = [];
  vi.clearAllMocks();
});

describe('AddAddress', () => {
  it('ends an add whose page is left during its test, before it stores anything', async () => {
    mocks.imapTest = Promise.withResolvers();
    const page = await mount();
    await toPassword(page);
    await submitStep(page);
    await act(async () => unmounts.pop()?.());
    await act(async () => mocks.imapTest?.resolve());
    await act(async () => {});
    expect(mocks.putAddress).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('ends an add when Cancel is pressed during its test, before it stores anything', async () => {
    mocks.imapTest = Promise.withResolvers();
    const page = await mount();
    await toPassword(page);
    await submitStep(page);
    const cancel = [...page.querySelectorAll('a')].find(a => a.textContent === 'Cancel');
    // A user's click. jsdom's click() skips an element inside a disabled fieldset; a browser does not.
    expect(cancel).toBeDefined();
    await act(async () => cancel?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => mocks.imapTest?.resolve());
    await act(async () => {});
    expect(mocks.putAddress).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('stores nothing once the session ended under the credential test', async () => {
    mocks.imapTest = Promise.withResolvers();
    const page = await mount();
    await submitAll(page);

    endSession();
    await act(async () => mocks.imapTest?.resolve());
    expect(mocks.putAddress).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});
