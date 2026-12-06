// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { ImapMessageSummary } from '@yozz.app/imap';
import { ADDRESS_RECORD_TYPE, type AddressRecord } from '@yozz.app/mail/addresses/record';
import { fakeFileStore } from '@yozz.app/mail/testing/fake-file-store';
import type { syncMailbox } from '@yozz.app/mail/threads/sync';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMailCache } from '../threads/cache';
import { MailProvider, useMail } from './MailProvider';

/** The vault's file half, which these tests do not exercise. */
const noFiles = fakeFileStore().store;

// The TLS stack never arrives: whatever renders below rendered without it.
vi.mock('../relay/connection', () => new Promise(() => {}));

// The module that brings the stack, whose sync runs the moment it loads. Its one task opens the
// mailbox's connection, which then waits on `relay/connection` for ever.
const transport = vi.hoisted(() => ({
  syncMailbox: vi.fn((run: Parameters<typeof syncMailbox>[0]) =>
    run({
      run: async () => ({ ok: true, value: undefined }),
      priority: 'user',
      effect: 'read',
      retry: true,
    }),
  ),
}));
vi.mock('@yozz.app/mail/threads/sync', () => ({
  syncMailbox: transport.syncMailbox,
  prefetchBodies: () => {},
}));

const ADDRESS: AddressRecord = {
  address: 'me@example.com',
  smtp: { host: 'smtp.example.com', port: 465, username: 'me', password: 'secret' },
  imap: { host: 'imap.example.com', port: 993, username: 'me', password: 'secret' },
};

const store: RecordStore = {
  get: async () => null,
  list: async type =>
    type === ADDRESS_RECORD_TYPE
      ? [{ naturalKey: ADDRESS.address, revision: 1, plaintext: JSON.stringify(ADDRESS) }]
      : [],
  put: async () => {},
  remove: async () => {},
};

const vault: {
  session: {
    userId: string;
    files: typeof noFiles;
    store: RecordStore;
    isNewVault?: boolean;
  };
} = { session: { userId: 'u1', files: noFiles, store } };

vi.mock('../vault/session', () => ({ useVault: () => vault }));

// This jsdom exposes no `localStorage`; the lock's teardown clears the device draft from it.
vi.stubGlobal('localStorage', {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
});

const cachedSummary: ImapMessageSummary = {
  seq: 1,
  uid: 7,
  flags: [],
  internalDate: '23-Aug-2026 09:00:00 +0000',
  size: 1024,
  envelope: {
    date: 'Sun, 23 Aug 2026 09:00:00 +0000',
    subject: 'Quarterly numbers',
    subjectRaw: 'Quarterly numbers',
    from: [{ name: 'Alice Smith', mailbox: 'alice', host: 'example.org' }],
    sender: [],
    replyTo: [],
    to: [{ name: null, mailbox: 'me', host: 'example.com' }],
    cc: [],
    bcc: [],
    inReplyTo: null,
    messageId: '<numbers@example.org>',
  },
  references: [],
  gmailThreadId: null,
  attachmentNames: [],
};

const Subjects = () => (
  <ul>
    {useMail().threads.map(thread => (
      <li key={thread.id}>{thread.subject}</li>
    ))}
  </ul>
);

let mail: ReturnType<typeof useMail> | null = null;
const Mail = () => {
  mail = useMail();
  return null;
};

const unmounts: Array<() => Promise<void>> = [];

const renderProvider = async (children: ReactNode) => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<MailProvider>{children}</MailProvider>));
  unmounts.push(() => act(async () => root.unmount()));
  return host;
};

afterEach(async () => {
  await Promise.all(unmounts.splice(0).map(unmount => unmount()));
  vault.session = { userId: 'u1', files: noFiles, store };
  mail = null;
  transport.syncMailbox.mockClear();
  vi.restoreAllMocks();
});

