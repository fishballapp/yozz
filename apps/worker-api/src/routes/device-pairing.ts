import { PAIRING_REDEEM_TTL_MS, PAIRING_TTL_MS } from '@yozz.app/vault-contract/constants';
import {
  ApprovePairingRequestSchema,
  type ApproverPairingStatusResponse,
  ClaimPairingRequestSchema,
  CreateFromNewDevicePairingRequestSchema,
  type PairingDirection,
  PairingIdBodySchema,
  PollPairingRequestSchema,
} from '@yozz.app/vault-contract/pairing';
import * as HttpRouter from 'effect/http/HttpRouter';
import { hashToken, isTokenOf, randomToken256 } from '../cli-token.ts';
import {
  activeSessionExists,
  hasActiveSession,
  PAIRING_GONE_MESSAGE,
} from '../db/device-pairing.ts';
import { isoUtc, sql } from '../db/sql.ts';
import {
  endpoint,
  type HandlerResult,
  type RouteContext,
  readJsonBody,
  rejectRequest,
  webHeaders,
} from '../http.ts';
import {
  type AuthSession,
  requireFreshSession,
  requireNamedSession,
  requireOrigin,
  SESSION_ENDED_MESSAGE,
  sessionCreatedAtMs,
} from '../http-auth.ts';
import { clientIpKey, requireRateLimit } from '../rate-limit.ts';

/*
 * Two directions link a new device: `from-unlocked`, where the unlocked browser shows the code and
 * the new device claims it, and `from-new-device`, where the new device shows it. Every route is a
 * POST with the pairing id in the body, so it stays out of URLs.
 */

/** On approve: 5 minutes left for the new device to save a passkey, which needs a fresh session. */
const APPROVE_FRESH_FOR_SECONDS = 300;
/** On create: the 3-minute slot and the 1-minute redeem as well, so it cannot age out mid-flow. */
const CREATE_FRESH_FOR_SECONDS =
  (PAIRING_TTL_MS + PAIRING_REDEEM_TTL_MS) / 1000 + APPROVE_FRESH_FOR_SECONDS;

type PairingStatus = 'awaiting_peer' | 'claimed' | 'approved' | 'rejected';
type ApproverPairingRow = {
  direction: PairingDirection;
  status: PairingStatus;
  userId: string | null;
  approverSessionId: string | null;
  devicePublicKey: string | null;
  expiresAt: number;
  redeemExpiresAt: number | null;
};
type PolledPairingRow = {
  status: PairingStatus;
  pollTokenHash: string | null;
  expiresAt: number;
  redeemExpiresAt: number | null;
};

/** The device's own clock may be wrong, so it counts down from `expiresInMs`. */
const expiryOf = (expiresAt: number, now: number) => ({
  expiresAt,
  expiresInMs: Math.max(0, expiresAt - now),
});

/** An approved pairing lives until its redeem window closes, any other until its slot does. */
const deadlineOf = ({
  status,
  expiresAt,
  redeemExpiresAt,
}: Pick<PolledPairingRow, 'status' | 'expiresAt' | 'redeemExpiresAt'>) =>
  status === 'approved' ? redeemExpiresAt : expiresAt;

/** Expired slots go a bounded few at a time, whenever a new one is made. */
const deleteExpiredPairings = (now: number) => sql`
  DELETE FROM device_pairing
  WHERE id IN (SELECT id FROM device_pairing WHERE cleanup_at <= ${now} LIMIT 50)`;

/** The slots a session may settle: its own, or one a new device opened that nobody has taken. */
const isSettleableBy = ({ userId, sessionId }: Record<'userId' | 'sessionId', string>) =>
  sql`(
    (direction = 'from-new-device' AND user_id IS NULL)
    OR (direction = 'from-unlocked' AND user_id = ${userId} AND approver_session_id = ${sessionId})
  )`;

