import type { UnlockMode } from '@yozz.app/vault-contract';
import type { FinalizePasskeyIntent } from '@yozz.app/vault-contract/unlock';
import { sessionExists } from './session.ts';
import { isoUtc, type QueryDb, raw, type SqlFragment, sql } from './sql.ts';

/*
 * How a vault opens is spread over several tables, so every change here is one batch. Each of its
 * statements is guarded on what the caller checked, its session still there and the vault still as
 * it was, and they are ordered so that none changes what a later guard reads: all of a batch applies
 * or none of it does, and `null` says none did. Guards read server state only, since a marker the
 * client sends could vouch for a batch that wrote nothing.
 */

export class VaultAlreadyExistsError extends Error {
  override message = 'A vault already exists for this account';
}
export class CredentialNotFoundError extends Error {}

/** Which vault this is (`createdAt`), and how many times the way it opens has changed. */
export type VaultGeneration = Record<'createdAt' | 'updatedAt' | 'unlockVersion', number>;

const VAULT_GENERATION = raw(
  'created_at AS createdAt, updated_at AS updatedAt, unlock_version AS unlockVersion',
);
const INSERT_VAULT_ACCOUNT = raw(`
  INSERT INTO vault_account
    (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at, unlock_version)`);

/** A SQL guard that the vault opens this way, and is the one made at `createdAt` where that is given. */
const vaultExists = (userId: string, mode: UnlockMode, createdAt?: number) => {
  const isSameVault = createdAt === undefined ? raw('') : sql`AND created_at = ${createdAt}`;
  return sql`EXISTS (
    SELECT 1 FROM vault_account
    WHERE user_id = ${userId} AND unlock_mode = ${mode} ${isSameVault}
  )`;
};

const deletePasswordCredential = (userId: string, guard: SqlFragment) => sql`
  DELETE FROM account WHERE userId = ${userId} AND providerId = 'credential' AND ${guard}`;

/** A batch that may insert the vault's row: its primary key refuses a second creator. */
const runFinalizeBatch = async (database: QueryDb, statements: readonly SqlFragment[]) => {
  try {
    return await database.batch<VaultGeneration>(statements);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
      throw new VaultAlreadyExistsError();
    }
    throw error;
  }
};

type PasswordUnlock = {
  isNewVault: boolean;
  wrappedDek: string;
  passwordHash: string;
  sessionId: string;
  now: number;
};

/**
 * Puts the vault behind a password: a new one, or one a passkey opened until now. The credential is
 * written with the vault row, since a half-done switch would lock the person out of their data.
 */
export const finalizePasswordUnlock = async (
  database: QueryDb,
  userId: string,
  { isNewVault, wrappedDek, passwordHash, sessionId, now }: PasswordUnlock,
): Promise<VaultGeneration | null> => {
  const isVaultAsExpected = isNewVault
    ? sql`NOT EXISTS (SELECT 1 FROM vault_account WHERE user_id = ${userId})`
    : vaultExists(userId, 'passkey');
  const guard = sql`${sessionExists({ sessionId, userId })} AND ${isVaultAsExpected}`;
  const nowIso = isoUtc(now);

  const results = await runFinalizeBatch(database, [
    sql`DELETE FROM vault_passkey_wrap WHERE user_id = ${userId} AND ${guard}`,
    sql`DELETE FROM passkey WHERE userId = ${userId} AND ${guard}`,
    deletePasswordCredential(userId, guard),
    // A pending pairing is bound to the mode the vault had.
    ...(isNewVault ? [] : [sql`DELETE FROM device_pairing WHERE user_id = ${userId} AND ${guard}`]),
    // The row Better Auth's own `setPassword` would link.
    sql`
      INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt)
      SELECT ${crypto.randomUUID()}, ${userId}, 'credential', ${userId}, ${passwordHash}, ${nowIso},
        ${nowIso}
      WHERE ${guard}`,
    isNewVault
      ? sql`
          ${INSERT_VAULT_ACCOUNT}
          SELECT ${userId}, 'password', ${wrappedDek}, ${now}, ${now}, 1
          WHERE ${guard}
          RETURNING ${VAULT_GENERATION}`
      : sql`
          UPDATE vault_account SET
            unlock_mode = 'password',
            password_wrapped_dek = ${wrappedDek},
            updated_at = ${now},
            unlock_version = unlock_version + 1
          WHERE user_id = ${userId} AND ${guard}
          RETURNING ${VAULT_GENERATION}`,
  ]);
  return results.at(-1)?.results[0] ?? null;
};

type PasswordChange = {
  currentHash: string;
  newHash: string;
  wrappedDek: string;
  keepSessionId: string;
  now: number;
};

/**
 * Moves a password vault to a new password, its DEK rewrapped in the same batch, and signs out every
 * other session, CLI key and pending pairing: an intruder's may be among them. All of it holds only
 * while the hash is still the one the caller verified, so a change that lost a race applies nothing.
 */
