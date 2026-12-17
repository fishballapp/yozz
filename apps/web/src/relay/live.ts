import type * as Imap from '@yozz.app/imap';
import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import * as MC from '@yozz.app/mail/connection';
import type { ActivityTracker } from './activity';
import type { connectImap } from './connection';

/**
 * One connection per mailbox, opened by its first task and kept open, hidden tab or not, holding INBOX
 * in IDLE whenever nothing is queued so the server can say "new mail" instead of being asked. Every
 * IMAP touch is a task on its queue; the test before an address is stored is the one exception.
 */

/** `closed` was never opened, or closed by us; `failed` was ended by the server or the network. */
export type LiveState =
  | { readonly status: 'closed' | 'connecting' | 'reconnecting' }
  | { readonly status: 'live'; readonly resumed: boolean; readonly idling: boolean }
  | { readonly status: 'failed'; readonly failure: MC.MailConnectionFailure; readonly at: number };

/** `LiveManager.run` for one mailbox, as the mail store hands it out. */
export type RunOn = (mailbox: InboundAddress) => MC.RunTask;

export type LiveManager = Readonly<{
  run: <T>(
    mailbox: InboundAddress,
    task: MC.MailTask<T>,
  ) => Promise<MC.Result<T, MC.MailConnectionFailure>>;
  close: (address: string) => Promise<void>;
  closeAll: () => Promise<void>;
  state: (address: string) => LiveState;
}>;

type MailResult<T> = MC.Result<T, MC.MailConnectionFailure>;

type LiveManagerDeps = Readonly<{
  connect: typeof connectImap;
  /** For tests and diagnostics; nothing on screen reads it. */
  onState?: (address: string, state: LiveState) => void;
  /** INBOX changed since the caller last read it, or may have (the no-IDLE poll): the caller syncs. */
  onMailboxChanged: (address: string) => void;
  activity?: ActivityTracker;
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}>;

type QueuedTask = {
  readonly task: MC.MailTask<unknown>;
  readonly resolve: (result: MailResult<unknown>) => void;
};

/** An open, logged-in connection. Replaced whole on reconnect, never mutated back to life. */
type LiveSocket = {
  /** The credentials it was opened with; no task starts on it once the mailbox's have changed. */
  readonly key: string;
  readonly client: MC.MailClient;
  readonly close: () => Promise<void>;
  readonly resumed: boolean;
  idle: Imap.ImapIdle | null;
  selected: string | null;
  /** What the last SELECT answered, so a write can check the folder has not been renumbered. */
  selectedInfo: Imap.ImapSelected | null;
  /** The selected folder's size as the server last stated it, so an EXISTS can say it grew. */
  exists: number;
  /** SELECTs sent so far: only the latest one's answer says which folder the socket is in. */
  selectSeq: number;
};

type ConnectionState = {
  imap: InboundAddress['imap'];
  imapKey: string;
  socket: LiveSocket | null;
  /** The last socket's shutdown; a new one is opened only after it settles. */
  teardown: Promise<void>;
  liveState: LiveState;
  readonly queues: {
    user: Set<QueuedTask>;
    background: Set<QueuedTask>;
  };
  /** The running drain of the queues. */
  pumping: Promise<void> | null;
  tickMinutes: number;
  changedAt: number | null;
  /**
   * INBOX as a sync last read it, or null once told it changed, until a sync reads it again. What a
   * SELECT for other work finds is compared with it.
   */
  inboxRead: Imap.ImapSelected | null;
  idleDroppedAt: number | null;
  /**
   * What LIST answered: folders are seldom made or renamed, and a LIST can take seconds. Forgotten when
   * the login changes, when we create a folder, and when a command naming a folder is refused.
   */
  readonly listed: Map<string, readonly Imap.ImapMailbox[]>;
};

