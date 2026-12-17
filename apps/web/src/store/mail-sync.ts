import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import type { MailOperation } from '@yozz.app/mail/diagnostics';
import type { MailCache } from '@yozz.app/mail/threads/cache';
import {
  listSnapshotRecords,
  restoreSnapshot,
  type SnapshotRecords,
  type SnapshotWriter,
} from '@yozz.app/mail/threads/cache-snapshot';
import type { FolderMatches } from '@yozz.app/mail/threads/found';
import { type FolderWindow, OLDER_WINDOWS_PER_PAGE } from '@yozz.app/mail/threads/paging';
import { type JunkFolders, type PendingOp, retireOps } from '@yozz.app/mail/threads/reconcile';
import { planOf } from '@yozz.app/mail/threads/server-search';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import type { MailboxSyncState, SyncScope } from '@yozz.app/mail/threads/sync';
import { staleMailboxes } from '@yozz.app/mail/threads/sync-staleness';
import type { Folder, ThreadState } from '@yozz.app/mail/threads/thread';
import { folderPaged, listingOf, mailboxesShown, type ViewId } from '@yozz.app/mail/threads/views';
import type { FileStore } from '@yozz.app/mail/vault/file-store';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import type { Dispatch, SetStateAction } from 'react';
import { flushSync } from 'react-dom';
import type { RunOn } from '../relay/live';
import { type MailProblem, mailProblemOf, webMailDiagnostic } from '../relay/mail-problem';
import { isDemo } from '../ui/chrome';
import {
  failureFromError,
  loadCacheMod,
  loadSyncMod,
  type MailSessionRuntime,
  type MailSyncEventEmitter,
  omitKey,
  type SessionGuard,
} from './mail-session';

type SyncModule = Awaited<ReturnType<typeof loadSyncMod>>;
type SyncMailboxResult = Awaited<ReturnType<SyncModule['syncMailbox']>>;
type VaultStores = { readonly store: RecordStore; readonly files: FileStore };

/** One mailbox's sync under way; every request is followed by a pass that began after it. */
type SyncRunEntry = {
  promise: Promise<void>;
  /** The widest request since the pass began, which makes the run go round again. */
  dirty: SyncScope | null;
  /**
   * A move or an older page landed between the pass's folders, which then disagree about where mail
   * is, so the pass goes round again instead of landing.
   */
  isTorn: boolean;
};

/** What a run reads and writes through, all of the session it began in. */
type MailboxRun = {
  readonly mailbox: InboundAddress;
  readonly cache: MailCache;
  readonly session: VaultStores | null;
  readonly snapshotWriter: SnapshotWriter | null;
  readonly runOn: RunOn;
  readonly guard: SessionGuard;
  readonly isStale: () => boolean;
};

/** How a pass ended. */
type SyncPass = {
  readonly status: MailboxSyncState['status'];
  readonly scope: SyncScope;
  readonly seq: number;
};

export type SearchMoreResult = {
  readonly mailbox: InboundAddress;
  readonly result: Result<FolderMatches, MailConnectionFailure>;
};

export type MailSyncStateReader = {
  readonly getUserId: () => string | null;
  readonly getSession: () => VaultStores | null;
  readonly getSnapshotWriter: () => SnapshotWriter | null;
  readonly getThreads: () => readonly ThreadState[];
  readonly getWindows: () => readonly FolderWindow[];
  readonly getSyncStates: () => Readonly<Record<string, MailboxSyncState>>;
  readonly getPendingOps: () => readonly PendingOp[];
};

export type MailSyncDeps = {
  readonly sessionRuntime: MailSessionRuntime;
  readonly state: MailSyncStateReader;
  readonly events: MailSyncEventEmitter;
  readonly setBaseByMailbox: Dispatch<SetStateAction<MailboxSummaries>>;
  readonly setSyncStates: Dispatch<SetStateAction<Readonly<Record<string, MailboxSyncState>>>>;
  readonly setKnownJunk: Dispatch<SetStateAction<JunkFolders>>;
  readonly setOlderInFlight: Dispatch<SetStateAction<Readonly<Record<string, boolean>>>>;
  readonly setIsLoadingOlderInList: Dispatch<SetStateAction<boolean>>;
  readonly setDemoWindows: Dispatch<SetStateAction<readonly FolderWindow[]>>;
  readonly setMailError: Dispatch<SetStateAction<MailProblem | null>>;
};

