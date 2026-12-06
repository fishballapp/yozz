// @vitest-environment jsdom

import { ADDRESS_RECORD_TYPE, type AddressRecord } from '@yozz.app/mail/addresses/record';
import { claimSend, createDraft, listDrafts } from '@yozz.app/mail/compose/draft-vault';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTools } from '../agent/AgentTools';
import type { AgentTool } from '../agent/tools';
// Loaded up front, so the work a test holds runs on as soon as it is let go, and so two sessions'
// first syncs never race the mocked module's factory into handing one of them the real sync.
import '@yozz.app/mail/compose/send-machine';
import '@yozz.app/mail/threads/sync';
import '../compose/submit';
import { SENT_RECORD_TYPE } from '@yozz.app/mail/compose/sent-record';
import { signMessage } from '@yozz.app/mail/testing/dkim-signer';
import { fakeFileStore } from '@yozz.app/mail/testing/fake-file-store';
import { fakeRecordStore } from '@yozz.app/mail/testing/fake-record-store';
import type { ThreadState } from '@yozz.app/mail/threads/thread';
import type { FileStore } from '@yozz.app/mail/vault/file-store';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { MailProvider, useComposer, useMail } from './MailProvider';

/** The vault's file half, which these tests do not exercise. */
const noFiles = fakeFileStore().store;

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** A point work stops at: `reached` once something waits there, which waits until `open`. */
type Gate = {
  readonly reached: Promise<void>;
  readonly open: () => void;
  readonly pass: () => Promise<void>;
};

const gate = (): Gate => {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    open: () => opened.resolve(),
    pass: () => {
      reached.resolve();
      return opened.promise;
    },
  };
};

const mocks = vi.hoisted(() => ({
  // What the mail store reads of the session.
  session: null as {
    readonly userId: string;
    readonly store: RecordStore;
    readonly files: FileStore;
  } | null,
  /** Counts live managers, one per session. */
  managers: 0,
  /** Every IMAP task that reached a manager: which session's, and for which address. */
  runs: [] as { manager: number; mailbox: string }[],
  /** The IMAP password each of those tasks would have logged in with. */
  logins: [] as string[],
  threads: [] as ThreadState[],
  /** Held SMTP: the send waits here before its `submitted` phase is written. */
  smtp: null as PromiseWithResolvers<void> | null,
  /** The next folder sync mark read waits here. */
  markRead: null as Gate | null,
  /** The next navigation waits here. */
  navigation: null as Gate | null,
  /** What a task that reaches a manager answers; refused as offline unless a test says otherwise. */
  answer: null as unknown,
  /** The next body written to the device cache waits here. */
  bodyWrite: null as Gate | null,
  /** The next DNS-over-HTTPS lookup waits here, which keeps a message's sender check pending. */
  doh: null as Gate | null,
  /** The key record DNS answers with; none is a name that does not exist. */
  dohRecord: null as string | null,
  /** How many bodies were written to the device cache. */
  bodiesWritten: 0,
  /** The next task to reach a manager waits here before it answers. */
  task: null as Gate | null,
  /**
   * Whether a sync lands (as failed, asking for no task) instead of never landing. A sync that never
   * lands is how most tests keep tasks out of the way, but an edit's teardown waits for the old
   * sync to end, as the real one does once it is stale, so a test that edits an address needs one
   * that ends. Without it the test races whether the sync had started when the edit came.
   */
  syncLands: false as boolean,
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => async () => {
    const held = mocks.navigation;
    mocks.navigation = null;
    await held?.pass();
  },
  useParams: () => ({}),
}));

