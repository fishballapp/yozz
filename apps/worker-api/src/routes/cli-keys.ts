import {
  CliKeyIdSchema,
  CliKeyWrapResponseSchema,
  CreateCliKeyRequestSchema,
  CreateCliKeyResponseSchema,
  ListCliKeysResponseSchema,
} from '@yozz.app/vault-contract';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { mintCliToken } from '../cli-token.ts';
import { createCliKey, deleteCliKey, listCliKeys, useCliKey } from '../db/cli-keys.ts';
import { sessionExists } from '../db/unlock.ts';
import {
  ApiHttpError,
  dieOnReject,
  readJsonBody,
  requireCaller,
  requireCliKey,
  requireFreshCaller,
  requireFreshSession,
  requireNamedSession,
  WorkerEnv,
} from '../http.ts';

/** Each route states who may call it: the bearer reaches its own wrap and its own removal, nothing else here. */
export const CliKeysRoutes = HttpRouter.addAll([
  /** Approving a CLI: the DEK wrapped to its key. A fresh session, as adding a passkey needs. */
  HttpRouter.route(
    'POST',
    '/api/v1/vault/cli-keys',
    Effect.gen(function* () {
      const { user, session } = yield* requireNamedSession;
      yield* requireFreshSession(session);
      const body = yield* readJsonBody(CreateCliKeyRequestSchema, 'CLI key');

      const env = yield* WorkerEnv;
      const { keyId, token, tokenHash } = yield* dieOnReject(() => mintCliToken());
      const now = yield* Clock.currentTimeMillis;
      const isCreated = yield* dieOnReject(() =>
        createCliKey(env.DB, user.id, { ...body, keyId, tokenHash, sessionId: session.id, now }),
      );
      if (isCreated) {
        return HttpServerResponse.jsonUnsafe(CreateCliKeyResponseSchema.parse({ keyId, token }));
      }

      if (!(yield* dieOnReject(() => sessionExists(env.DB, session.id, user.id)))) {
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
  HttpRouter.route(
    'GET',
    '/api/v1/vault/cli-keys',
    Effect.gen(function* () {
      const { user } = yield* requireNamedSession;
      const env = yield* WorkerEnv;
      const keys = yield* dieOnReject(() => listCliKeys(env.DB, user.id));
      return HttpServerResponse.jsonUnsafe(ListCliKeysResponseSchema.parse({ keys }));
    }),
  ),
  /** Revoking from Settings (a fresh session), or `yozz logout` with the key's own bearer. */
  HttpRouter.route(
    'DELETE',
    '/api/v1/vault/cli-keys/:keyId',
    Effect.gen(function* () {
      const caller = yield* requireCaller;
      yield* requireFreshCaller(caller);
      const keyId = CliKeyIdSchema.safeParse((yield* HttpRouter.params).keyId);
      if (!keyId.success) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'CLI key not found',
        });
      }
      if (caller.kind === 'cli-key' && caller.keyId !== keyId.data) {
        return yield* new ApiHttpError({
          status: 403,
          code: 'FORBIDDEN',
          message: 'A CLI key can remove only itself',
        });
      }

      // Not theirs and not there look the same.
      const env = yield* WorkerEnv;
      if (!(yield* dieOnReject(() => deleteCliKey(env.DB, caller.userId, keyId.data)))) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'CLI key not found',
        });
      }
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
  /** What the CLI opens the vault with, on every run. */
  HttpRouter.route(
    'GET',
    '/api/v1/vault/cli-key',
    Effect.gen(function* () {
      const { userId, keyId } = yield* requireCliKey;
      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      const wrap = yield* dieOnReject(() => useCliKey(env.DB, userId, { keyId, now }));
      // Revoked between the bearer check and here.
      if (wrap === null) {
        return yield* new ApiHttpError({
          status: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        });
      }
      return HttpServerResponse.jsonUnsafe(CliKeyWrapResponseSchema.parse(wrap));
    }),
  ),
]);