/** What a session may see of a slot; `null` where it is gone, or not this session's to see. */
const approverStatusOf = (
  pairing: ApproverPairingRow,
  { userId, sessionId, now }: { userId: string; sessionId: string; now: number },
): ApproverPairingStatusResponse | null => {
  const { direction, status, devicePublicKey, expiresAt } = pairing;
  const deadline = deadlineOf(pairing);
  if (deadline === null || deadline <= now) return null;
  const expiry = { expiresAt, expiresInMs: deadline - now };
  const isOwn = pairing.userId === userId && pairing.approverSessionId === sessionId;

  if (status === 'claimed') {
    const isVisible = direction === 'from-unlocked' ? isOwn : pairing.userId === null;
    return isVisible && devicePublicKey ? { status, direction, devicePublicKey, ...expiry } : null;
  }
  if (!isOwn) return null;
  if (status === 'approved') return { status, direction, ...expiry };
  return direction === 'from-unlocked' ? { status, direction, ...expiry } : null;
};

/** A route for an unlocked browser: the app's own origin, then a session for the named account. */
const approverEndpoint = (
  path: HttpRouter.PathInput,
  handler: (context: RouteContext, authSession: AuthSession) => Promise<HandlerResult>,
  { freshForSeconds }: { freshForSeconds?: number } = {},
) =>
  endpoint('POST', path, async context => {
    requireOrigin(context);
    const authSession = await requireNamedSession(context);
    if (freshForSeconds !== undefined) {
      requireFreshSession(context, authSession.session, freshForSeconds);
    }
    return handler(context, authSession);
  });

/** A route for a device with no session yet: the app's own origin, then a budget per client IP. */
const newDeviceEndpoint = (
  path: HttpRouter.PathInput,
  budget: { binding: 'PAIRING_RATE_LIMIT' | 'PAIRING_POLL_RATE_LIMIT'; keyPrefix: string },
  handler: (context: RouteContext) => Promise<HandlerResult>,
) =>
  endpoint('POST', path, async context => {
    requireOrigin(context);
    await requireRateLimit(
      context.env[budget.binding],
      `${budget.keyPrefix}:${clientIpKey(webHeaders(context.request))}`,
    );
    return handler(context);
  });

/** Shared with redeeming, in `device-pairing-plugin.ts`. */
const PAIRING_BUDGET = { binding: 'PAIRING_RATE_LIMIT', keyPrefix: 'ip' } as const;
const POLL_BUDGET = { binding: 'PAIRING_POLL_RATE_LIMIT', keyPrefix: 'poll' } as const;