vi.mock('../vault/session', () => ({ useVault: () => ({ session: mocks.session }) }));
vi.mock('../relay/live', () => ({
  createLiveManager: () => {
    mocks.managers += 1;
    const manager = mocks.managers;
    return {
      run: async (mailbox: AddressRecord) => {
        mocks.runs.push({ manager, mailbox: mailbox.address });
        mocks.logins.push(mailbox.imap?.password ?? '');
        const held = mocks.task;
        mocks.task = null;
        await held?.pass();
        return mocks.answer ?? { ok: false, error: { kind: 'error', detail: 'offline' } };
      },
      close: async () => {},
      closeAll: async () => {},
      state: () => ({ status: 'closed' }),
    };
  },
}));
vi.mock('../threads/cache', () => ({
  createMailCache: () => ({
    clear: async () => {},
    folder: () => ({
      getBody: async () => null,
      putBody: async () => {
        mocks.bodiesWritten += 1;
        const write = mocks.bodyWrite;
        mocks.bodyWrite = null;
        await write?.pass();
      },
      listSummaries: async () => [],
      getSync: async () => {
        const read = mocks.markRead;
        mocks.markRead = null;
        await read?.pass();
        return { name: 'INBOX', uidValidity: 1, lastUid: 7, complete: true };
      },
    }),
  }),
  clearMailCache: async () => {},
}));
vi.mock('@yozz.app/mail/threads/hydrate', async importOriginal => ({
  ...(await importOriginal<typeof import('@yozz.app/mail/threads/hydrate')>()),
  cachedSummaries: async () => ({}),
  cachedPreviews: async () => ({}),
}));
// A sync that never lands and asks for no task, so every task a test sees is the one under test.
vi.mock('@yozz.app/mail/threads/sync', async importOriginal => ({
  ...(await importOriginal<typeof import('@yozz.app/mail/threads/sync')>()),
  syncMailbox: () =>
    mocks.syncLands
      ? Promise.resolve({
          byFolder: {},
          state: { status: 'failed', failure: { kind: 'error', detail: 'offline' }, at: 0 },
        })
      : new Promise(() => {}),
  prefetchBodies: () => {},
}));
vi.mock('@yozz.app/mail/threads/summaries', async importOriginal => ({
  ...(await importOriginal<typeof import('@yozz.app/mail/threads/summaries')>()),
  threadsFromMailboxes: () => mocks.threads,
}));
vi.mock('../compose/submit', () => ({
  submitBytes: async () => {
    await mocks.smtp?.promise;
    return { ok: true, value: undefined };
  },
}));

// This jsdom exposes no `localStorage`; the composer writes its device copy there.
const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
});

// The only network the store reaches by itself is the sender check's key lookup.
vi.stubGlobal('fetch', async () => {
  const held = mocks.doh;
  mocks.doh = null;
  await held?.pass();
  const record = mocks.dohRecord;
  return new Response(
    JSON.stringify(
      record === null
        ? { Status: 3 }
        : { Status: 0, Answer: [{ name: 'k', type: 16, data: `"${record}"` }] },
    ),
  );
});

/** Held by both sessions under the same servers: the case where a socket could be shared. */
const ALICE: AddressRecord = {
  address: 'alice@example.com',
  imap: { host: 'imap.example.com', port: 993, username: 'alice', password: 'pw' },
  smtp: { host: 'smtp.example.com', port: 465, username: 'alice', password: 'pw' },
};

/** The same address with no mailbox: its Sent copy is a vault record. */
const SEND_ONLY: AddressRecord = { address: ALICE.address, smtp: ALICE.smtp };

/** A vault holding one address, whose next write or next listing of one type can be held. */
const vault = async (address: AddressRecord = ALICE) => {
  const { store } = fakeRecordStore();
  await store.put({
    type: ADDRESS_RECORD_TYPE,
    naturalKey: address.address,
    plaintext: JSON.stringify(address),
  });
  let nextPut: Gate | null = null;
  const heldLists = new Map<string, Gate>();
  const gated: RecordStore = {
    ...store,
    put: async input => {
      const write = nextPut;
      nextPut = null;
      await write?.pass();
      return store.put(input);
    },
    list: async type => {
      const read = heldLists.get(type);
      heldLists.delete(type);
      await read?.pass();
      return store.list(type);
    },
  };
  return {
    store: gated,
    holdNextPut: () => {
      nextPut = gate();
      return nextPut;
    },
    holdNextList: (type: string) => {
      const read = gate();
      heldLists.set(type, read);
      return read;
    },
  };
};