const CLOSED: LiveState = { status: 'closed' };
const CONNECTION_CLOSED: MC.MailConnectionFailure = { kind: 'error', detail: 'connection closed' };
const STALLED: MC.MailConnectionFailure = { kind: 'stalled' };
const CANCELLED: MC.MailConnectionFailure = { kind: 'cancelled' };
const MINUTE_MS = 60_000;
/** RFC 2177 §3: a server may drop an IDLE after 30 minutes, so it is re-issued well inside that. */
const IDLE_REFRESH_MS = 25 * MINUTE_MS;
/** A dropped IDLE is reopened at once, but a server dropping every reopen is not retried in a loop. */
const IDLE_RECONNECT_MIN_GAP_MS = MINUTE_MS;
/** Without IDLE, only polling notices new mail. */
const POLL_EVERY_MINUTES = 2;
const NOOP_EVERY_MINUTES = 5;
/**
 * Work waiting this long with nothing moving has stalled. Not a task's age: an APPEND of a large
 * message takes minutes to upload, and `withQuietLimits` allows the known silences after a command.
 */
const STALL_AFTER_MS = MINUTE_MS;
const CHANGE_DEBOUNCE_MS = 1_000;
const WATCHDOG_INTERVAL_MS = 10_000;
const QUEUE_PRIORITIES = ['user', 'background'] as const;

const imapKeyOf = ({ host, port, username, password }: InboundAddress['imap']) =>
  `${host}|${port}|${username}|${password}`;

const shiftQueue = <T>(queue: Set<T>): T | undefined => {
  const next = queue.values().next().value;
  if (next !== undefined) queue.delete(next);
  return next;
};

const createConnectionState = (initialImap: InboundAddress['imap']): ConnectionState => ({
  imap: initialImap,
  imapKey: imapKeyOf(initialImap),
  socket: null,
  teardown: Promise.resolve(),
  liveState: CLOSED,
  queues: { user: new Set<QueuedTask>(), background: new Set<QueuedTask>() },
  pumping: null,
  tickMinutes: 0,
  changedAt: null,
  inboxRead: null,
  idleDroppedAt: null,
  listed: new Map<string, readonly Imap.ImapMailbox[]>(),
});

const createKeepaliveTimer = (setTimer: typeof setTimeout, clearTimer: typeof clearTimeout) => {
  let handle: ReturnType<typeof setTimeout> | null = null;
  return {
    isScheduled: () => handle !== null,
    clear: () => {
      if (handle === null) return;
      clearTimer(handle);
      handle = null;
    },
    schedule: (delayMs: number, task: () => Promise<void> | void) => {
      handle = setTimer(() => {
        handle = null;
        void task();
      }, delayMs);
    },
  };
};

const createStallWatchdog = (now: () => number) => {
  let progressAt = now();
  let stallAfterMs = STALL_AFTER_MS;
  let abortController: AbortController | null = null;

  return {
    markProgress: () => {
      progressAt = now();
    },
    beginConnectSignal: (): AbortSignal => {
      abortController = new AbortController();
      return abortController.signal;
    },
    activeSignal: (): AbortSignal | undefined => abortController?.signal,
    abortCurrent: () => {
      abortController?.abort();
    },
    isStalled: () => now() - progressAt >= stallAfterMs,
    withQuietLimit: async <T>(limitMs: number, run: () => Promise<T>): Promise<T> => {
      stallAfterMs = limitMs;
      try {
        return await run();
      } finally {
        stallAfterMs = STALL_AFTER_MS;
        // The long wait is over, so the shorter limit must not count it.
        progressAt = now();
      }
    },
  };
};

type StallWatchdog = ReturnType<typeof createStallWatchdog>;

