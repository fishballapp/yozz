import {
  ChangePasswordRequestSchema,
  FinalizeUnlockRequestSchema,
  FinalizeUnlockResponseSchema,
  PasskeyWrapResponseSchema,
  RemovePasskeyResponseSchema,
  UnlockStatusResponseSchema,
  UnlockStatusV2ResponseSchema,
} from '@yozz.app/vault-contract';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { createAuth } from '../auth.ts';
import { deleteAllFileObjects } from '../db/files.ts';
import {
  CredentialNotFoundError,
  changePasswordUnlock,
  deleteUnwrappedPasskey,
  finalizePasskeyUnlock,
  finalizePasswordUnlock,
  getPasskeyWrap,
  getPasswordHash,
  getUnlockStatus,
  getUnlockStatusV2,
  hasPasskey,
  removePasskeyUnlock,
  resetVault,
  sessionExists,
  VaultAlreadyExistsError,
} from '../db/unlock.ts';
import {
  ApiHttpError,
  afterResponse,
  dieOnReject,
  readJsonBody,
  requireFreshSession,
  requireNamedSession,
  WorkerEnv,
} from '../http.ts';

const sessionEnded = new ApiHttpError({
  status: 401,
  code: 'UNAUTHORIZED',
  message: 'This session ended while the change was being made',
});

/** A guarded batch that applied nothing: the session it ran for is gone, or the account moved first. */
const refusedBatch = Effect.fn(function* (
  { sessionId, userId }: { readonly sessionId: string; readonly userId: string },
  conflict: string,
) {
  const env = yield* WorkerEnv;
  if (!(yield* dieOnReject(() => sessionExists(env.DB, sessionId, userId)))) {
    return yield* sessionEnded;
  }
  return yield* new ApiHttpError({ status: 409, code: 'CONFLICT', message: conflict });
});

const vaultExists = ({ message }: VaultAlreadyExistsError) =>
  new ApiHttpError({ status: 409, code: 'CONFLICT', message });

