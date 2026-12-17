import { buildFeedbackWebUrl } from '@internal/feedback';
import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import {
  buildMailDiagnostic,
  formatMailDiagnostic,
  isReportableMailFailure,
  type MailOperation,
  privateStringsOf,
} from '@yozz.app/mail/diagnostics';
import type { Folder } from '@yozz.app/mail/threads/thread';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import pkg from '../package.json' with { type: 'json' };
import { DEFAULT_API_URL, Settings } from './settings.ts';

export const CLI_VERSION = pkg.version;
export type ReportCommand = 'send' | 'list' | 'read' | 'draft' | 'update';
type ReportTargetValue = Readonly<{ command: ReportCommand; apiUrl: string }>;

/** The command a failure is reported for; undefined outside `reportsAs`, which reports none. */
export const ReportTarget = Context.Reference<ReportTargetValue | undefined>(
  '@yozz.app/cli/ReportTarget',
  {
    defaultValue: () => undefined,
  },
);

export const reportsAs =
  (command: ReportCommand) =>
  <Answer, Failure, Requirements>(
    effect: Effect.Effect<Answer, Failure, Requirements>,
  ): Effect.Effect<Answer, Failure, Requirements | Settings> =>
    Effect.flatMap(Settings, ({ apiUrl }) =>
      Effect.provideService(effect, ReportTarget, { command, apiUrl }),
    );

type ReportInput = Readonly<{
  failure: MailConnectionFailure | undefined;
  record: AddressRecord;
  server?: 'imap' | 'smtp';
  operation: MailOperation;
  folderRole?: Folder;
  redact?: readonly string[];
}>;

/**
 * A feedback link pre-filled with a failure's technical details; undefined when there is nothing
 * worth a report, or the account is not on YOZZ's own API.
 */
export const mailReportUrl = Effect.fnUntraced(function* ({
  failure,
  record,
  server,
  operation,
  folderRole,
  redact = [],
}: ReportInput) {
  const target = yield* ReportTarget;
  if (target === undefined || target.apiUrl !== DEFAULT_API_URL) return undefined;
  if (failure !== undefined && !isReportableMailFailure(failure)) return undefined;
  const diagnostic = buildMailDiagnostic({
    client: 'cli',
    version: CLI_VERSION,
    operation,
    ...(server && { endpoint: record[server] }),
    ...(folderRole && { folderRole }),
    failure,
    redact: [...privateStringsOf(record), ...redact],
  });
  return buildFeedbackWebUrl({
    app: 'yozz',
    fragment: {
      kind: 'bug',
      platform: 'cli',
      appVersion: CLI_VERSION,
      screen: `/cli/${target.command}`,
      environment: 'production',
      message: `Technical details:\n${formatMailDiagnostic(diagnostic)}`,
    },
  });
});
