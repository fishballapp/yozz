import type { ImapSelected, ImapUntagged } from '@yozz.app/imap';
import {
  type AddressRecord,
  type InboundAddress,
  isInbound,
} from '@yozz.app/mail/addresses/record';
import { listDrafts } from '@yozz.app/mail/compose/draft-vault';
import { listSentRecords } from '@yozz.app/mail/compose/sent-vault';
import * as Connection from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import type { MailOperation } from '@yozz.app/mail/diagnostics';
import { fetchBodyAt } from '@yozz.app/mail/threads/bodies';
import * as Snapshot from '@yozz.app/mail/threads/cache-snapshot';
import * as Hydrate from '@yozz.app/mail/threads/hydrate';
import { olderFrontier } from '@yozz.app/mail/threads/paging';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import { loadOlder, syncMailbox } from '@yozz.app/mail/threads/sync';
import { staleMailboxes } from '@yozz.app/mail/threads/sync-staleness';
import { FOLDERS, type Folder, type Location } from '@yozz.app/mail/threads/thread';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Semaphore from 'effect/Semaphore';
import { type FoundCopy, type MailboxCache, mailboxCache, usingCache } from '../cache/disk.ts';
import { MailServerError, reportFailure, type UsageError } from '../errors.ts';
import { mailReportUrl } from '../report-url.ts';
import { Settings } from '../settings.ts';
import { listAddresses, Vault } from '../vault/vault.ts';
import { isoOf } from './rows.ts';
import { connectImap, connectSmtp, MailServers, QUIET_LIMIT_MS } from './servers.ts';

/** How often a server without IDLE is asked again while `list --wait` waits. */
const POLL_INTERVAL = '30 seconds';

/** How long a command waits at exit for its snapshot write, which is best effort. */
const SNAPSHOT_EXIT_WAIT = '10 seconds';

/** What a server says while idling that means the inbox changed. */
const INBOX_CHANGES = new Set<ImapUntagged['kind']>(['exists', 'expunge', 'fetch']);

/** The connection is gone, or never was; one that answered NO or BAD is still good. */
const isConnectionLost = (failure: Connection.MailConnectionFailure) =>
  failure.kind === 'tls' ||
  failure.kind === 'stalled' ||
  Connection.isImapTransportFailure(failure);

/** What every read of mail for a command shares: wanted now, and safe to run twice. */
export const USER_READ = { priority: 'user', effect: 'read', retry: true } as const;

/**
 * A failed connection or command, naming the address and saying what happened in one sentence, with
 * a `reportUrl` when the failure is worth a report.
 */
export const mailServerError = Effect.fnUntraced(function* (
  mailbox: InboundAddress,
  failure: Connection.MailConnectionFailure,
  context: Readonly<{ operation: MailOperation; folderRole?: Folder }>,
) {
  const reportUrl = yield* mailReportUrl({ failure, record: mailbox, server: 'imap', ...context });
  return new MailServerError({
    address: mailbox.address,
    message: `${mailbox.address}: ${describeMailFailure(failure, mailbox.imap.host)}`,
    ...(reportUrl && { reportUrl }),
  });
});

/** `ask` of every mailbox at once; a mail server's failure is that mailbox's answer alone. */
export const perMailbox = <Answer, Requirements>(
  mailboxes: readonly InboundAddress[],
  ask: (
    mailbox: InboundAddress,
  ) => Effect.Effect<Answer, MailServerError | UsageError, Requirements>,
) =>
  Effect.forEach(
    mailboxes,
    mailbox =>
      ask(mailbox).pipe(
        Effect.map(answer => ({ mailbox, answer, failure: null })),
        Effect.catchTag('MailServerError', failure =>
          Effect.succeed({ mailbox, answer: null, failure }),
        ),
      ),
    { concurrency: 'unbounded' },
  );

