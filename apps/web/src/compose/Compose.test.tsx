// @vitest-environment jsdom

import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { ComposeDraft } from '@yozz.app/mail/compose/draft';
import type { Attachment } from '@yozz.app/mail/threads/thread';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Composer } from '../store/use-composer';
import { toast } from '../ui/Toast';
import { Compose } from './Compose';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type SendAnswer = Awaited<ReturnType<Composer['send']>>;

const DRAFT: ComposeDraft = {
  startedAsReply: false,
  identityId: 'me@x.test',
  to: 'you@x.test',
  cc: '',
  bcc: '',
  subject: 'Plans',
  body: 'Hello',
  attachments: [],
};

const ME: AddressRecord = {
  address: 'me@x.test',
  senderName: 'Me Myself',
  smtp: { host: 'smtp.x.test', port: 465, username: 'me', password: 'pw' },
  imap: { host: 'imap.x.test', port: 993, username: 'me', password: 'pw' },
};

const RELAY: AddressRecord = {
  address: 'news@relay.test',
  smtp: { host: 'smtp.relay.test', port: 587, username: 'news', password: 'pw' },
};

/** The store as the composer sees it; `generation` is what a lock or a sign-in moves on. */
const mail = vi.hoisted(() => ({
  generation: 0,
  identities: [] as AddressRecord[],
  send: vi.fn(),
  attach: vi.fn(),
  retryUpload: vi.fn(),
  detach: vi.fn(),
  /** The URL's intent; with none, the composer stays mounted and holds no draft. */
  compose: 'new' as string | undefined,
  draft: null as ComposeDraft | null,
  draftConflict: null as unknown,
  openSendState: null as Composer['openSendState'],
  sendRefusal: null as Composer['sendRefusal'],
  isOpenSendOver: false,
  sendAgain: vi.fn(),
  backToEditing: vi.fn(),
  finishWithoutCopy: vi.fn(),
  readStoredFile: async (_fileId: string): Promise<Uint8Array<ArrayBuffer> | null> => null,
  session: { userId: 'user-1' } as { userId: string } | null,
}));
const navigate = vi.hoisted(() => vi.fn());
const reading = vi.hoisted(() => ({ files: null as PromiseWithResolvers<Attachment[]> | null }));

vi.mock('@tanstack/react-router', () => ({
  useSearch: () => ({ compose: mail.compose }),
  useNavigate: () => navigate,
  useLocation: () => '/m/unified',
}));
vi.mock('../vault/session', () => ({ useVault: () => ({ session: mail.session }) }));
vi.mock('./draft', async importOriginal => ({
  ...(await importOriginal<typeof import('./draft')>()),
  readAttachments: () => reading.files?.promise,
}));
vi.mock('../store/MailProvider', () => ({
  useComposer: () => ({
    draft: mail.compose === undefined ? null : (mail.draft ?? DRAFT),
    seedDraft: () => (mail.compose === undefined ? null : (mail.draft ?? DRAFT)),
    updateDraft: vi.fn(),
    send: mail.send,
    attach: mail.attach,
    detach: mail.detach,
    retryUpload: mail.retryUpload,
    draftConflict: mail.draftConflict,
    draftError: null,
    resolveDraftConflict: vi.fn(),
    openSendState: mail.openSendState,
    sendRefusal: mail.sendRefusal,
    isOpenDraftFrozen: mail.openSendState !== null,
    isOpenSendOver: mail.isOpenSendOver,
    sendAgain: mail.sendAgain,
    backToEditing: mail.backToEditing,
    finishWithoutCopy: mail.finishWithoutCopy,
    discardDraft: vi.fn(),
  }),
  useMail: () => ({
    threads: [],
    identities: mail.identities,
    ownedAddresses: [],
    drafts: [],
    sentCopyError: null,
    readStoredFile: (fileId: string) => mail.readStoredFile(fileId),
    watchSession: () => {
      const taken = mail.generation;
      return () => mail.generation === taken;
    },
  }),
}));

const root = createRoot(document.createElement('div'));

const buttonNamed = (label: string) =>
  [...document.querySelectorAll('button')].find(({ textContent }) => textContent === label);

const press = async (label: string) => {
  const button = buttonNamed(label);
  if (button === undefined) throw new Error(`no ${label} button`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    button.click();
  });
};

const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent);

beforeEach(async () => {
  mail.generation = 0;
  mail.compose = 'new';
  mail.identities = [ME, RELAY];
  // jsdom has no matchMedia; a phone-width window, where the composer is never docked.
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  await act(async () => root.render(<Compose />));
});

afterEach(async () => {
  await act(async () => root.render(null));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mail.send.mockReset();
  mail.attach.mockReset();
  mail.openSendState = null;
  mail.sendRefusal = null;
  mail.isOpenSendOver = false;
  mail.sendAgain.mockReset();
  mail.backToEditing.mockReset();
  navigate.mockReset();
  reading.files = null;
});