export const UnlockRoutes = HttpRouter.addAll([
  HttpRouter.route(
    'GET',
    '/api/v1/vault/unlock',
    Effect.gen(function* () {
      const { user } = yield* requireNamedSession;
      const { originalUrl } = yield* HttpServerRequest.HttpServerRequest;
      const version = new URL(originalUrl).searchParams.get('v');
      const env = yield* WorkerEnv;
      if (version === null) {
        const status = yield* dieOnReject(() => getUnlockStatus(env.DB, user.id));
        return HttpServerResponse.jsonUnsafe(UnlockStatusResponseSchema.parse(status));
      }
      if (version === '2') {
        const status = yield* dieOnReject(() => getUnlockStatusV2(env.DB, user.id));
        return HttpServerResponse.jsonUnsafe(UnlockStatusV2ResponseSchema.parse(status));
      }
      return yield* new ApiHttpError({
        status: 400,
        code: 'BAD_REQUEST',
        message: 'Unsupported unlock status version',
      });
    }),
  ),
  HttpRouter.route(
    'GET',
    '/api/v1/vault/unlock/passkey/:credentialId',
    Effect.gen(function* () {
      const { user } = yield* requireNamedSession;
      const { credentialId } = yield* HttpRouter.params;
      if (!credentialId) {
        return yield* new ApiHttpError({
          status: 400,
          code: 'BAD_REQUEST',
          message: 'Missing credential ID',
        });
      }

      const env = yield* WorkerEnv;
      const wrappedDek = yield* dieOnReject(() => getPasskeyWrap(env.DB, user.id, credentialId));
      if (!wrappedDek) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'Passkey wrap not found',
        });
      }
      return HttpServerResponse.jsonUnsafe(PasskeyWrapResponseSchema.parse({ wrappedDek }));
    }),
  ),
  HttpRouter.route(
    'PUT',
    '/api/v1/vault/unlock',
    Effect.gen(function* () {
      const { user, session } = yield* requireNamedSession;
      yield* requireFreshSession(session);
      const body = yield* readJsonBody(FinalizeUnlockRequestSchema, 'unlock finalisation payload');

      const env = yield* WorkerEnv;
      const now = yield* Clock.currentTimeMillis;
      const sessionId = session.id;
      const { isNewVault, wrappedDek } = body;
      if (body.mode === 'password') {
        // Better Auth's `setPassword` is server-only and its credential write cannot join a batch, so
        // the hash is made here and the credential written beside the vault row. Changing a password
        // you already have is `PUT /unlock/password`, which asks for the current one: the batch
        // refuses an account that is in password mode by the time it runs.
        const { password } = yield* dieOnReject(() => createAuth(env).$context);
        const passwordHash = yield* dieOnReject(() => password.hash(body.authValue));
        const applied = yield* Effect.tryPromise(() =>
          finalizePasswordUnlock(env.DB, user.id, {
            isNewVault,
            wrappedDek,
            passwordHash,
            sessionId,
            now,
          }),
        ).pipe(
          Effect.catchTag('UnknownError', ({ cause }) =>
            cause instanceof VaultAlreadyExistsError
              ? Effect.fail(vaultExists(cause))
              : Effect.die(cause),
          ),
        );
        if (applied !== null) {
          return HttpServerResponse.jsonUnsafe(
            FinalizeUnlockResponseSchema.parse({ ok: true, ...applied }),
          );
        }
        return yield* refusedBatch(
          { sessionId, userId: user.id },
          'This account already has a password; change it instead',
        );
      }

      const { intent, expectedVaultCreatedAt } = body;
      if (intent !== undefined) {
        if ((intent === 'create') !== isNewVault) {
          return yield* new ApiHttpError({
            status: 400,
            code: 'BAD_REQUEST',
            message: 'Passkey unlock intent disagrees with isNewVault',
          });
        }
        if (intent !== 'create' && expectedVaultCreatedAt === undefined) {
          return yield* new ApiHttpError({
            status: 400,
            code: 'BAD_REQUEST',
            message: 'expectedVaultCreatedAt is required when updating an existing vault',
          });
        }
      }

      const applied = yield* Effect.tryPromise(() =>
        finalizePasskeyUnlock(env.DB, user.id, {
          isNewVault,
          intent,
          expectedVaultCreatedAt,
          credentialId: body.credentialId,
          wrappedDek,
          sessionId,
          now,
        }),
      ).pipe(
        Effect.catchTag('UnknownError', ({ cause }) => {
          if (cause instanceof VaultAlreadyExistsError) return Effect.fail(vaultExists(cause));
          if (cause instanceof CredentialNotFoundError) {
            return Effect.fail(
              new ApiHttpError({
                status: 403,
                code: 'FORBIDDEN',
                message: 'Passkey not found for this account',
              }),
            );
          }
          return Effect.die(cause);
        }),
      );
      if (applied !== null) {
        return HttpServerResponse.jsonUnsafe(
          FinalizeUnlockResponseSchema.parse({ ok: true, ...applied }),
        );
      }
      if (!(yield* dieOnReject(() => sessionExists(env.DB, sessionId, user.id)))) {
        return yield* sessionEnded;
      }
      // Discard the provisional passkey row if it has no wrap so a 409 leaves no orphan behind.
      yield* dieOnReject(() =>
        deleteUnwrappedPasskey(env.DB, user.id, { credentialId: body.credentialId, sessionId }),
      );
      return yield* new ApiHttpError({
        status: 409,
        code: 'CONFLICT',
        message: 'Your vault changed before this passkey could be saved',
      });
    }),
  ),
  HttpRouter.route(
    'PUT',
    '/api/v1/vault/unlock/password',
    Effect.gen(function* () {
      const { user, session } = yield* requireNamedSession;
      yield* requireFreshSession(session);
      const body = yield* readJsonBody(ChangePasswordRequestSchema, 'password change payload');

      const env = yield* WorkerEnv;
      const keepSessionId = session.id;
      const currentHash = yield* dieOnReject(() => getPasswordHash(env.DB, user.id));
      if (currentHash === null) {
        return yield* new ApiHttpError({
          status: 403,
          code: 'INVALID_MODE',
          message: 'This account does not sign in with a password',
        });
      }
      const { password } = yield* dieOnReject(() => createAuth(env).$context);
      const isCurrent = yield* dieOnReject(() =>
        password.verify({ hash: currentHash, password: body.currentAuthValue }),
      );
      if (!isCurrent) {
        return yield* new ApiHttpError({
          status: 403,
          code: 'WRONG_PASSWORD',
          message: 'That is not the current password',
        });
      }

      const newHash = yield* dieOnReject(() => password.hash(body.newAuthValue));
      const now = yield* Clock.currentTimeMillis;
      const changed = yield* dieOnReject(() =>
        changePasswordUnlock(env.DB, user.id, {
          currentHash,
          newHash,
          wrappedDek: body.wrappedDek,
          keepSessionId,
          now,
        }),
      );
      if (changed === null) {
        return yield* refusedBatch(
          { sessionId: keepSessionId, userId: user.id },
          'The password changed somewhere else first',
        );
      }
      return HttpServerResponse.jsonUnsafe(
        FinalizeUnlockResponseSchema.parse({ ok: true, ...changed }),
      );
    }),
  ),
  HttpRouter.route(
    'DELETE',
    '/api/v1/vault/unlock/passkey/:credentialId',
    Effect.gen(function* () {
      const { user, session } = yield* requireNamedSession;
      yield* requireFreshSession(session);
      const credentialId = (yield* HttpRouter.params).credentialId ?? '';
      const sessionId = session.id;

      const env = yield* WorkerEnv;
      const unlockVersion = yield* dieOnReject(() =>
        removePasskeyUnlock(env.DB, user.id, { credentialId, sessionId }),
      );
      if (unlockVersion !== null) {
        return HttpServerResponse.jsonUnsafe(
          RemovePasskeyResponseSchema.parse({ ok: true, unlockVersion }),
        );
      }

      // Nothing applied: the session ended, the passkey is not this account's, or it is the last one.
      if (!(yield* dieOnReject(() => sessionExists(env.DB, sessionId, user.id)))) {
        return yield* sessionEnded;
      }
      if (!(yield* dieOnReject(() => hasPasskey(env.DB, user.id, credentialId)))) {
        return yield* new ApiHttpError({
          status: 404,
          code: 'NOT_FOUND',
          message: 'Passkey not found',
        });
      }
      return yield* new ApiHttpError({
        status: 409,
        code: 'CONFLICT',
        message: 'This is the last passkey that can sign in; add another first',
      });
    }),
  ),
  HttpRouter.route(
    'DELETE',
    '/api/v1/vault',
    Effect.gen(function* () {
      const { user, session } = yield* requireNamedSession;
      yield* requireFreshSession(session);
      const env = yield* WorkerEnv;
      // Objects first, as for an account: a new DEK leaves the old files unreadable for good.
      yield* dieOnReject(() => deleteAllFileObjects(env.FILES, user.id));
      yield* dieOnReject(() => resetVault(env.DB, user.id));
      // An upload whose `put` landed before the batch saw its row; the reset answers either way.
      yield* afterResponse(
        dieOnReject(() => deleteAllFileObjects(env.FILES, user.id)),
        'sweeping a reset vault’s files failed',
      );
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }),
  ),
]);
