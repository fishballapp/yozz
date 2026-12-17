import type { UnlockMode } from '@yozz.app/vault-contract';
import {
  ChangePasswordRequestSchema,
  type FinalizeUnlockRequest,
  FinalizeUnlockRequestSchema,
  type PasskeyWrapMeta,
} from '@yozz.app/vault-contract/unlock';
import * as HttpRouter from 'effect/http/HttpRouter';
import { createAuth } from '../auth.ts';
import { VAULT_TABLES } from '../db/account.ts';
import { deleteAllFileObjects } from '../db/files.ts';
import { sessionExists } from '../db/session.ts';
import { raw, sql } from '../db/sql.ts';
import {
  CredentialNotFoundError,
  changePasswordUnlock,
  finalizePasskeyUnlock,
  finalizePasswordUnlock,
  removePasskeyUnlock,
  VaultAlreadyExistsError,
  type VaultGeneration,
} from '../db/unlock.ts';
import { afterResponse, type RouteContext, readJsonBody, rejectRequest } from '../http.ts';
import { freshSessionEndpoint, requireSessionStillExists, sessionEndpoint } from '../http-auth.ts';

type VaultAccountRow = VaultGeneration & { mode: UnlockMode; wrappedDek: string | null };
type SessionIds = Record<'sessionId' | 'userId', string>;
type FinalizeRequest<Mode extends UnlockMode> = Extract<FinalizeUnlockRequest, { mode: Mode }>;

const rejectFailedFinalize = (error: unknown): never => {
  if (error instanceof VaultAlreadyExistsError) rejectRequest(409, error.message);
  if (error instanceof CredentialNotFoundError) {
    rejectRequest(403, 'Passkey not found for this account');
  }
  throw error;
};

/**
 * Better Auth's `setPassword` cannot join a batch, so the hash is made here and the credential
 * written beside the vault row. The batch refuses an account already in password mode: changing a
 * password is `PUT /unlock/password`, which asks for the current one.
 */
const finalizePassword = async (
  { env, database, now }: RouteContext,
  { sessionId, userId }: SessionIds,
  { authValue, isNewVault, wrappedDek }: FinalizeRequest<'password'>,
) => {
  const { password } = await createAuth(env).$context;
  const passwordHash = await password.hash(authValue);
  const generation = await finalizePasswordUnlock(database, userId, {
    isNewVault,
    wrappedDek,
    passwordHash,
    sessionId,
    now,
  }).catch(rejectFailedFinalize);
  if (generation) return { ok: true, ...generation };

  await requireSessionStillExists(database, { sessionId, userId });
  rejectRequest(409, 'This account already has a password; change it instead');
};

const finalizePasskey = async (
  { database, now }: RouteContext,
  { sessionId, userId }: SessionIds,
  {
    credentialId,
    isNewVault,
    wrappedDek,
    intent,
    expectedVaultCreatedAt,
  }: FinalizeRequest<'passkey'>,
) => {
  if (intent !== undefined && (intent === 'create') !== isNewVault) {
    rejectRequest(400, 'Passkey unlock intent disagrees with isNewVault');
  }
  if (intent !== undefined && intent !== 'create' && expectedVaultCreatedAt === undefined) {
    rejectRequest(400, 'expectedVaultCreatedAt is required when updating an existing vault');
  }

  const generation = await finalizePasskeyUnlock(database, userId, {
    credentialId,
    isNewVault,
    wrappedDek,
    intent,
    expectedVaultCreatedAt,
    sessionId,
    now,
  }).catch(rejectFailedFinalize);
  if (generation) return { ok: true, ...generation };

  await requireSessionStillExists(database, { sessionId, userId });
  // Discard the passkey just registered if nothing wraps it, so the 409 leaves no orphan behind.
  await database.run`
    DELETE FROM passkey
    WHERE userId = ${userId} AND credentialID = ${credentialId}
      AND ${sessionExists({ sessionId, userId })}
      AND NOT EXISTS (
        SELECT 1 FROM vault_passkey_wrap
        WHERE vault_passkey_wrap.user_id = passkey.userId
          AND vault_passkey_wrap.passkey_id = passkey.id
      )`;
  rejectRequest(409, 'Your vault changed before this passkey could be saved');
};

