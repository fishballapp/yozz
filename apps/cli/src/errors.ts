import type { CliLoginError } from '@internal/cli-login';
import * as Config from 'effect/Config';
import * as CliError from 'effect/cli/CliError';
import * as Effect from 'effect/Effect';
import * as PlatformError from 'effect/PlatformError';
import * as Schema from 'effect/Schema';
import { type Failure, fail } from './output.ts';

// Every way a command fails. A class's tag is the `code` and its fields are the rest of the line
// `{"error":{…}}` prints on stderr, so both are the CLI's public contract.

/** The command was asked wrongly, or a local file it needs can't be used. */
export class UsageError extends Schema.TaggedError<UsageError>()('UsageError', {
  message: Schema.String,
}) {}

/** There is no CLI key on this machine or in `YOZZ_CLI_KEY`. */
export class NotLoggedIn extends Schema.TaggedError<NotLoggedIn>()('NotLoggedIn', {
  message: Schema.String,
}) {}

/** The CLI key no longer opens the account. */
export class KeyRevoked extends Schema.TaggedError<KeyRevoked>()('KeyRevoked', {
  message: Schema.String,
}) {}

/** The YOZZ API could not be reached. */
export class NetworkError extends Schema.TaggedError<NetworkError>()('NetworkError', {
  message: Schema.String,
}) {}

/** The YOZZ API answered with a refusal. */
export class ApiError extends Schema.TaggedError<ApiError>()('ApiError', {
  message: Schema.String,
  status: Schema.Int,
}) {}

/** The account's file storage has no room for an upload. */
export class StorageFull extends Schema.TaggedError<StorageFull>()('StorageFull', {
  message: Schema.String,
}) {}

/** A vault record, or the marks that vouch for it, could not be trusted or read. */
export class VaultUnreadable extends Schema.TaggedError<VaultUnreadable>()('VaultUnreadable', {
  message: Schema.String,
}) {}

/** The browser's approval did not produce a key. */
export class LoginFailed extends Schema.TaggedError<LoginFailed>()('LoginFailed', {
  message: Schema.String,
}) {}

/** No conversation, message or draft has the given id. */
export class NotFound extends Schema.TaggedError<NotFound>()('NotFound', {
  message: Schema.String,
}) {}

/** The mail server of `address` could not be reached, or refused. */
export class MailServerError extends Schema.TaggedError<MailServerError>()('MailServerError', {
  message: Schema.String,
  address: Schema.String,
  reportUrl: Schema.optional(Schema.String),
}) {}

/** The draft moved on; `currentDraftId` is its newest version, or null when it is gone. */
export class Conflict extends Schema.TaggedError<Conflict>()('Conflict', {
  message: Schema.String,
  currentDraftId: Schema.NullOr(Schema.String),
}) {}

/** The draft is held by a send, so it can't be changed or sent. */
export class DraftSending extends Schema.TaggedError<DraftSending>()('DraftSending', {
  message: Schema.String,
}) {}

/** The message did not go out; the draft is kept as `currentDraftId`. */
export class SendRefused extends Schema.TaggedError<SendRefused>()('SendRefused', {
  message: Schema.String,
  address: Schema.String,
  currentDraftId: Schema.String,
  reportUrl: Schema.optional(Schema.String),
}) {}

/** Nobody saw whether the mail server took the message. */
export class SendUnconfirmed extends Schema.TaggedError<SendUnconfirmed>()('SendUnconfirmed', {
  message: Schema.String,
  reportUrl: Schema.optional(Schema.String),
}) {}

/** `list --wait` ended with no new mail. */
export class WaitTimedOut extends Schema.TaggedError<WaitTimedOut>()('WaitTimedOut', {
  message: Schema.String,
}) {}

/** Part of the work failed; `output` is the document stdout still carries. */
export class PartialFailure extends Schema.TaggedError<PartialFailure>()('PartialFailure', {
  message: Schema.String,
  output: Schema.Unknown,
}) {}

/** The local page for `read --serve-html` could not be served. */
export class HtmlServerError extends Schema.TaggedError<HtmlServerError>()('HtmlServerError', {
  message: Schema.String,
}) {}

export const usage = (message: string) => new UsageError({ message });
export const notFound = (message: string) => new NotFound({ message });
export const networkError = (message: string) => new NetworkError({ message });
export const vaultUnreadable = (message: string) => new VaultUnreadable({ message });
export const draftSending = (message: string) => new DraftSending({ message });
export const apiError = (message: string, status: number) => new ApiError({ message, status });

/** What a failed approval in the browser (`@internal/cli-login`) is called on the error line. */
const LOGIN_ERROR_CODES = {
  Denied: 'LoginDenied',
  TimedOut: 'LoginTimedOut',
  Unavailable: 'LoginFailed',
} as const satisfies Record<CliLoginError['reason'], string>;

type CommandError =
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
type ReportableError =
  | CommandError
  | CliLoginError
  | PlatformError.PlatformError
  | Config.ConfigError;

const toFailure = (error: ReportableError): Failure => {
  if ('_tag' in error && error._tag === 'CliLoginError') {
    return { code: LOGIN_ERROR_CODES[error.reason], message: error.message };
  }
  if (PlatformError.isPlatformError(error) || error instanceof Config.ConfigError) {
    return { code: 'UsageError', message: error.message };
  }
  // Its `output` goes to stdout, not on the error line.
  if (error instanceof PartialFailure) return { code: error._tag, message: error.message };
  const { _tag: code, ...fields } = error;
  return { ...fields, code, message: error.message };
};

/** Fails a command with the one error line it prints (`output.ts`). */
export const reportFailure = <A, R>(
  effect: Effect.Effect<A, ReportableError | CliError.UserError, R>,
): Effect.Effect<A, CliError.UserError, R> =>
  Effect.catchIf(
    effect,
    (error): error is ReportableError => !(error instanceof CliError.UserError),
    error =>
      fail(toFailure(error), error instanceof PartialFailure ? { output: error.output } : {}),
  );