const sendPhases = async (store: RecordStore) =>
  (await listDrafts(store)).map(draft => draft.record.send?.state);

/** A draft a closed tab left out through SMTP and not yet in Sent: the next unlock resumes it. */
const leaveSubmitted = async (
  store: RecordStore,
  target: 'vault' | 'mailbox',
  subject = 'Plans',
) => {
  const sending = await createDraft(
    store,
    { from: ALICE.address, to: 'bob@example.org', cc: '', bcc: '', subject, body: 'Hi' },
    0,
  );
  if (!sending.ok) throw new Error('no draft to unlock');
  await claimSend(store, sending.handle.draftId, {
    messageId: `<${subject.toLowerCase()}@example.com>`,
    opId: 'op-1',
    state: 'submitted',
    claimedAt: 0,
    message: {
      head: new TextEncoder().encode('Subject: Plans\r\n\r\nHi').toBase64(),
      splices: [],
    },
    target: target === 'vault' ? 'vault' : { account: ALICE.address, folder: 'sent' },
  });
};

/** Lets held work that was let go run as far as it can across microtask turns. */
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 25; turn += 1) await Promise.resolve();
  });

const unmounts: (() => Promise<void>)[] = [];

const mount = async (store: RecordStore) => {
  mocks.session = { userId: 'user-1', files: noFiles, store };
  let mail: ReturnType<typeof useMail> | null = null;
  let composer: ReturnType<typeof useComposer> | null = null;
  const Probe = () => {
    mail = useMail();
    composer = useComposer();
    return null;
  };
  const root = createRoot(document.createElement('div'));
  const render = () =>
    act(async () =>
      root.render(
        <MailProvider>
          <AgentTools />
          <Probe />
        </MailProvider>,
      ),
    );
  await render();
  unmounts.push(() => act(async () => root.unmount()));
  const current = () => {
    if (mail === null) throw new Error('MailProvider did not render');
    return mail;
  };
  await vi.waitFor(() => expect(current().identities).not.toHaveLength(0));
  return {
    mail: current,
    composer: () => {
      if (composer === null) throw new Error('Composer did not render');
      return composer;
    },
    /** A lock and unlock, or a sign-in as another account: the provider tears one session down for the next. */
    replaceSession: async (session: NonNullable<typeof mocks.session>) => {
      mocks.session = session;
      await render();
      await vi.waitFor(() => expect(current().identities).not.toHaveLength(0));
    },
  };
};

/** Another account signing in to the same tab, holding the same address on the same servers. */
const nextAccount = async () => ({
  userId: 'user-2',
  files: noFiles,
  store: (await vault()).store,
});

/** Unread in ALICE's inbox, so a session holding that address holds it too. */
/** The message the server hands over for LUNCH's body. */
const LUNCH_RAW = new TextEncoder().encode('Subject: Lunch\r\n\r\nThe code is 4417.\r\n');

/**
 * LUNCH signed by example.org, and the key record that verifies it. DNS answers with the record
 * only when a test sets `mocks.dohRecord` to it: without, the signature has no key and the message
 * ends unverified.
 */
const signedLunch = async () => {
  const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)).toBase64();
  const signed = await signMessage(
    'From: Bob <bob@example.org>\r\nSubject: Lunch\r\n\r\nThe code is 4417.\r\n',
    {
      key: keys.privateKey,
      algorithm: 'ed25519-sha256',
      domain: 'example.org',
      selector: 'k',
      headers: ['from', 'subject'],
    },
  );
  return { raw: new TextEncoder().encode(signed), record: `v=DKIM1; k=ed25519; p=${raw}` };
};

