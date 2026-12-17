import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import type { SentRecord } from '@yozz.app/mail/compose/sent-record';
import type { BodyEntry, Previews } from '@yozz.app/mail/threads/body-state';
import {
  createSnapshotWriter,
  listSnapshotRecords,
  type SnapshotWriter,
} from '@yozz.app/mail/threads/cache-snapshot';
import { groupThreads, layThreads } from '@yozz.app/mail/threads/hydrate';
import { type FolderWindow, windowsOf } from '@yozz.app/mail/threads/paging';
import { applyOps, type JunkFolders, type PendingOp } from '@yozz.app/mail/threads/reconcile';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import type { MailboxSyncState } from '@yozz.app/mail/threads/sync';
import { isServerCopy, type ThreadState } from '@yozz.app/mail/threads/thread';
import { hasOlderMail } from '@yozz.app/mail/threads/views';
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createActivityTracker, isUnsavedWork } from '../relay/activity';
import type { MailProblem } from '../relay/mail-problem';
import { createTxtLookup } from '../threads/dns-over-https';
import { isDemo } from '../ui/chrome';
import { toast } from '../ui/Toast';
import { vaultErrorMessage } from '../vault/screen-policy';
import { useVault } from '../vault/session';
import type { UnlockedVaultSession } from '../vault/unlock';
import { createAddressController } from './mail-addresses';
import { createMailBodiesController } from './mail-bodies';
import type { MailContextValue } from './mail-context';
import {
  createMailSessionRuntime,
  createMailSyncEvents,
  failureFromError,
  loadCacheMod,
} from './mail-session';
import { createMailSyncController } from './mail-sync';
import { createMailWritesController } from './mail-writes';
import { type Composer, useComposerStore } from './use-composer';
import { useServerSearch } from './use-server-search';

export type { RawMessageOutcome } from './mail-bodies';
export type { MailContextValue } from './mail-context';

type MailStateSnapshot = {
  readonly session: UnlockedVaultSession | null;
  readonly snapshotWriter: SnapshotWriter | null;
  readonly records: readonly AddressRecord[];
  readonly syncStates: Readonly<Record<string, MailboxSyncState>>;
  readonly ops: readonly PendingOp[];
  readonly junkFolders: JunkFolders;
  readonly threads: readonly ThreadState[];
  readonly windows: readonly FolderWindow[];
  readonly vaultRawById: ReadonlyMap<string, SentRecord>;
};

const EMPTY_SENT_MAP: ReadonlyMap<string, SentRecord> = new Map();