describe('a composer mounted with the app', () => {
  it.each([
    { intent: 'new', title: 'New message' },
    { intent: 'reply:m1', title: 'Reply' },
  ])('opens on $intent and closes again without remounting', async ({ intent, title }) => {
    const consoleError = vi.spyOn(console, 'error');
    const show = async (compose: string | undefined) => {
      mail.compose = compose;
      await act(async () => root.render(<Compose />));
    };
    const dialog = () => document.querySelector('[role="dialog"]:not([data-closed])');
    // A new root, so its first render is the closed one.
    await act(async () => root.render(null));

    await show(undefined);
    expect(dialog()).toBeNull();
    await show(intent);
    expect(dialog()?.textContent).toContain(title);
    await show(undefined);
    expect(dialog()).toBeNull();
    await act(async () => root.render(null));
    // React reports a changed hook order here before it throws.
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('a send on the open draft', () => {
  const offered = async (state: Composer['openSendState']) => {
    mail.openSendState = state;
    await act(async () => root.render(<Compose />));
    const labels = ['Send again', 'Back to editing', 'Save to Sent', 'Finish without copy'];
    return [...document.querySelectorAll('button')]
      .map(({ textContent }) => textContent)
      .filter(label => labels.includes(label ?? ''));
  };

  it('offers nothing while it runs', async () => {
    expect(await offered('sending')).toEqual([]);
    expect(alerts()).toEqual(['Sending. This draft is frozen until it finishes.']);
  });

  it('asks about a send nobody saw the answer to', async () => {
    expect(await offered('unconfirmed')).toEqual(['Send again', 'Back to editing']);
    expect(alerts()).toEqual(['This may already have been sent.']);
  });

  it('offers only the copy on one SMTP accepted, so nothing can send it twice', async () => {
    expect(await offered('accepted')).toEqual(['Save to Sent', 'Finish without copy']);
    expect(alerts()).toEqual(['This was sent, but could not be saved to Sent.']);
    const finish = [...document.querySelectorAll('button')].find(
      button => button.textContent === 'Finish without copy',
    );
    await act(async () => finish?.click());
    expect(mail.finishWithoutCopy).toHaveBeenCalledTimes(1);
    await press('Preview');
    expect(buttonNamed('Send')?.disabled).toBe(true);
  });
});

describe('a draft the mail server refused', () => {
  it('says why on its own draft once reopened, and on no other', async () => {
    mail.sendRefusal = { message: 'smtp.x.test: 554 Message rejected', draftKey: 'k-refused' };
    mail.draft = { ...DRAFT, draftKey: 'k-refused' };
    await act(async () => root.render(<Compose />));
    expect(alerts()).toEqual(['smtp.x.test: 554 Message rejected']);

    mail.draft = { ...DRAFT, draftKey: 'k-other' };
    await act(async () => root.render(<Compose />));
    expect(alerts()).toEqual([]);
    mail.draft = null;
  });
});

/** Presses Send with the claim held, ends the session, then lets the claim answer. */
const sendAcrossSessionEnd = async (answer: (claim: PromiseWithResolvers<SendAnswer>) => void) => {
  const claim = Promise.withResolvers<SendAnswer>();
  mail.send.mockReturnValue(claim.promise);
  await press('Preview');
  const sendButton = buttonNamed('Send');
  if (sendButton === undefined) throw new Error('the composer offers no Send');
  await act(async () => sendButton.click());
  expect(mail.send).toHaveBeenCalledTimes(1);

  mail.generation += 1;
  await act(async () => {
    answer(claim);
    await claim.promise.catch(() => {});
  });
};

describe('a send whose session ended during its claim', () => {
  it('leaves the next session its composer, and says nothing of the send', async () => {
    const added = vi.spyOn(toast, 'add');
    await sendAcrossSessionEnd(claim =>
      claim.resolve({ ok: true, value: { settled: Promise.resolve({ state: 'ended' }) } }),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
  });

  it('shows the next session none of its refusal', async () => {
    await sendAcrossSessionEnd(claim =>
      claim.resolve({ ok: false, error: { kind: 'error', detail: 'smtp.x refused it' } }),
    );
    expect(alerts()).toEqual([]);
  });

  it('shows the next session none of its failure', async () => {
    await sendAcrossSessionEnd(claim => claim.reject(new Error('the vault at x.test is gone')));
    expect(alerts()).toEqual([]);
  });
});

describe('an edit from another device while a Send waits on uploads', () => {
  const resolver = (name: string) =>
    [...document.querySelectorAll('button')].find(button => button.textContent === name);

  afterEach(() => {
    mail.draftConflict = null;
  });

  it('cannot be resolved until the wait ends: their text would go with your files', async () => {
    mail.draftConflict = { draftKey: 'k-1', draftId: 'k-1@2', record: {} };
    const claim = Promise.withResolvers<SendAnswer>();
    mail.send.mockReturnValue(claim.promise);
    await act(async () => root.render(<Compose />));
    await press('Preview');
    expect(resolver('Load theirs')?.disabled).toBe(false);
    expect(resolver('Keep mine')?.disabled).toBe(false);

    const sendButton = resolver('Send');
    await act(async () => sendButton?.click());
    expect(resolver('Load theirs')?.disabled).toBe(true);
    expect(resolver('Keep mine')?.disabled).toBe(true);

    await act(async () =>
      claim.resolve({ ok: false, error: { kind: 'error', detail: 'refused' } }),
    );
    expect(resolver('Load theirs')?.disabled).toBe(false);
  });
});

describe('files whose read finishes after the session ended', () => {
  const pick = async () => {
    reading.files = Promise.withResolvers<Attachment[]>();
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error('the composer offers no file picker');
    const file = new File(['secret'], 'payslip.pdf', { type: 'application/pdf' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    mail.generation += 1;
    return reading.files;
  };

  it('are not attached to the next session’s draft', async () => {
    const read = await pick();
    await act(async () =>
      read.resolve([{ name: 'payslip.pdf', size: 6, kind: 'pdf', content: new Uint8Array(6) }]),
    );
    expect(mail.attach).not.toHaveBeenCalled();
  });

  it('report no failure to the next session', async () => {
    const read = await pick();
    await act(async () => read.reject(new Error('payslip.pdf could not be read')));
    expect(alerts()).toEqual([]);
  });
});

describe("a draft's file chips", () => {
  const stored = { id: 'file-1', name: 'plan.pdf', size: 2048, kind: 'pdf' } as const;
  const showing = async (attachments: ComposeDraft['attachments']) => {
    mail.draft = { ...DRAFT, attachments };
    await act(async () => root.render(<Compose />));
  };
  afterEach(() => {
    mail.draft = null;
    mail.retryUpload.mockReset();
    mail.detach.mockReset();
  });

  it('asks before saving a file whose bytes carry notes, as a forward brings one', async () => {
    const program = new Uint8Array(0x48);
    program.set([0x4d, 0x5a]);
    new DataView(program.buffer).setUint32(0x3c, 0x40, true);
    program.set([0x50, 0x45, 0, 0], 0x40);
    const made = vi.fn(() => 'blob:test/0');
    vi.stubGlobal('URL', { ...URL, createObjectURL: made, revokeObjectURL: vi.fn() });
    try {
      await showing([
        {
          ...stored,
          name: 'invoice.pdf',
          mimeType: 'application/pdf',
          upload: 'uploaded',
          content: program,
        },
      ]);
      const download = document.querySelector<HTMLButtonElement>(
        '[aria-label="Download invoice.pdf, 2.0 KB"]',
      );
      if (download === null) throw new Error('no download on the chip');
      await act(async () => download.click());
      expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
        'This file is a Windows executable, but its extension is .pdf.',
      );
      expect(made).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('the download question', () => {
    const program = (() => {
      const bytes = new Uint8Array(0x48);
      bytes.set([0x4d, 0x5a]);
      new DataView(bytes.buffer).setUint32(0x3c, 0x40, true);
      bytes.set([0x50, 0x45, 0, 0], 0x40);
      return bytes;
    })();
    const noted = {
      ...stored,
      name: 'invoice.pdf',
      mimeType: 'application/pdf',
      upload: 'uploaded',
    } as const;
    const made = vi.fn(() => 'blob:test/0');
    const question = () => document.querySelector('[role="alertdialog"]');
    const clickDownload = async () => {
      const download = document.querySelector<HTMLButtonElement>(
        '[aria-label="Download invoice.pdf, 2.0 KB"]',
      );
      if (download === null) throw new Error('no download on the chip');
      await act(async () => download.click());
    };

    beforeEach(() => {
      made.mockClear();
      vi.stubGlobal('URL', { ...URL, createObjectURL: made, revokeObjectURL: vi.fn() });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      mail.session = { userId: 'user-1' };
      mail.readStoredFile = async () => null;
    });

    it('dies with the draft: nothing is held, and the next draft is not asked', async () => {
      await showing([{ ...noted, content: program }]);
      await clickDownload();
      expect(question()).not.toBeNull();
      await showing([]);
      expect(question()).toBeNull();
      await showing([{ ...stored, id: 'file-9', name: 'notes.txt', upload: 'uploaded' }]);
      expect(question()).toBeNull();
      expect(made).not.toHaveBeenCalled();
    });

    it('dies with the session: a lock drops it', async () => {
      await showing([{ ...noted, content: program }]);
      await clickDownload();
      expect(question()).not.toBeNull();
      mail.session = null;
      await act(async () => root.render(<Compose />));
      expect(question()).toBeNull();
      expect(made).not.toHaveBeenCalled();
    });

    it('saves nothing when the file is removed while it loads', async () => {
      const loading = Promise.withResolvers<Uint8Array<ArrayBuffer> | null>();
      mail.readStoredFile = () => loading.promise;
      // A file with no notes, which would save at once if the chip still acted on it.
      await showing([{ ...stored, upload: 'uploaded' }]);
      const download = document.querySelector<HTMLButtonElement>(
        '[aria-label="Download plan.pdf, 2.0 KB"]',
      );
      if (download === null) throw new Error('no download on the chip');
      await act(async () => download.click());
      await showing([]);
      await act(async () => loading.resolve(new Uint8Array([1, 2, 3])));
      expect(question()).toBeNull();
      expect(made).not.toHaveBeenCalled();
    });
  });
});