export const ApproverPairingRoutes = HttpRouter.addAll([
  /** Opens a `from-unlocked` slot bound to this user and session. */
  approverEndpoint(
    '/api/v1/vault/pairings',
    async ({ env, database, now }, { user, session }) => {
      await requireRateLimit(env.PAIRING_RATE_LIMIT, `user:${user.id}`);
      const activeSession = { sessionId: session.id, userId: user.id, now };
      const pairingId = randomToken256();
      const expiresAt = now + PAIRING_TTL_MS;
      const [, inserted] = await database.batch([
        deleteExpiredPairings(now),
        sql`
          INSERT INTO device_pairing
            (id, direction, status, user_id, approver_session_id, created_at, expires_at, cleanup_at)
          SELECT ${pairingId}, 'from-unlocked', 'awaiting_peer', ${user.id}, ${session.id}, ${now},
            ${expiresAt}, ${expiresAt}
          WHERE ${activeSessionExists(activeSession)}
            AND EXISTS (SELECT 1 FROM vault_account WHERE user_id = ${user.id})`,
      ]);
      if (inserted?.meta.changes === 1) return { pairingId, ...expiryOf(expiresAt, now) };

      if (!(await hasActiveSession(database, activeSession))) {
        rejectRequest(401, SESSION_ENDED_MESSAGE);
      }
      rejectRequest(409, 'This account has no vault to open');
    },
    { freshForSeconds: CREATE_FRESH_FOR_SECONDS },
  ),

  approverEndpoint(
    '/api/v1/vault/pairings/status',
    async ({ request, database, now }, { user, session }) => {
      const { pairingId } = await readJsonBody(
        request,
        PairingIdBodySchema,
        'pairing status request',
      );
      const pairing = await database.one<ApproverPairingRow>`
        SELECT direction, status, user_id AS userId, approver_session_id AS approverSessionId,
          device_public_key AS devicePublicKey, expires_at AS expiresAt,
          redeem_expires_at AS redeemExpiresAt
        FROM device_pairing WHERE id = ${pairingId}`;
      const status =
        pairing && approverStatusOf(pairing, { userId: user.id, sessionId: session.id, now });
      if (!status) rejectRequest(404, PAIRING_GONE_MESSAGE);
      return status;
    },
  ),

  /**
   * Hands over the DEK rewrapped to the new device's key, while the approver's session is live and
   * the vault is still the generation it unlocked. `updated_at` is captured in the same statement,
   * so redemption guards on the exact vault that was approved.
   */
  approverEndpoint(
    '/api/v1/vault/pairings/approve',
    async ({ request, database, now }, { user, session }) => {
      const {
        pairingId,
        devicePublicKey,
        ephemeralPublicKey,
        wrappedDek,
        vaultMode,
        vaultCreatedAt,
        vaultUnlockVersion,
      } = await readJsonBody(request, ApprovePairingRequestSchema, 'pairing approval');
      const approver = { sessionId: session.id, userId: user.id };
      const redeemExpiresAt = now + PAIRING_REDEEM_TTL_MS;
      const isApprovedVault = sql`user_id = ${user.id} AND unlock_mode = ${vaultMode}
        AND created_at = ${vaultCreatedAt} AND unlock_version = ${vaultUnlockVersion}`;
      const approvedCount = await database.run`
        UPDATE device_pairing SET
          status = 'approved',
          user_id = ${user.id},
          approver_session_id = ${session.id},
          approver_session_created_at = ${isoUtc(sessionCreatedAtMs(session))},
          expected_vault_mode = ${vaultMode},
          expected_vault_created_at = ${vaultCreatedAt},
          expected_vault_updated_at = (
            SELECT updated_at FROM vault_account WHERE ${isApprovedVault}
          ),
          expected_vault_unlock_version = ${vaultUnlockVersion},
          ephemeral_public_key = ${ephemeralPublicKey},
          wrapped_dek = ${wrappedDek},
          redeem_expires_at = ${redeemExpiresAt},
          cleanup_at = ${redeemExpiresAt}
        WHERE id = ${pairingId} AND status = 'claimed' AND device_public_key = ${devicePublicKey}
          AND expires_at > ${now}
          AND ${isSettleableBy(approver)}
          AND ${activeSessionExists({ ...approver, now })}
          AND EXISTS (SELECT 1 FROM vault_account WHERE ${isApprovedVault})`;
      if (approvedCount === 1) return;

      if (!(await hasActiveSession(database, { ...approver, now }))) {
        rejectRequest(401, SESSION_ENDED_MESSAGE);
      }
      if (!(await database.has`SELECT 1 FROM vault_account WHERE ${isApprovedVault}`)) {
        rejectRequest(409, 'Your vault changed since this page opened; reload and try again');
      }
      rejectRequest(404, PAIRING_GONE_MESSAGE);
    },
    { freshForSeconds: APPROVE_FRESH_FOR_SECONDS },
  ),

  approverEndpoint(
    '/api/v1/vault/pairings/reject',
    async ({ request, database, now }, { user, session }) => {
      const { pairingId } = await readJsonBody(request, PairingIdBodySchema, 'pairing rejection');
      const rejectedCount = await database.run`
        UPDATE device_pairing SET status = 'rejected'
        WHERE id = ${pairingId} AND status = 'claimed' AND expires_at > ${now}
          AND ${isSettleableBy({ userId: user.id, sessionId: session.id })}`;
      if (rejectedCount !== 1) rejectRequest(404, PAIRING_GONE_MESSAGE);
    },
  ),

  /** The creator withdrawing its own `from-unlocked` slot before it settles. */
  approverEndpoint(
    '/api/v1/vault/pairings/cancel',
    async ({ request, database }, { user, session }) => {
      const { pairingId } = await readJsonBody(
        request,
        PairingIdBodySchema,
        'pairing cancellation',
      );
      const cancelledCount = await database.run`
        DELETE FROM device_pairing
        WHERE id = ${pairingId} AND direction = 'from-unlocked' AND user_id = ${user.id}
          AND approver_session_id = ${session.id} AND status IN ('awaiting_peer', 'claimed')`;
      if (cancelledCount !== 1) rejectRequest(404, 'Pairing not found or already settled');
    },
  ),
]);

