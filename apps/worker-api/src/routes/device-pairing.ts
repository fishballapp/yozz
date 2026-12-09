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
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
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
import {
  ApiHttpError,
  dieOnReject,
  readJsonBody,
  requireNamedSession,
  requireOrigin,
  requirePairingApproveFreshSession,
  requirePairingCreateFreshSession,
  sessionCreatedAtMs,
  WorkerEnv,
} from '../http.ts';
import { clientIpKey } from '../rate-limit.ts';

const isoUtc = (epochMs: number): string =>
  Temporal.Instant.fromEpochMilliseconds(epochMs).toString({ fractionalSecondDigits: 3 });

const pairingGone = new ApiHttpError({
  status: 404,
  code: 'NOT_FOUND',
  message: 'Pairing not found or expired',
});

/** Spends one of `binding`'s requests for `key`, refusing the request once they are spent. */
const requireRateLimit = Effect.fn(function* (binding: RateLimit, key: string) {
  const { success } = yield* dieOnReject(() => binding.limit({ key }));
  if (!success) {
    return yield* new ApiHttpError({
      status: 429,
      code: 'RATE_LIMITED',
      message: 'Rate limit exceeded',
    });
  }
});

/** The connecting client's rate-limit bucket (`rate-limit.ts`). */
const clientIp = Effect.map(HttpServerRequest.HttpServerRequest, ({ headers }) =>
  clientIpKey(new Headers(headers)),
);

/** Every approver route: the app's own origin, then a session for the named account. */
const requireApprover = Effect.gen(function* () {
  yield* requireOrigin;
  return yield* requireNamedSession;
});