const createMailClientWrapper = ({
  getSocket,
  rawClient,
  state,
  watchdog,
  reportChange,
}: {
  readonly getSocket: () => LiveSocket;
  readonly rawClient: Imap.ImapClient;
  readonly state: ConnectionState;
  readonly watchdog: StallWatchdog;
  readonly reportChange: () => void;
}): MC.MailClient => {
  /** A refused command may name a folder renamed or deleted elsewhere since the last LIST. */
  const clearListOnNo = <T>(result: Imap.ImapResult<T>): Imap.ImapResult<T> => {
    if (!result.ok && result.reason.kind === 'no') state.listed.clear();
    return result;
  };

  const selectFolder: Imap.ImapClient['select'] = async folderName => {
    const currentSocket = getSocket();
    // Until the answer lands nobody knows which folder the next command runs in: a task that believed
    // the last answer would send its command after this SELECT, into this folder.
    currentSocket.selected = null;
    currentSocket.selectedInfo = null;
    const selectSeq = ++currentSocket.selectSeq;
    // Always read-write: flag writes and APPEND need it, and EXAMINE would refuse them.
    const result = clearListOnNo(await rawClient.select(folderName, { readOnly: false }));
    // A later SELECT is still running (a task queued while this one re-selected INBOX to idle), and
    // the untagged answers on the wire are its folder's, not this one's.
    if (selectSeq !== currentSocket.selectSeq) return result;
    currentSocket.selected = result.ok ? folderName : null;
    currentSocket.selectedInfo = result.ok ? result.value : null;
    if (result.ok) currentSocket.exists = result.value.exists;
    return result;
  };

  const checkedClient: Imap.ImapClient = {
    ...rawClient,
    // A sync reads a folder by a fresh SELECT, so this is the caller's read of INBOX. ponytail: Older
    // mail's page from an emptied window is one too; mail just before it waits (DECISIONS 2026-11-05).
    select: async folderName => {
      const result = await selectFolder(folderName);
      if (result.ok && folderName === 'INBOX') {
        state.inboxRead = result.value;
        // Anything after this read is news, even within a second of the change that asked for it.
        state.changedAt = null;
      }
      return result;
    },
    list: async (reference, pattern) => {
      const cacheKey = `${reference}\n${pattern}`;
      const cached = state.listed.get(cacheKey);
      if (cached !== undefined) return { ok: true, value: cached };
      const result = await rawClient.list(reference, pattern);
      if (result.ok) state.listed.set(cacheKey, result.value);
      return result;
    },
    move: async (uidSet, folderName) => clearListOnNo(await rawClient.move(uidSet, folderName)),
    create: async folderName => {
      // Even when refused: a folder that already exists is one the last LIST did not name.
      state.listed.clear();
      return rawClient.create(folderName);
    },
    append: async (folderName, message, flags, internalDate) =>
      clearListOnNo(await rawClient.append(folderName, message, flags, internalDate)),
  };

  const limitedClient = MC.withQuietLimits(checkedClient, watchdog.withQuietLimit);

  return {
    ...limitedClient,
    ensureSelected: async (folderName, options) => {
      const currentSocket = getSocket();
      if (
        options?.isFresh !== true &&
        currentSocket.selected === folderName &&
        currentSocket.selectedInfo !== null
      ) {
        return { ok: true, value: currentSocket.selectedInfo };
      }
      const result = await selectFolder(folderName);
      // Mail that arrived while another folder was selected: the server tells only the selected one.
      const isBehindInbox =
        state.inboxRead !== null &&
        result.ok &&
        (result.value.uidValidity !== state.inboxRead.uidValidity ||
          (result.value.uidNext ?? 0) > (state.inboxRead.uidNext ?? 0));
      if (folderName === 'INBOX' && isBehindInbox) reportChange();
      return result;
    },
  };
};

type ConnectionRuntime = {
  readonly deps: LiveManagerDeps;
  readonly now: () => number;
  readonly setTimer: typeof setTimeout;
  readonly clearTimer: typeof clearTimeout;
  readonly scheduleWatchdog: () => void;
};

