import { z } from 'zod';

export const nonNegativeInteger = z.number().int().nonnegative();
export const positiveInteger = z.number().int().positive();
export const nonEmptyString = z.string().min(1);
export const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

/** Raw 32-byte value as base64url without padding: 43 characters carry 258 bits, so the last character's low 2 bits must be zero. */
export const base64Url256Bit = z
  .string()
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/, 'Must be 32 bytes of base64url');

export const UnlockModeSchema = z.enum(['password', 'passkey']);
export type UnlockMode = z.infer<typeof UnlockModeSchema>;

export const WrappedDekSchema = nonEmptyString
  .max(4096)
  .regex(/^[A-Za-z0-9+/=_-]+$/, 'Invalid wrapped DEK');

export const X25519PublicKeySchema = base64Url256Bit;

export const ephemeralWrapFields = {
  ephemeralPublicKey: X25519PublicKeySchema,
  wrappedDek: WrappedDekSchema,
};

export const ApiErrorCodeSchema = z.enum([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'BAD_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'FILE_TOO_LARGE',
  'STORAGE_FULL',
  'INTERNAL_ERROR',
  'INVALID_MODE',
  'SESSION_NOT_FRESH',
  'WRONG_PASSWORD',
  'ACCOUNT_MISMATCH',
  'UPGRADE_REQUIRED',
  'RATE_LIMITED',
  'UPSTREAM_UNREACHABLE',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorResponseSchema = strictObject({
  error: strictObject({ code: ApiErrorCodeSchema, message: z.string() }),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

export const OkResponseSchema = strictObject({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponseSchema>;
