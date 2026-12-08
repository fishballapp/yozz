import { CliLoginError } from '@internal/cli-login';
import * as Config from 'effect/Config';
import * as CliError from 'effect/cli/CliError';
import * as Effect from 'effect/Effect';
import * as PlatformError from 'effect/PlatformError';
import * as Schema from 'effect/Schema';
import { type Failure, fail } from './output.ts';

// Every expected failure is one of these, and its tag is its `code` on the error line
// (docs/cli-design.md, Output). A command's own errors live beside it and are added here.

export class UsageError extends Schema.TaggedError<UsageError>()('UsageError', {
  message: Schema.String,
}) {}

export class NotLoggedIn extends Schema.TaggedError<NotLoggedIn>()('NotLoggedIn', {
  message: Schema.String,
}) {}

/** The Worker no longer knows the key (revoked, or deleted with a reset), or its wrap no longer opens the vault. */
export class KeyRevoked extends Schema.TaggedError<KeyRevoked>()('KeyRevoked', {
  message: Schema.String,
}) {}

export class NetworkError extends Schema.TaggedError<NetworkError>()('NetworkError', {
  message: Schema.String,
}) {}

/** The YOZZ API refused a request for a reason other than the key (a conflict, a limit, its own fault). */
export class ApiError extends Schema.TaggedError<ApiError>()('ApiError', {
  message: Schema.String,
  status: Schema.Int,
}) {}

/** The account's file storage has no room for the file, so it was not uploaded. */
export class StorageFull extends Schema.TaggedError<StorageFull>()('StorageFull', {
  message: Schema.String,
}) {}

/** A record that did not open, or one older than this machine has already seen (a replay). */
export class VaultUnreadable extends Schema.TaggedError<VaultUnreadable>()('VaultUnreadable', {
  message: Schema.String,
}) {}

/** The approval came back, but did not open with this login's key. */
export class LoginFailed extends Schema.TaggedError<LoginFailed>()('LoginFailed', {
  message: Schema.String,
}) {}

/** An id that names nothing this machine's cache or the vault holds. */
export class NotFound extends Schema.TaggedError<NotFound>()('NotFound', {
  message: Schema.String,
}) {}

/**
 * A pre-filled feedback link for the person, on a mail failure worth reporting; never opened or
 * submitted by yozz, and never to be by an agent.
 */
const reportUrl = Schema.optional(Schema.String);

/** An IMAP, SMTP, TLS or sign-in failure, naming the address and saying what went wrong. */
export class MailServerError extends Schema.TaggedError<MailServerError>()('MailServerError', {
  message: Schema.String,
  address: Schema.String,
  reportUrl,
}) {}

/** The draft version named is not its newest: someone wrote another, `currentDraftId` (null when the draft is gone). */
export class Conflict extends Schema.TaggedError<Conflict>()('Conflict', {
  message: Schema.String,
  currentDraftId: Schema.NullOr(Schema.String),
}) {}

/** A send holds the draft (running, or waiting for the person to settle it), so it can't change. */
export class DraftSending extends Schema.TaggedError<DraftSending>()('DraftSending', {
  message: Schema.String,
}) {}

/** The mail server refused the message before taking it: nothing went out, and the draft is back. */
export class SendRefused extends Schema.TaggedError<SendRefused>()('SendRefused', {
  message: Schema.String,
  address: Schema.String,
  /** The version to send again: giving the draft back made a new one. */
  currentDraftId: Schema.String,
  reportUrl,
}) {}

/** Nobody saw whether the mail server took the message; the person settles it in mail.yozz.app. */
export class SendUnconfirmed extends Schema.TaggedError<SendUnconfirmed>()('SendUnconfirmed', {
  message: Schema.String,
  reportUrl,
}) {}

/** `list --wait` elapsed with no new mail. */
export class WaitTimedOut extends Schema.TaggedError<WaitTimedOut>()('WaitTimedOut', {
  message: Schema.String,
}) {}

/** Some of a batch failed: `output` still prints on stdout, each failed row carrying its error. */
export class PartialFailure extends Schema.TaggedError<PartialFailure>()('PartialFailure', {
  message: Schema.String,
  output: Schema.Unknown,
}) {}

/** `read --serve-html` could not start its local server. */
export class HtmlServerError extends Schema.TaggedError<HtmlServerError>()('HtmlServerError', {
  message: Schema.String,
}) {}

export type CliFailure =
  | UsageError
  | NotLoggedIn
  | KeyRevoked
  | NetworkError
  | ApiError
  | StorageFull
  | VaultUnreadable
  | LoginFailed
  | NotFound
  | MailServerError
  | Conflict
  | DraftSending
  | SendRefused
  | SendUnconfirmed
  | WaitTimedOut
  | PartialFailure
  | HtmlServerError;

const LOGIN_FAILURE_CODES = {
  Denied: 'LoginDenied',
  TimedOut: 'LoginTimedOut',
  Unavailable: 'LoginFailed',
} as const;

type ReportedError = CliFailure | CliLoginError | PlatformError.PlatformError | Config.ConfigError;

const toFailure = (error: ReportedError): Failure => {
  if (error instanceof CliLoginError) {
    return { code: LOGIN_FAILURE_CODES[error.reason], message: error.message };
  }
  // A file the CLI could not read or write: the person's to fix.
  if (PlatformError.isPlatformError(error)) return { code: 'UsageError', message: error.message };
  if (error instanceof Config.ConfigError) return { code: 'UsageError', message: error.message };
  if (error instanceof PartialFailure) return { code: error._tag, message: error.message };
  const { _tag, ...fields } = error;
  return { ...fields, code: _tag, message: error.message };
};

/**
 * Turns a command's failure into its one error line, after a partial failure's output. One a layer
 * it provided for itself has already reported goes through as it is.
 */
export const reportFailure = <A, R>(
  effect: Effect.Effect<A, ReportedError | CliError.UserError, R>,
): Effect.Effect<A, CliError.UserError, R> =>
  Effect.catchIf(
    effect,
    (error): error is ReportedError => !(error instanceof CliError.UserError),
    error =>
      fail(toFailure(error), error instanceof PartialFailure ? { output: error.output } : {}),
  );
