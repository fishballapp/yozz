import { z } from 'zod';
import { ATTACHMENT_KINDS } from './attachment.ts';

/** A file a vault record names; its bytes are in R2 under `id`, sealed to it. */
export const fileReferenceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  size: z.number().int().nonnegative(),
  mimeType: z.string().optional(),
  kind: z.enum(ATTACHMENT_KINDS),
});
export type FileReference = z.infer<typeof fileReferenceSchema>;