/** `perMailbox` for a read: fails only when every mailbox failed, as nothing could answer. */
export const perMailboxUnlessAllFail = Effect.fnUntraced(function* <Answer, Requirements>(
  mailboxes: readonly InboundAddress[],
  ask: (
    mailbox: InboundAddress,
  ) => Effect.Effect<Answer, MailServerError | UsageError, Requirements>,
) {
  const results = yield* perMailbox(mailboxes, ask);
  const failed = results.flatMap(({ failure }) => (failure === null ? [] : [failure]));
  const [firstFailure] = failed;
  if (firstFailure !== undefined && failed.length === mailboxes.length) return yield* firstFailure;
  const answers = results.flatMap(({ mailbox, answer, failure }) =>
    failure === null ? [{ mailbox, answer }] : [],
  );
  return { answers, failed };
});

// ── one mailbox's connection ──────────────────────────────────────────────────────────────────

type Session = {
  readonly client: Connection.MailClient;
  readonly setQuietLimit: (ms: number) => void;
  readonly close: () => Promise<void>;
  /** Hears untagged responses while the inbox idles. */
  onChange: (() => void) | null;
};
type SessionResult = Connection.Result<Session, Connection.MailConnectionFailure>;

const openSession = async (
  servers: MailServers['Service'],
  mailbox: InboundAddress,
  signal: AbortSignal,
): Promise<SessionResult> => {
  const opened: { session: Session | null } = { session: null };
  const selected: { folderName: string | null; info: ImapSelected | null } = {
    folderName: null,
    info: null,
  };
  const connected = await connectImap(servers, mailbox.imap, {
    onUntagged: ({ kind }) => {
      if (INBOX_CHANGES.has(kind)) opened.session?.onChange?.();
    },
    signal,
  });
  if (!connected.ok) return connected;
  const { client, setQuietLimit, close } = connected.value;

  const select: Connection.MailClient['select'] = async folderName => {
    // Read-write: flag writes and moves need it.
    const result = await client.select(folderName, { readOnly: false });
    selected.folderName = result.ok ? folderName : null;
    selected.info = result.ok ? result.value : null;
    return result;
  };
  /** A command whose server may go quiet for longer than `QUIET_LIMIT_MS`, given `limitMs` instead. */
  const quietFor = async <T>(limitMs: number, command: () => Promise<T>): Promise<T> => {
    setQuietLimit(limitMs);
    try {
      return await command();
    } finally {
      setQuietLimit(QUIET_LIMIT_MS);
    }
  };

  const session: Session = {
    client: {
      ...Connection.withQuietLimits(client, quietFor),
      select,
      ensureSelected: async (folderName, options) =>
        options?.isFresh !== true && selected.folderName === folderName && selected.info !== null
          ? { ok: true, value: selected.info }
          : select(folderName),
    },
    setQuietLimit,
    close,
    onChange: null,
  };
  opened.session = session;
  return { ok: true, value: session };
};

/** IDLE until the inbox changes or `signal` aborts; `false` from a server without IDLE. */
const idleTask = (
  currentSession: () => Promise<SessionResult>,
  signal: AbortSignal,
): Connection.MailTask<boolean> => ({
  priority: 'user',
  effect: 'read',
  retry: false,
  run: async client => {
    const inbox = await client.ensureSelected('INBOX');
    if (!inbox.ok) return Connection.imapFail(inbox.reason);
    // The wait ended while the inbox was being selected: there is nothing to idle for.
    if (signal.aborted) return { ok: true, value: true };
    if (!client.hasCapability('IDLE')) return { ok: true, value: false };
    const session = await currentSession();
    if (!session.ok) return session;

    const changed = Promise.withResolvers<null>();
    session.value.onChange = () => changed.resolve(null);
    signal.addEventListener('abort', () => changed.resolve(null), { once: true });
    // A quiet inbox is the point now; the limit comes back before DONE, which it bounds.
    session.value.setQuietLimit(0);
    const idle = client.idle();
    const endedByServer = await Promise.race([changed.promise, idle.ended]);
    session.value.onChange = null;
    session.value.setQuietLimit(QUIET_LIMIT_MS);
    const outcome = endedByServer ?? (await idle.done());
    return outcome.ok ? { ok: true, value: true } : Connection.imapFail(outcome.reason);
  },
});

// ── every mailbox of the account ──────────────────────────────────────────────────────────────

/**
 * Every inbound address of the account: one connection each, opened on first use and closed when
 * the command ends, and one disk cache each, in `$XDG_CACHE_HOME/yozz/<userId>/`.
 */