const createMailboxConnection = (
  address: string,
  initialImap: InboundAddress['imap'],
  { deps, now, setTimer, clearTimer, scheduleWatchdog }: ConnectionRuntime,
) => {
  const state = createConnectionState(initialImap);
  const keepalive = createKeepaliveTimer(setTimer, clearTimer);
  const watchdog = createStallWatchdog(now);

  const setState = (next: LiveState) => {
    state.liveState = next;
    deps.onState?.(address, next);
  };
  const setLive = (socket: LiveSocket, isIdling: boolean) =>
    setState({ status: 'live', resumed: socket.resumed, idling: isIdling });
  const setFailed = (failure: MC.MailConnectionFailure) =>
    setState({ status: 'failed', failure, at: now() });

  const queuedCount = () => state.queues.user.size + state.queues.background.size;
  const canRest = () => state.pumping === null && queuedCount() === 0;
  const hasWork = () => state.pumping !== null || queuedCount() > 0;

  const rejectQueued = (error: MC.MailConnectionFailure) => {
    for (const priority of QUEUE_PRIORITIES) {
      const pending = state.queues[priority];
      state.queues[priority] = new Set();
      for (const item of pending) item.resolve({ ok: false, error });
    }
  };

  /** A burst of changes is one sync, and the sync it asks for reads INBOX afresh. */
  const reportChange = () => {
    state.inboxRead = null;
    const timestamp = now();
    if (state.changedAt !== null && timestamp - state.changedAt < CHANGE_DEBOUNCE_MS) return;
    state.changedAt = timestamp;
    deps.onMailboxChanged(address);
  };

  /**
   * While idling, any change to INBOX is news. While a command runs there only growth is: our own
   * commands flag and remove its messages but never add one, and the rest is the command's answer.
   */
  const handleUntagged = (untagged: Imap.ImapUntagged) => {
    const activeSocket = state.socket;
    if (activeSocket === null) return;
    const hasInboxGrown = untagged.kind === 'exists' && untagged.count > activeSocket.exists;
    if (untagged.kind === 'exists') activeSocket.exists = untagged.count;
    if (untagged.kind === 'expunge') activeSocket.exists -= 1;
    // Mid-SELECT nothing is selected, and its EXISTS is the folder's size, not news.
    if (activeSocket.selected !== 'INBOX') return;
    const shouldReport = activeSocket.idle
      ? untagged.kind === 'exists' || untagged.kind === 'expunge' || untagged.kind === 'fetch'
      : hasInboxGrown;
    if (shouldReport) reportChange();
  };

  /** Detaches the socket now; settles once DONE and LOGOUT have gone out, which `openSocket` waits for. */
  const closeSocket = () => {
    if (state.socket === null) return state.teardown;
    const closing = state.socket;
    const { idle } = closing;
    state.socket = null;
    closing.idle = null;
    keepalive.clear();
    state.teardown = (async () => {
      if (idle !== null) await idle.done().catch(() => {});
      await closing.close().catch(() => {});
    })();
    return state.teardown;
  };

  const failOnTransport = async (target: LiveSocket, reason: Imap.ImapFailure) => {
    const failure: MC.MailConnectionFailure = { kind: 'imap', reason };
    if (state.socket !== target || !MC.isImapTransportFailure(failure)) return false;
    await closeSocket();
    setFailed(failure);
    return true;
  };

  const openSocket = async (
    status: 'connecting' | 'reconnecting',
  ): Promise<MailResult<LiveSocket>> => {
    await state.teardown;
    setState({ status });
    const signal = watchdog.beginConnectSignal();
    const opened = await deps.connect(state.imap, {
      onUntagged: handleUntagged,
      onTraffic: watchdog.markProgress,
      signal,
    });
    if (!opened.ok) {
      // A handshake or login that hung was ended by `checkStall`, and fails as what it was.
      const error = signal.aborted ? STALLED : opened.error;
      setFailed(error);
      return { ok: false, error };
    }
    const nextSocket: LiveSocket = {
      key: state.imapKey,
      client: createMailClientWrapper({
        getSocket: () => nextSocket,
        rawClient: opened.value.client,
        state,
        watchdog,
        reportChange,
      }),
      close: opened.value.close,
      resumed: opened.value.resumed,
      idle: null,
      selected: null,
      selectedInfo: null,
      exists: 0,
      selectSeq: 0,
    };
    state.socket = nextSocket;
    setLive(nextSocket, false);
    return { ok: true, value: nextSocket };
  };

  /** Ends the current IDLE, if any, so a command can go out. */
  const stopIdle = async () => {
    const activeSocket = state.socket;
    if (activeSocket === null || activeSocket.idle === null) return;
    const { idle } = activeSocket;
    activeSocket.idle = null;
    keepalive.clear();
    await idle.done();
    if (state.socket === activeSocket) setLive(activeSocket, false);
  };

  /** Holds INBOX in IDLE until a task needs the connection or the server ends it. */
  const idleUntilNeeded = async (target: LiveSocket) => {
    if (target.selected !== 'INBOX') {
      const selected = await target.client.ensureSelected('INBOX');
      if (!selected.ok) return void (await failOnTransport(target, selected.reason));
      // A task that arrived during the SELECT takes the connection.
      if (!canRest() || state.socket !== target) return;
    }
    const idle = target.client.idle();
    target.idle = idle;
    setLive(target, true);
    keepalive.schedule(IDLE_REFRESH_MS, async () => {
      await stopIdle();
      rest();
    });
    const ended = await idle.ended;
    // `stopIdle` took it: whoever called that owns what happens next.
    if (target.idle !== idle) return;
    target.idle = null;
    if (state.socket !== target) return;
    await closeSocket();
    const failure: MC.MailConnectionFailure = ended.ok
      ? { kind: 'error', detail: 'IDLE ended without DONE' }
      : { kind: 'imap', reason: ended.reason };
    const timestamp = now();
    const isTooSoon =
      state.idleDroppedAt !== null && timestamp - state.idleDroppedAt < IDLE_RECONNECT_MIN_GAP_MS;
    state.idleDroppedAt = timestamp;
    if (isTooSoon) return setFailed(failure);
    if ((await openSocket('reconnecting')).ok) rest();
  };

  /** The fallback for a server without IDLE: one tick a minute, until a task takes over. */
  const scheduleTick = () => {
    keepalive.schedule(MINUTE_MS, async () => {
      const activeSocket = state.socket;
      if (activeSocket === null || !canRest()) return;
      state.tickMinutes += 1;
      if (state.tickMinutes % NOOP_EVERY_MINUTES === 0) {
        const result = await activeSocket.client.noop();
        if (!result.ok && (await failOnTransport(activeSocket, result.reason))) return;
      }
      if (state.tickMinutes % POLL_EVERY_MINUTES === 0) reportChange();
      if (state.socket === activeSocket && canRest() && !keepalive.isScheduled()) scheduleTick();
    });
  };

  /** Nothing queued: idle in INBOX, or tick, until something is. */
  const rest = () => {
    const activeSocket = state.socket;
    if (
      activeSocket === null ||
      !canRest() ||
      activeSocket.idle !== null ||
      keepalive.isScheduled()
    ) {
      return;
    }
    if (activeSocket.key !== state.imapKey) {
      void (async () => {
        await closeSocket();
        setState(CLOSED);
      })();
      return;
    }
    if (activeSocket.client.hasCapability('IDLE')) {
      void idleUntilNeeded(activeSocket);
    } else {
      scheduleTick();
    }
  };

  const runOne = async ({ task, resolve }: QueuedTask) => {
    watchdog.markProgress();
    let result: MailResult<unknown> = { ok: false, error: CONNECTION_CLOSED };
    let isSocketLost = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Edited credentials close the old socket between tasks, never mid-task.
      await (state.socket !== null && state.socket.key !== state.imapKey
        ? closeSocket()
        : state.teardown);
      const opened =
        state.socket !== null
          ? { ok: true as const, value: state.socket }
          : await openSocket(attempt === 0 ? 'connecting' : 'reconnecting');
      if (!opened.ok) {
        result = opened;
        isSocketLost = false;
        break;
      }
      const signal = watchdog.activeSignal();
      try {
        const taskResult = await task.run(opened.value.client);
        // The closed socket is how `checkStall` ended the task, not what went wrong.
        const isAborted = !taskResult.ok && signal?.aborted === true;
        result = isAborted ? { ok: false, error: STALLED } : taskResult;
        isSocketLost = isAborted || (!taskResult.ok && MC.isImapTransportFailure(taskResult.error));
      } catch (error) {
        // A throw is a bug or a dead transport; either way this socket is not trusted again.
        result = {
          ok: false,
          error: { kind: 'error', detail: error instanceof Error ? error.message : String(error) },
        };
        isSocketLost = true;
      }
      if (!isSocketLost || !task.retry || attempt === 1) break;
      await closeSocket();
    }
    if (isSocketLost && !result.ok) {
      await closeSocket();
      setFailed(result.error);
    }
    watchdog.markProgress();
    resolve(result);
  };

  const pump = () => {
    if (state.pumping !== null) return;
    state.pumping = (async () => {
      try {
        keepalive.clear();
        await stopIdle();
        for (;;) {
          const next = shiftQueue(state.queues.user) ?? shiftQueue(state.queues.background);
          if (next === undefined) return;
          await runOne(next);
        }
      } finally {
        state.pumping = null;
        if (queuedCount() > 0) {
          // Queued after the loop found nothing but before this ran, it saw a pump and started none.
          pump();
        } else {
          // Not this turn: a search or a sync queues its next task as the last one's answer lands, and
          // resting between them is a SELECT, an IDLE and a DONE each time.
          setTimer(rest, 0);
        }
      }
    })();
  };

  return {
    updateImap: (nextImap: InboundAddress['imap']) => {
      const nextKey = imapKeyOf(nextImap);
      if (state.imapKey !== nextKey) state.listed.clear();
      state.imap = nextImap;
      state.imapKey = nextKey;
    },
    enqueue: <T>(task: MC.MailTask<T>) =>
      new Promise<MailResult<T>>(resolve => {
        // An idle connection's last progress is old news; the clock starts with this work.
        if (!hasWork()) watchdog.markProgress();
        const endActivity = deps.activity?.begin({ effect: task.effect, priority: task.priority });
        const queued: QueuedTask = {
          task: task as MC.MailTask<unknown>,
          resolve: result => {
            endActivity?.();
            resolve(result as MailResult<T>);
          },
        };
        if (task.signal?.aborted) return queued.resolve({ ok: false, error: CANCELLED });
        // Still queued, it leaves unsent; once running, it stops itself.
        task.signal?.addEventListener(
          'abort',
          () => {
            if (state.queues[task.priority].delete(queued)) {
              queued.resolve({ ok: false, error: CANCELLED });
            }
          },
          { once: true },
        );
        state.queues[task.priority].add(queued);
        pump();
        scheduleWatchdog();
      }),
    /**
     * A server that stopped answering, or a queue that stopped running, is reported rather than waited
     * on for ever. Answers whether there is work to keep watching.
     */
    checkStall: () => {
      if (!hasWork()) return false;
      if (watchdog.isStalled()) {
        const payload = {
          event: 'mail-stalled',
          address,
          running: state.pumping !== null,
          queued: queuedCount(),
        };
        // biome-ignore lint/suspicious/noConsole: a stall is a bug or a dead server, and nothing else records it
        console.error(JSON.stringify(payload));
        // Reported once per limit, not on every check.
        watchdog.markProgress();
        rejectQueued(STALLED);
        // Not `closeSocket`: its LOGOUT would queue behind the very command that is not answered.
        watchdog.abortCurrent();
        setFailed(STALLED);
      }
      return true;
    },
    /** Lets the running task finish, drops the queued ones and logs out. */
    shutdown: async () => {
      rejectQueued(CONNECTION_CLOSED);
      await state.pumping;
      keepalive.clear();
      await closeSocket();
      setState(CLOSED);
    },
    getState: () => state.liveState,
  };
};

