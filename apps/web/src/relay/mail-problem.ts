import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import * as diagnostics from '@yozz.app/mail/diagnostics';
import type { Folder } from '@yozz.app/mail/threads/thread';

export type MailProblem = Readonly<{ message: string; diagnostic?: diagnostics.MailDiagnostic }>;

export const webMailDiagnostic = (input: {
  readonly failure: MailConnectionFailure;
  readonly record: AddressRecord;
  readonly server?: 'imap' | 'smtp';
  readonly operation: diagnostics.MailOperation;
  readonly folderRole?: Folder;
  readonly redact?: readonly string[];
}): diagnostics.MailDiagnostic | undefined =>
  diagnostics.isReportableMailFailure(input.failure)
    ? diagnostics.buildMailDiagnostic({
        client: 'web',
        operation: input.operation,
        ...(input.server && {
          endpoint: input.server === 'imap' ? input.record.imap : input.record.smtp,
        }),
        ...(input.folderRole && { folderRole: input.folderRole }),
        failure: input.failure,
        redact: [...diagnostics.privateStringsOf(input.record), ...(input.redact ?? [])],
      })
    : undefined;

export const mailProblemOf = (
  message: string,
  diagnostic?: diagnostics.MailDiagnostic,
): MailProblem => ({
  message,
  ...(diagnostic !== undefined && { diagnostic }),
});
