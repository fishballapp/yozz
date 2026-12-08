import {
  ApprovePairingRequestSchema,
  ApproverPairingStatusResponseSchema,
  ClaimPairingRequestSchema,
  ClaimPairingResponseSchema,
  CreateFromNewDevicePairingRequestSchema,
  CreateFromNewDevicePairingResponseSchema,
  CreateFromUnlockedPairingResponseSchema,
  PAIRING_REDEEM_TTL_MS,
  PAIRING_TTL_MS,
  PairingIdBodySchema,
  PollPairingRequestSchema,
  PollPairingResponseSchema,
} from '@yozz.app/vault-contract';
import { Hono } from 'hono';
import { hashToken, isTokenOf, randomToken256 } from '../cli-token.ts';
import {
  activeSessionExists,
  approvePairing,
  cancelPairing,
  claimFromUnlockedPairing,
  createFromNewDevicePairing,
  createFromUnlockedPairing,
  findPairingForPoll,
  getPairingForApprover,
  rejectPairing,
} from '../db/device-pairing.ts';
import type { RuntimeEnv } from '../env.ts';
import {
  type AppEnv,
  apiError,
  readJsonBody,
  requireNamedAccount,
  requireOrigin,
  requirePairingApproveFreshSession,
  requirePairingCreateFreshSession,
  requireSession,
} from '../http.ts';
import { clientIpKey } from '../rate-limit.ts';

const isoUtc = (epochMs: number): string =>
  Temporal.Instant.fromEpochMilliseconds(epochMs).toString({ fractionalSecondDigits: 3 });

/** Authenticated approver routes under `/api/v1/vault/pairings`. */
export const approverPairingsRoute = new Hono<AppEnv>()
  .use('*', requireOrigin, requireSession, requireNamedAccount)
  /** Direction A create: starts an `awaiting_peer` slot bound to this user and session. */
  .post('/', requirePairingCreateFreshSession, async c => {
    const userId = c.get('user').id;
    const sessionId = c.get('session').id;

    const { success } = await c.env.PAIRING_RATE_LIMIT.limit({ key: `user:${userId}` });
    if (!success) {
      return apiError(c, 429, 'RATE_LIMITED', 'Rate limit exceeded');
    }

    const now = Date.now();
    const pairingId = randomToken256();
    const expiresAt = now + PAIRING_TTL_MS;
    const nowIso = isoUtc(now);
    const isCreated = await createFromUnlockedPairing(c.env.DB, {
      id: pairingId,
      userId,
      sessionId,
      now,
      nowIso,
      expiresAt,
    });
    if (isCreated) {
      return c.json(
        CreateFromUnlockedPairingResponseSchema.parse({
          pairingId,
          expiresAt,
          expiresInMs: Math.max(0, expiresAt - now),
        }),
        200,
      );
    }

    if (!(await activeSessionExists(c.env.DB, { sessionId, userId, nowIso }))) {
      return apiError(c, 401, 'UNAUTHORIZED', 'This session ended while the change was being made');
    }
    return apiError(c, 409, 'CONFLICT', 'This account has no vault to open');
  })
  /** Checks status for own Direction A slot or liveness for a Direction B slot; pairingId stays out of URLs. */
  .post('/status', async c => {
    const body = await readJsonBody(c, PairingIdBodySchema, 'pairing status request');
    if (!body.ok) return body.response;

    const status = await getPairingForApprover(c.env.DB, {
      id: body.data.pairingId,
      userId: c.get('user').id,
      sessionId: c.get('session').id,
      now: Date.now(),
    });
    if (status === null) {
      return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or expired');
    }
    return c.json(ApproverPairingStatusResponseSchema.parse(status), 200);
  })
  /** Approves a claimed Direction A or Direction B slot with the DEK rewrapped to the new device's key. */
  .post('/approve', requirePairingApproveFreshSession, async c => {
    const body = await readJsonBody(c, ApprovePairingRequestSchema, 'pairing approval');
    if (!body.ok) return body.response;

    const now = Date.now();
    const session = c.get('session');
    const userId = c.get('user').id;
    // biome-ignore lint/plugin/no-date: Better Auth types session.createdAt as Date.
    const approverSessionCreatedAt = isoUtc(new Date(session.createdAt).getTime());

    const outcome = await approvePairing(c.env.DB, {
      id: body.data.pairingId,
      userId,
      sessionId: session.id,
      approverSessionCreatedAt,
      devicePublicKey: body.data.devicePublicKey,
      ephemeralPublicKey: body.data.ephemeralPublicKey,
      wrappedDek: body.data.wrappedDek,
      vaultMode: body.data.vaultMode,
      vaultCreatedAt: body.data.vaultCreatedAt,
      vaultUnlockVersion: body.data.vaultUnlockVersion,
      now,
      nowIso: isoUtc(now),
      redeemExpiresAt: now + PAIRING_REDEEM_TTL_MS,
    });
    if (outcome === 'approved') return c.json({ ok: true as const }, 200);
    if (outcome === 'session_gone') {
      return apiError(c, 401, 'UNAUTHORIZED', 'This session ended while the change was being made');
    }
    if (outcome === 'vault_changed') {
      return apiError(
        c,
        409,
        'CONFLICT',
        'Your vault changed since this page opened; reload and try again',
      );
    }
    return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or expired');
  })
  /** Denies a claimed Direction A (own session) or Direction B (anonymous) pairing slot. */
  .post('/reject', async c => {
    const body = await readJsonBody(c, PairingIdBodySchema, 'pairing rejection');
    if (!body.ok) return body.response;

    const isRejected = await rejectPairing(c.env.DB, {
      id: body.data.pairingId,
      userId: c.get('user').id,
      sessionId: c.get('session').id,
      now: Date.now(),
    });
    if (!isRejected) {
      return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or expired');
    }
    return c.json({ ok: true as const }, 200);
  })
  /** Cancels the creator's own Direction A slot before settlement. */
  .post('/cancel', async c => {
    const body = await readJsonBody(c, PairingIdBodySchema, 'pairing cancellation');
    if (!body.ok) return body.response;

    const isCancelled = await cancelPairing(c.env.DB, {
      id: body.data.pairingId,
      userId: c.get('user').id,
      sessionId: c.get('session').id,
    });
    if (!isCancelled) {
      return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or already settled');
    }
    return c.json({ ok: true as const }, 200);
  });