export const changePasswordUnlock = async (
  database: QueryDb,
  userId: string,
  { currentHash, newHash, wrappedDek, keepSessionId, now }: PasswordChange,
): Promise<VaultGeneration | null> => {
  const isSessionThere = sessionExists({ sessionId: keepSessionId, userId });
  const isPasswordHash = (passwordHash: string) => sql`EXISTS (
    SELECT 1 FROM account
    WHERE userId = ${userId} AND providerId = 'credential' AND password = ${passwordHash}
  )`;
  // A salted hash is this one only if the batch's own update wrote it.
  const hasChanged = isPasswordHash(newHash);

  const [rewrappedVault, changedCredential] = await database.batch<VaultGeneration>([
    // Before the credential moves, while `currentHash` is still what the guard reads.
    sql`
      UPDATE vault_account SET
        password_wrapped_dek = ${wrappedDek},
        updated_at = ${now},
        unlock_version = unlock_version + 1
      WHERE user_id = ${userId} AND unlock_mode = 'password'
        AND ${isSessionThere} AND ${isPasswordHash(currentHash)}
      RETURNING ${VAULT_GENERATION}`,
    sql`
      UPDATE account SET password = ${newHash}, updatedAt = ${isoUtc(now)}
      WHERE userId = ${userId} AND providerId = 'credential' AND password = ${currentHash}
        AND ${isSessionThere}`,
    sql`DELETE FROM session WHERE userId = ${userId} AND id <> ${keepSessionId} AND ${hasChanged}`,
    sql`DELETE FROM vault_cli_key WHERE user_id = ${userId} AND ${hasChanged}`,
    sql`DELETE FROM device_pairing WHERE user_id = ${userId} AND ${hasChanged}`,
  ]);
  return changedCredential?.meta.changes === 1 ? (rewrappedVault?.results[0] ?? null) : null;
};

type PasskeyUnlock = {
  credentialId: string;
  wrappedDek: string;
  sessionId: string;
  isNewVault: boolean;
  intent?: FinalizePasskeyIntent;
  expectedVaultCreatedAt?: number;
  now: number;
};

type PasskeyWrap = { userId: string; passkeyId: string; wrappedDek: string; now: number };

const upsertPasskeyWrap = (
  { userId, passkeyId, wrappedDek, now }: PasskeyWrap,
  guard: SqlFragment,
) => sql`
  INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at)
  SELECT ${userId}, ${passkeyId}, ${wrappedDek}, ${now}, ${now}
  WHERE ${guard}
  ON CONFLICT(user_id, passkey_id) DO UPDATE SET
    wrapped_dek = excluded.wrapped_dek,
    updated_at = excluded.updated_at`;

/** A new vault, opened by its first passkey. */
const createPasskeyVault = async (database: QueryDb, wrap: PasskeyWrap, guard: SqlFragment) => {
  const { userId, now } = wrap;
  const [createdVault] = await runFinalizeBatch(database, [
    sql`
      ${INSERT_VAULT_ACCOUNT}
      SELECT ${userId}, 'passkey', NULL, ${now}, ${now}, 1
      WHERE ${guard}
      RETURNING ${VAULT_GENERATION}`,
    upsertPasskeyWrap(wrap, sql`${guard} AND ${vaultExists(userId, 'passkey', now)}`),
    deletePasswordCredential(userId, guard),
  ]);
  return createdVault?.results[0] ?? null;
};

/** One more passkey for a passkey vault, whose own row does not change. */
const addPasskeyToVault = async (
  database: QueryDb,
  wrap: PasskeyWrap,
  guard: SqlFragment,
  vaultCreatedAt: number,
) => {
  const { userId } = wrap;
  const [writtenWrap, vault] = await runFinalizeBatch(database, [
    upsertPasskeyWrap(wrap, sql`${guard} AND ${vaultExists(userId, 'passkey', vaultCreatedAt)}`),
    sql`
      SELECT ${VAULT_GENERATION} FROM vault_account
      WHERE user_id = ${userId} AND unlock_mode = 'passkey' AND created_at = ${vaultCreatedAt}`,
  ]);
  return writtenWrap?.meta.changes === 1 ? (vault?.results[0] ?? null) : null;
};

/** A password vault opened by a passkey from now on. */
const switchVaultToPasskey = async (
  database: QueryDb,
  wrap: PasskeyWrap,
  guard: SqlFragment,
  vaultCreatedAt: number,
) => {
  const { userId, now } = wrap;
  const switchGuard = sql`${guard} AND ${vaultExists(userId, 'password', vaultCreatedAt)}`;
  const results = await runFinalizeBatch(database, [
    sql`DELETE FROM device_pairing WHERE user_id = ${userId} AND ${switchGuard}`,
    deletePasswordCredential(userId, switchGuard),
    upsertPasskeyWrap(wrap, switchGuard),
    sql`
      UPDATE vault_account SET
        unlock_mode = 'passkey',
        password_wrapped_dek = NULL,
        updated_at = ${now},
        unlock_version = unlock_version + 1
      WHERE user_id = ${userId} AND ${switchGuard}
      RETURNING ${VAULT_GENERATION}`,
  ]);
  return results.at(-1)?.results[0] ?? null;
};