export const createLiveManager = (deps: LiveManagerDeps): LiveManager => {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const connections = new Map<string, ReturnType<typeof createMailboxConnection>>();
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleWatchdog = () => {
    if (watchdogTimer !== null) return;
    watchdogTimer = setTimer(() => {
      watchdogTimer = null;
      let hasBusy = false;
      for (const connection of connections.values()) {
        if (connection.checkStall()) hasBusy = true;
      }
      if (hasBusy) scheduleWatchdog();
    }, WATCHDOG_INTERVAL_MS);
  };

  const runtime: ConnectionRuntime = { deps, now, setTimer, clearTimer, scheduleWatchdog };

  return {
    run: (mailbox, task) => {
      let connection = connections.get(mailbox.address);
      if (connection === undefined) {
        connection = createMailboxConnection(mailbox.address, mailbox.imap, runtime);
        connections.set(mailbox.address, connection);
      } else {
        connection.updateImap(mailbox.imap);
      }
      return connection.enqueue(task);
    },
    close: async address => {
      const connection = connections.get(address);
      if (connection === undefined) return;
      await connection.shutdown();
      connections.delete(address);
    },
    closeAll: async () => {
      await Promise.all(Array.from(connections.values(), connection => connection.shutdown()));
      connections.clear();
    },
    state: address => connections.get(address)?.getState() ?? CLOSED,
  };
};
