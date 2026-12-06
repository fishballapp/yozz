import type { ImapClient, ImapFailure, ImapResult, ImapSelected } from '@yozz.app/imap';
import type { SmtpFailure } from '@yozz.app/smtp';

/**
 * The IMAP session mail work runs on. Each client has one implementation: the web app's live
 * connection over the relay, the CLI's own connection.
 */

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type MailConnectionFailure =
  | { readonly kind: 'relay'; readonly detail: string }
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
   * `client.select` (which sync uses to record its own inbox read), `ensureSelected` still fires
   * change notices if INBOX advanced or changed UIDVALIDITY.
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
  /** Whether the task may be re-run on a fresh connection after a transport failure. APPEND must not. */
  readonly retry: boolean;
  /** Aborted before it starts, the task never runs and answers `cancelled`. Running, it may stop itself. */
  readonly signal?: AbortSignal;
};

/**
 * How long an APPEND may go with nothing crossing the connection. A server can go quiet for minutes
 * once a large message is written (seen on Forward Email at 33 MiB), and a dead server still fails a
 * small APPEND in about a minute.
 */
export const appendQuietLimitMs = (bytes: number): number => 60_000 + (bytes / 2 ** 20) * 15_000;

/**
 * How long a UID SEARCH may go with nothing crossing the connection. A server says nothing until it
 * has searched the whole folder, which takes Forward Email 25–178 s, so the minute other work gets
 * would cut a slow search off, and its retry too.
 */
export const SEARCH_QUIET_LIMIT_MS = 10 * 60_000;

/**
 * How long a FETCH of a range's summaries (envelopes and structures, up to a 200-message window)
 * or attachment names may go with nothing crossing the connection. Forward Email builds the whole
 * answer before it sends a byte, and a 200-message window has taken it from under a second to past
 * the minute other work gets, which failed a first sync's Archive.
 */
export const SUMMARIES_QUIET_LIMIT_MS = 5 * 60_000;

/** Runs a task on one mailbox's session. */
export type RunTask = <T>(task: MailTask<T>) => Promise<Result<T, MailConnectionFailure>>;