export type MailSyncController = {
  readonly currentSyncSeq: () => number;
  readonly setSnapshotRecords: (records: Promise<SnapshotRecords> | null) => void;
  readonly tearRunningSync: (address: string) => void;
  readonly runningSyncOf: (address: string) => Promise<void> | undefined;
  readonly detachRunningSync: (address: string) => void;
  readonly clearMailboxSyncState: (address: string) => void;
  readonly dropMailbox: (address: string) => void;
  readonly requestSync: (mailbox: InboundAddress, scope?: SyncScope) => Promise<void>;
  readonly sync: (address?: string) => Promise<void>;
  readonly syncInbox: (address: string) => void;
  readonly syncStaleMailboxes: (now: number) => Promise<void>;
  readonly loadOlderOn: (mailbox: InboundAddress, folder: Folder) => Promise<void>;
  readonly loadOlder: (view: ViewId) => Promise<void>;
  readonly loadOlderInList: (
    query: string,
    loadMoreSearch: () => Promise<SearchMoreResult | null>,
  ) => Promise<void>;
  readonly reset: () => void;
};

/** Resolves once state set before the call is on screen; a hidden tab draws no frames, so it waits. */
const afterNextPaint = () =>
  new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

const olderNotLoaded = (
  failure: MailConnectionFailure,
  mailbox: InboundAddress,
  operation: MailOperation,
  folder?: Folder,
): MailProblem =>
  mailProblemOf(
    `older mail not loaded · ${describeMailFailure(failure, mailbox.imap.host)}`,
    webMailDiagnostic({
      failure,
      record: mailbox,
      server: 'imap',
      operation,
      ...(folder !== undefined && { folderRole: folder }),
    }),
  );

