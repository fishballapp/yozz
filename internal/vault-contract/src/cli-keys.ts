import { z } from 'zod';
import {
  ephemeralWrapFields,
  nonEmptyString,
  nonNegativeInteger,
  strictObject,
  X25519PublicKeySchema,
} from './common.ts';
import { PASSKEY_NAME_MAX_LENGTH } from './constants.ts';

export const CliKeyNameSchema = z.string().trim().min(1).max(PASSKEY_NAME_MAX_LENGTH);
export const CliKeyIdSchema = z.uuid();

/** The bearer a CLI key is used with, `yozzcli_<keyId>_<secret>`: the prefix identifies it in a leaked token scan. */
const CLI_TOKEN_PATTERN =
  /^yozzcli_(?<keyId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;
const CliTokenStringSchema = z.string().regex(CLI_TOKEN_PATTERN, 'Not a CLI token');

export const formatCliToken = ({ keyId, secret }: { keyId: string; secret: string }): string =>
  `yozzcli_${keyId}_${secret}`;

export const CliTokenSchema = z.string().transform((token, context) => {
  const keyId = CLI_TOKEN_PATTERN.exec(token)?.groups?.keyId;
  if (keyId === undefined) {
    context.addIssue({ code: 'custom', message: 'Not a CLI token' });
    return z.NEVER;
  }
  return { token, keyId };
});

export const CreateCliKeyRequestSchema = strictObject({
  name: CliKeyNameSchema,
  /** Its pairing code is computed from this so Settings shows the code the terminal showed. */
  publicKey: X25519PublicKeySchema,
  ...ephemeralWrapFields,
});
export type CreateCliKeyRequest = z.infer<typeof CreateCliKeyRequestSchema>;

/** The token is answered once; the Worker keeps only its hash. */
export const CreateCliKeyResponseSchema = strictObject({
  keyId: CliKeyIdSchema,
  token: CliTokenStringSchema,
});
export type CreateCliKeyResponse = z.infer<typeof CreateCliKeyResponseSchema>;

export const CliKeySummarySchema = strictObject({
  keyId: CliKeyIdSchema,
  name: CliKeyNameSchema,
  /** Its pairing code is computed from this so Settings shows the code the terminal showed. */
  publicKey: X25519PublicKeySchema,
  createdAt: nonNegativeInteger,
  lastUsedAt: nonNegativeInteger.nullable(),
});
export type CliKeySummary = z.infer<typeof CliKeySummarySchema>;

export const ListCliKeysResponseSchema = strictObject({ keys: z.array(CliKeySummarySchema) });
export type ListCliKeysResponse = z.infer<typeof ListCliKeysResponseSchema>;

export const CliKeyWrapResponseSchema = strictObject({
  keyId: CliKeyIdSchema,
  ...ephemeralWrapFields,
});
export type CliKeyWrapResponse = z.infer<typeof CliKeyWrapResponseSchema>;

/** The nonce tying a loopback callback to one `yozz login`: 256 bits, base64url without padding. */
export const CliLoginStateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Not a login state');

export const CliApproveQuerySchema = strictObject({
  port: z.coerce.number().int().min(1024).max(65_535),
  state: CliLoginStateSchema,
  publicKey: X25519PublicKeySchema,
  name: CliKeyNameSchema,
});
export type CliApproveQuery = z.infer<typeof CliApproveQuerySchema>;

export const CliLoginPayloadSchema = strictObject({
  token: CliTokenStringSchema,
  userId: nonEmptyString,
  email: nonEmptyString,
});
export type CliLoginPayload = z.infer<typeof CliLoginPayloadSchema>;

export const CliLoginCallbackSchema = z.union([
  strictObject({
    state: CliLoginStateSchema,
    ephemeralPublicKey: X25519PublicKeySchema,
    sealedLogin: z
      .string()
      .max(2048)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Invalid sealed login'),
  }),
  strictObject({ state: CliLoginStateSchema, error: z.literal('denied') }),
]);
export type CliLoginCallback = z.infer<typeof CliLoginCallbackSchema>;
