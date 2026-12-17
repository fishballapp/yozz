// @vitest-environment jsdom

import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoconfigLookup } from '../../addresses/autoconfig';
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
  lookupResult: { status: 'none' } as AutoconfigLookup,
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

/** What a lookup finds for a domain whose servers are `imapHost` and `smtpHost`. */
const foundAt = (imapHost: string, smtpHost: string | null): AutoconfigLookup => ({
  status: 'found',
  config: {
    imap: { host: imapHost, port: 993 },
    smtp: smtpHost === null ? null : { host: smtpHost, port: 465 },
    username: 'address',
    source: 'ispdb',
    sourceDomain: 'example.com',
  },
});

const buttonsNamed = (page: HTMLElement, name: string) =>
  [...page.querySelectorAll('button')].filter(button => button.textContent === name);

const buttonNamed = (page: HTMLElement, name: string) => buttonsNamed(page, name)[0];

const click = async (element: HTMLElement | undefined | null) => {
  if (element == null) throw new Error('nothing to click');
  await act(async () => element.click());
};

const fieldValue = (page: HTMLElement, id: string) =>
  page.querySelector<HTMLInputElement>(`#${id}`)?.value;

/** From the servers step, through Continue, to the password step with `password` typed. */
const typePassword = async (page: HTMLElement, password: string) => {
  await submitStep(page);
  await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));
  await act(async () => type(page, 'connect-password', password));
};