const LUNCH: ThreadState = {
  id: 't1',
  mailboxes: [ALICE.address],
  subject: 'Lunch',
  isUnread: true,
  isReplied: false,
  isStarred: false,
  folders: ['inbox'],
  foldersByMailbox: { [ALICE.address]: ['inbox'] },
  messages: [
    {
      id: 'm1',
      fromName: 'Bob',
      fromAddress: 'bob@example.org',
      toAddress: ALICE.address,
      at: 1,
      body: [],
      locations: [{ mailbox: ALICE.address, folder: 'inbox', uidValidity: 1, uid: 7 }],
    },
  ],
};

/** The tools `AgentTools` registers once it mounts, as a browser agent would call them. */
const agentTools = () => {
  const registered: AgentTool[] = [];
  Object.defineProperty(document, 'modelContext', {
    value: {
      registerTool: async (tool: AgentTool) => {
        registered.push(tool);
      },
    },
    configurable: true,
  });
  return (name: string) => {
    const found = registered.find(tool => tool.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    return found;
  };
};

beforeEach(() => {
  mocks.managers = 0;
  mocks.runs.length = 0;
  mocks.logins.length = 0;
  mocks.threads = [];
  mocks.smtp = null;
  mocks.markRead = null;
  mocks.navigation = null;
  mocks.answer = null;
  mocks.bodyWrite = null;
  mocks.doh = null;
  mocks.dohRecord = null;
  mocks.bodiesWritten = 0;
  mocks.task = null;
  mocks.syncLands = false;
  storage.clear();
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  mocks.session = null;
  Reflect.deleteProperty(document, 'modelContext');
});

describe("an ended session's IMAP work", () => {
  it("a claimed send whose `submitted` write lands after the session ended never reaches the next session's connections", async () => {
    const theirs = await vault();
    const { composer, replaceSession } = await mount(theirs.store);
    await act(async () => {
      composer().seedDraft('new', {
        identityId: ALICE.address,
        to: 'bob@example.org',
        subject: 'Plans',
        body: 'See you there.',
      });
    });
    mocks.smtp = Promise.withResolvers();
    const { settled } = await act(async () => {
      const claimed = await composer().send();
      if (!claimed.ok) throw new Error('the send was refused at the claim');
      return { settled: claimed.value.settled };
    });
    const advance = theirs.holdNextPut();
    mocks.smtp.resolve();
    await act(() => advance.reached);

    await replaceSession(await nextAccount());
    advance.open();
    expect(await act(() => settled)).toEqual({ state: 'ended' });
    expect(mocks.runs).toEqual([]);

    // Out through SMTP and recorded as such, so the next unlock of that vault stores its copy.
    expect(await sendPhases(theirs.store)).toEqual(['submitted']);
    await replaceSession({ userId: 'user-1', files: noFiles, store: theirs.store });
    await vi.waitFor(() => expect(mocks.runs).toEqual([{ manager: 3, mailbox: ALICE.address }]));
  });

  it("an unlock whose Sent-record read lands after the session ended resumes nothing into the next session's", async () => {
    const theirs = await vault();
    await leaveSubmitted(theirs.store, 'mailbox');
    const sentRead = theirs.holdNextList(SENT_RECORD_TYPE);
    const { replaceSession } = await mount(theirs.store);
    await act(() => sentRead.reached);

    await replaceSession(await nextAccount());
    sentRead.open();
    await settle();
    expect(mocks.runs).toEqual([]);

    expect(await sendPhases(theirs.store)).toEqual(['submitted']);
    await replaceSession({ userId: 'user-1', files: noFiles, store: theirs.store });
    await vi.waitFor(() => expect(mocks.runs).toEqual([{ manager: 3, mailbox: ALICE.address }]));
  });

  it('an unlock whose Sent-record read lands after the session ended finishes no send; the next unlock does', async () => {
    const theirs = await vault(SEND_ONLY);
    await leaveSubmitted(theirs.store, 'vault');
    const sentRead = theirs.holdNextList(SENT_RECORD_TYPE);
    const { replaceSession } = await mount(theirs.store);
    await act(() => sentRead.reached);

    await replaceSession(await nextAccount());
    sentRead.open();
    await settle();
    expect(await sendPhases(theirs.store)).toEqual(['submitted']);

    await replaceSession({ userId: 'user-1', files: noFiles, store: theirs.store });
    await vi.waitFor(async () => expect(await sendPhases(theirs.store)).toEqual([]));
  });

  it('an unlock that ended under one resumed send starts no other', async () => {
    const theirs = await vault(SEND_ONLY);
    await leaveSubmitted(theirs.store, 'vault', 'Plans');
    await leaveSubmitted(theirs.store, 'vault', 'Lunch');
    // The first resumed send's Sent record.
    const sentWrite = theirs.holdNextPut();
    const { replaceSession } = await mount(theirs.store);
    await act(() => sentWrite.reached);

    await replaceSession(await nextAccount());
    sentWrite.open();
    await settle();
    // The one under way finished; the other waits for the next unlock of that vault.
    expect(await sendPhases(theirs.store)).toEqual(['submitted']);
  });

  it("a flag write whose folder read lands after the session ended never reaches the next session's connections", async () => {
    mocks.threads = [LUNCH];
    const { mail, replaceSession } = await mount((await vault()).store);
    const folderRead = gate();
    mocks.markRead = folderRead;
    act(() => {
      mail().markRead('t1');
    });
    await act(() => folderRead.reached);

    await replaceSession(await nextAccount());
    folderRead.open();
    await settle();
    expect(mocks.runs).toEqual([]);
  });

  it("an agent's navigation that lands after the session ended marks nothing read over the next session's connections", async () => {
    mocks.threads = [LUNCH];
    const tool = agentTools();
    const { replaceSession } = await mount((await vault()).store);
    const navigation = gate();
    mocks.navigation = navigation;
    const opened = tool('navigate').execute({ target: 'thread', threadId: 't1' });
    await act(() => navigation.reached);

    await replaceSession(await nextAccount());
    navigation.open();
    expect(await act(() => opened)).toEqual({ error: expect.stringContaining('logged out') });
    await settle();
    expect(mocks.runs).toEqual([]);
  });
});

/** Another address of the first account's: stored by it, never held by the next. */
const WORK: AddressRecord = {
  address: 'alice@work.example',
  imap: { host: 'imap.work.example', port: 993, username: 'alice', password: 'work-pw' },
  smtp: { host: 'smtp.work.example', port: 465, username: 'alice', password: 'work-pw' },
};

describe("an ended session's answers", () => {
  it('an address whose vault write lands after the session ended joins nothing in the next one', async () => {
    const theirs = await vault();
    const { mail, replaceSession } = await mount(theirs.store);
    const write = theirs.holdNextPut();
    const put = mail().putAddress(WORK);
    await act(() => write.reached);

    await replaceSession(await nextAccount());
    write.open();
    await act(() => put);
    expect(mail().identities.map(record => record.address)).toEqual([ALICE.address]);

    // Stored where it was typed, so that vault's next unlock lists it.
    const stored = await theirs.store.list(ADDRESS_RECORD_TYPE);
    expect(stored.map(row => row.naturalKey)).toContain(WORK.address);
  });

  it("a body whose sender check lands after the session ended is shown in nobody else's thread", async () => {
    const [message] = LUNCH.messages;
    if (message === undefined) throw new Error('no message');
    mocks.threads = [{ ...LUNCH, messages: [{ ...message, bodyStatus: 'pending', rawSize: 64 }] }];
    mocks.answer = { ok: true, value: (await signedLunch()).raw };
    const { mail, replaceSession } = await mount((await vault()).store);
    const lookup = gate();
    mocks.doh = lookup;
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);

    await replaceSession(await nextAccount());
    lookup.open();
    expect(await act(() => loaded)).toEqual({ status: 'failed' });
    expect(mail().threads[0]?.messages[0]?.body).toEqual([]);
    expect(mocks.bodiesWritten).toBe(0);
  });

  it('a body fetched across the end of its session is never written to the device cache', async () => {
    const [message] = LUNCH.messages;
    if (message === undefined) throw new Error('no message');
    mocks.threads = [{ ...LUNCH, messages: [{ ...message, bodyStatus: 'pending', rawSize: 64 }] }];
    mocks.answer = { ok: true, value: LUNCH_RAW };
    const { mail, replaceSession } = await mount((await vault()).store);
    const fetching = gate();
    mocks.task = fetching;
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => fetching.reached);

    // The lock's teardown clears this user's cache while the server is still answering.
    await replaceSession(await nextAccount());
    fetching.open();
    expect(await act(() => loaded)).toEqual({ status: 'failed' });
    expect(mocks.bodiesWritten).toBe(0);
  });

  it("an older page that lands after the session ended leaves the next session's page loading", async () => {
    const { mail, replaceSession } = await mount((await vault()).store);
    const theirPage = gate();
    mocks.task = theirPage;
    act(() => {
      void mail().loadOlder(ALICE.address);
    });
    await act(() => theirPage.reached);

    await replaceSession(await nextAccount());
    const ourPage = gate();
    mocks.task = ourPage;
    act(() => {
      void mail().loadOlder(ALICE.address);
    });
    await act(() => ourPage.reached);
    theirPage.open();
    await settle();
    expect(mail().isLoadingOlder(ALICE.address)).toBe(true);

    ourPage.open();
    await settle();
    expect(mail().isLoadingOlder(ALICE.address)).toBe(false);
  });
});

