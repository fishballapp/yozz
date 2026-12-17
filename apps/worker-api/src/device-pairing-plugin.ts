import type { UnlockMode } from '@yozz.app/vault-contract';
import {
  RedeemPairingRequestSchema,
  RedeemPairingResponseSchema,
} from '@yozz.app/vault-contract/pairing';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { rejectAuthRequest } from './auth-error.ts';
import { isTokenOf } from './cli-token.ts';
import {
  activeSessionExists,
  hasActiveSession,
  PAIRING_GONE_MESSAGE,
} from './db/device-pairing.ts';
import { createQueryDb, type QueryDb, sql } from './db/sql.ts';
import type { RuntimeEnv } from './env.ts';
import { clientIpKey } from './rate-limit.ts';

type ApprovedPairing = {
  userId: string;
  approverSessionId: string;
  approverSessionCreatedAt: string;
  pollTokenHash: string;
  vaultMode: UnlockMode;
  vaultCreatedAt: number;
  vaultUpdatedAt: number;
  vaultUnlockVersion: number;
};

const findApprovedPairing = async (database: QueryDb, pairingId: string, now: number) =>
  database.one<ApprovedPairing>`
    SELECT user_id AS userId, approver_session_id AS approverSessionId,
      approver_session_created_at AS approverSessionCreatedAt, poll_token_hash AS pollTokenHash,
      expected_vault_mode AS vaultMode, expected_vault_created_at AS vaultCreatedAt,
      expected_vault_updated_at AS vaultUpdatedAt,
      expected_vault_unlock_version AS vaultUnlockVersion
    FROM device_pairing
    WHERE id = ${pairingId} AND status = 'approved' AND redeem_expires_at > ${now}
      AND poll_token_hash IS NOT NULL
      AND user_id IS NOT NULL
      AND approver_session_id IS NOT NULL
      AND approver_session_created_at IS NOT NULL
      AND expected_vault_mode IS NOT NULL
      AND expected_vault_created_at IS NOT NULL
      AND expected_vault_updated_at IS NOT NULL
      AND expected_vault_unlock_version IS NOT NULL
      AND ephemeral_public_key IS NOT NULL
      AND wrapped_dek IS NOT NULL`;

/**
 * Pins the provisional session to the approver's start time and consumes the pairing, only while
 * the approver's session, the provisional one and the exact vault approved all still stand.
 * `undefined` when one of them does not.
 */
const commitRedemption = async (
  database: QueryDb,
  {
    pairingId,
    pairing,
    provisionalSessionId,
    now,
  }: { pairingId: string; pairing: ApprovedPairing; provisionalSessionId: string; now: number },
) => {
  const { userId, approverSessionId, approverSessionCreatedAt, pollTokenHash } = pairing;
  const [, consumed] = await database.batch([
    sql`
      UPDATE session SET createdAt = ${approverSessionCreatedAt}
      WHERE id = ${provisionalSessionId} AND userId = ${userId}`,
    sql`
      DELETE FROM device_pairing
      WHERE id = ${pairingId} AND status = 'approved' AND poll_token_hash = ${pollTokenHash}
        AND redeem_expires_at > ${now}
        AND ${activeSessionExists({ sessionId: approverSessionId, userId, now })}
        AND EXISTS (
          SELECT 1 FROM session WHERE id = ${provisionalSessionId} AND userId = ${userId}
        )
        AND EXISTS (
          SELECT 1 FROM vault_account
          WHERE user_id = ${userId} AND unlock_mode = ${pairing.vaultMode}
            AND created_at = ${pairing.vaultCreatedAt} AND updated_at = ${pairing.vaultUpdatedAt}
            AND unlock_version = ${pairing.vaultUnlockVersion}
        )
      RETURNING direction, ephemeral_public_key AS ephemeralPublicKey, wrapped_dek AS wrappedDek,
        expected_vault_mode AS mode, expected_vault_created_at AS vaultCreatedAt,
        expected_vault_updated_at AS vaultUpdatedAt,
        expected_vault_unlock_version AS unlockVersion`,
  ]);
  return consumed?.results[0];
};

/**
 * `POST /api/auth/device-pairing/redeem`: a newly paired browser gets a real Better Auth session
 * cookie whose `createdAt` is the approving session's, so pairing device after device never
 * stretches freshness past the original login. Adds no Better Auth tables.
 */
export const devicePairingPlugin = (env: RuntimeEnv): BetterAuthPlugin => ({
  id: 'device-pairing',
  endpoints: {
    redeemDevicePairing: createAuthEndpoint(
      '/device-pairing/redeem',
      { method: 'POST', requireHeaders: true },
      async ctx => {
        const { success } = await env.PAIRING_RATE_LIMIT.limit({
          key: `ip:${clientIpKey(ctx.headers ?? new Headers())}`,
        });
        if (!success) {
          rejectAuthRequest('TOO_MANY_REQUESTS', 'Rate limit exceeded', 'RATE_LIMITED');
        }
        const parsedBody = RedeemPairingRequestSchema.safeParse(ctx.body);
        if (!parsedBody.success) rejectAuthRequest('BAD_REQUEST', 'Invalid pairing redeem payload');
        const { pairingId, pollToken } = parsedBody.data;

        const now = Date.now();
        const database = createQueryDb(env.DB);
        const pairing = await findApprovedPairing(database, pairingId, now);
        if (!pairing || !(await isTokenOf(pollToken, pairing.pollTokenHash))) {
          rejectAuthRequest('NOT_FOUND', PAIRING_GONE_MESSAGE);
        }
        const { userId, approverSessionId, approverSessionCreatedAt } = pairing;
        const { internalAdapter } = ctx.context;
        const [isApproverActive, user] = await Promise.all([
          hasActiveSession(database, { sessionId: approverSessionId, userId, now }),
          internalAdapter.findUserById(userId),
        ]);
        if (!isApproverActive || !user) rejectAuthRequest('NOT_FOUND', PAIRING_GONE_MESSAGE);

        // biome-ignore lint/plugin/no-date: Better Auth session fields are Date instances.
        const createdAt = new Date(approverSessionCreatedAt);
        const provisionalSession = await internalAdapter.createSession(
          userId,
          false,
          { createdAt },
          true,
        );
        if (!provisionalSession) {
          rejectAuthRequest(
            'INTERNAL_SERVER_ERROR',
            'Failed to create paired session',
            'INTERNAL_ERROR',
          );
        }
        const discardProvisionalSession = async () =>
          database.run`DELETE FROM session WHERE id = ${provisionalSession.id}`;

        const redeemed = await commitRedemption(database, {
          pairingId,
          pairing,
          provisionalSessionId: provisionalSession.id,
          now,
        }).catch(async error => {
          // The commit's own failure is the one to report.
          await discardProvisionalSession().catch(() => {});
          throw error;
        });
        if (redeemed === undefined) {
          await discardProvisionalSession();
          rejectAuthRequest('NOT_FOUND', PAIRING_GONE_MESSAGE);
        }

        await setSessionCookie(ctx, { session: { ...provisionalSession, createdAt }, user });
        return ctx.json(
          RedeemPairingResponseSchema.parse({ userId: user.id, email: user.email, ...redeemed }),
        );
      },
    ),
  },
});
