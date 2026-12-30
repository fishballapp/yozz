import type { ImapClient, ImapFailure, ImapResult, ImapSelected } from '@yozz.app/imap';
import type { SmtpFailure } from '@yozz.app/smtp';

/**
 * The IMAP session mail work runs on. Each client has one implementation: the web app's live
 * connection over the relay, the CLI's own connection.
 */

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type RelayFailureReason = 'unreachable' | 'signed-out' | 'rate-limited' | 'lookup-failed';

export type UnreachableReason =
  | 'invalid-target'
  | 'host-not-found'
  | 'not-public'
  | 'connect-failed'
  | 'connect-timed-out';

export type MailConnectionFailure =
  | { readonly kind: 'relay'; readonly reason: RelayFailureReason }
  | {
      readonly kind: 'unreachable';
      readonly reason: UnreachableReason;
      readonly port?: number;
      readonly expectedPort?: 993 | 465;
    }
  /** Something threw outside the protocol layers. */
  | { readonly kind: 'error'; readonly detail: string }
  | { readonly kind: 'tls'; readonly detail: string }
  | { readonly kind: 'imap'; readonly reason: ImapFailure }
  | { readonly kind: 'smtp'; readonly reason: SmtpFailure }
  | { readonly kind: 'auth'; readonly text: string }
  /** Work waited out its limit with nothing crossing the connection. */
  | { readonly kind: 'stalled' }
  /** Its `signal` aborted, so nobody is waiting for the answer. */
  | { readonly kind: 'cancelled' };

export type MailClient = ImapClient & {
  /**
   * SELECT `name` when not already selected, or always when `options.isFresh` is true. Unlike
   * `client.select`, it still fires change notices if INBOX advanced or changed UIDVALIDITY.
   */
  readonly ensureSelected: (
    name: string,
    options?: { readonly isFresh?: boolean },
  ) => Promise<ImapResult<ImapSelected>>;
};

export type MailTask<T> = {
  readonly run: (client: MailClient) => Promise<Result<T, MailConnectionFailure>>;
  /** User-initiated work (open a body, a flag write, a sync) runs before prefetch. */
  readonly priority: 'user' | 'background';
  /** A `write` changes a folder (a move, a flag, an APPEND); a reload must not drop it unasked. */
  readonly effect: 'read' | 'write';
  /** Whether it may be re-run on a fresh connection after a transport failure. APPEND must not. */
  readonly retry: boolean;
  /** Aborted before it starts, the task never runs and answers `cancelled`. Running, it may stop itself. */
  readonly signal?: AbortSignal;
};

/** Runs a task on one mailbox's session. */
export type RunTask = <T>(task: MailTask<T>) => Promise<Result<T, MailConnectionFailure>>;

/**
 * Each limit is how long a command may go with nothing crossing the connection. A server can go quiet
 * for minutes once a large message is written (seen on Forward Email at 33 MiB), and a dead one still
 * fails a small APPEND in about a minute.
 */
export const appendQuietLimitMs = (bytes: number): number => 60_000 + (bytes / 2 ** 20) * 15_000;
/** A server says nothing until it has searched the whole folder: 25–178 s on Forward Email. */
export const SEARCH_QUIET_LIMIT_MS = 10 * 60_000;
/** Forward Email builds a whole 200-message window before it sends a byte, which can pass a minute. */
export const SUMMARIES_QUIET_LIMIT_MS = 5 * 60_000;

const IMAP_TRANSPORT_FAILURE_KINDS: ReadonlySet<ImapFailure['kind']> = new Set([
  'closed',
  'bye',
  'protocol',
]);

/** True when an IMAP failure means the underlying session or stream is no longer usable. */
export const isImapTransportFailure = (failure: MailConnectionFailure): boolean =>
  failure.kind === 'imap' && IMAP_TRANSPORT_FAILURE_KINDS.has(failure.reason.kind);

/**
 * Applies YOZZ's per-command quiet-limit timeouts to an `ImapClient` (uploads, server search,
 * and summary/attachment batches), delegating the actual timer mechanism to the caller.
 */
export const withQuietLimits = (
  client: ImapClient,
  runWithQuietLimit: <T>(limitMs: number, run: () => Promise<T>) => Promise<T>,
): ImapClient => ({
  ...client,
  append: (folderName, message, flags, internalDate) =>
    runWithQuietLimit(appendQuietLimitMs(message.length), () =>
      client.append(folderName, message, flags, internalDate),
    ),
  uidSearch: criterion =>
    runWithQuietLimit(SEARCH_QUIET_LIMIT_MS, () => client.uidSearch(criterion)),
  fetchSummaries: uidSet =>
    runWithQuietLimit(SUMMARIES_QUIET_LIMIT_MS, () => client.fetchSummaries(uidSet)),
  fetchSummariesBySeq: sequenceSet =>
    runWithQuietLimit(SUMMARIES_QUIET_LIMIT_MS, () => client.fetchSummariesBySeq(sequenceSet)),
  fetchAttachmentNames: uidSet =>
    runWithQuietLimit(SUMMARIES_QUIET_LIMIT_MS, () => client.fetchAttachmentNames(uidSet)),
});

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const fail = <E>(error: E): Result<never, E> => ({ ok: false, error });
export const errFail = (detail: string): Result<never, MailConnectionFailure> =>
  fail({ kind: 'error', detail });
export const imapFail = (reason: ImapFailure): Result<never, MailConnectionFailure> =>
  fail({ kind: 'imap', reason });
export const fromImap = <T>(result: ImapResult<T>): Result<T, MailConnectionFailure> =>
  result.ok ? result : imapFail(result.reason);

/** Carries a failure out of a task's nested calls; `runSafe` turns it back into a `Result`. */
class TaskFailure extends Error {
  readonly failure: MailConnectionFailure;
  constructor(failure: MailConnectionFailure) {
    super();
    this.failure = failure;
  }
}
/** Only inside `runSafe`, which is what catches it. */
export const bail = (failure: MailConnectionFailure): never => {
  throw new TaskFailure(failure);
};
export const unwrap = <T>(result: ImapResult<T>): T =>
  result.ok ? result.value : bail({ kind: 'imap', reason: result.reason });
export const unwrapRes = <T>(result: Result<T, MailConnectionFailure>): T =>
  result.ok ? result.value : bail(result.error);
export const runSafe = <T>(
  run: RunTask,
  options: Omit<MailTask<T>, 'run'>,
  work: (client: MailClient) => Promise<T>,
): Promise<Result<T, MailConnectionFailure>> =>
  run({
    ...options,
    run: async client => {
      try {
        return ok(await work(client));
      } catch (error) {
        if (error instanceof TaskFailure) return fail(error.failure);
        throw error;
      }
    },
  });
