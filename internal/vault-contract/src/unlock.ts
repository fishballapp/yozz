import { z } from 'zod';
import {
  nonEmptyString,
  nonNegativeInteger,
  positiveInteger,
  strictObject,
  WrappedDekSchema,
} from './common.ts';

export { PRF_INPUT_LABEL, passkeyRpIdOf, WEBAUTHN_TIMEOUT_MS } from './constants.ts';

export const NoModeUnlockStatusSchema = strictObject({ mode: z.null() });

export const PasswordUnlockStatusSchema = strictObject({
  mode: z.literal('password'),
  wrappedDek: WrappedDekSchema,
  updatedAt: nonNegativeInteger,
});

/** `passkeyId` is Better Auth's passkey ROW id, not the WebAuthn credential id. */
export const PasskeyWrapMetaSchema = strictObject({
  passkeyId: nonEmptyString,
  createdAt: nonNegativeInteger,
});
export type PasskeyWrapMeta = z.infer<typeof PasskeyWrapMetaSchema>;

export const PasskeyUnlockStatusSchema = strictObject({
  mode: z.literal('passkey'),
  passkeys: z.array(PasskeyWrapMetaSchema),
});

/** GET /api/v1/vault/unlock (v1 — kept strict for deploy skew with already-open tabs). */
export const UnlockStatusResponseSchema = z.discriminatedUnion('mode', [
  NoModeUnlockStatusSchema,
  PasswordUnlockStatusSchema,
  PasskeyUnlockStatusSchema,
]);
export type UnlockStatusResponse = z.infer<typeof UnlockStatusResponseSchema>;

const vaultVersionMetadata = { createdAt: nonNegativeInteger, unlockVersion: positiveInteger };

export const PasswordUnlockStatusV2Schema = strictObject({
  mode: z.literal('password'),
  wrappedDek: WrappedDekSchema,
  updatedAt: nonNegativeInteger,
  ...vaultVersionMetadata,
});

export const PasskeyUnlockStatusV2Schema = strictObject({
  mode: z.literal('passkey'),
  passkeys: z.array(PasskeyWrapMetaSchema),
  ...vaultVersionMetadata,
});

/** GET /api/v1/vault/unlock?v=2 — adds `vault_account.created_at` for stable passkey stamps and pairing generation binding. */
export const UnlockStatusV2ResponseSchema = z.discriminatedUnion('mode', [
  NoModeUnlockStatusSchema,
  PasswordUnlockStatusV2Schema,
  PasskeyUnlockStatusV2Schema,
]);
export type UnlockStatusV2Response = z.infer<typeof UnlockStatusV2ResponseSchema>;

export const PasskeyWrapResponseSchema = strictObject({ wrappedDek: WrappedDekSchema });
export type PasskeyWrapResponse = z.infer<typeof PasskeyWrapResponseSchema>;

/** A one-way function of `masterKey` under its own salt; Better Auth stores it (hashed again) as the password. */
export const AuthValueSchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, 'Invalid authValue');

/** PUT /api/v1/vault/unlock. `isNewVault: true` INSERTs the account row (409 if one exists); `false` upserts for a rewrap. */
export const FinalizePasswordUnlockRequestSchema = strictObject({
  mode: z.literal('password'),
  isNewVault: z.boolean(),
  wrappedDek: WrappedDekSchema,
  authValue: AuthValueSchema,
});

export const FinalizePasskeyIntentSchema = z.enum(['create', 'add', 'switch-to-passkey']);
export type FinalizePasskeyIntent = z.infer<typeof FinalizePasskeyIntentSchema>;

/** PUT /api/v1/vault/unlock. `credentialId` is the base64url WebAuthn credential id, which the Worker resolves to its passkey row. */
export const FinalizePasskeyUnlockRequestSchema = strictObject({
  mode: z.literal('passkey'),
  isNewVault: z.boolean(),
  credentialId: nonEmptyString,
  wrappedDek: WrappedDekSchema,
  /** Explicit intent (`create` | `add` | `switch-to-passkey`); omitted only by pre-upgrade tabs during deploy skew. */
  intent: FinalizePasskeyIntentSchema.optional(),
  /** Vault generation (`vault_account.created_at`) required for `add` and `switch-to-passkey`. */
  expectedVaultCreatedAt: nonNegativeInteger.optional(),
});

export const FinalizeUnlockRequestSchema = z.discriminatedUnion('mode', [
  FinalizePasswordUnlockRequestSchema,
  FinalizePasskeyUnlockRequestSchema,
]);
export type FinalizeUnlockRequest = z.infer<typeof FinalizeUnlockRequestSchema>;

export const FinalizeUnlockResponseSchema = strictObject({
  ok: z.literal(true),
  updatedAt: nonNegativeInteger,
  ...vaultVersionMetadata,
});
export type FinalizeUnlockResponse = z.infer<typeof FinalizeUnlockResponseSchema>;

export const RemovePasskeyResponseSchema = strictObject({
  ok: z.literal(true),
  unlockVersion: positiveInteger,
});
export type RemovePasskeyResponse = z.infer<typeof RemovePasskeyResponseSchema>;

export const ChangePasswordRequestSchema = strictObject({
  currentAuthValue: AuthValueSchema,
  newAuthValue: AuthValueSchema,
  wrappedDek: WrappedDekSchema,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;
