import { buildFeedbackWebUrl } from '@internal/feedback';
import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import {
  buildMailDiagnostic,
  formatMailDiagnostic,
  isReportableMailFailure,
  type MailDiagnostic,
  type MailOperation,
  privateStringsOf,
} from '@yozz.app/mail/diagnostics';
import type { Folder } from '@yozz.app/mail/threads/thread';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import packageJson from '../package.json' with { type: 'json' };
import { DEFAULT_API_URL, Settings } from './settings.ts';

// A `reportUrl` is a feedback link on feedback.fishball.app, pre-filled with the technical details
// of a mail failure, for the person to read and send if they choose. Nothing is ever submitted from
// here. The details travel in the URL's #fragment, so no server log sees them.

export const CLI_VERSION = packageJson.version;

/** The commands that talk to a mail server, as the feedback form's `screen`. */
export type ReportCommand = 'send' | 'list' | 'read' | 'draft' | 'update';

/** Which command is running, and the API it runs against: what a `reportUrl` needs to exist. */
export const ReportTarget = Context.Reference<
  { readonly command: ReportCommand; readonly apiUrl: string } | undefined
>('@yozz.app/cli/ReportTarget', { defaultValue: () => undefined });

/** Runs `effect` as `command`, so a reportable mail failure in it carries a `reportUrl`. */
export const reportsAs =
  (command: ReportCommand) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Settings> =>
    Effect.gen(function* () {
      const { apiUrl } = yield* Settings;
      return yield* Effect.provideService(effect, ReportTarget, { command, apiUrl });
    });

/** What the feedback form's message starts as: the details, for the person to write above. */
export const formatCliReportDraft = (diagnostic: MailDiagnostic): string =>
  `Technical details:\n${formatMailDiagnostic(diagnostic)}`;

/**
 * The link, or undefined against any API but YOZZ's own: a self-hosted CLI's failures are not
 * Fishball's to hear about.
 */
export const reportUrlFor = ({
  apiUrl,
  command,
  diagnostic,
}: {
  readonly apiUrl: string;
  readonly command: ReportCommand;
  readonly diagnostic: MailDiagnostic;
}): string | undefined => {
  if (apiUrl !== DEFAULT_API_URL) return undefined;
  return buildFeedbackWebUrl({
    app: 'yozz',
    fragment: {
      kind: 'bug',
      platform: 'cli',
      appVersion: CLI_VERSION,
      screen: `/cli/${command}`,
      environment: 'production',
      message: formatCliReportDraft(diagnostic),
    },
  });
};

/**
 * The `reportUrl` for a failure on one of the person's addresses: none outside a command that
 * reports, against another API, or for a failure the person fixes themselves. With no `failure`,
 * only the step and the server are said.
 */
export const mailReportUrl = Effect.fnUntraced(function* ({
  failure,
  record,
  server,
  operation,
  folderRole,
  redact = [],
}: {
  readonly failure: MailConnectionFailure | undefined;
  readonly record: AddressRecord;
  /** Which of the address's servers; none for a step that never reached one (the vault's copy). */
  readonly server?: 'imap' | 'smtp';
  readonly operation: MailOperation;
  readonly folderRole?: Folder;
  /** Anything else private the failure may echo, such as a draft's recipients. */
  readonly redact?: readonly string[];
}) {
  const target = yield* ReportTarget;
  // Nothing is built against another API: its link would never be printed.
  if (target === undefined || target.apiUrl !== DEFAULT_API_URL) return undefined;
  if (failure !== undefined && !isReportableMailFailure(failure)) return undefined;
  return reportUrlFor({
    ...target,
    diagnostic: buildMailDiagnostic({
      client: 'cli',
      version: CLI_VERSION,
      operation,
      ...(server !== undefined && { endpoint: server === 'imap' ? record.imap : record.smtp }),
      ...(folderRole !== undefined && { folderRole }),
      failure,
      redact: [...privateStringsOf(record), ...redact],
    }),
  });
});