/** Unauthenticated new-device routes under `/api/v1/pairings`; pairingId never appears in URL paths. */
export const publicPairingsRoute = new Hono<{ Bindings: RuntimeEnv }>()
  .use('*', requireOrigin)
  /** Direction B create: anonymous slot holding only the new device's public key and poll token hash. */
  .post('/', async c => {
    const { success } = await c.env.PAIRING_RATE_LIMIT.limit({
      key: `ip:${clientIpKey(c.req.raw.headers)}`,
    });
    if (!success) {
      return apiError(c, 429, 'RATE_LIMITED', 'Rate limit exceeded');
    }

    const body = await readJsonBody(c, CreateFromNewDevicePairingRequestSchema, 'pairing creation');
    if (!body.ok) return body.response;

    const now = Date.now();
    const pairingId = randomToken256();
    const pollToken = randomToken256();
    const expiresAt = now + PAIRING_TTL_MS;
    await createFromNewDevicePairing(c.env.DB, {
      id: pairingId,
      devicePublicKey: body.data.devicePublicKey,
      pollTokenHash: await hashToken(pollToken),
      now,
      expiresAt,
    });
    return c.json(
      CreateFromNewDevicePairingResponseSchema.parse({
        pairingId,
        pollToken,
        expiresAt,
        expiresInMs: Math.max(0, expiresAt - now),
      }),
      200,
    );
  })
  /** Direction A claim: atomically binds the new device's public key and returns a poll token once. */
  .post('/claim', async c => {
    const { success } = await c.env.PAIRING_RATE_LIMIT.limit({
      key: `ip:${clientIpKey(c.req.raw.headers)}`,
    });
    if (!success) {
      return apiError(c, 429, 'RATE_LIMITED', 'Rate limit exceeded');
    }

    const body = await readJsonBody(c, ClaimPairingRequestSchema, 'pairing claim');
    if (!body.ok) return body.response;

    const now = Date.now();
    const pollToken = randomToken256();
    const claimed = await claimFromUnlockedPairing(c.env.DB, {
      id: body.data.pairingId,
      devicePublicKey: body.data.devicePublicKey,
      pollTokenHash: await hashToken(pollToken),
      now,
    });
    if (claimed === null) {
      return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or expired');
    }
    return c.json(
      ClaimPairingResponseSchema.parse({
        pollToken,
        expiresAt: claimed.expiresAt,
        expiresInMs: Math.max(0, claimed.expiresAt - now),
      }),
      200,
    );
  })
  /** New-device status poll, authenticated by the per-claim `pollToken` compared in constant time. */
  .post('/poll', async c => {
    const { success } = await c.env.PAIRING_POLL_RATE_LIMIT.limit({
      key: `poll:${clientIpKey(c.req.raw.headers)}`,
    });
    if (!success) {
      return apiError(c, 429, 'RATE_LIMITED', 'Rate limit exceeded');
    }

    const body = await readJsonBody(c, PollPairingRequestSchema, 'pairing poll');
    if (!body.ok) return body.response;

    const row = await findPairingForPoll(c.env.DB, body.data.pairingId);
    if (
      row === null ||
      row.status === 'awaiting_peer' ||
      row.poll_token_hash === null ||
      !(await isTokenOf(body.data.pollToken, row.poll_token_hash))
    ) {
      return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or expired');
    }

    const now = Date.now();
    const isExpired =
      row.status === 'approved'
        ? row.redeem_expires_at === null || row.redeem_expires_at <= now
        : row.expires_at <= now;
    if (isExpired) {
      return apiError(c, 404, 'NOT_FOUND', 'Pairing not found or expired');
    }
    return c.json(PollPairingResponseSchema.parse({ status: row.status }), 200);
  });