const makeMailbox = Effect.gen(function* () {
  const servers = yield* MailServers;
  const vault = yield* Vault;
  const path = yield* Path.Path;
  const cacheRoot = (yield* Settings).cacheDir(vault.account.userId);
  const identities = yield* listAddresses;
  const mailboxes = identities.filter(isInbound);

  const sessions = new Map<string, Promise<SessionResult>>();
  /** What ends each mailbox's current connection, however far it has got. */
  const enders = new Map<string, AbortController>();
  const sessionOf = (mailbox: InboundAddress) => {
    const existing = sessions.get(mailbox.address);
    if (existing !== undefined) return existing;
    const ender = new AbortController();
    enders.set(mailbox.address, ender);
    const opening = openSession(servers, mailbox, ender.signal);
    sessions.set(mailbox.address, opening);
    return opening;
  };
  const dropSession = async ({ address }: InboundAddress) => {
    const session = await sessions.get(address);
    sessions.delete(address);
    if (session?.ok) await session.value.close();
  };
  const abandon = ({ address }: InboundAddress) => {
    // Forgotten first, so neither the next task nor the finalizer waits on it.
    sessions.delete(address);
    enders.get(address)?.abort();
    enders.delete(address);
  };

  // Neither snapshot call rejects, so the stores are taken out of `use` once.
  const [store, files] = yield* vault
    .use(async (records, fileStore) => [records, fileStore] as const)
    .pipe(Effect.orDie);
  const snapshots = Snapshot.createSnapshotWriter({ store, files });
  /** Every mailbox's snapshot record, asked for once a run, by the first sync that restores. */
  let snapshotRecords: Promise<Snapshot.SnapshotRecords> | null = null;
  const savingSnapshots = yield* FiberSet.make();

  yield* Effect.addFinalizer(() =>
    Effect.all(
      [
        // Best effort, so a vault that stops answering costs the snapshot, not the command's exit.
        FiberSet.awaitEmpty(savingSnapshots).pipe(Effect.timeoutOption(SNAPSHOT_EXIT_WAIT)),
        Effect.promise(() =>
          Promise.all(
            [...sessions.values()].map(async opening => {
              const session = await opening;
              if (session.ok) await session.value.close();
            }),
          ),
        ),
      ],
      { concurrency: 'unbounded', discard: true },
    ),
  );

  const caches = new Map<string, MailboxCache>(
    yield* Effect.forEach(
      mailboxes,
      Effect.fnUntraced(function* ({ address, imap: { host, port, username } }) {
        // The address and the mailbox it reads: an address moved to another server or login starts
        // a new, empty cache, so no uid of the old one names the new one's mail.
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(JSON.stringify([address, host, port, username])),
          ),
        );
        // Hex, not the address: a case-insensitive file system would fold two addresses into one.
        // ponytail: an unkeyed digest, so someone who can already read this home directory can
        // guess which addresses have a cache here. The mail inside stays sealed. Un-park if the
        // directory names are ever held to the zero-knowledge claim.
        const directoryName = new Uint8Array(digest).toHex().slice(0, 32);
        const cache = yield* mailboxCache({
          dir: path.join(cacheRoot, directoryName),
          key: vault.cacheKey,
          mailbox: address,
        });
        return [address, cache] as const;
      }),
      { concurrency: 'unbounded' },
    ),
  );
  const diskCacheOf = ({ address }: InboundAddress) => {
    const cache = caches.get(address);
    if (cache === undefined) throw new Error(`${address} has no cache`);
    return cache;
  };

  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  // One task at a time per mailbox: a task selects a folder and relies on it staying selected.
  const locks = new Map(mailboxes.map(({ address }) => [address, Semaphore.makeUnsafe(1)]));
  const runOn =
    (mailbox: InboundAddress, signal?: AbortSignal): Connection.RunTask =>
    <T>(task: Connection.MailTask<T>) => {
      const lock = locks.get(mailbox.address);
      if (lock === undefined) throw new Error(`${mailbox.address} is not an inbound address`);
      const cancelled = AbortSignal.any(
        [task.signal, signal].filter(candidate => candidate !== undefined),
      );
      const attempt = async (): Promise<Connection.Result<T, Connection.MailConnectionFailure>> => {
        // Nobody wants the answer: no connection is opened, and no command goes out.
        if (cancelled.aborted) return { ok: false, error: { kind: 'cancelled' } };
        const session = await sessionOf(mailbox);
        if (!session.ok) {
          sessions.delete(mailbox.address);
          return session;
        }
        const result = await task.run(session.value.client);
        // The next task opens a fresh connection rather than writing into a dead one.
        if (!result.ok && isConnectionLost(result.error)) await dropSession(mailbox);
        return result;
      };
      return runPromise(
        Effect.promise(async () => {
          const result = await attempt();
          // As the web app does: a task that may be run twice gets one more go on a fresh
          // connection when the first was lost, or could not be made.
          return !result.ok && task.retry && isConnectionLost(result.error) ? attempt() : result;
        }).pipe(lock.withPermits(1)),
      );
    };

  const valueOrServerError = <T>(
    mailbox: InboundAddress,
    operation: MailOperation,
    result: Connection.Result<T, Connection.MailConnectionFailure>,
  ) =>
    result.ok
      ? Effect.succeed(result.value)
      : Effect.flatMap(mailServerError(mailbox, result.error, { operation }), Effect.fail);

  /**
   * One pass over the mailbox, from the vault's snapshot of its list when the cache here is missing
   * or older. A sync that lands may write a new snapshot, which the command waits for only once its
   * own answer is out.
   */
  const syncNow = Effect.fnUntraced(function* (mailbox: InboundAddress) {
    const startedAt = yield* Clock.currentTimeMillis;
    const cache = diskCacheOf(mailbox).mail;
    if (snapshotRecords === null) snapshotRecords = Snapshot.listSnapshotRecords(store);
    const records = snapshotRecords;
    yield* Effect.promise(() => Snapshot.restoreSnapshot({ records, files, cache, mailbox }));
    const { state } = yield* usingCache(() => syncMailbox({ run: runOn(mailbox), cache }));
    if (state.status === 'failed') {
      return yield* yield* mailServerError(mailbox, state.failure, { operation: 'imap.sync' });
    }
    yield* diskCacheOf(mailbox).setSyncedAt(startedAt);
    yield* FiberSet.run(
      savingSnapshots,
      Effect.promise(() => snapshots.save(mailbox, cache)),
    );
  });

  const lastSyncStarts = Effect.fnUntraced(function* (targets: readonly InboundAddress[]) {
    const starts = yield* Effect.forEach(
      targets,
      mailbox =>
        Effect.map(diskCacheOf(mailbox).syncedAt, syncedAt => [mailbox.address, syncedAt] as const),
      { concurrency: 'unbounded' },
    );
    return new Map(
      starts.flatMap(([address, syncedAt]) =>
        Option.isSome(syncedAt) ? [[address, syncedAt.value] as const] : [],
      ),
    );
  });

  const sync = Effect.fnUntraced(function* (
    targets: readonly InboundAddress[],
    { force }: Readonly<{ force: boolean }>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const due = force ? targets : staleMailboxes(targets, yield* lastSyncStarts(targets), now);
    const results = yield* perMailbox(due, syncNow);
    return { failed: results.flatMap(({ failure }) => (failure === null ? [] : [failure])) };
  });

  return {
    /** Every address the vault holds, in address order. */
    identities,
    /** The addresses mail is read for. */
    mailboxes,
    /**
     * `@yozz.app/mail`'s port: the mailbox's one connection, opened by its first task. Once
     * `signal` aborts, a task neither opens a connection nor runs again on a fresh one.
     */
    runOn,
    /** The DNS side of a sender check. */
    lookupTxt: servers.lookupTxt,
    /** The mailbox's `MailCache`, `@yozz.app/mail`'s port. */
    cacheOf: (mailbox: InboundAddress) => diskCacheOf(mailbox).mail,
    /** The mailbox's cache may not be where its mail is now: its next read syncs first. */
    markStale: (mailbox: InboundAddress) => diskCacheOf(mailbox).markStale,
    /** Where searches found the mailbox's mail outside the cached window. */
    foundCopiesOf: (mailbox: InboundAddress) => diskCacheOf(mailbox).found,
    /** Every copy in `extra` with a Message-ID, remembered by its mailbox as found where it is. */
    rememberFound: (extra: MailboxSummaries) =>
      Effect.forEach(
        mailboxes,
        mailbox => {
          const folders = extra[mailbox.address] ?? {};
          const copies = FOLDERS.flatMap(folder => {
            const read = folders[folder];
            if (read === undefined) return [];
            return read.summaries.flatMap(({ uid, envelope }): FoundCopy[] =>
              envelope?.messageId
                ? [{ messageId: envelope.messageId, folder, uidValidity: read.uidValidity, uid }]
                : [],
            );
          });
          return diskCacheOf(mailbox).found.remember(copies);
        },
        { concurrency: 'unbounded', discard: true },
      ),
    /** Ends the mailbox's connection now, opening or open, with no LOGOUT: nobody waits for it. */
    abandon: (mailbox: InboundAddress) => Effect.sync(() => abandon(mailbox)),
    /**
     * Syncs each mailbox whose last sync started two minutes or more ago, the web app's own
     * threshold (`staleMailboxes`), or every one when `force`d. The rest answer from the cache, and
     * so does a mailbox whose sync failed: it is answered among `failed`, and the others go on.
     */
    sync,
    /** `sync` for a read: fails only when every one of `targets` failed, as nothing could answer. */
    syncUnlessAllFail: Effect.fnUntraced(function* (
      targets: readonly InboundAddress[],
      options: Readonly<{ force: boolean }>,
    ) {
      const { failed } = yield* sync(targets, options);
      const [firstFailure] = failed;
      if (firstFailure !== undefined && failed.length === targets.length) {
        return yield* firstFailure;
      }
      return { failed };
    }),
    /** When each mailbox's last sync started, as ISO; null for one never synced. */
    syncedAt: Effect.fnUntraced(function* (targets: readonly InboundAddress[]) {
      const starts = yield* lastSyncStarts(targets);
      const entries = targets.map(({ address }) => {
        const startedAt = starts.get(address);
        return [address, startedAt === undefined ? null : isoOf(startedAt)] as const;
      });
      return Object.fromEntries(entries) as Readonly<Record<string, string | null>>;
    }),
    /**
     * Every conversation the cache and the vault hold, threaded across every mailbox as the web app
     * does, so the ids are its own. `extra` (search hits) is threaded in without being stored.
     */
    threads: Effect.fnUntraced(function* (extra: MailboxSummaries = {}) {
      const cached = yield* Effect.forEach(
        mailboxes,
        mailbox =>
          usingCache(async () => {
            const cache = diskCacheOf(mailbox).mail;
            const [summaries, previews] = await Promise.all([
              Hydrate.cachedSummaries(cache),
              Hydrate.cachedPreviews(cache, mailbox.address),
            ]);
            return { address: mailbox.address, summaries, previews };
          }),
        { concurrency: 'unbounded' },
      );
      const [drafts, vaultSent] = yield* vault.use(records =>
        Promise.all([listDrafts(records), listSentRecords(records)]),
      );
      return Hydrate.threadList({
        byMailbox: Object.fromEntries(
          cached.map(({ address, summaries }) => [
            address,
            Hydrate.withExtra(summaries, extra[address] ?? {}),
          ]),
        ),
        vaultSent,
        previews: Object.assign({}, ...cached.map(({ previews }) => previews)),
        drafts,
      });
    }),
    /**
     * The folder that stops short soonest of those holding older mail than the cache reaches, or
     * null when none does. Older than `reachedAt`, a list across them may be missing mail.
     */
    olderFrontier: Effect.fnUntraced(function* (
      targets: readonly InboundAddress[],
      folders: readonly Folder[],
    ) {
      const windows = yield* Effect.forEach(
        targets.flatMap(mailbox => folders.map(folder => ({ mailbox, folder }))),
        ({ mailbox, folder }) =>
          usingCache(async () => {
            const folderCache = diskCacheOf(mailbox).mail.folder(folder);
            const [mark, summaries] = await Promise.all([
              folderCache.getSync(),
              folderCache.listSummaries(),
            ]);
            return mark === null
              ? []
              : [{ mailbox: mailbox.address, folder, summaries, isComplete: mark.complete }];
          }),
        { concurrency: 'unbounded' },
      );
      const frontier = olderFrontier(windows.flat());
      const mailbox = targets.find(({ address }) => address === frontier?.mailbox);
      return frontier === null || mailbox === undefined ? null : { ...frontier, mailbox };
    }),
    /** One window further back in that folder, as Older mail does. */
    loadOlder: Effect.fnUntraced(function* (mailbox: InboundAddress, folder: Folder) {
      const result = yield* usingCache(() =>
        loadOlder(runOn(mailbox), diskCacheOf(mailbox).mail.folder(folder)),
      );
      if (!result.ok) {
        return yield* yield* mailServerError(mailbox, result.error, {
          operation: 'imap.fetch',
          folderRole: folder,
        });
      }
    }),
    /** Runs `work` on the mailbox's connection; a failure names the address. */
    use: <T>(
      mailbox: InboundAddress,
      /** What the work is, should it fail and be worth a report. */
      operation: MailOperation,
      work: (
        run: Connection.RunTask,
      ) => Promise<Connection.Result<T, Connection.MailConnectionFailure>>,
    ) =>
      usingCache(signal => {
        // Interrupted (a wait's deadline, Ctrl-C), the command on the wire may run for minutes,
        // and a LOGOUT would queue behind it; nor is it run again on a fresh connection.
        signal.addEventListener('abort', () => abandon(mailbox), { once: true });
        return work(runOn(mailbox, signal));
      }).pipe(Effect.flatMap(result => valueOrServerError(mailbox, operation, result))),
    /**
     * Holds the mailbox's INBOX in IDLE until the server says it changed, and waits a while on a
     * server without IDLE. INBOX stays selected from the look before, so this sends no SELECT.
     */
    idleInbox: Effect.fnUntraced(function* (mailbox: InboundAddress) {
      const hasIdle = yield* Effect.tryPromise(signal =>
        runOn(mailbox, signal)(idleTask(() => sessionOf(mailbox), signal)),
      ).pipe(
        Effect.orDie,
        Effect.flatMap(result => valueOrServerError(mailbox, 'imap.sync', result)),
      );
      if (!hasIdle) yield* Effect.sleep(POLL_INTERVAL);
    }),
    /** The body of one copy, from the cache, else the server. */
    fetchBody: (mailbox: InboundAddress, copy: Location, expectedRawSize: number | undefined) =>
      usingCache(async () => {
        const folderCache = diskCacheOf(mailbox).mail.folder(copy.folder);
        const cached = await folderCache.getBody(copy.uid);
        return cached === null
          ? fetchBodyAt(runOn(mailbox), folderCache, copy, expectedRawSize, servers.lookupTxt)
          : { ok: true as const, value: cached };
      }),
    /**
     * One SMTP connection, one submission of exactly these bytes, as the web app's `submitBytes`. A
     * failure says which side of the end of `DATA` it fell on (`isUnconfirmedSubmission`), which the
     * send machine needs to know. A promise, as `@yozz.app/mail`'s `SendEffects` takes it.
     */
    submit: async (
      identity: AddressRecord,
      bytes: Uint8Array,
      recipients: readonly string[],
    ): Promise<Connection.Result<void, Connection.MailConnectionFailure>> => {
      const connected = await connectSmtp(servers, identity.smtp);
      if (!connected.ok) return connected;
      const { client, close } = connected.value;
      const sent = await client.send({ from: identity.address, to: recipients, data: bytes });
      await close();
      return sent.ok
        ? { ok: true, value: undefined }
        : { ok: false, error: { kind: 'smtp', reason: sent.reason } };
    },
  };
});

export class Mailbox extends Context.Service<Mailbox, Effect.Success<typeof makeMailbox>>()(
  '@yozz.app/cli/Mailbox',
) {
  static readonly layer = Layer.effect(Mailbox, reportFailure(makeMailbox));
}

export const MailboxLayer = Mailbox.layer.pipe(Layer.provideMerge(Vault.layer));
