import { z } from 'zod';
import {
  base64Url256Bit,
  ephemeralWrapFields,
  nonEmptyString,
  nonNegativeInteger,
  positiveInteger,
  strictObject,
  UnlockModeSchema,
  X25519PublicKeySchema,
} from './common.ts';

export { PAIRING_REDEEM_TTL_MS, PAIRING_TTL_MS } from './constants.ts';

export const PairingDirectionSchema = z.enum(['from-unlocked', 'from-new-device']);
export type PairingDirection = z.infer<typeof PairingDirectionSchema>;

export const PairingIdSchema = base64Url256Bit;
export const PairingPollTokenSchema = base64Url256Bit;

const pairingExpiryFields = { expiresAt: nonNegativeInteger, expiresInMs: nonNegativeInteger };

export const CreateFromUnlockedPairingResponseSchema = strictObject({
  pairingId: PairingIdSchema,
  ...pairingExpiryFields,
});
export type CreateFromUnlockedPairingResponse = z.infer<
  typeof CreateFromUnlockedPairingResponseSchema
>;

export const PairingIdBodySchema = strictObject({ pairingId: PairingIdSchema });
export type PairingIdBody = z.infer<typeof PairingIdBodySchema>;

export const ApproverPairingStatusResponseSchema = z.discriminatedUnion('status', [
  strictObject({
    status: z.literal('awaiting_peer'),
    direction: z.literal('from-unlocked'),
    ...pairingExpiryFields,
  }),
  strictObject({
    status: z.literal('claimed'),
    direction: PairingDirectionSchema,
    devicePublicKey: X25519PublicKeySchema,
    ...pairingExpiryFields,
  }),
  strictObject({
    status: z.literal('approved'),
    direction: PairingDirectionSchema,
    ...pairingExpiryFields,
  }),
  strictObject({
    status: z.literal('rejected'),
    direction: PairingDirectionSchema,
    ...pairingExpiryFields,
  }),
]);
export type ApproverPairingStatusResponse = z.infer<typeof ApproverPairingStatusResponseSchema>;

export const ApprovePairingRequestSchema = strictObject({
  pairingId: PairingIdSchema,
  devicePublicKey: X25519PublicKeySchema,
  ...ephemeralWrapFields,
  vaultMode: UnlockModeSchema,
  vaultCreatedAt: nonNegativeInteger,
  vaultUnlockVersion: positiveInteger,
});
export type ApprovePairingRequest = z.infer<typeof ApprovePairingRequestSchema>;

export const CreateFromNewDevicePairingRequestSchema = strictObject({
  devicePublicKey: X25519PublicKeySchema,
});
export type CreateFromNewDevicePairingRequest = z.infer<
  typeof CreateFromNewDevicePairingRequestSchema
>;

export const CreateFromNewDevicePairingResponseSchema = strictObject({
  pairingId: PairingIdSchema,
  pollToken: PairingPollTokenSchema,
  ...pairingExpiryFields,
});
export type CreateFromNewDevicePairingResponse = z.infer<
  typeof CreateFromNewDevicePairingResponseSchema
>;

export const ClaimPairingRequestSchema = strictObject({
  pairingId: PairingIdSchema,
  devicePublicKey: X25519PublicKeySchema,
});
export type ClaimPairingRequest = z.infer<typeof ClaimPairingRequestSchema>;

export const ClaimPairingResponseSchema = strictObject({
  pollToken: PairingPollTokenSchema,
  ...pairingExpiryFields,
});
export type ClaimPairingResponse = z.infer<typeof ClaimPairingResponseSchema>;

export const PollPairingRequestSchema = strictObject({
  pairingId: PairingIdSchema,
  pollToken: PairingPollTokenSchema,
});
export type PollPairingRequest = z.infer<typeof PollPairingRequestSchema>;

export const PollPairingResponseSchema = strictObject({
  status: z.enum(['claimed', 'approved', 'rejected']),
});
export type PollPairingResponse = z.infer<typeof PollPairingResponseSchema>;

export const RedeemPairingRequestSchema = PollPairingRequestSchema;
export type RedeemPairingRequest = z.infer<typeof RedeemPairingRequestSchema>;

export const RedeemPairingResponseSchema = strictObject({
  userId: nonEmptyString,
  email: nonEmptyString,
  direction: PairingDirectionSchema,
  mode: UnlockModeSchema,
  vaultCreatedAt: nonNegativeInteger,
  vaultUpdatedAt: nonNegativeInteger,
  unlockVersion: positiveInteger,
  ...ephemeralWrapFields,
});
export type RedeemPairingResponse = z.infer<typeof RedeemPairingResponseSchema>;