export const createMailSyncController = ({
  sessionRuntime,
  state,
  events,
  setBaseByMailbox,
  setSyncStates,
  setKnownJunk,
  setOlderInFlight,
  setIsLoadingOlderInList,
  setDemoWindows,
  setMailError,
}: MailSyncDeps): MailSyncController => {
  const activeRuns = new Map<string, SyncRunEntry>();
  const syncStarted = new Map<string, number>();
  /** By mailbox and folder: two views over the same folder share one page. */
  const inFlightOlder = new Map<string, Promise<void>>();
  const hydratedAddresses = new Set<string>();
  let snapshotRecords: Promise<SnapshotRecords> | null = null;
  /** Counts passes; a confirmed write is retired by the first whole one to start after it. */
  let syncSeq = 0;

  const tearRunningSync = (address: string) => {
    const running = activeRuns.get(address);
    if (running !== undefined) running.isTorn = true;
  };

  /**
   * Shows the list this device (or the vault's snapshot, for a device with none or an older one)
   * already has, before the server is asked. Once per mailbox and unlock.
   */
  const hydrateFromCache = async ({ mailbox, cache, session, isStale }: MailboxRun) => {
    const { address } = mailbox;
    if (hydratedAddresses.has(address)) return;
    hydratedAddresses.add(address);
    if (session !== null) {
      await restoreSnapshot({
        records: snapshotRecords ?? listSnapshotRecords(session.store),
        files: session.files,
        cache,
        mailbox,
        isStale,
      });
      if (isStale()) return;
    }
    const { cachedSummaries, cachedPreviews } = await import('@yozz.app/mail/threads/hydrate');
    const [cachedFolders, cachedText] = await Promise.all([
      cachedSummaries(cache),
      cachedPreviews(cache, address),
    ]);
    if (isStale()) return;
    if (Object.values(cachedFolders).some(({ summaries }) => summaries.length > 0)) {
      setBaseByMailbox(current => ({ ...current, [address]: cachedFolders }));
    }
    events.emitHydratedPreviews(cachedText);
    // The rows are only scheduled; a sync module already in the HTTP cache would run before the paint.
    await afterNextPaint();
  };

  /** Only a whole pass retires a write or mends a failed sync, so either widens an inbox request. */
  const choosePassScope = (
    address: string,
    requested: SyncScope | null,
    lastPass: SyncPass | null,
  ): SyncScope => {
    if (requested !== 'inbox') return 'all';
    // A pass starts before React renders what the one before it set, so `lastPass` goes first.
    const lastStatus = lastPass?.status ?? state.getSyncStates()[address]?.status;
    if (lastStatus !== 'synced') return 'all';
    const pendingOps = state.getPendingOps();
    const remainingOps =
      lastPass?.scope === 'all' && lastPass.status === 'synced'
        ? retireOps(pendingOps, address, lastPass.seq)
        : pendingOps;
    return remainingOps.some(({ mailbox }) => mailbox === address) ? 'all' : 'inbox';
  };

  /** Shows what a pass that was not torn read, or why it failed. */
  const landPass = (
    { mailbox, cache, runOn, snapshotWriter, isStale }: MailboxRun,
    { scope, byFolder, state: syncState }: SyncMailboxResult,
    passSeq: number,
    prefetchBodies: SyncModule['prefetchBodies'],
  ) => {
    const { address } = mailbox;
    if (syncState.status === 'failed' && syncState.invalidated) {
      // A UIDVALIDITY reset (RFC 9051 §2.3.1.1) dropped the cache: every uid on screen is void.
      setBaseByMailbox(current => ({ ...current, [address]: {} }));
      events.emitMailboxInvalidated(address);
    }
    if (syncState.status === 'synced') {
      // An inbox pass has landed through `onFolder`; every other folder stays as the last whole pass left it.
      if (scope === 'all') {
        // A whole pass reads every folder the server's LIST names, so no Junk read means no Junk there.
        if (!isStale()) {
          setKnownJunk(current => ({ ...current, [address]: byFolder.junk !== undefined }));
        }
        setBaseByMailbox(current => ({ ...current, [address]: byFolder }));
        // The server's flags just arrived, so an earlier refused write is moot.
        setMailError(null);
      }
      if (!isStale()) void snapshotWriter?.save(mailbox, cache, isStale);
      events.emitSyncCompleted({
        mailbox,
        scope,
        syncSeq: passSeq,
        byFolder,
        cache,
        runOn,
        isStale,
        prefetchBodies,
      });
    }
    setSyncStates(current => {
      const before = current[address];
      if (scope === 'all' || syncState.status !== 'synced' || before?.status !== 'synced') {
        return { ...current, [address]: syncState };
      }
      // Every other folder is as complete as the last whole pass found it.
      const complete = [
        ...before.complete.filter(folder => folder !== 'inbox'),
        ...syncState.complete.filter(folder => folder === 'inbox'),
      ];
      return { ...current, [address]: { ...syncState, complete } };
    });
  };

  /** One pass after another until no request is left that arrived after the last one began. */
  const runPasses = async (run: MailboxRun, entry: SyncRunEntry) => {
    const { mailbox, cache, runOn, guard, isStale } = run;
    const { address } = mailbox;
    const { syncMailbox, prefetchBodies } = await loadSyncMod();
    let lastPass: SyncPass | null = null;
    do {
      // Loading the TLS stack takes long enough for a lock to land under it, and a later pass may
      // belong to a record replaced since, which it would log in as.
      if (isStale()) return;
      const passScope = choosePassScope(address, entry.dirty, lastPass);
      entry.dirty = null;
      entry.isTorn = false;
      syncSeq += 1;
      const passSeq = syncSeq;
      if (passScope === 'all') {
        syncStarted.set(address, Date.now());
        setSyncStates(current => ({ ...current, [address]: { status: 'syncing' } }));
      }
      const result = await syncMailbox({
        run: runOn(mailbox),
        cache,
        isStale,
        // Each folder shows as it lands, the inbox first; a torn pass shows no more of itself.
        onFolder: (folder, folderRead) => {
          if (isStale() || entry.isTorn) return;
          setBaseByMailbox(current => ({
            ...current,
            [address]: { ...current[address], [folder]: folderRead },
          }));
        },
        scope: passScope,
      });
      if (!guard.isCurrent()) return;
      if (result.state.status === 'synced' && entry.isTorn) {
        entry.dirty = 'all';
        continue;
      }
      landPass(run, result, passSeq, prefetchBodies);
      lastPass = { status: result.state.status, scope: result.scope, seq: passSeq };
    } while (entry.dirty !== null);
  };

  const requestSync = (mailbox: InboundAddress, scope: SyncScope = 'all'): Promise<void> => {
    const { address } = mailbox;
    const running = activeRuns.get(address);
    if (running !== undefined) {
      running.dirty = running.dirty === 'all' ? 'all' : scope;
      return running.promise;
    }

    // All taken before the first await, so a run that outlives its session never reads the next one's.
    const guard = sessionRuntime.captureGuard();
    const runOn = sessionRuntime.bindRunOn();
    const userId = state.getUserId();
    const session = state.getSession();
    const snapshotWriter = state.getSnapshotWriter();
    if (userId === null) return Promise.resolve();

    const entry: SyncRunEntry = { dirty: scope, isTorn: false, promise: Promise.resolve() };
    entry.promise = (async () => {
      try {
        // An edited address's old connection and cache are gone before it syncs again.
        await sessionRuntime.waitForReplacement(address);
        const { createMailCache } = await loadCacheMod();
        const run: MailboxRun = {
          mailbox,
          cache: createMailCache(userId, address),
          session,
          snapshotWriter,
          runOn,
          guard,
          isStale: () => guard.isMailboxStale(mailbox),
        };
        // The next session's hydrated set is not this run's to mark.
        if (run.isStale()) return;
        await hydrateFromCache(run);
        if (run.isStale()) return;
        await runPasses(run, entry);
      } catch (error) {
        if (!guard.isCurrent()) return;
        setSyncStates(current => ({
          ...current,
          [address]: { status: 'failed', failure: failureFromError(error), at: Date.now() },
        }));
      } finally {
        // A run that outlived its session finds the next session's run in its slot.
        if (activeRuns.get(address) === entry) activeRuns.delete(address);
      }
    })();

    activeRuns.set(address, entry);
    return entry.promise;
  };

  const sync = async (address?: string): Promise<void> => {
    if (isDemo()) return;
    const mailboxes = sessionRuntime.mailboxes();
    if (address !== undefined) {
      const mailbox = mailboxes.find(candidate => candidate.address === address);
      if (mailbox !== undefined) await requestSync(mailbox);
      return;
    }
    await Promise.all(mailboxes.map(mailbox => requestSync(mailbox)));
  };

  /** New mail is in the inbox, so a notice of it reads that folder alone. */
  const syncInbox = (address: string) => {
    if (isDemo()) return;
    const mailbox = sessionRuntime.mailboxes().find(candidate => candidate.address === address);
    if (mailbox !== undefined) void requestSync(mailbox, 'inbox');
  };

  const syncStaleMailboxes = async (now: number): Promise<void> => {
    const stale = staleMailboxes(sessionRuntime.mailboxes(), syncStarted, now);
    await Promise.all(stale.map(mailbox => requestSync(mailbox)));
  };

  const loadOlderOn = async (mailbox: InboundAddress, folder: Folder): Promise<void> => {
    const key = `${mailbox.address}/${folder}`;
    const existing = inFlightOlder.get(key);
    if (existing !== undefined) return existing;

    const guard = sessionRuntime.captureGuard();
    const runOn = sessionRuntime.bindRunOn();
    const userId = state.getUserId();
    if (userId === null) return;

    const promise = (async () => {
      try {
        const [{ loadOlder: loadOlderPage }, { cachedSummaries }, { createMailCache }] =
          await Promise.all([
            loadSyncMod(),
            import('@yozz.app/mail/threads/hydrate'),
            loadCacheMod(),
          ]);
        const cache = createMailCache(userId, mailbox.address);
        const isStale = () => guard.isMailboxStale(mailbox);
        const result = await loadOlderPage(runOn(mailbox), cache.folder(folder), isStale);
        if (!guard.isCurrent()) return;
        if (!result.ok) {
          setMailError(olderNotLoaded(result.error, mailbox, 'imap.fetch', folder));
          return;
        }
        tearRunningSync(mailbox.address);
        const summaries = await cachedSummaries(cache);
        if (!guard.isCurrent()) return;
        // Flushed: a list paging across folders reads where this left it next.
        flushSync(() => {
          setBaseByMailbox(current => ({ ...current, [mailbox.address]: summaries }));
          setMailError(null);
          if (!result.value.complete) return;
          setSyncStates(current => {
            const existingState = current[mailbox.address];
            if (existingState?.status !== 'synced' || existingState.complete.includes(folder)) {
              return current;
            }
            return {
              ...current,
              [mailbox.address]: {
                ...existingState,
                complete: [...existingState.complete, folder],
              },
            };
          });
        });
      } catch (error) {
        if (guard.isCurrent()) {
          setMailError(olderNotLoaded(failureFromError(error), mailbox, 'imap.fetch', folder));
        }
      }
    })();

    inFlightOlder.set(key, promise);
    void promise.finally(() => {
      if (inFlightOlder.get(key) === promise) inFlightOlder.delete(key);
    });
    return promise;
  };

  const loadOlder = async (view: ViewId): Promise<void> => {
    if (isDemo()) return;
    const folder = folderPaged(view);
    const targets = mailboxesShown(sessionRuntime.mailboxes(), view);
    if (targets.length === 0) return;
    const guard = sessionRuntime.captureGuard();
    setOlderInFlight(current => ({ ...current, [view]: true }));
    try {
      await Promise.all(targets.map(mailbox => loadOlderOn(mailbox, folder)));
    } finally {
      // The next session may be paging the same view.
      if (guard.isCurrent()) setOlderInFlight(current => ({ ...current, [view]: false }));
    }
  };

  const loadOlderInList = async (
    query: string,
    loadMoreSearch: () => Promise<SearchMoreResult | null>,
  ): Promise<void> => {
    // What a search named goes a page at a time, with nothing searched again.
    if (planOf(query.trim(), sessionRuntime.mailboxes()) !== null) {
      setIsLoadingOlderInList(true);
      try {
        const page = await loadMoreSearch();
        if (page !== null) {
          setMailError(
            page.result.ok ? null : olderNotLoaded(page.result.error, page.mailbox, 'imap.search'),
          );
        }
      } finally {
        setIsLoadingOlderInList(false);
      }
      return;
    }
    if (isDemo()) {
      setDemoWindows([]);
      return;
    }

    const guard = sessionRuntime.captureGuard();
    const listingNow = () =>
      listingOf({
        threads: state.getThreads(),
        view: 'unified',
        q: query,
        mailboxes: sessionRuntime.mailboxes(),
        windows: state.getWindows(),
      });

    setIsLoadingOlderInList(true);
    try {
      const rowsBefore = listingNow().threads.length;
      for (let turn = 0; turn < OLDER_WINDOWS_PER_PAGE; turn += 1) {
        const { older } = listingNow();
        const mailbox = sessionRuntime
          .mailboxes()
          .find(({ address }) => address === older?.mailbox);
        if (older === null || mailbox === undefined) return;
        await loadOlderOn(mailbox, older.folder);
        if (!guard.isCurrent()) return;
        const after = listingNow();
        // A row gained, or nothing moved: that failure has been said, and asking again would repeat it.
        if (
          after.threads.length > rowsBefore ||
          (after.older?.mailbox === older.mailbox &&
            after.older.folder === older.folder &&
            after.older.reachedAt === older.reachedAt)
        ) {
          return;
        }
      }
    } finally {
      if (guard.isCurrent()) setIsLoadingOlderInList(false);
    }
  };

  return {
    currentSyncSeq: () => syncSeq,
    setSnapshotRecords: records => {
      snapshotRecords = records;
    },
    tearRunningSync,
    runningSyncOf: address => activeRuns.get(address)?.promise,
    detachRunningSync: address => {
      activeRuns.delete(address);
    },
    clearMailboxSyncState: address => {
      setSyncStates(current => omitKey(current, address));
    },
    dropMailbox: address => {
      hydratedAddresses.delete(address);
      setKnownJunk(current => omitKey(current, address));
      setBaseByMailbox(current => omitKey(current, address));
    },
    requestSync,
    sync,
    syncInbox,
    syncStaleMailboxes,
    loadOlderOn,
    loadOlder,
    loadOlderInList,
    reset: () => {
      activeRuns.clear();
      syncStarted.clear();
      inFlightOlder.clear();
      hydratedAddresses.clear();
      snapshotRecords = null;
      setBaseByMailbox({});
      setSyncStates({});
      setKnownJunk({});
      setOlderInFlight({});
      setIsLoadingOlderInList(false);
    },
  };
};