describe('MailProvider startup', () => {
  it('paints the cached list while the TLS stack is still loading', async () => {
    const inbox = createMailCache('u1', ADDRESS.address).folder('inbox');
    await inbox.putSync({ name: 'INBOX', uidValidity: 1, lastUid: 7, complete: true });
    await inbox.putSummaries([cachedSummary]);

    const host = await renderProvider(<Subjects />);

    await vi.waitFor(() => expect(host.textContent).toContain('Quarterly numbers'));
  });

  it('loads the TLS stack only after a frame has shown the cached list', async () => {
    const inbox = createMailCache('u1', ADDRESS.address).folder('inbox');
    await inbox.putSync({ name: 'INBOX', uidValidity: 1, lastUid: 7, complete: true });
    await inbox.putSummaries([cachedSummary]);
    // No frame is drawn until the test draws one.
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback =>
      frames.push(callback),
    );

    const host = await renderProvider(<Subjects />);
    await vi.waitFor(() => expect(host.textContent).toContain('Quarterly numbers'));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await act(async () => {
      await vi.dynamicImportSettled();
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    });
    expect(transport.syncMailbox).not.toHaveBeenCalled();

    for (const frame of frames.splice(0)) frame(0);
    await vi.waitFor(() => expect(transport.syncMailbox).toHaveBeenCalledOnce());
  });

  it("a first sync that outlived its session leaves the next session's sync to be joined", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback =>
      frames.push(callback),
    );
    const root = createRoot(document.createElement('div'));
    const render = () =>
      act(async () =>
        root.render(
          <MailProvider>
            <Mail />
          </MailProvider>,
        ),
      );
    unmounts.push(() => act(async () => root.unmount()));
    await render();
    await vi.waitFor(() => expect(frames).toHaveLength(1));

    // A lock and unlock while the first sync waits for its frame.
    vault.session = { userId: 'u3', files: noFiles, store };
    await render();
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    // The old session's sync resumes after its frame and finds itself stale.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        frames[0]?.(0);
        await vi.advanceTimersByTimeAsync(0);
      });

      // Joins the next session's sync, which still waits for its frame, rather than starting one.
      await act(async () => {
        void mail?.sync(ADDRESS.address);
        await vi.advanceTimersByTimeAsync(0);
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      });
      expect(transport.syncMailbox).not.toHaveBeenCalled();
      await act(async () => {
        frames[1]?.(0);
        await vi.advanceTimersByTimeAsync(0);
      });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(transport.syncMailbox).toHaveBeenCalledOnce());
  });

  it('syncs an address added after the address list was refused', async () => {
    vault.session = {
      userId: 'u2',
      files: noFiles,
      store: {
        ...store,
        list: async () => {
          throw new Error('offline');
        },
      },
    };

    await renderProvider(<Mail />);
    await vi.waitFor(() => expect(mail?.recordsError).not.toBeNull());
    await act(async () => mail?.putAddress(ADDRESS));

    // The sync started against a live manager the refused list did not stop being built.
    await vi.waitFor(() =>
      expect(mail?.syncStates[ADDRESS.address]).toEqual({ status: 'syncing' }),
    );
  });

  describe('whether the addresses are loaded', () => {
    it('is not until the vault has been read, and then is, empty or not', async () => {
      let answer: () => void = () => {};
      vault.session = {
        userId: 'u3',
        files: noFiles,
        store: {
          ...store,
          list: () => new Promise(resolve => (answer = () => resolve([]))),
        },
      };

      await renderProvider(<Mail />);
      expect(mail?.areAddressesLoaded).toBe(false);
      expect(mail?.identities).toEqual([]);

      await act(async () => answer());
      expect(mail?.areAddressesLoaded).toBe(true);
      expect(mail?.identities).toEqual([]);
    });

    it('stays false when the list was refused, which says nothing about there being none', async () => {
      vault.session = {
        userId: 'u4',
        files: noFiles,
        store: {
          ...store,
          list: async () => {
            throw new Error('offline');
          },
        },
      };

      await renderProvider(<Mail />);
      await vi.waitFor(() => expect(mail?.recordsError).not.toBeNull());
      expect(mail?.areAddressesLoaded).toBe(false);
    });

    it('is already true for a newly created vault without listing it, and still syncs an added address', async () => {
      const list = vi.fn(async () => []);
      vault.session = {
        userId: 'u5',
        files: noFiles,
        store: { ...store, list },
        isNewVault: true,
      };

      await renderProvider(<Mail />);
      expect(mail?.areAddressesLoaded).toBe(true);
      expect(mail?.identities).toEqual([]);
      expect(list).not.toHaveBeenCalled();

      await act(async () => mail?.putAddress(ADDRESS));
      await vi.waitFor(() =>
        expect(mail?.syncStates[ADDRESS.address]).toEqual({ status: 'syncing' }),
      );
    });

    it('waits for the live manager before running the first sync of an address added on a new vault', async () => {
      vi.resetModules();
      const gate = Promise.withResolvers<void>();
      const runs: string[] = [];
      try {
        vi.doMock('../relay/live', async () => {
          await gate.promise;
          return {
            createLiveManager: () => ({
              run: async (mailbox: AddressRecord) => {
                runs.push(mailbox.address);
                return new Promise(() => {});
              },
              close: async () => {},
              closeAll: async () => {},
              state: () => ({ status: 'closed' }),
            }),
          };
        });
        const { MailProvider: FreshMailProvider, useMail: useFreshMail } = await import(
          './MailProvider'
        );
        const freshMail: { current: ReturnType<typeof useFreshMail> | null } = { current: null };
        const FreshMail = () => {
          freshMail.current = useFreshMail();
          return null;
        };
        vault.session = {
          userId: 'u6',
          files: noFiles,
          store: { ...store, list: vi.fn(async () => []) },
          isNewVault: true,
        };

        const host = document.createElement('div');
        const root = createRoot(host);
        await act(async () =>
          root.render(
            <FreshMailProvider>
              <FreshMail />
            </FreshMailProvider>,
          ),
        );
        unmounts.push(() => act(async () => root.unmount()));

        await act(async () => freshMail.current?.putAddress(ADDRESS));
        // The live manager has not arrived yet, so nothing fails with "You're logged out".
        expect(freshMail.current?.syncStates[ADDRESS.address]).toBeUndefined();
        expect(transport.syncMailbox).not.toHaveBeenCalled();

        gate.resolve();
        await vi.waitFor(() => expect(runs).toEqual([ADDRESS.address]));
        expect(freshMail.current?.syncStates[ADDRESS.address]).toEqual({ status: 'syncing' });
      } finally {
        gate.resolve();
        vi.doUnmock('../relay/live');
      }
    });

    it('lists the vault normally if the session effect restarts after teardown on a new vault', async () => {
      const firstLiveReady = Promise.withResolvers<void>();
      vi.doMock('../relay/live', () => ({
        createLiveManager: () => {
          firstLiveReady.resolve();
          return {
            run: async () => new Promise(() => {}),
            close: async () => {},
            closeAll: async () => {},
            state: () => ({ status: 'closed' }),
          };
        },
      }));
      try {
        const list = vi.fn(async (type: string) =>
          type === ADDRESS_RECORD_TYPE
            ? [{ naturalKey: ADDRESS.address, revision: 1, plaintext: JSON.stringify(ADDRESS) }]
            : [],
        );
        const sharedStore: RecordStore = { ...store, list };
        vault.session = {
          userId: 'u7',
          files: noFiles,
          store: sharedStore,
          isNewVault: true,
        };

        const host = document.createElement('div');
        const root = createRoot(host);
        const render = () =>
          act(async () =>
            root.render(
              <MailProvider>
                <Mail />
              </MailProvider>,
            ),
          );
        unmounts.push(() => act(async () => root.unmount()));
        await render();
        // Wait for the initial session's live manager so teardown records `tornDownStoreRef`
        // rather than treating this as a pre-startup cancellation.
        await firstLiveReady.promise;
        await Promise.resolve();
        await vi.waitFor(() => expect(mail?.areAddressesLoaded).toBe(true));
        expect(list).not.toHaveBeenCalled();

        // Re-run the session effect for the same store (e.g. Fast Refresh).
        vault.session = {
          userId: 'u7',
          files: fakeFileStore().store,
          store: sharedStore,
          isNewVault: true,
        };
        await render();
        await vi.waitFor(() => expect(mail?.identities).toEqual([ADDRESS]));
        expect(list).toHaveBeenCalledWith(ADDRESS_RECORD_TYPE);
      } finally {
        firstLiveReady.resolve();
        vi.doUnmock('../relay/live');
      }
    });
  });
});