const useMailStore = () => {
  const { session } = useVault();
  const demo = isDemo();

  const [records, setRecords] = useState<readonly AddressRecord[]>([]);
  const [recordsError, setRecordsError] = useState<string | null>(null);
  const [areAddressesLoaded, setAreAddressesLoaded] = useState(false);
  const [hasLiveManager, setHasLiveManager] = useState(false);
  const [demoThreads, setDemoThreads] = useState<readonly ThreadState[]>([]);
  const [demoWindows, setDemoWindows] = useState<readonly FolderWindow[]>([]);
  /** What the server last said. Never patched by a write: `ops` is laid over it at render. */
  const [baseByMailbox, setBaseByMailbox] = useState<MailboxSummaries>({});
  const [bodiesById, setBodiesById] = useState<Readonly<Record<string, BodyEntry>>>({});
  /** Cached body text by location, so a row has its excerpt before anyone opens the message. */
  const [previews, setPreviews] = useState<Previews>({});
  const [ops, setOps] = useState<readonly PendingOp[]>([]);
  const [syncStates, setSyncStates] = useState<Readonly<Record<string, MailboxSyncState>>>({});
  const [knownJunk, setKnownJunk] = useState<JunkFolders>({});
  const [mailError, setMailError] = useState<MailProblem | null>(null);
  const [olderInFlight, setOlderInFlight] = useState<Readonly<Record<string, boolean>>>({});
  const [isLoadingOlderInList, setIsLoadingOlderInList] = useState(false);

  const [lookupTxt] = useState(() => createTxtLookup());
  const [activity] = useState(createActivityTracker);
  const snapshotWriter = useMemo(
    () => (session === null ? null : createSnapshotWriter(session)),
    [session],
  );
  const mailboxes = useMemo(() => records.filter(isInbound), [records]);
  const ownedAddresses = useMemo(() => records.map(record => record.address), [records]);
  const junkFolders = useMemo<JunkFolders>(
    () => (demo ? Object.fromEntries(records.map(({ address }) => [address, true])) : knownJunk),
    [demo, records, knownJunk],
  );
  const windows = useMemo(
    () =>
      demo
        ? demoWindows
        : // What cannot offer older mail must not clip a list to where its cache stops.
          windowsOf(baseByMailbox, (mailbox, folder) => !hasOlderMail(syncStates[mailbox], folder)),
    [demo, demoWindows, baseByMailbox, syncStates],
  );

  // What the controllers read outside a render: written once per render, after derived state settles.
  const stateSnapshotRef = useRef<MailStateSnapshot>({
    session,
    snapshotWriter,
    records,
    syncStates,
    ops,
    junkFolders,
    threads: [],
    windows,
    vaultRawById: EMPTY_SENT_MAP,
  });

  const sessionRuntime = useMemo(() => createMailSessionRuntime(), []);
  const syncEvents = useMemo(() => createMailSyncEvents(), []);

  const sync = useMemo(
    () =>
      createMailSyncController({
        sessionRuntime,
        state: {
          getUserId: () => stateSnapshotRef.current.session?.userId ?? null,
          getSession: () => stateSnapshotRef.current.session,
          getSnapshotWriter: () => stateSnapshotRef.current.snapshotWriter,
          getThreads: () => stateSnapshotRef.current.threads,
          getWindows: () => stateSnapshotRef.current.windows,
          getSyncStates: () => stateSnapshotRef.current.syncStates,
          getPendingOps: () => stateSnapshotRef.current.ops,
        },
        events: syncEvents,
        setBaseByMailbox,
        setSyncStates,
        setKnownJunk,
        setOlderInFlight,
        setIsLoadingOlderInList,
        setDemoWindows,
        setMailError,
      }),
    [sessionRuntime, syncEvents],
  );

  const {
    serverSearch,
    found,
    search,
    askAndWait: askServersAndWait,
    afterWrite: afterFoundWrite,
    forget: forgetFound,
  } = useServerSearch({
    getMailboxes: sessionRuntime.mailboxes,
    getUserId: () => stateSnapshotRef.current.session?.userId ?? null,
    waitForSync: async address => {
      await sync.runningSyncOf(address);
    },
    captureGuard: sessionRuntime.captureGuard,
    bindRunOn: sessionRuntime.bindRunOn,
    activity,
  });

  const {
    composer,
    shared,
    load: loadComposer,
    reset: resetComposer,
    vaultSent,
    storedSent,
  } = useComposerStore({
    session,
    identities: records,
    mailboxes,
    bindRunOn: sessionRuntime.bindRunOn,
    currentMailbox: sessionRuntime.currentMailbox,
    watchSession: sessionRuntime.watchSession,
    sync: sync.sync,
    getThreads: () => stateSnapshotRef.current.threads,
    baseByMailbox,
    demo,
    activity,
  });

  const writes = useMemo(
    () =>
      createMailWritesController({
        sessionRuntime,
        state: {
          getUserId: () => stateSnapshotRef.current.session?.userId ?? null,
          getThreads: () => stateSnapshotRef.current.threads,
          getJunkFolders: () => stateSnapshotRef.current.junkFolders,
        },
        currentSyncSeq: sync.currentSyncSeq,
        tearRunningSync: sync.tearRunningSync,
        requestMailboxSync: sync.requestSync,
        afterFoundWrite,
        setOps,
        setDemoThreads,
        setMailError,
      }),
    [sessionRuntime, sync, afterFoundWrite],
  );

  const bodies = useMemo(
    () =>
      createMailBodiesController({
        sessionRuntime,
        lookupTxt,
        state: {
          getUserId: () => stateSnapshotRef.current.session?.userId ?? null,
          getThreads: () => stateSnapshotRef.current.threads,
          getVaultSentRecord: messageId => stateSnapshotRef.current.vaultRawById.get(messageId),
        },
        readStoredFile: shared.readStoredFile,
        resolveLocation: writes.resolveLocation,
        requestMailboxSync: sync.requestSync,
        setBodiesById,
        setPreviews,
        setMailError,
      }),
    [sessionRuntime, lookupTxt, shared.readStoredFile, writes, sync],
  );

  const addresses = useMemo(
    () =>
      createAddressController({
        sessionRuntime,
        state: {
          getSession: () => stateSnapshotRef.current.session,
          getRecords: () => stateSnapshotRef.current.records,
        },
        runningSyncOf: sync.runningSyncOf,
        detachRunningSync: sync.detachRunningSync,
        clearMailboxSyncState: sync.clearMailboxSyncState,
        dropMailboxMail: address => {
          sync.dropMailbox(address);
          forgetFound(address);
          writes.dropMailboxOps(address);
          writes.dropMailboxLocations(address);
          bodies.dropMailbox(address);
        },
        setRecords,
      }),
    [sessionRuntime, sync, writes, bodies, forgetFound],
  );

  const searchActions = useMemo(
    () => ({
      followSearch: (query: string | undefined) => {
        if (query === undefined) {
          search.stop();
        } else if (search.query() !== query.trim()) {
          search.now(query);
        }
      },
      loadOlderInList: (query: string) => sync.loadOlderInList(query, search.more),
    }),
    [sync, search],
  );

  const vaultRawById = useMemo(
    () =>
      new Map<string, SentRecord>(
        storedSent.flatMap(record =>
          record.message === undefined ? [] : [[record.messageId, record]],
        ),
      ),
    [storedSent],
  );
  // Grouped only when a sync, a page or a search changes it; a body, a write or a draft is laid over it.
  const grouped = useMemo(
    () =>
      demo
        ? [...demoThreads, ...groupThreads({ byMailbox: {}, found })]
        : groupThreads({ byMailbox: baseByMailbox, found, vaultSent }),
    [demo, demoThreads, baseByMailbox, found, vaultSent],
  );
  const threads = useMemo(
    () =>
      demo
        ? grouped
        : layThreads(grouped, {
            bodies: bodiesById,
            previews,
            overlay: list => applyOps(list, ops),
            drafts: shared.drafts,
          }),
    [demo, grouped, bodiesById, previews, ops, shared.drafts],
  );

  stateSnapshotRef.current = {
    session,
    snapshotWriter,
    records,
    syncStates,
    ops,
    junkFolders,
    threads,
    windows,
    vaultRawById,
  };

  useEffect(() => {
    const unsubscribeHydrated = syncEvents.onHydratedPreviews(bodies.mergePreviews);
    const unsubscribeInvalidated = syncEvents.onMailboxInvalidated(address => {
      forgetFound(address);
      bodies.clearMailboxPreviews(address);
      writes.dropMailboxOps(address);
    });
    const unsubscribeCompleted = syncEvents.onSyncCompleted(event => {
      if (event.scope === 'all') writes.retireForSync(event.mailbox.address, event.syncSeq);
      bodies.prefetchMailboxBodies(event);
    });
    return () => {
      unsubscribeHydrated();
      unsubscribeInvalidated();
      unsubscribeCompleted();
    };
  }, [syncEvents, bodies, writes, forgetFound]);

  const hasUnsavedWork = useSyncExternalStore(activity.subscribe, () =>
    activity.snapshot().some(isUnsavedWork),
  );
  // The browser's own "Leave site?" sheet, while a write someone asked for is still on its way.
  useEffect(() => {
    if (!hasUnsavedWork) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // The standard is `preventDefault()`; the deprecated property is what some WebKit builds read.
      event.returnValue = '';
    };
    addEventListener('beforeunload', warnBeforeUnload);
    return () => removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedWork]);

  // Keyed on the store, not the session object: a login-mode switch in Settings hands out a new
  // session over the same store, and that must not restart the mail session or clear its cache.
  const store = session?.store ?? null;
  const files = session?.files ?? null;
  const userId = session?.userId ?? null;
  const isNewVault = session?.isNewVault === true;

  useEffect(() => {
    if (import.meta.env.DEV && isDemo()) {
      // Dynamic so the fixtures stay out of the production bundle; the `DEV` guard lets Vite drop it.
      void import('../dev/fixtures').then(({ DEMO_ADDRESSES, DEMO_WINDOWS, THREADS }) => {
        addresses.showAddresses(DEMO_ADDRESSES);
        setAreAddressesLoaded(true);
        setDemoThreads(THREADS);
        setDemoWindows(DEMO_WINDOWS);
      });
      setRecordsError(null);
      return;
    }
    if (store === null || files === null || userId === null) return;
    let isCancelled = false;
    setRecordsError(null);
    // Only a new vault's first startup is known to be empty: after a teardown of the same store it may
    // hold what this session has written since.
    const isFreshEmptyVault = isNewVault && !sessionRuntime.hasStoreTornDown(store);
    // Not awaited with the addresses: a slow answer holds up only the restores it is for.
    sync.setSnapshotRecords(
      isFreshEmptyVault ? Promise.resolve(new Map()) : listSnapshotRecords(store),
    );
    void (async () => {
      try {
        const [liveModule, listedAddresses] = await Promise.allSettled([
          import('../relay/live'),
          isFreshEmptyVault ? Promise.resolve([]) : addresses.listAddresses(store),
        ]);
        if (isCancelled) return;
        if (liveModule.status === 'rejected') throw liveModule.reason;
        // Before the addresses show, and whatever their list says: every task one starts needs it, and
        // an address added after a refused list still syncs through it.
        sessionRuntime.attachLiveManager(
          liveModule.value.createLiveManager({
            // The TLS stack loads with the first connection, which waits for the cached list to paint.
            connect: async (imap, options) => {
              try {
                return (await import('../relay/connection')).connectImap(imap, options);
              } catch (error) {
                // Offline with the cache on screen: refused like an unreachable host, never thrown.
                return { ok: false, error: failureFromError(error) };
              }
            },
            onMailboxChanged: address => {
              if (!isCancelled) sync.syncInbox(address);
            },
            activity,
          }),
        );
        setHasLiveManager(true);
        if (isFreshEmptyVault) {
          setAreAddressesLoaded(true);
          return;
        }
        if (listedAddresses.status === 'rejected') throw listedAddresses.reason;
        addresses.showAddresses(listedAddresses.value);
        setAreAddressesLoaded(true);
        await loadComposer({ store, files }, listedAddresses.value, () => isCancelled);
      } catch (error) {
        if (!isCancelled) setRecordsError(vaultErrorMessage(error));
      }
    })();

    return () => {
      isCancelled = true;
      // First: a sync in flight checks it before writing, so none writes back into the cache cleared below.
      sessionRuntime.advanceGeneration();
      addresses.reset();
      sync.reset();
      writes.reset();
      bodies.reset();
      const manager = sessionRuntime.detachLiveManager();
      setHasLiveManager(false);
      if (manager !== null) sessionRuntime.markStoreTornDown(store);
      void (async () => {
        // The running task finishes before the clear, or its late write lands in the emptied cache.
        await manager?.closeAll();
        await (await loadCacheMod()).clearMailCache(userId).catch(() => {});
      })();
      setAreAddressesLoaded(false);
      setRecordsError(null);
      search.stop();
      forgetFound();
      resetComposer(userId);
      setMailError(null);
      // A toast reports on this session's mail, and one left open would wait for whoever unlocks next.
      toast.close();
    };
  }, [
    store,
    files,
    userId,
    isNewVault,
    loadComposer,
    resetComposer,
    activity,
    search.stop,
    forgetFound,
    sessionRuntime,
    sync,
    addresses,
    writes,
    bodies,
  ]);

  // Only what a connection logs in with: a rename or a new send-only identity must not sync them all.
  const inboundKey = useMemo(
    () =>
      mailboxes
        .map(
          mailbox =>
            `${mailbox.address}|${mailbox.imap.host}|${mailbox.imap.port}|${mailbox.imap.username}|${mailbox.imap.password}`,
        )
        .sort()
        .join('\n'),
    [mailboxes],
  );
  useEffect(() => {
    if (!isDemo() && inboundKey !== '' && hasLiveManager) void sync.sync();
  }, [inboundKey, hasLiveManager, sync]);

  useEffect(() => {
    if (isDemo()) return;
    const onVisibilityChange = () => {
      if (document.hidden) return;
      // Only what has gone stale, so switching back often does not resync every address each time.
      void sync.syncStaleMailboxes(Date.now());
    };
    const onOnline = () => void sync.sync();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
    };
  }, [sync]);

  const isAddressesLoaded =
    areAddressesLoaded || (isNewVault && !sessionRuntime.hasStoreTornDown(store));
  const value = useMemo(
    () =>
      ({
        mailboxes,
        identities: records,
        areAddressesLoaded: isAddressesLoaded,
        ownedAddresses,
        threads,
        ...shared,
        isDemo: demo,
        recordsError,
        mailError,
        syncStates,
        windows,
        isLoadingOlderInList,
        serverSearch,
        search,
        askServersAndWait,
        activity,
        junkFolders,
        isLoadingOlder: view => olderInFlight[view] === true,
        bodyFailureDiagnostic: messageId => {
          const entry = bodiesById[messageId];
          return entry?.status === 'failed' ? entry.diagnostic : undefined;
        },
        canDownloadRaw: message =>
          !demo &&
          message.isDraft !== true &&
          ((message.locations ?? []).some(isServerCopy) ||
            (message.messageId !== undefined && vaultRawById.has(message.messageId))),
        sync: sync.sync,
        loadOlder: sync.loadOlder,
        loadOlderInList: searchActions.loadOlderInList,
        followSearch: searchActions.followSearch,
        putAddress: addresses.putAddress,
        replaceAddress: addresses.replaceAddress,
        removeAddress: addresses.removeAddress,
        setSenderName: addresses.setSenderName,
        markRead: writes.markRead,
        markUnread: writes.markUnread,
        toggleStar: writes.toggleStar,
        loadBody: bodies.loadBody,
        fetchRawMessage: bodies.fetchRawMessage,
        toggleArchive: writes.toggleArchive,
        trashThread: writes.trashThread,
        restoreThread: writes.restoreThread,
        moveThreads: writes.moveThreads,
        moveThreadsWithUndo: writes.moveThreadsWithUndo,
        flagThreads: writes.flagThreads,
      }) satisfies MailContextValue,
    [
      mailboxes,
      records,
      isAddressesLoaded,
      ownedAddresses,
      threads,
      shared,
      demo,
      recordsError,
      mailError,
      syncStates,
      windows,
      isLoadingOlderInList,
      serverSearch,
      search,
      askServersAndWait,
      activity,
      junkFolders,
      olderInFlight,
      bodiesById,
      vaultRawById,
      sync,
      writes,
      bodies,
      addresses,
      searchActions,
    ],
  );
  return { value, composer };
};

const MailContext = createContext<MailContextValue | null>(null);
const ComposerContext = createContext<Composer | null>(null);

export const MailProvider = ({ children }: { children: ReactNode }) => {
  const { value, composer } = useMailStore();
  return (
    <MailContext value={value}>
      <ComposerContext value={composer}>{children}</ComposerContext>
    </MailContext>
  );
};

export const useMail = () => {
  const value = use(MailContext);
  if (value === null) throw new Error('useMail must be used inside <MailProvider>');
  return value;
};

export const useComposer = () => {
  const value = use(ComposerContext);
  if (value === null) throw new Error('useComposer must be used inside <MailProvider>');
  return value;
};
