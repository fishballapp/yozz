import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ApprovePairingRequestSchema,
  BlindRecordIdSchema,
  FinalizePasswordUnlockRequestSchema,
  FinalizeUnlockRequestSchema,
  ListRecordsQuerySchema,
  MAX_CIPHERTEXT_BYTES,
  PairingIdSchema,
  PRF_INPUT_LABEL,
  PutRecordRequestSchema,
  passkeyRpIdOf,
  RecordTypeSchema,
  RedeemPairingResponseSchema,
  UnlockStatusResponseSchema,
  UnlockStatusV2ResponseSchema,
  VaultRecordEnvelopeSchema,
} from './index.ts';

const issuesOf = (schema: z.ZodType, input: unknown) => {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  if (result.success) throw new Error('expected schema to reject input');
  return result.error.issues;
};

describe('vault-contract invariants', () => {
  it('defines the versioned PRF input label', () => {
    expect(PRF_INPUT_LABEL).toBe('yozz-vault-prf-v1');
  });

  it('pins the WebAuthn relying party to yozz.app for its subdomains and leaves other hosts alone', () => {
    expect(passkeyRpIdOf('yozz.app')).toBe('yozz.app');
    expect(passkeyRpIdOf('mail.yozz.app')).toBe('yozz.app');
    expect(passkeyRpIdOf('MAIL.YOZZ.APP')).toBe('yozz.app');
    expect(passkeyRpIdOf('localhost')).toBe('localhost');
    expect(passkeyRpIdOf('notyozz.app')).toBe('notyozz.app');
    expect(passkeyRpIdOf('yozz.example')).toBe('yozz.example');
  });

  describe('PutRecordRequestSchema', () => {
    const valid = { ciphertext: 'aXYzMTIzNDU2', revision: 1 };

    it('takes each of the three preconditions, and nothing else', () => {
      const body = { ciphertext: 'aXYzMTIzNDU2', revision: 2 };
      expect(
        PutRecordRequestSchema.parse({ ...body, precondition: { expect: 'absent' } }),
      ).toMatchObject({ precondition: { expect: 'absent' } });
      expect(
        PutRecordRequestSchema.parse({
          ...body,
          precondition: { expect: 'revision', revision: null },
        }),
      ).toMatchObject({ precondition: { expect: 'revision', revision: null } });
      expect(
        PutRecordRequestSchema.parse({
          ...body,
          precondition: { expect: 'revision', revision: 1 },
        }),
      ).toMatchObject({ precondition: { expect: 'revision', revision: 1 } });
      expect(
        issuesOf(PutRecordRequestSchema, {
          ...body,
          precondition: { expect: 'absent', revision: 1 },
        }),
      ).toEqual([
        expect.objectContaining({
          code: 'unrecognized_keys',
          keys: ['revision'],
          path: ['precondition'],
        }),
      ]);
      expect(
        issuesOf(PutRecordRequestSchema, { ...body, precondition: { expect: 'revision' } }),
      ).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: ['precondition', 'revision'] }),
      ]);
    });

    it('strictly rejects plaintext or secret fields', () => {
      for (const [field, value] of [
        ['plaintext', 'secret data'],
        ['naturalKey', 'account-1'],
        ['authValue', 'hunter2'],
        ['masterKey', 'abc'],
      ] as const) {
        expect(issuesOf(PutRecordRequestSchema, { ...valid, [field]: value }), field).toEqual([
          expect.objectContaining({ code: 'unrecognized_keys', keys: [field], path: [] }),
        ]);
      }
    });

    it('rejects oversized ciphertext', () => {
      const oversized = 'a'.repeat(MAX_CIPHERTEXT_BYTES + 1);
      expect(issuesOf(PutRecordRequestSchema, { ...valid, ciphertext: oversized })).toEqual([
        expect.objectContaining({ code: 'too_big', path: ['ciphertext'] }),
      ]);
    });
  });

  describe('VaultRecordEnvelopeSchema', () => {
    const valid = {
      id: 'blind-id-123',
      type: 'account',
      ciphertext: 'Y2lwaGVydGV4dA==',
      updatedAt: 1700000000,
      revision: 4,
    };

    it('carries a null revision for a row written before the column existed', () => {
      const envelope = { ...valid, revision: null };
      expect(VaultRecordEnvelopeSchema.parse(envelope)).toEqual(envelope);
    });

    it('strictly rejects naturalKey, deviceId, or plaintexts', () => {
      for (const [field, value] of [
        ['naturalKey', 'user@example.com'],
        ['deviceId', 'dev-123'],
      ] as const) {
        expect(issuesOf(VaultRecordEnvelopeSchema, { ...valid, [field]: value }), field).toEqual([
          expect.objectContaining({ code: 'unrecognized_keys', keys: [field], path: [] }),
        ]);
      }
    });
  });

  describe('BlindRecordIdSchema and RecordTypeSchema', () => {
    it('rejects invalid blind id characters', () => {
      for (const bad of ['invalid id with spaces', 'invalid/slash', 'invalid+plus']) {
        expect(issuesOf(BlindRecordIdSchema, bad), bad).toEqual([
          expect.objectContaining({ code: 'invalid_format' }),
        ]);
      }
    });

    it('rejects invalid record types', () => {
      expect(issuesOf(RecordTypeSchema, 'Account')).toEqual([
        expect.objectContaining({ code: 'invalid_format' }),
      ]);
      expect(issuesOf(RecordTypeSchema, '')).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'too_small' })]),
      );
      expect(issuesOf(RecordTypeSchema, 'type with spaces')).toEqual([
        expect.objectContaining({ code: 'invalid_format' }),
      ]);
    });
  });

  describe('FinalizeUnlockRequestSchema', () => {
    const AUTH_VALUE = 'q0dGZ0Z0RGZnZGZnZGZnZGZnZGZnZGZnZGZnZGZnZGY=';
    const validPassword = {
      mode: 'password' as const,
      isNewVault: true,
      wrappedDek: 'd3JhcHBlZERlaw==',
      authValue: AUTH_VALUE,
    };

    it('requires isNewVault to be stated, never defaulted', () => {
      const { isNewVault: _omitted, ...withoutFlag } = validPassword;
      expect(issuesOf(FinalizeUnlockRequestSchema, withoutFlag)).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: ['isNewVault'] }),
      ]);
    });

    it('refuses an authValue that is not base64 of 32 bytes', () => {
      for (const authValue of ['', 'not-base64!!', 'c2hvcnQ=']) {
        expect(issuesOf(FinalizeUnlockRequestSchema, { ...validPassword, authValue })).toEqual([
          expect.objectContaining({ code: 'invalid_format', path: ['authValue'] }),
        ]);
      }
    });

    it('strictly rejects password mode with credentialId or extra keys', () => {
      expect(
        issuesOf(FinalizePasswordUnlockRequestSchema, {
          ...validPassword,
          credentialId: 'pk-123',
        }),
      ).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['credentialId'], path: [] }),
      ]);
    });

    it('strictly rejects revision or secrets in unlock finalisation', () => {
      for (const [field, value] of [
        ['revision', 1],
        ['password', 'plain-password'],
      ] as const) {
        expect(issuesOf(FinalizeUnlockRequestSchema, { ...validPassword, [field]: value })).toEqual(
          [expect.objectContaining({ code: 'unrecognized_keys', keys: [field], path: [] })],
        );
      }
    });
  });

  describe('UnlockStatusResponseSchema', () => {
    it('strictly rejects unknown properties in status', () => {
      expect(issuesOf(UnlockStatusResponseSchema, { mode: null, revision: 1 })).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['revision'], path: [] }),
      ]);
      // v1 rejects createdAt (deploy-skew guard: v1 stays strict for already-open tabs).
      expect(
        issuesOf(UnlockStatusResponseSchema, { mode: 'passkey', passkeys: [], createdAt: 1000 }),
      ).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['createdAt'], path: [] }),
      ]);
    });

    it('v2 requires createdAt and unlockVersion for password and passkey modes and rejects unknown keys', () => {
      expect(
        UnlockStatusV2ResponseSchema.parse({
          mode: 'passkey',
          passkeys: [],
          createdAt: 1000,
          unlockVersion: 1,
        }),
      ).toEqual({ mode: 'passkey', passkeys: [], createdAt: 1000, unlockVersion: 1 });
      expect(
        UnlockStatusV2ResponseSchema.parse({
          mode: 'password',
          wrappedDek: 'd3JhcA==',
          createdAt: 1000,
          updatedAt: 2000,
          unlockVersion: 2,
        }),
      ).toEqual({
        mode: 'password',
        wrappedDek: 'd3JhcA==',
        createdAt: 1000,
        updatedAt: 2000,
        unlockVersion: 2,
      });
      expect(issuesOf(UnlockStatusV2ResponseSchema, { mode: 'passkey', passkeys: [] })).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: ['createdAt'] }),
        expect.objectContaining({ code: 'invalid_type', path: ['unlockVersion'] }),
      ]);
    });
  });

  describe('device pairing schemas', () => {
    const validId = `${'A'.repeat(42)}A`;

    it('accepts canonical 32-byte base64url pairing IDs and rejects non-canonical trailing bits', () => {
      expect(PairingIdSchema.parse(validId)).toBe(validId);
      expect(issuesOf(PairingIdSchema, `${'A'.repeat(42)}B`)).toEqual([
        expect.objectContaining({ code: 'invalid_format' }),
      ]);
      expect(issuesOf(PairingIdSchema, 'short')).toEqual([
        expect.objectContaining({ code: 'invalid_format' }),
      ]);
    });

    it('strictly validates approve request and redeem response shapes', () => {
      const validApprove = {
        pairingId: validId,
        devicePublicKey: validId,
        ephemeralPublicKey: validId,
        wrappedDek: 'd3JhcA==',
        vaultMode: 'passkey' as const,
        vaultCreatedAt: 1000,
        vaultUnlockVersion: 1,
      };
      expect(ApprovePairingRequestSchema.parse(validApprove)).toEqual(validApprove);
      expect(issuesOf(ApprovePairingRequestSchema, { ...validApprove, extra: true })).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['extra'], path: [] }),
      ]);

      const validRedeem = {
        userId: 'user-1',
        email: 'alice@example.com',
        direction: 'from-unlocked' as const,
        mode: 'passkey' as const,
        vaultCreatedAt: 1000,
        vaultUpdatedAt: 2000,
        unlockVersion: 1,
        ephemeralPublicKey: validId,
        wrappedDek: 'd3JhcA==',
      };
      expect(RedeemPairingResponseSchema.parse(validRedeem)).toEqual(validRedeem);
      expect(issuesOf(RedeemPairingResponseSchema, { ...validRedeem, token: 'leak' })).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['token'], path: [] }),
      ]);
    });
  });

  describe('ListRecordsQuerySchema', () => {
    it('strictly rejects relationship-leaking or search query parameters', () => {
      for (const [field, value] of [
        ['ids', ['id1', 'id2']],
        ['q', 'search'],
        ['sort', 'updated_at'],
        ['filter', 'all'],
      ] as const) {
        expect(issuesOf(ListRecordsQuerySchema, { [field]: value }), field).toEqual([
          expect.objectContaining({ code: 'unrecognized_keys', keys: [field], path: [] }),
        ]);
      }
    });
  });
});