/** For a web tab older than `intent`, which says only that the vault is not new: adds or switches. */
const addOrSwitchToPasskey = async (database: QueryDb, wrap: PasskeyWrap, guard: SqlFragment) => {
  const { userId, now } = wrap;
  const [, upsertedVault] = await runFinalizeBatch(database, [
    sql`
      DELETE FROM device_pairing
      WHERE user_id = ${userId} AND ${guard} AND ${vaultExists(userId, 'password')}`,
    sql`
      ${INSERT_VAULT_ACCOUNT}
      SELECT ${userId}, 'passkey', NULL, ${now}, ${now}, 1
      WHERE ${guard}
      ON CONFLICT(user_id) DO UPDATE SET
        unlock_mode = 'passkey',
        password_wrapped_dek = NULL,
        updated_at = excluded.updated_at,
        unlock_version = CASE
          WHEN vault_account.unlock_mode = 'password' THEN vault_account.unlock_version + 1
          ELSE vault_account.unlock_version
        END
      RETURNING ${VAULT_GENERATION}`,
    upsertPasskeyWrap(wrap, guard),
    deletePasswordCredential(userId, guard),
  ]);
  return upsertedVault?.results[0] ?? null;
};

/** Binds a newly registered passkey to a vault by wrapping the DEK under it. */
export const finalizePasskeyUnlock = async (
  database: QueryDb,
  userId: string,
  {
    credentialId,
    wrappedDek,
    sessionId,
    isNewVault,
    intent,
    expectedVaultCreatedAt,
    now,
  }: PasskeyUnlock,
): Promise<VaultGeneration | null> => {
  const passkeyId = await database.value<string>`
    SELECT id FROM passkey WHERE userId = ${userId} AND credentialID = ${credentialId}`;
  if (!passkeyId) throw new CredentialNotFoundError('Passkey not found for user');

  const wrap = { userId, passkeyId, wrappedDek, now };
  // The passkey too: a vault must never be left opening with one deleted in the meantime.
  const guard = sql`${sessionExists({ sessionId, userId })}
    AND EXISTS (SELECT 1 FROM passkey WHERE userId = ${userId} AND id = ${passkeyId})`;

  if (intent === undefined) {
    return isNewVault
      ? createPasskeyVault(database, wrap, guard)
      : addOrSwitchToPasskey(database, wrap, guard);
  }
  if (intent === 'create') return createPasskeyVault(database, wrap, guard);
  if (expectedVaultCreatedAt === undefined) return null;
  return intent === 'add'
    ? addPasskeyToVault(database, wrap, guard, expectedVaultCreatedAt)
    : switchVaultToPasskey(database, wrap, guard, expectedVaultCreatedAt);
};

/**
 * Deletes a passkey and its wrap, never the last one that can sign in (one without a wrap cannot, so
 * it does not count), and signs out every other session, CLI key and pending pairing with it. The
 * new `unlockVersion` keeps a signed-out browser from reviving its cached key in a later session.
 */
export const removePasskeyUnlock = async (
  database: QueryDb,
  userId: string,
  { credentialId, sessionId }: Record<'credentialId' | 'sessionId', string>,
): Promise<number | null> => {
  const guard = sql`${sessionExists({ sessionId, userId })}
    AND EXISTS (
      SELECT 1 FROM passkey WHERE userId = ${userId} AND credentialID = ${credentialId}
    )
    AND EXISTS (
      SELECT 1 FROM vault_passkey_wrap
      JOIN passkey ON passkey.id = vault_passkey_wrap.passkey_id
        AND passkey.userId = vault_passkey_wrap.user_id
      WHERE vault_passkey_wrap.user_id = ${userId} AND passkey.credentialID <> ${credentialId}
    )`;
  const results = await database.batch<{ unlockVersion: number }>([
    sql`
      UPDATE vault_account SET unlock_version = unlock_version + 1
      WHERE user_id = ${userId} AND ${guard}
      RETURNING unlock_version AS unlockVersion`,
    sql`DELETE FROM session WHERE userId = ${userId} AND id <> ${sessionId} AND ${guard}`,
    sql`DELETE FROM vault_cli_key WHERE user_id = ${userId} AND ${guard}`,
    sql`DELETE FROM device_pairing WHERE user_id = ${userId} AND ${guard}`,
    sql`
      DELETE FROM vault_passkey_wrap
      WHERE user_id = ${userId} AND ${guard}
        AND passkey_id = (
          SELECT id FROM passkey WHERE userId = ${userId} AND credentialID = ${credentialId}
        )`,
    sql`
      DELETE FROM passkey
      WHERE userId = ${userId} AND credentialID = ${credentialId} AND ${guard}`,
  ]);
  const [updatedVault] = results;
  const deletedPasskey = results.at(-1);
  if (deletedPasskey?.meta.changes !== 1) return null;
  return updatedVault?.results[0]?.unlockVersion ?? null;
};