/** Authenticated approver routes under `/api/v1/vault/pairings`. */
export const ApproverPairingsRoutes = HttpRouter.addAll([
  /** Direction A create: starts an `awaiting_peer` slot bound to this user and session. */
  HttpRouter.route(
    'POST',
    '/api/v1/vault/pairings',
    Effect.gen(function* () {
      const { user, session } = yield* requireApprover;
      yield* requirePairingCreateFreshSession(session);
      const userId = user.id;
      const sessionId = session.id;

      const env = yield* WorkerEnv;
      yield* requireRateLimit(env.PAIRING_RATE_LIMIT, `user:${userId}`);

      const now = yield* Clock.currentTimeMillis;
      const pairingId = randomToken256();
      const expiresAt = now + PAIRING_TTL_MS;
      const nowIso = isoUtc(now);
      const isCreated = yield* dieOnReject(() =>
        createFromUnlockedPairing(env.DB, {
          id: pairingId,
          userId,
          sessionId,
          now,
          nowIso,
          expiresAt,
        }),
      );
      if (isCreated) {
        return HttpServerResponse.jsonUnsafe(
          CreateFromUnlockedPairingResponseSchema.parse({
            pairingId,
            expiresAt,
            expiresInMs: Math.max(0, expiresAt - now),
          }),
        );
      }

      if (!(yield* dieOnReject(() => activeSessionExists(env.DB, { sessionId, userId, nowIso })))) {
        return yield* new ApiHttpError({
          status: 401,
          code: 'UNAUTHORIZED',
          message: 'This session ended while the change was being made',
        });
      }
      return yield* new ApiHttpError({
        status: 409,
        code: 'CONFLICT',
        message: 'This account has no vault to open',
      });
    }),
  ),
  /** Checks status for own Direction A slot or liveness for a Direction B slot; pairingId stays out of URLs. */
  HttpRouter.route(
    'POST',
    '/api/v1/vault/pairings/status',
    Effect.gen(function* () {
      const { user, session } = yield* requireApprover;
      const { pairingId } = yield* readJsonBody(PairingIdBodySchema, 'pairing status request');

      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      const status = yield* dieOnReject(() =>
        getPairingForApprover(env.DB, {
          id: pairingId,
          userId: user.id,
          sessionId: session.id,
          now,
        }),
      );
      if (status === null) return yield* pairingGone;
      return HttpServerResponse.jsonUnsafe(ApproverPairingStatusResponseSchema.parse(status));
    }),
  ),
  /** Approves a claimed Direction A or Direction B slot with the DEK rewrapped to the new device's key. */
  HttpRouter.route(
    'POST',
    '/api/v1/vault/pairings/approve',
    Effect.gen(function* () {
      const { user, session } = yield* requireApprover;
      yield* requirePairingApproveFreshSession(session);
      const body = yield* readJsonBody(ApprovePairingRequestSchema, 'pairing approval');

      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      const outcome = yield* dieOnReject(() =>
        approvePairing(env.DB, {
          id: body.pairingId,
          userId: user.id,
          sessionId: session.id,
          approverSessionCreatedAt: isoUtc(sessionCreatedAtMs(session)),
          devicePublicKey: body.devicePublicKey,
          ephemeralPublicKey: body.ephemeralPublicKey,
          wrappedDek: body.wrappedDek,
          vaultMode: body.vaultMode,
          vaultCreatedAt: body.vaultCreatedAt,
          vaultUnlockVersion: body.vaultUnlockVersion,
          now,
          nowIso: isoUtc(now),
          redeemExpiresAt: now + PAIRING_REDEEM_TTL_MS,
        }),
      );
      if (outcome === 'approved') return HttpServerResponse.jsonUnsafe({ ok: true });
      if (outcome === 'session_gone') {
        return yield* new ApiHttpError({
          status: 401,
          code: 'UNAUTHORIZED',
          message: 'This session ended while the change was being made',
        });
      }
      if (outcome === 'vault_changed') {
        return yield* new ApiHttpError({
          status: 409,
          code: 'CONFLICT',
          message: 'Your vault changed since this page opened; reload and try again',
        });
      }
      return yield* pairingGone;
    }),
  ),
  /** Denies a claimed Direction A (own session) or Direction B (anonymous) pairing slot. */
  HttpRouter.route(
    'POST',
    '/api/v1/vault/pairings/reject',
    Effect.gen(function* () {
      const { user, session } = yield* requireApprover;
      const { pairingId } = yield* readJsonBody(PairingIdBodySchema, 'pairing rejection');

      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      const isRejected = yield* dieOnReject(() =>
        rejectPairing(env.DB, { id: pairingId, userId: user.id, sessionId: session.id, now }),
      );
      if (!isRejected) return yield* pairingGone;
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
  /** Cancels the creator's own Direction A slot before settlement. */
  HttpRouter.route(
    'POST',
    '/api/v1/vault/pairings/cancel',
    Effect.gen(function* () {
      const { user, session } = yield* requireApprover;
      const { pairingId } = yield* readJsonBody(PairingIdBodySchema, 'pairing cancellation');

      const env = yield* WorkerEnv;
      const isCancelled = yield* dieOnReject(() =>
        cancelPairing(env.DB, { id: pairingId, userId: user.id, sessionId: session.id }),
      );
      if (!isCancelled) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'Pairing not found or already settled',
        });
      }
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
]);

/** Unauthenticated new-device routes under `/api/v1/pairings`; pairingId never appears in URL paths. */
export const PublicPairingsRoutes = HttpRouter.addAll([
  /** Direction B create: anonymous slot holding only the new device's public key and poll token hash. */
  HttpRouter.route(
    'POST',
    '/api/v1/pairings',
    Effect.gen(function* () {
      yield* requireOrigin;
      const env = yield* WorkerEnv;
      yield* requireRateLimit(env.PAIRING_RATE_LIMIT, `ip:${yield* clientIp}`);
      const { devicePublicKey } = yield* readJsonBody(
        CreateFromNewDevicePairingRequestSchema,
        'pairing creation',
      );

      const now = yield* Clock.currentTimeMillis;
      const pairingId = randomToken256();
      const pollToken = randomToken256();
      const expiresAt = now + PAIRING_TTL_MS;
      const pollTokenHash = yield* dieOnReject(() => hashToken(pollToken));
      yield* dieOnReject(() =>
        createFromNewDevicePairing(env.DB, {
          id: pairingId,
          devicePublicKey,
          pollTokenHash,
          now,
          expiresAt,
        }),
      );
      return HttpServerResponse.jsonUnsafe(
        CreateFromNewDevicePairingResponseSchema.parse({
          pairingId,
          pollToken,
          expiresAt,
          expiresInMs: Math.max(0, expiresAt - now),
        }),
      );
    }),
  ),
  /** Direction A claim: atomically binds the new device's public key and returns a poll token once. */
  HttpRouter.route(
    'POST',
    '/api/v1/pairings/claim',
    Effect.gen(function* () {
      yield* requireOrigin;
      const env = yield* WorkerEnv;
      yield* requireRateLimit(env.PAIRING_RATE_LIMIT, `ip:${yield* clientIp}`);
      const { pairingId, devicePublicKey } = yield* readJsonBody(
        ClaimPairingRequestSchema,
        'pairing claim',
      );

      const now = yield* Clock.currentTimeMillis;
      const pollToken = randomToken256();
      const pollTokenHash = yield* dieOnReject(() => hashToken(pollToken));
      const claimed = yield* dieOnReject(() =>
        claimFromUnlockedPairing(env.DB, { id: pairingId, devicePublicKey, pollTokenHash, now }),
      );
      if (claimed === null) return yield* pairingGone;
      return HttpServerResponse.jsonUnsafe(
        ClaimPairingResponseSchema.parse({
          pollToken,
          expiresAt: claimed.expiresAt,
          expiresInMs: Math.max(0, claimed.expiresAt - now),
        }),
      );
    }),
  ),
  /** New-device status poll, authenticated by the per-claim `pollToken` compared in constant time. */
  HttpRouter.route(
    'POST',
    '/api/v1/pairings/poll',
    Effect.gen(function* () {
      yield* requireOrigin;
      const env = yield* WorkerEnv;
      yield* requireRateLimit(env.PAIRING_POLL_RATE_LIMIT, `poll:${yield* clientIp}`);
      const { pairingId, pollToken } = yield* readJsonBody(
        PollPairingRequestSchema,
        'pairing poll',
      );

      const row = yield* dieOnReject(() => findPairingForPoll(env.DB, pairingId));
      if (row === null || row.status === 'awaiting_peer' || row.poll_token_hash === null) {
        return yield* pairingGone;
      }
      const pollTokenHash = row.poll_token_hash;
      if (!(yield* dieOnReject(() => isTokenOf(pollToken, pollTokenHash)))) {
        return yield* pairingGone;
      }

      const now = yield* Clock.currentTimeMillis;
      const isExpired =
        row.status === 'approved'
          ? row.redeem_expires_at === null || row.redeem_expires_at <= now
          : row.expires_at <= now;
      if (isExpired) return yield* pairingGone;
      return HttpServerResponse.jsonUnsafe(PollPairingResponseSchema.parse({ status: row.status }));
    }),
  ),
]);
