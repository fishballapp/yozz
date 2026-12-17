import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import type { MailDiagnostic } from '@yozz.app/mail/diagnostics';
import type { MailCache } from '@yozz.app/mail/threads/cache';
import {
  applyOps,
  flagTargets,
  type JunkFolders,
  MOVE_SOURCES,
  type MoveTarget,
  type PendingChange,
  type PendingOp,
  retireOps,
} from '@yozz.app/mail/threads/reconcile';
import type { FlagTarget, MovedCopy } from '@yozz.app/mail/threads/sync';
import {
  type Folder,
  isArchived,
  isServerCopy,
  type Location,
  type ThreadState,
} from '@yozz.app/mail/threads/thread';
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
  MOVE_PENDING,
  type OnRefused,
} from './mail-session';
import { reportMoved } from './move-undo';

export type MailWritesStateReader = {
  readonly getUserId: () => string | null;
  readonly getThreads: () => readonly ThreadState[];
  readonly getJunkFolders: () => JunkFolders;
};

export type MailWritesDeps = {
  readonly sessionRuntime: MailSessionRuntime;
  readonly state: MailWritesStateReader;
  readonly currentSyncSeq: () => number;
  readonly tearRunningSync: (address: string) => void;
  readonly requestMailboxSync: (mailbox: InboundAddress) => Promise<void>;
  readonly afterFoundWrite: (
    address: string,
    change: PendingChange,
    targets: readonly FlagTarget[],
    moves: readonly MovedCopy[],
  ) => void;
  readonly setOps: Dispatch<SetStateAction<readonly PendingOp[]>>;
  readonly setDemoThreads: Dispatch<SetStateAction<readonly ThreadState[]>>;
  readonly setMailError: Dispatch<SetStateAction<MailProblem | null>>;
};

export type MailWritesController = {
  readonly resolveLocation: (original: Location) => Location | null;
  readonly retireForSync: (address: string, syncSeq: number) => void;
  readonly dropMailboxOps: (address: string) => void;
  readonly dropMailboxLocations: (address: string) => void;
  readonly flagThreads: (
    threadIds: readonly string[],
    key: 'isUnread' | 'isStarred',
    value: boolean,
  ) => ReadonlySet<string>;
  readonly moveThreads: (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused?: OnRefused,
  ) => ReadonlySet<string>;
  readonly moveThreadsWithUndo: (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused?: OnRefused,
  ) => ReadonlySet<string>;
  readonly markRead: (id: string) => boolean;
  readonly markUnread: (id: string) => boolean;
  readonly toggleStar: (id: string) => boolean;
  readonly toggleArchive: (id: string, onRefused?: OnRefused) => boolean;
  readonly trashThread: (id: string, onRefused?: OnRefused) => boolean;
  readonly restoreThread: (id: string, onRefused?: OnRefused) => boolean;
  readonly reset: () => void;
};

const locationKey = ({ mailbox, folder, uidValidity, uid }: Location): string =>
  `${mailbox}/${folder}/${uidValidity}/${uid}`;

/** Where the server holds `location` now, following each move made since; null where one did not say. */
export const whereNow = (
  moved: ReadonlyMap<string, Location | null>,
  location: Location,
): Location | null => {
  const next = moved.get(locationKey(location));
  if (next === undefined) return location;
  return next === null ? null : whereNow(moved, next);
};

const resolveWithSize = (
  moved: ReadonlyMap<string, Location | null>,
  original: Location,
): Location | null => {
  const next = whereNow(moved, original);
  return next === null
    ? null
    : { ...next, ...(original.rawSize !== undefined && { rawSize: original.rawSize }) };
};