const GMAIL = foundAt('imap.gmail.com', 'smtp.gmail.com');
const GOOGLE_GROUPED = 'abcd efgh ijkl mnop';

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

  it('starts with the address field blank', async () => {
    const page = await mount({ isFirst: true });
    expect(fieldValue(page, 'connect-address')).toBe('');
  });

  it('keeps each field mounted and focused while it is typed in', async () => {
    mocks.lookupResult = foundAt('imap.example.com', null);
    const page = await mount();
    const typeTwice = async (id: string) => {
      const input = page.querySelector<HTMLInputElement>(`#${id}`);
      input?.focus();
      for (const value of ['1', '12']) {
        await act(async () => type(page, id, value));
        expect(page.querySelector(`#${id}`), id).toBe(input);
        expect(document.activeElement, id).toBe(input);
      }
    };

    for (const id of ['connect-address', 'connect-name']) await typeTwice(id);
    await toServers(page);
    for (const server of ['imap', 'smtp']) {
      for (const part of ['host', 'port']) await typeTwice(`connect-${server}-${part}`);
    }
    await submitStep(page);
    await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));
    for (const id of ['connect-username', 'connect-password']) await typeTwice(id);
  });

  describe('a Google app password', () => {
    it('loses the spaces Google shows it with, for Gmail servers', async () => {
      mocks.lookupResult = GMAIL;
      const page = await mount();
      await toServers(page, 'alice@gmail.com');
      await typePassword(page, ` ${GOOGLE_GROUPED} `);
      await submitStep(page);

      await vi.waitFor(() => expect(mocks.putAddress).toHaveBeenCalledTimes(1));
      const [record] = mocks.putAddress.mock.calls[0] ?? [];
      expect(record?.smtp.password).toBe('abcdefghijklmnop');
      expect(record?.imap?.password).toBe('abcdefghijklmnop');
    });

    it('trims surrounding whitespace on a pasted 16-letter Gmail app password', async () => {
      mocks.lookupResult = GMAIL;
      const page = await mount();
      await toServers(page, 'alice@gmail.com');
      await typePassword(page, ' abcdefghijklmnop ');
      await submitStep(page);

      await vi.waitFor(() => expect(mocks.putAddress).toHaveBeenCalledTimes(1));
      expect(mocks.putAddress.mock.calls[0]?.[0]?.smtp.password).toBe('abcdefghijklmnop');
    });

    it('keeps its spaces when one of the servers is not Google’s', async () => {
      mocks.lookupResult = GMAIL;
      const page = await mount();
      await toServers(page, 'alice@gmail.com');
      await click(buttonNamed(page, 'Edit'));
      await act(async () => type(page, 'connect-smtp-host', 'smtp.example.com'));
      await typePassword(page, GOOGLE_GROUPED);
      await submitStep(page);

      await vi.waitFor(() => expect(mocks.putAddress).toHaveBeenCalledTimes(1));
      expect(mocks.putAddress.mock.calls[0]?.[0]?.smtp.password).toBe(GOOGLE_GROUPED);
    });

    it('keeps its spaces for any other provider', async () => {
      const page = await mount();
      await toServers(page);
      await typePassword(page, GOOGLE_GROUPED);
      await submitStep(page);

      await vi.waitFor(() => expect(mocks.putAddress).toHaveBeenCalledTimes(1));
      expect(mocks.putAddress.mock.calls[0]?.[0]?.smtp.password).toBe(GOOGLE_GROUPED);
    });
  });

  describe('a password typed for other servers', () => {
    it('is cleared when a server host is edited', async () => {
      const page = await mount();
      await toServers(page);
      await typePassword(page, 'secret-for-example');

      // The second Change is the servers step's; the first is the address's.
      await click(buttonsNamed(page, 'Change')[1]);
      await click(buttonNamed(page, 'Edit'));
      await act(async () => type(page, 'connect-imap-host', 'imap.elsewhere.example'));
      await submitStep(page);
      await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));

      expect(fieldValue(page, 'connect-password')).toBe('');
    });

    it('is cleared when another address is looked up', async () => {
      const page = await mount();
      await toServers(page);
      await typePassword(page, 'secret-for-example');

      await click(buttonNamed(page, 'Change'));
      await toServers(page, 'bob@example.org');
      await submitStep(page);
      await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));

      expect(fieldValue(page, 'connect-password')).toBe('');
    });

    it('is cleared when Send-only is toggled', async () => {
      const page = await mount();
      await toServers(page);
      await click(page.querySelector<HTMLInputElement>('input[type="checkbox"]'));
      await typePassword(page, 'smtp-only-secret');

      await click(buttonsNamed(page, 'Change')[1]);
      await click(page.querySelector<HTMLInputElement>('input[type="checkbox"]'));
      await submitStep(page);
      await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));

      expect(fieldValue(page, 'connect-password')).toBe('');
    });
  });

  describe('a Microsoft mailbox', () => {
    // Production autoconfig only carries implicit-TLS ports, so Microsoft's 587 SMTP comes back null.
    const OUTLOOK = foundAt('outlook.office365.com', null);

    it('is stopped at the servers step, with a way back to the address and no Send-only toggle', async () => {
      mocks.lookupResult = OUTLOOK;
      const page = await mount();
      await toServers(page, 'alice@hotmail.co.uk');

      expect(page.textContent).toContain("Microsoft accounts can't connect to YOZZ yet.");
      expect(page.querySelector('input[type="checkbox"]')).toBeNull();
      expect(buttonNamed(page, 'Continue')).toBeUndefined();

      await click(buttonNamed(page, 'Use a different address'));
      expect(openStepOf(page)).toBe('1Address');
      expect(document.activeElement?.id).toBe('connect-address');
    });

    it('on a custom domain can still send through another SMTP server once Send-only is ticked', async () => {
      mocks.lookupResult = OUTLOOK;
      const page = await mount();
      await toServers(page, 'alice@contoso.example');

      expect(page.textContent).toContain("Microsoft 365 mailboxes can't connect to YOZZ yet.");
      expect(buttonNamed(page, 'Continue')).toBeUndefined();

      await click(page.querySelector<HTMLInputElement>('input[type="checkbox"]'));

      expect(page.textContent).not.toContain("can't connect to YOZZ yet");
      expect(page.textContent).toContain(
        'Enter a separate SMTP server for this address. Only port 465 works through the relay.',
      );
      expect(fieldValue(page, 'connect-smtp-host')).toBe('');
      expect(fieldValue(page, 'connect-smtp-port')).toBe('465');
      expect(buttonNamed(page, 'Continue')).toBeDefined();

      // Microsoft's own SMTP host typed back in keeps the field open and fails inline on Continue.
      await act(async () => type(page, 'connect-smtp-host', 'smtp.office365.com'));
      expect(fieldValue(page, 'connect-smtp-host')).toBe('smtp.office365.com');
      await submitStep(page);
      expect(openStepOf(page)).toBe('2Servers');
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Microsoft's SMTP servers use port 587 (STARTTLS)",
      );

      // Replacing it with a separate port-465 SMTP server proceeds to the password step.
      await act(async () => type(page, 'connect-smtp-host', 'smtp.postmarkapp.com'));
      await submitStep(page);
      await vi.waitFor(() => expect(openStepOf(page)).toBe('3Password'));
    });

    it('catches a manually typed Microsoft host on Continue without clearing the fields', async () => {
      mocks.lookupResult = { status: 'none' };
      const page = await mount();
      await toServers(page, 'alice@contoso.example');

      await act(async () => type(page, 'connect-imap-host', 'outlook.office365.com'));
      await act(async () => type(page, 'connect-smtp-host', 'smtp.office365.com'));
      expect(fieldValue(page, 'connect-imap-host')).toBe('outlook.office365.com');

      await submitStep(page);
      expect(openStepOf(page)).toBe('2Servers');
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Microsoft 365 mailboxes require Microsoft's OAuth sign-in",
      );
    });

    it('is not mistaken for a domain that only ends in a Microsoft name', async () => {
      mocks.lookupResult = foundAt('imap.notoutlook.com', 'smtp.notoutlook.com');
      const page = await mount();
      await toServers(page, 'alice@notoutlook.com');

      expect(buttonNamed(page, 'Continue')).toBeDefined();
    });
  });
});
