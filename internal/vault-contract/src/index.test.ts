import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  BlindRecordIdSchema,
  FinalizePasswordUnlockRequestSchema,
  FinalizeUnlockRequestSchema,
  ListRecordsQuerySchema,
  ListRecordsResponseSchema,
  MAX_CIPHERTEXT_BYTES,
  PRF_INPUT_LABEL,
  PutRecordRequestSchema,
  passkeyRpIdOf,
  RecordTypeSchema,
  UnlockStatusResponseSchema,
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

    it('accepts a ciphertext with the revision it seals', () => {
      expect(PutRecordRequestSchema.parse(valid)).toEqual(valid);
    });

    it('requires the revision, because the store compares on it', () => {
      expect(issuesOf(PutRecordRequestSchema, { ciphertext: 'aXYzMTIzNDU2' })).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: ['revision'] }),
      ]);
    });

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

    it('accepts valid envelope', () => {
      expect(VaultRecordEnvelopeSchema.parse(valid)).toEqual(valid);
    });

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
    it('accepts valid base64url blind id', () => {
      expect(BlindRecordIdSchema.parse('abc-_123XYZ')).toBe('abc-_123XYZ');
    });

    it('rejects invalid blind id characters', () => {
      for (const bad of ['invalid id with spaces', 'invalid/slash', 'invalid+plus']) {
        expect(issuesOf(BlindRecordIdSchema, bad), bad).toEqual([
          expect.objectContaining({ code: 'invalid_format' }),
        ]);
      }
    });

    it('accepts valid record types', () => {
      expect(RecordTypeSchema.parse('account')).toBe('account');
      expect(RecordTypeSchema.parse('account:custom-1')).toBe('account:custom-1');
      expect(RecordTypeSchema.parse('auth_config')).toBe('auth_config');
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

    it('parses password mode finalisation, which must carry authValue', () => {
      expect(FinalizeUnlockRequestSchema.parse(validPassword)).toEqual(validPassword);
    });

    it('requires isNewVault to be stated, never defaulted', () => {
      const { isNewVault: _omitted, ...withoutFlag } = validPassword;
      expect(issuesOf(FinalizeUnlockRequestSchema, withoutFlag)).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: ['isNewVault'] }),
      ]);
    });

    it('refuses password finalisation without authValue', () => {
      const { authValue: _omitted, ...withoutAuth } = validPassword;
      expect(issuesOf(FinalizeUnlockRequestSchema, withoutAuth)).toEqual([
        expect.objectContaining({ code: 'invalid_type', path: ['authValue'] }),
      ]);
    });

    it('refuses an authValue that is not base64 of 32 bytes', () => {
      for (const authValue of ['', 'not-base64!!', 'c2hvcnQ=']) {
        expect(issuesOf(FinalizeUnlockRequestSchema, { ...validPassword, authValue })).toEqual([
          expect.objectContaining({ code: 'invalid_format', path: ['authValue'] }),
        ]);
      }
    });

    it('parses passkey mode finalisation', () => {
      const payload = {
        mode: 'passkey',
        isNewVault: false,
        credentialId: 'pk-cred-123',
        wrappedDek: 'd3JhcHBlZERlaw==',
      };
      expect(FinalizeUnlockRequestSchema.parse(payload)).toEqual(payload);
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
    it('parses null mode status', () => {
      expect(UnlockStatusResponseSchema.parse({ mode: null })).toEqual({ mode: null });
    });

    it('parses password mode status', () => {
      const res = {
        mode: 'password',
        wrappedDek: 'd3JhcHBlZERlaw==',
        updatedAt: 1700000000,
      };
      expect(UnlockStatusResponseSchema.parse(res)).toEqual(res);
    });

    it('parses passkey mode status', () => {
      const res = {
        mode: 'passkey',
        passkeys: [{ passkeyId: 'pk-1', createdAt: 1700000000 }],
      };
      expect(UnlockStatusResponseSchema.parse(res)).toEqual(res);
    });

    it('strictly rejects unknown properties in status', () => {
      expect(issuesOf(UnlockStatusResponseSchema, { mode: null, revision: 1 })).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['revision'], path: [] }),
      ]);
    });
  });

  describe('ListRecordsQuerySchema and ListRecordsResponseSchema', () => {
    it('parses valid list query', () => {
      expect(ListRecordsQuerySchema.parse({})).toEqual({});
      expect(ListRecordsQuerySchema.parse({ after: 'cursor-id' })).toEqual({
        after: 'cursor-id',
      });
    });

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

    it('parses valid list response', () => {
      const res = {
        records: [
          {
            id: 'id-1',
            type: 'account',
            ciphertext: 'Y2lwaGVy',
            updatedAt: 1700000000,
            revision: 1,
          },
        ],
        nextCursor: 'id-1',
      };
      expect(ListRecordsResponseSchema.parse(res)).toEqual(res);
    });
  });
});
