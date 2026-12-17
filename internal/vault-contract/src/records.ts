import { z } from 'zod';
import { nonEmptyString, nonNegativeInteger, positiveInteger, strictObject } from './common.ts';
import { MAX_CIPHERTEXT_BYTES } from './constants.ts';

export {
  MAX_CIPHERTEXT_BYTES,
  MAX_FILE_CIPHERTEXT_BYTES,
  MAX_STORED_BYTES_PER_USER,
} from './constants.ts';

export const BlindRecordIdSchema = nonEmptyString
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid record ID');

export const RecordTypeSchema = nonEmptyString
  .max(64)
  .regex(/^[a-z0-9_:-]+$/, 'Invalid record type');

export const CiphertextSchema = nonEmptyString
  .max(MAX_CIPHERTEXT_BYTES, 'Ciphertext too large')
  .regex(/^[A-Za-z0-9+/=_-]+$/, 'Invalid base64 ciphertext');

/** Stated in the clear so the store can compare-and-swap; the copy sealed inside the ciphertext stays authoritative. */
export const RevisionSchema = nonNegativeInteger;

/** `absent`: no row at all. `revision: null`: a row written before the column existed. Omitting precondition writes unconditionally. */
export const PutPreconditionSchema = z.discriminatedUnion('expect', [
  strictObject({ expect: z.literal('absent') }),
  strictObject({ expect: z.literal('revision'), revision: RevisionSchema.nullable() }),
]);
export type PutPrecondition = z.infer<typeof PutPreconditionSchema>;

export const PutRecordRequestSchema = strictObject({
  ciphertext: CiphertextSchema,
  revision: RevisionSchema,
  precondition: PutPreconditionSchema.optional(),
});
export type PutRecordRequest = z.infer<typeof PutRecordRequestSchema>;

export const DeleteRecordQuerySchema = strictObject({
  ifRevision: z.coerce.number().int().nonnegative().optional(),
});
export type DeleteRecordQuery = z.infer<typeof DeleteRecordQuerySchema>;

export const VaultRecordEnvelopeSchema = strictObject({
  id: BlindRecordIdSchema,
  type: RecordTypeSchema,
  ciphertext: CiphertextSchema,
  updatedAt: nonNegativeInteger,
  /** Null on a row written before the column existed; the next write fills it. */
  revision: RevisionSchema.nullable(),
});
export type VaultRecordEnvelope = z.infer<typeof VaultRecordEnvelopeSchema>;

export const ListRecordsQuerySchema = strictObject({ after: BlindRecordIdSchema.optional() });
export type ListRecordsQuery = z.infer<typeof ListRecordsQuerySchema>;

export const ListRecordsResponseSchema = strictObject({
  records: z.array(VaultRecordEnvelopeSchema),
  nextCursor: BlindRecordIdSchema.nullable(),
});
export type ListRecordsResponse = z.infer<typeof ListRecordsResponseSchema>;

/** A random UUID from the client. The route parses it, so an id can never name a path in the bucket. */
export const FileIdSchema = z.uuid();

export const ListFilesQuerySchema = strictObject({ after: FileIdSchema.optional() });
export type ListFilesQuery = z.infer<typeof ListFilesQuerySchema>;

export const VaultFileSummarySchema = strictObject({
  id: FileIdSchema,
  /** Byte length of the stored ciphertext. */
  size: positiveInteger,
  createdAt: nonNegativeInteger,
});
export type VaultFileSummary = z.infer<typeof VaultFileSummarySchema>;

export const ListFilesResponseSchema = strictObject({
  files: z.array(VaultFileSummarySchema),
  nextCursor: FileIdSchema.nullable(),
  usedBytes: nonNegativeInteger,
  capBytes: positiveInteger,
});
export type ListFilesResponse = z.infer<typeof ListFilesResponseSchema>;
