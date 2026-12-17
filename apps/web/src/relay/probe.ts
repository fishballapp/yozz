import type { AddressRecord, InboundAddress } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { connectImap, connectSmtp } from './connection';

const probe = async (
  opening: Promise<Result<{ readonly close: () => Promise<void> }, MailConnectionFailure>>,
): Promise<Result<void, MailConnectionFailure>> => {
  const result = await opening;
  if (!result.ok) return result;
  await result.value.close();
  return { ok: true, value: undefined };
};

export const testImap = (imap: InboundAddress['imap']) => probe(connectImap(imap));
export const testSmtp = (smtp: AddressRecord['smtp']) => probe(connectSmtp(smtp));