export const createMailWritesController = ({
  sessionRuntime,
  state,
  currentSyncSeq,
  tearRunningSync,
  requestMailboxSync,
  afterFoundWrite,
  setOps,
  setDemoThreads,
  setMailError,
}: MailWritesDeps): MailWritesController => {
  /**
   * Where this session's moves put each copy, by the location it left, as the server said (RFC 4315
   * `COPYUID`); null when it did not. A uid is never reused under one UIDVALIDITY, so it stays true.
   */
  const movedLocations = new Map<string, Location | null>();
  /** By mailbox and thread, the last write: the next resolves its uids once that one has answered. */
  const writeTurns = new Map<string, Promise<void>>();

  /**
   * One optimistic write over many threads, answering which it took. One op per thread and mailbox,
   * then one task per mailbox carrying every thread's uids: a uid means something only in its own
   * mailbox, and a server takes a set far better than a flood of commands.
   */
  const runThreadOps = (
    threadIds: readonly string[],
    change: PendingChange,
    /** Which copies the write addresses, by the folder and the mailbox each sits in. */
    pick: (folder: Folder, mailbox: string) => boolean,
    command: (
      run: ReturnType<RunOn>,
      targets: readonly FlagTarget[],
      cache: MailCache,
    ) => Promise<Result<readonly MovedCopy[], MailConnectionFailure>>,
    onRefused?: OnRefused,
  ): ReadonlySet<string> => {
    const wantedIds = new Set(threadIds);
    const targetedThreads = state.getThreads().filter(thread => wantedIds.has(thread.id));
    const createOp = (threadId: string, mailbox: string): PendingOp => ({
      id: crypto.randomUUID(),
      mailbox,
      threadId,
      change,
      retireAtSyncSeq: null,
    });

    if (isDemo()) {
      // Demo moves never touch the fixtures' locations, so the folders say who holds a copy.
      const demoOps = targetedThreads.flatMap(thread =>
        Object.entries(thread.foldersByMailbox)
          .filter(([mailbox, folders]) => folders.some(folder => pick(folder, mailbox)))
          .map(([mailbox]) => createOp(thread.id, mailbox)),
      );
      setDemoThreads(current => applyOps(current, demoOps));
      return new Set(demoOps.map(op => op.threadId));
    }

    let isRefusalReported = false;
    const reportRefusal = (reason: string) => {
      if (isRefusalReported) return;
      isRefusalReported = true;
      onRefused?.(reason);
    };

    const userId = state.getUserId();
    const mailboxes = sessionRuntime.mailboxes();
    const work =
      userId === null
        ? []
        : targetedThreads.flatMap(thread => {
            const serverCopies = thread.messages.flatMap(message =>
              (message.locations ?? []).filter(isServerCopy),
            );
            return mailboxes
              .filter(
                mailbox =>
                  serverCopies.some(location => location.mailbox === mailbox.address) &&
                  (thread.foldersByMailbox[mailbox.address] ?? []).some(folder =>
                    pick(folder, mailbox.address),
                  ),
              )
              .map(mailbox => ({
                mailbox,
                op: createOp(thread.id, mailbox.address),
                copies: serverCopies.filter(location => location.mailbox === mailbox.address),
              }));
          });

    const takenThreadIds = new Set(work.map(({ op }) => op.threadId));
    // Nothing on a server to change, so no op: it would mask a base that is already right.
    if (takenThreadIds.size < targetedThreads.length) {
      reportRefusal('No copy of it is on a mail server YOZZ reads.');
    }
    if (userId === null || work.length === 0) return takenThreadIds;
    setOps(current => [...current, ...work.map(({ op }) => op)]);

    const guard = sessionRuntime.captureGuard();
    const runOn = sessionRuntime.bindRunOn();
    /** This batch has put a refusal under the box, which its own successes must not clear. */
    let isRefusalShown = false;
    const refuse = (refused: readonly PendingOp[], reason: string, diagnostic?: MailDiagnostic) => {
      const refusedIds = new Set(refused.map(op => op.id));
      setOps(current => current.filter(op => !refusedIds.has(op.id)));
      isRefusalShown = true;
      setMailError(
        mailProblemOf(
          `${change.kind === 'move' ? 'thread not moved' : 'flag not saved'} · ${reason}`,
          diagnostic,
        ),
      );
      reportRefusal(reason);
    };

    for (const [mailbox, items] of Map.groupBy(work, ({ mailbox: target }) => target)) {
      const turnKeys = items.map(({ op }) => `${mailbox.address}\n${op.threadId}`);
      const previousTurns = turnKeys.map(key => writeTurns.get(key));
      const turn = (async () => {
        await Promise.all(previousTurns);
        if (!guard.isCurrent()) return;

        let failure: MailConnectionFailure;
        try {
          const cache = (await loadCacheMod()).createMailCache(userId, mailbox.address);
          const located = items.map(({ op, copies }) => {
            const currentLocations = copies.map(location => whereNow(movedLocations, location));
            const presentLocations = currentLocations.filter(location => location !== null);
            return {
              op,
              isPlaced: presentLocations.length === currentLocations.length,
              picked: presentLocations.filter(location => pick(location.folder, location.mailbox)),
            };
          });

          const folders = new Set(
            located.flatMap(({ picked }) => picked.map(({ folder }) => folder)),
          );
          const syncMarks = new Map(
            await Promise.all(
              [...folders].map(
                async folder => [folder, await cache.folder(folder).getSync()] as const,
              ),
            ),
          );
          if (!guard.isCurrent()) return;

          // A move before this one can leave copies no uid addresses yet: no UIDPLUS, or a folder no
          // sync has read. The sync asked for below can.
          const isReady = ({ isPlaced, picked }: (typeof located)[number]) =>
            isPlaced &&
            picked.length > 0 &&
            picked.every(({ folder }) => syncMarks.get(folder) != null);
          const ready = located.filter(isReady);
          const waiting = located.filter(item => !isReady(item));

          if (waiting.length > 0) {
            refuse(
              waiting.map(({ op }) => op),
              MOVE_PENDING,
            );
            void requestMailboxSync(mailbox);
          }
          if (ready.length === 0) return;

          const targets = flagTargets(
            ready.flatMap(({ picked }) => picked),
            syncMarks,
          );
          const result = await command(runOn(mailbox), targets, cache);
          if (!guard.isCurrent()) return;

          if (result.ok) {
            for (const { from, to } of result.value) {
              movedLocations.set(
                locationKey({ mailbox: mailbox.address, ...from }),
                to === null ? null : { mailbox: mailbox.address, ...to },
              );
            }
            if (change.kind === 'move') tearRunningSync(mailbox.address);
            afterFoundWrite(mailbox.address, change, targets, result.value);
            // Kept over the base until a sync that starts after this moment lands. None is asked for:
            // the next that comes anyway retires it.
            const retireAtSyncSeq = currentSyncSeq() + 1;
            const confirmedIds = new Set(ready.map(({ op }) => op.id));
            setOps(current =>
              current.map(op => (confirmedIds.has(op.id) ? { ...op, retireAtSyncSeq } : op)),
            );
            // Junk is never threaded, so only a sync splits mail moved there from its conversation, or
            // joins it back.
            if (
              change.kind === 'move' &&
              (change.to === 'junk' || targets.some(({ folder }) => folder === 'junk'))
            ) {
              void requestMailboxSync(mailbox);
            }
            if (!isRefusalShown) setMailError(null);
            return;
          }
          failure = result.error;
        } catch (error) {
          if (!guard.isCurrent()) return;
          failure = failureFromError(error);
        }

        refuse(
          items.map(({ op }) => op),
          describeMailFailure(failure, mailbox.imap.host),
          webMailDiagnostic({
            failure,
            record: mailbox,
            server: 'imap',
            operation: change.kind === 'move' ? 'imap.move' : 'imap.flag',
          }),
        );
        // A write over several folders can be half done, and the refusal has just unmasked the half
        // that landed; the sync says which half that is. ponytail: until it lands, a write queued right
        // behind addresses the moved half where it was, which a server answers OK. Un-park when seen.
        if (change.kind === 'move') tearRunningSync(mailbox.address);
        void requestMailboxSync(mailbox);
      })();
      for (const key of turnKeys) writeTurns.set(key, turn);
      void turn.finally(() => {
        for (const key of turnKeys) {
          if (writeTurns.get(key) === turn) writeTurns.delete(key);
        }
      });
    }

    return takenThreadIds;
  };

  const flagThreads = (
    threadIds: readonly string[],
    key: 'isUnread' | 'isStarred',
    value: boolean,
  ): ReadonlySet<string> => {
    const wantedIds = new Set(threadIds);
    const matchedThreads = state.getThreads().filter(thread => wantedIds.has(thread.id));
    // One already so needs no write and still counts as taken.
    const alreadyMatching = matchedThreads
      .filter(thread => thread[key] === value)
      .map(({ id }) => id);
    const changingIds = matchedThreads.filter(thread => thread[key] !== value).map(({ id }) => id);
    const imapFlag = key === 'isUnread' ? '\\Seen' : '\\Flagged';
    const isFlagSet = key === 'isUnread' ? !value : value;
    const taken = runThreadOps(
      changingIds,
      { kind: 'flag', key, value },
      () => true,
      async (run, targets, cache) => {
        const result = await (await loadSyncMod()).setFlag(
          run,
          cache,
          targets,
          imapFlag,
          isFlagSet,
        );
        return result.ok ? { ok: true, value: [] } : result;
      },
    );
    return taken.union(new Set(alreadyMatching));
  };

  const moveThreads = (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused?: OnRefused,
  ): ReadonlySet<string> => {
    const sources = MOVE_SOURCES[to];
    return runThreadOps(
      threadIds,
      { kind: 'move', to },
      // Only the copies this move consumes, and for Junk only where the server has such a folder:
      // YOZZ never creates one.
      (folder, mailbox) =>
        sources.includes(folder) && (to !== 'junk' || state.getJunkFolders()[mailbox] === true),
      async (run, targets) => (await loadSyncMod()).moveMessages(run, targets, to),
      onRefused,
    );
  };

  const moveThreadsWithUndo = (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused?: OnRefused,
  ): ReadonlySet<string> => {
    const taken = moveThreads(threadIds, to, onRefused);
    reportMoved(
      state.getThreads().filter(thread => taken.has(thread.id)),
      to,
      // Flushed, so a way back in two steps moves in the second what the first brought back.
      (ids, step, onUndoRefused) => flushSync(() => moveThreads(ids, step, onUndoRefused)),
    );
    return taken;
  };

  return {
    resolveLocation: original => resolveWithSize(movedLocations, original),
    retireForSync: (address, syncSeq) => {
      setOps(current => retireOps(current, address, syncSeq));
    },
    dropMailboxOps: address => {
      setOps(current => current.filter(op => op.mailbox !== address));
    },
    dropMailboxLocations: address => {
      const prefix = `${address}/`;
      for (const key of movedLocations.keys()) {
        if (key.startsWith(prefix)) movedLocations.delete(key);
      }
    },
    flagThreads,
    moveThreads,
    moveThreadsWithUndo,
    markRead: id => flagThreads([id], 'isUnread', false).has(id),
    markUnread: id => flagThreads([id], 'isUnread', true).has(id),
    toggleStar: id => {
      const thread = state.getThreads().find(candidate => candidate.id === id);
      return thread !== undefined && flagThreads([id], 'isStarred', !thread.isStarred).has(id);
    },
    toggleArchive: (id, onRefused) => {
      const thread = state.getThreads().find(candidate => candidate.id === id);
      return (
        thread !== undefined &&
        moveThreadsWithUndo([id], isArchived(thread) ? 'inbox' : 'archive', onRefused).has(id)
      );
    },
    trashThread: (id, onRefused) => moveThreadsWithUndo([id], 'trash', onRefused).has(id),
    restoreThread: (id, onRefused) => moveThreadsWithUndo([id], 'inbox', onRefused).has(id),
    reset: () => {
      movedLocations.clear();
      writeTurns.clear();
      setOps([]);
    },
  };
};