/** Redeeming an approved pairing sets a session cookie, so it is Better Auth's (`device-pairing-plugin.ts`). */
export const NewDevicePairingRoutes = HttpRouter.addAll([
  /** Opens a `from-new-device` slot holding only the device's public key and its token's hash. */
  newDeviceEndpoint('/api/v1/pairings', PAIRING_BUDGET, async ({ request, database, now }) => {
    const { devicePublicKey } = await readJsonBody(
      request,
      CreateFromNewDevicePairingRequestSchema,
      'pairing creation',
    );
    const pairingId = randomToken256();
    const pollToken = randomToken256();
    const pollTokenHash = await hashToken(pollToken);
    const expiresAt = now + PAIRING_TTL_MS;
    await database.batch([
      deleteExpiredPairings(now),
      sql`
        INSERT INTO device_pairing
          (id, direction, status, device_public_key, poll_token_hash, created_at, expires_at, cleanup_at)
        VALUES (${pairingId}, 'from-new-device', 'claimed', ${devicePublicKey}, ${pollTokenHash},
          ${now}, ${expiresAt}, ${expiresAt})`,
    ]);
    return { pairingId, pollToken, ...expiryOf(expiresAt, now) };
  }),

  /** Binds the device to a `from-unlocked` slot; one device wins, and gets its poll token once. */
  newDeviceEndpoint(
    '/api/v1/pairings/claim',
    PAIRING_BUDGET,
    async ({ request, database, now }) => {
      const { pairingId, devicePublicKey } = await readJsonBody(
        request,
        ClaimPairingRequestSchema,
        'pairing claim',
      );
      const pollToken = randomToken256();
      const pollTokenHash = await hashToken(pollToken);
      const expiresAt = await database.value<number>`
        UPDATE device_pairing SET status = 'claimed', device_public_key = ${devicePublicKey},
          poll_token_hash = ${pollTokenHash}
        WHERE id = ${pairingId} AND direction = 'from-unlocked' AND status = 'awaiting_peer'
          AND expires_at > ${now}
        RETURNING expires_at`;
      if (expiresAt === null) rejectRequest(404, PAIRING_GONE_MESSAGE);
      return { pollToken, ...expiryOf(expiresAt, now) };
    },
  ),

  newDeviceEndpoint('/api/v1/pairings/poll', POLL_BUDGET, async ({ request, database, now }) => {
    const { pairingId, pollToken } = await readJsonBody(
      request,
      PollPairingRequestSchema,
      'pairing poll',
    );
    const pairing = await database.one<PolledPairingRow>`
      SELECT status, poll_token_hash AS pollTokenHash, expires_at AS expiresAt,
        redeem_expires_at AS redeemExpiresAt
      FROM device_pairing WHERE id = ${pairingId}`;
    if (!pairing?.pollTokenHash || pairing.status === 'awaiting_peer') {
      rejectRequest(404, PAIRING_GONE_MESSAGE);
    }
    const deadline = deadlineOf(pairing);
    if (deadline === null || deadline <= now) rejectRequest(404, PAIRING_GONE_MESSAGE);
    if (!(await isTokenOf(pollToken, pairing.pollTokenHash))) {
      rejectRequest(404, PAIRING_GONE_MESSAGE);
    }
    return { status: pairing.status };
  }),
]);
