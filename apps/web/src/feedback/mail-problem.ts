import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import {
  buildMailDiagnostic,
  isReportableMailFailure,
  type MailDiagnostic,
  type MailOperation,
  privateStringsOf,
} from '@yozz.app/mail/diagnostics';
import type { Folder } from '@yozz.app/mail/threads/thread';

/** A failure line, with the technical details its Report a problem link may offer. */
export type MailProblem = {
  readonly message: string;
  /** Only for a failure worth reporting; the dialog leaves it out unless ticked. */
  readonly diagnostic?: MailDiagnostic;
};

/**
 * The technical details of a failure on one of the person's addresses, or undefined for one they
 * fix themselves. The address's own strings are redacted from the server's reply.
 */
export const webMailDiagnostic = ({
  failure,
  record,
  server,
  operation,
  folderRole,
  redact = [],
}: {
  readonly failure: MailConnectionFailure;
  readonly record: AddressRecord;
  /** Which of the address's servers; none for a step that never reached one (the vault's copy). */
  readonly server?: 'imap' | 'smtp';
  readonly operation: MailOperation;
  readonly folderRole?: Folder;
  /** Anything else private the failure may echo, such as a draft's recipients. */
  readonly redact?: readonly string[];
}): MailDiagnostic | undefined => {
  if (!isReportableMailFailure(failure)) return undefined;
  return buildMailDiagnostic({
    client: 'web',
    operation,
    ...(server !== undefined && { endpoint: server === 'imap' ? record.imap : record.smtp }),
    ...(folderRole !== undefined && { folderRole }),
    failure,
    redact: [...privateStringsOf(record), ...redact],
  });
};

/** A failure line with its details attached when the failure is worth a report. */
export const mailProblemOf = (
  message: string,
  diagnostic: MailDiagnostic | undefined,
): MailProblem => ({ message, ...(diagnostic !== undefined && { diagnostic }) });
