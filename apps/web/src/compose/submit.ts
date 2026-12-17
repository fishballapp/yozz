import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { connectSmtp } from '../relay/connection';

export const submitBytes = async (
  { address, smtp }: AddressRecord,
  bytes: Uint8Array,
  recipients: readonly string[],
): Promise<Result<void, MailConnectionFailure>> => {
  const conn = await connectSmtp(smtp);
  if (!conn.ok) return conn;
  try {
    const sent = await conn.value.client.send({ from: address, to: recipients, data: bytes });
    return sent.ok
      ? { ok: true, value: undefined }
      : { ok: false, error: { kind: 'smtp', reason: sent.reason } };
  } finally {
    await conn.value.close();
  }
};