describe('an edited address', () => {
  beforeEach(() => {
    mocks.syncLands = true;
  });

  const lunchBody = () => {
    const [message] = LUNCH.messages;
    if (message === undefined) throw new Error('no message');
    mocks.threads = [{ ...LUNCH, messages: [{ ...message, bodyStatus: 'pending', rawSize: 64 }] }];
    mocks.answer = { ok: true, value: LUNCH_RAW };
  };

  it('is never logged into again with the credentials it had, by work that began before the edit', async () => {
    lunchBody();
    const { mail } = await mount((await vault()).store);
    const markRead = gate();
    mocks.markRead = markRead;
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => markRead.reached);

    await act(() =>
      mail().replaceAddress({
        ...ALICE,
        imap: { ...ALICE.imap, password: 'new-pw' },
      } as AddressRecord),
    );
    markRead.open();
    expect(await act(() => loaded)).toEqual({ status: 'failed' });
    expect(mocks.logins).not.toContain('pw');

    // Not left loading: back to pending, which the thread page fetches, now as the new record.
    expect(mail().threads[0]?.messages[0]?.bodyStatus).toBe('pending');
    const again = await act(() => mail().loadBody('t1', 'm1'));
    expect(again.status).toBe('loaded');
    expect(mocks.logins).toEqual(['new-pw']);
  });

  it('shows no body fetched for the mailbox it had once another host or login replaced it', async () => {
    lunchBody();
    mocks.answer = { ok: true, value: (await signedLunch()).raw };
    const { mail } = await mount((await vault()).store);
    const lookup = gate();
    mocks.doh = lookup;
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);

    await act(() =>
      mail().replaceAddress({
        ...ALICE,
        imap: { ...ALICE.imap, host: 'imap.other.example' },
      } as AddressRecord),
    );
    lookup.open();
    expect(await act(() => loaded)).toEqual({ status: 'failed' });
    expect(mail().threads[0]?.messages[0]?.body).toEqual([]);
  });

  it('goes back to pending when a login edit keeps the bodies and retires a check in flight', async () => {
    lunchBody();
    mocks.answer = { ok: true, value: (await signedLunch()).raw };
    const { mail } = await mount((await vault()).store);
    const lookup = gate();
    mocks.doh = lookup;
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);

    await act(() =>
      mail().replaceAddress({
        ...ALICE,
        imap: { ...ALICE.imap, password: 'new-pw' },
      } as AddressRecord),
    );
    lookup.open();
    expect(await act(() => loaded)).toEqual({ status: 'failed' });
    // Not left checking: the thread page fetches it again as the new record.
    expect(mail().threads[0]?.messages[0]?.bodyStatus).toBe('pending');
  });
});