/** Reading how the vault opens takes the session; changing it takes a fresh one. */
export const UnlockRoutes = HttpRouter.addAll([
  /** `?v=2` adds the vault's generation, which an older client's strict schema would refuse. */
  sessionEndpoint('GET', '/api/v1/vault/unlock', async ({ request, database }, { user }) => {
    const version = new URL(request.originalUrl).searchParams.get('v');
    if (version !== null && version !== '2') {
      rejectRequest(400, 'Unsupported unlock status version');
    }
    const vault = await database.one<VaultAccountRow>`
      SELECT unlock_mode AS mode, password_wrapped_dek AS wrappedDek, created_at AS createdAt,
        updated_at AS updatedAt, unlock_version AS unlockVersion
      FROM vault_account WHERE user_id = ${user.id}`;
    if (!vault) return { mode: null };

    const { mode, wrappedDek, createdAt, updatedAt, unlockVersion } = vault;
    const generation = version === '2' ? { createdAt, unlockVersion } : {};
    if (mode === 'password') {
      return wrappedDek ? { mode, wrappedDek, updatedAt, ...generation } : { mode: null };
    }
    const passkeys = await database.all<PasskeyWrapMeta>`
      SELECT passkey_id AS passkeyId, created_at AS createdAt FROM vault_passkey_wrap
      WHERE user_id = ${user.id} ORDER BY created_at ASC`;
    return { mode, passkeys, ...generation };
  }),

  sessionEndpoint(
    'GET',
    '/api/v1/vault/unlock/passkey/:credentialId',
    async ({ params: { credentialId }, database }, { user }) => {
      if (!credentialId) rejectRequest(400, 'Missing credential ID');
      const wrappedDek = await database.value<string>`
        SELECT vault_passkey_wrap.wrapped_dek FROM vault_passkey_wrap
        JOIN passkey ON passkey.id = vault_passkey_wrap.passkey_id
          AND passkey.userId = vault_passkey_wrap.user_id
        WHERE vault_passkey_wrap.user_id = ${user.id} AND passkey.credentialID = ${credentialId}`;
      if (!wrappedDek) rejectRequest(404, 'Passkey wrap not found');
      return { wrappedDek };
    },
  ),

  freshSessionEndpoint('PUT', '/api/v1/vault/unlock', async (context, { user, session }) => {
    const body = await readJsonBody(
      context.request,
      FinalizeUnlockRequestSchema,
      'unlock finalisation payload',
    );
    const sessionIds = { sessionId: session.id, userId: user.id };
    return body.mode === 'password'
      ? finalizePassword(context, sessionIds, body)
      : finalizePasskey(context, sessionIds, body);
  }),

  freshSessionEndpoint(
    'PUT',
    '/api/v1/vault/unlock/password',
    async ({ request, env, database, now }, { user, session }) => {
      const { currentAuthValue, newAuthValue, wrappedDek } = await readJsonBody(
        request,
        ChangePasswordRequestSchema,
        'password change payload',
      );
      const currentHash = await database.value<string>`
        SELECT password FROM account WHERE userId = ${user.id} AND providerId = 'credential'`;
      if (currentHash === null) {
        rejectRequest(403, 'This account does not sign in with a password', 'INVALID_MODE');
      }
      const { password } = await createAuth(env).$context;
      if (!(await password.verify({ hash: currentHash, password: currentAuthValue }))) {
        rejectRequest(403, 'That is not the current password', 'WRONG_PASSWORD');
      }

      const generation = await changePasswordUnlock(database, user.id, {
        currentHash,
        newHash: await password.hash(newAuthValue),
        wrappedDek,
        keepSessionId: session.id,
        now,
      });
      if (generation) return { ok: true, ...generation };

      await requireSessionStillExists(database, { sessionId: session.id, userId: user.id });
      rejectRequest(409, 'The password changed somewhere else first');
    },
  ),

  freshSessionEndpoint(
    'DELETE',
    '/api/v1/vault/unlock/passkey/:credentialId',
    async ({ params: { credentialId = '' }, database }, { user, session }) => {
      const sessionId = session.id;
      const unlockVersion = await removePasskeyUnlock(database, user.id, {
        credentialId,
        sessionId,
      });
      if (unlockVersion !== null) return { ok: true, unlockVersion };

      // Nothing applied: the session ended, the passkey is not this account's, or it is the last.
      await requireSessionStillExists(database, { sessionId, userId: user.id });
      const isOwnPasskey = await database.has`
        SELECT 1 FROM passkey WHERE userId = ${user.id} AND credentialID = ${credentialId}`;
      if (!isOwnPasskey) rejectRequest(404, 'Passkey not found');
      rejectRequest(409, 'This is the last passkey that can sign in; add another first');
    },
  ),

  /** Resets the vault, keeping the account: every way to open it goes, and everything in it. */
  freshSessionEndpoint('DELETE', '/api/v1/vault', async (context, { user }) => {
    const { env, database } = context;
    // Objects first, as for an account: a new DEK leaves the old files unreadable for good.
    await deleteAllFileObjects(env.FILES, user.id);
    await database.batch([
      ...VAULT_TABLES.map(table => sql`DELETE FROM ${raw(table)} WHERE user_id = ${user.id}`),
      sql`DELETE FROM account WHERE userId = ${user.id} AND providerId = 'credential'`,
      sql`DELETE FROM passkey WHERE userId = ${user.id}`,
    ]);
    // An upload whose `put` landed before the batch saw its row; the reset answers either way.
    afterResponse(
      context,
      deleteAllFileObjects(env.FILES, user.id),
      'sweeping a reset vault’s files failed',
    );
  }),
]);
