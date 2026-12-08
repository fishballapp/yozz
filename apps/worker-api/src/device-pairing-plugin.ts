import { RedeemPairingRequestSchema, RedeemPairingResponseSchema } from '@yozz.app/vault-contract';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { isTokenOf } from './cli-token.ts';
import {
  activeSessionExists,
  type CommittedPairingRedemption,
  commitPairingRedemption,
  findApprovedPairingForRedeem,
} from './db/device-pairing.ts';
import type { RuntimeEnv } from './env.ts';
import { clientIpKey } from './rate-limit.ts';

const notFound = (): never => {
  throw new APIError('NOT_FOUND', {
    message: 'Pairing not found or expired',
    code: 'NOT_FOUND',
  });
};

/**
 * Better Auth plugin exposing `POST /api/auth/device-pairing/redeem` so a newly paired browser
 * receives a real Better Auth session cookie whose `createdAt` inherits the approving session's
 * start time (no daisy-chaining freshness past the original login). Adds no Better Auth tables.
 */
export const devicePairingPlugin = (env: RuntimeEnv): BetterAuthPlugin => ({
  id: 'device-pairing',
  endpoints: {
    redeemDevicePairing: createAuthEndpoint(
      '/device-pairing/redeem',
      {
        method: 'POST',
        requireHeaders: true,
      },
      async ctx => {
        const { success } = await env.PAIRING_RATE_LIMIT.limit({
          key: `ip:${clientIpKey(ctx.headers ?? new Headers())}`,
        });
        if (!success) {
          throw new APIError('TOO_MANY_REQUESTS', {
            message: 'Rate limit exceeded',
            code: 'RATE_LIMITED',
          });
        }

        const parsed = RedeemPairingRequestSchema.safeParse(ctx.body);
        if (!parsed.success) {
          throw new APIError('BAD_REQUEST', {
            message: 'Invalid pairing redeem payload',
            code: 'BAD_REQUEST',
          });
        }

        const { pairingId, pollToken } = parsed.data;
        const now = Date.now();
        const nowIso = Temporal.Instant.fromEpochMilliseconds(now).toString({
          fractionalSecondDigits: 3,
        });

        const row = await findApprovedPairingForRedeem(env.DB, pairingId);
        if (
          row === null ||
          row.status !== 'approved' ||
          row.poll_token_hash === null ||
          row.redeem_expires_at === null ||
          row.redeem_expires_at <= now ||
          row.user_id === null ||
          row.approver_session_id === null ||
          row.approver_session_created_at === null ||
          row.expected_vault_mode === null ||
          row.expected_vault_created_at === null ||
          row.expected_vault_updated_at === null ||
          row.expected_vault_unlock_version === null ||
          row.ephemeral_public_key === null ||
          row.wrapped_dek === null ||
          !(await isTokenOf(pollToken, row.poll_token_hash))
        ) {
          return notFound();
        }

        const [hasApproverSession, user] = await Promise.all([
          activeSessionExists(env.DB, {
            sessionId: row.approver_session_id,
            userId: row.user_id,
            nowIso,
          }),
          ctx.context.internalAdapter.findUserById(row.user_id),
        ]);
        if (!hasApproverSession || user === null) return notFound();

        // biome-ignore lint/plugin/no-date: Better Auth session fields are Date instances.
        const inheritedCreatedAt = new Date(row.approver_session_created_at);
        const provisional = await ctx.context.internalAdapter.createSession(
          row.user_id,
          false,
          { createdAt: inheritedCreatedAt },
          true,
        );
        if (!provisional) {
          throw new APIError('INTERNAL_SERVER_ERROR', {
            message: 'Failed to create paired session',
            code: 'INTERNAL_ERROR',
          });
        }

        let committed: CommittedPairingRedemption | null;
        try {
          committed = await commitPairingRedemption(env.DB, {
            id: pairingId,
            pollTokenHash: row.poll_token_hash,
            now,
            nowIso,
            approverSessionId: row.approver_session_id,
            approverSessionCreatedAt: row.approver_session_created_at,
            provisionalSessionId: provisional.id,
            userId: row.user_id,
            expectedVaultMode: row.expected_vault_mode,
            expectedVaultCreatedAt: row.expected_vault_created_at,
            expectedVaultUpdatedAt: row.expected_vault_updated_at,
            expectedVaultUnlockVersion: row.expected_vault_unlock_version,
          });
        } catch (err) {
          await env.DB.prepare('DELETE FROM session WHERE id = ?')
            .bind(provisional.id)
            .run()
            .catch(() => {});
          throw err;
        }
        if (committed === null) {
          await env.DB.prepare('DELETE FROM session WHERE id = ?').bind(provisional.id).run();
          return notFound();
        }

        await setSessionCookie(ctx, {
          session: { ...provisional, createdAt: inheritedCreatedAt },
          user,
        });
        return ctx.json(
          RedeemPairingResponseSchema.parse({
            userId: user.id,
            email: user.email,
            direction: committed.direction,
            mode: committed.mode,
            vaultCreatedAt: committed.vaultCreatedAt,
            vaultUpdatedAt: committed.vaultUpdatedAt,
            unlockVersion: committed.unlockVersion,
            ephemeralPublicKey: committed.ephemeralPublicKey,
            wrappedDek: committed.wrappedDek,
          }),
        );
      },
    ),
  },
});
