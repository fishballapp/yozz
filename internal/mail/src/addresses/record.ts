import { z } from 'zod';
import { jsonParser } from '../json-parser.ts';

const hostSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1),
  password: z.string().min(1),
});

export const addressRecordSchema = z.object({
  address: z.string().email(),
  senderName: z.string().optional(),
  smtp: hostSchema,
  imap: hostSchema.optional(),
});
export type AddressRecord = z.infer<typeof addressRecordSchema>;
export const ADDRESS_RECORD_TYPE = 'address';
export const parseAddressRecord = jsonParser(addressRecordSchema);
export type InboundAddress = AddressRecord & { imap: NonNullable<AddressRecord['imap']> };
export const isInbound = (record: AddressRecord): record is InboundAddress =>
  record.imap !== undefined;
