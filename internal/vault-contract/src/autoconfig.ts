import { z } from 'zod';
import { nonEmptyString, strictObject } from './common.ts';

/** Implicit TLS only: the relay accepts nothing but 993 and 465. */
export const MailServerSchema = strictObject({
  host: nonEmptyString.max(253),
  port: z.union([z.literal(993), z.literal(465)]),
});
export type MailServer = z.infer<typeof MailServerSchema>;

/** GET /api/v1/autoconfig?domain=. At least one of `imap` / `smtp` is present; neither is a 404. */
export const MailAutoconfigSchema = strictObject({
  imap: MailServerSchema.nullable(),
  smtp: MailServerSchema.nullable(),
  /** Whether the login name is the whole address or only the part before the `@`. */
  username: z.enum(['address', 'localpart']),
  /** The Add-address form's wording depends on which source answered. */
  source: z.enum(['provider', 'ispdb', 'srv']),
  /** The domain the answer was found under: the asked domain, or the MX host's when that answered. */
  sourceDomain: nonEmptyString,
});
export type MailAutoconfig = z.infer<typeof MailAutoconfigSchema>;
