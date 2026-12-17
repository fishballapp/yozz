import { z } from 'zod';
import { jsonParser } from '../json-parser.ts';
import { fileReferenceSchema } from '../message/file-reference.ts';
import { frozenMessageSchema } from './draft-record.ts';

/** Sent mail from an address with no mailbox. The vault holds the only copy, so it is never purged. */
export const SENT_RECORD_TYPE = 'sent';

export const sentRecordSchema = z.object({
  messageId: z.string().min(1),
  at: z.number().int().nonnegative(),
  /** The message's own `Date` header, verbatim: it collapses this with a later mailbox copy. */
  date: z.string(),
  from: z.string().min(1),
  to: z.string(),
  cc: z.string(),
  /** Absent when nobody was blind-copied. The message's own bytes never name it. */
  bcc: z.string().optional(),
  subject: z.string(),
  body: z.string(),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()).optional(),
  message: frozenMessageSchema.optional(),
  attachments: z.array(fileReferenceSchema).optional(),
});
export type SentRecord = z.infer<typeof sentRecordSchema>;

/** Every file a sent record names, so collection never frees one. */
export const fileIdsOfSent = ({ attachments = [], message }: SentRecord): readonly string[] => [
  ...attachments.map(({ id }) => id),
  ...(message?.splices.map(({ fileId }) => fileId) ?? []),
];
export const parseSentRecord = jsonParser(sentRecordSchema);