describe("a message's sender check", () => {
  const openLunch = async () => {
    const [message] = LUNCH.messages;
    if (message === undefined) throw new Error('no message');
    mocks.threads = [
      {
        ...LUNCH,
        messages: [
          { ...message, fromAddress: 'bob@example.org', bodyStatus: 'pending', rawSize: 64 },
        ],
      },
    ];
    const signed = await signedLunch();
    mocks.answer = { ok: true, value: signed.raw };
    const { mail } = await mount((await vault()).store);
    const lookup = gate();
    mocks.doh = lookup;
    const lunch = () => mail().threads[0]?.messages[0];
    return { mail, lunch, lookup, record: signed.record };
  };

  it('shows the body at once and the check as pending, until the key is found', async () => {
    const { mail, lunch, lookup, record } = await openLunch();
    mocks.dohRecord = record;
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);

    expect(lunch()?.body).toEqual(['The code is 4417.']);
    expect(lunch()?.bodyStatus).toBeUndefined();
    expect(lunch()?.senderCheck).toEqual({ status: 'checking' });
    // The cache keeps a body with its check settled, never half of one.
    expect(mocks.bodiesWritten).toBe(0);

    lookup.open();
    await act(() => loaded);
    expect(lunch()?.senderCheck).toEqual({ status: 'verified', signedBy: 'example.org' });
    await vi.waitFor(() => expect(mocks.bodiesWritten).toBe(1));
  });

  it('ends unverified, not pending, when the signer has no key', async () => {
    const { mail, lunch, lookup } = await openLunch();
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);
    expect(lunch()?.senderCheck).toEqual({ status: 'checking' });

    lookup.open();
    await act(() => loaded);
    expect(lunch()?.senderCheck).toEqual({ status: 'unverified' });
  });

  /** The vault holds a second mailbox too, whose edits and removal are not this message's. */
  const openLunchBesideWork = async () => {
    const theirs = await vault();
    await theirs.store.put({
      type: ADDRESS_RECORD_TYPE,
      naturalKey: WORK.address,
      plaintext: JSON.stringify(WORK),
    });
    const [message] = LUNCH.messages;
    if (message === undefined) throw new Error('no message');
    mocks.threads = [
      {
        ...LUNCH,
        messages: [
          { ...message, fromAddress: 'bob@example.org', bodyStatus: 'pending', rawSize: 64 },
        ],
      },
    ];
    const signed = await signedLunch();
    mocks.answer = { ok: true, value: signed.raw };
    mocks.dohRecord = signed.record;
    const { mail } = await mount(theirs.store);
    await vi.waitFor(() => expect(mail().identities).toHaveLength(2));
    const lookup = gate();
    mocks.doh = lookup;
    return { mail, lookup, lunch: () => mail().threads[0]?.messages[0] };
  };

  it("settles a message's check when another mailbox is removed meanwhile", async () => {
    const { mail, lookup, lunch } = await openLunchBesideWork();
    const loaded = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);
    expect(lunch()?.senderCheck).toEqual({ status: 'checking' });

    await act(() => mail().removeAddress(WORK.address));
    lookup.open();
    expect(await act(() => loaded)).toMatchObject({
      status: 'loaded',
      senderCheck: { status: 'verified' },
    });
    // Not left pending or checking: the removal was not this message's mailbox.
    expect(lunch()?.bodyStatus).toBeUndefined();
    expect(lunch()?.senderCheck).toEqual({ status: 'verified', signedBy: 'example.org' });
  });

  it("never answers a caller that reads once with a pending check after another mailbox's login changed", async () => {
    const { mail, lookup, lunch } = await openLunchBesideWork();
    const task = gate();
    mocks.task = task;
    const first = mail().loadBody('t1', 'm1');
    await act(() => task.reached);

    // Editing WORK clears every body entry, and the fetch under way then sets its own.
    await act(() =>
      mail().replaceAddress({
        ...WORK,
        imap: { ...WORK.imap, host: 'imap.other.example' },
      } as AddressRecord),
    );
    task.open();
    await act(() => lookup.reached);
    expect(lunch()?.senderCheck).toEqual({ status: 'checking' });

    let isSettled = false;
    const second = mail()
      .loadBody('t1', 'm1')
      .then(outcome => {
        isSettled = true;
        return outcome;
      });
    await settle();
    expect(isSettled).toBe(false);

    lookup.open();
    expect(await act(() => second)).toMatchObject({
      status: 'loaded',
      senderCheck: { status: 'verified', signedBy: 'example.org' },
    });
    await act(() => first);
    // One fetch of the message, not one more for the second caller.
    expect(mocks.runs.filter(run => run.mailbox === ALICE.address)).toHaveLength(1);
  });

  it('answers a caller that reads once only when the check has, even with the body on screen', async () => {
    const { mail, lookup, record } = await openLunch();
    mocks.dohRecord = record;
    const first = mail().loadBody('t1', 'm1');
    await act(() => lookup.reached);

    let settled = false;
    const second = mail()
      .loadBody('t1', 'm1')
      .then(outcome => {
        settled = true;
        return outcome;
      });
    await settle();
    expect(settled).toBe(false);

    lookup.open();
    const outcome = await act(() => second);
    expect(outcome).toMatchObject({
      status: 'loaded',
      senderCheck: { status: 'verified', signedBy: 'example.org' },
    });
    expect(await act(() => first)).toEqual(outcome);
  });
});

