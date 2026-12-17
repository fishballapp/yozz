import {
  CliKeyIdSchema,
  type CliKeySummary,
  type CliKeyWrapResponse,
  CreateCliKeyRequestSchema,
} from '@yozz.app/vault-contract/cli-keys';
import * as HttpRouter from 'effect/http/HttpRouter';
import { mintCliToken } from '../cli-token.ts';
import { createCliKey } from '../db/cli-keys.ts';
import { parseOrReject, readJsonBody, rejectRequest } from '../http.ts';
import {
  callerEndpoint,
  cliKeyEndpoint,
  freshSessionEndpoint,
  requireFreshSession,
  requireSessionStillExists,
  sessionEndpoint,
} from '../http-auth.ts';

/** A CLI key reaches its own wrap and its own removal, nothing else here. */
export const CliKeyRoutes = HttpRouter.addAll([
  /** Approving a CLI: the DEK wrapped to its key. A fresh session, as adding a passkey needs. */
  freshSessionEndpoint(
    'POST',
    '/api/v1/vault/cli-keys',
    async ({ request, database, now }, { user, session }) => {
      const cliKey = await readJsonBody(request, CreateCliKeyRequestSchema, 'CLI key');
      const { keyId, token, tokenHash } = await mintCliToken();
      const isCreated = await createCliKey(database, {
        ...cliKey,
        userId: user.id,
        sessionId: session.id,
        keyId,
        tokenHash,
        now,
      });
      if (isCreated) return { keyId, token };
      await requireSessionStillExists(database, { sessionId: session.id, userId: user.id });
      rejectRequest(409, 'This account has no vault to open');
    },
  ),

  sessionEndpoint('GET', '/api/v1/vault/cli-keys', async ({ database }, { user }) => {
    const keys = await database.all<CliKeySummary>`
      SELECT id AS keyId, name, public_key AS publicKey, created_at AS createdAt,
        last_used_at AS lastUsedAt
      FROM vault_cli_key WHERE user_id = ${user.id} ORDER BY created_at ASC, id ASC`;
    return { keys };
  }),

  /** Revoking from Settings (a fresh session), or `yozz logout` with the key's own bearer. */
  callerEndpoint('DELETE', '/api/v1/vault/cli-keys/:keyId', async (context, caller) => {
    if (caller.kind === 'session') requireFreshSession(context, caller.session);
    const { params, database } = context;
    const keyId = parseOrReject(CliKeyIdSchema, params.keyId, 'CLI key not found', 404);
    if (caller.kind === 'cli-key' && caller.keyId !== keyId) {
      rejectRequest(403, 'A CLI key can remove only itself');
    }
    const deletedCount = await database.run`
      DELETE FROM vault_cli_key WHERE id = ${keyId} AND user_id = ${caller.userId}`;
    // Not theirs and not there look the same.
    if (deletedCount !== 1) rejectRequest(404, 'CLI key not found');
  }),

  /** What the CLI opens the vault with, on every run; reading it stamps the key used. */
  cliKeyEndpoint('GET', '/api/v1/vault/cli-key', async ({ database, now }, { userId, keyId }) => {
    const wrap = await database.one<CliKeyWrapResponse>`
      UPDATE vault_cli_key SET last_used_at = ${now}
      WHERE id = ${keyId} AND user_id = ${userId}
      RETURNING id AS keyId, ephemeral_public_key AS ephemeralPublicKey, wrapped_dek AS wrappedDek`;
    // Revoked between the bearer check and here.
    if (!wrap) rejectRequest(401, 'Authentication required');
    return wrap;
  }),
]);