describe('a send already claimed when its address is edited or removed', () => {
  beforeEach(() => {
    mocks.syncLands = true;
  });

  const sendHeldInSmtp = async () => {
    const theirs = await vault();
    const mounted = await mount(theirs.store);
    await act(async () => {
      mounted.composer().seedDraft('new', {
        identityId: ALICE.address,
        to: 'bob@example.org',
        subject: 'Plans',
        body: 'See you there.',
      });
    });
    mocks.smtp = Promise.withResolvers();
    const { settled } = await act(async () => {
      const claimed = await mounted.composer().send();
      if (!claimed.ok) throw new Error('the send was refused at the claim');
      return { settled: claimed.value.settled };
    });
    return { ...mounted, store: theirs.store, settled };
  };

  it('files its Sent copy through the record the address has now, and completes', async () => {
    // The Sent copy's search finds it, so one task reaches the manager.
    mocks.answer = { ok: true, value: { kind: 'stored', locator: null } };
    const { mail, store, settled } = await sendHeldInSmtp();

    await act(() =>
      mail().replaceAddress({
        ...ALICE,
        imap: { ...ALICE.imap, password: 'new-pw' },
      } as AddressRecord),
    );
    mocks.smtp?.resolve();
    expect(await act(() => settled)).toEqual({ state: 'sent' });

    expect(mocks.logins).toEqual(['new-pw']);
    expect(await sendPhases(store)).toEqual([]);
  });

  it('finishes without a copy, and without an error, once the address was removed', async () => {
    const { mail, store, settled } = await sendHeldInSmtp();

    await act(() => mail().removeAddress(ALICE.address));
    mocks.smtp?.resolve();
    expect(await act(() => settled)).toEqual({ state: 'sent' });

    expect(mocks.runs).toEqual([]);
    expect(await sendPhases(store)).toEqual([]);
  });
});
