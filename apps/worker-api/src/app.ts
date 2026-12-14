import { ACCOUNT_HEADER } from '@yozz.app/vault-contract';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpEffect from 'effect/http/HttpEffect';
import * as HttpMiddleware from 'effect/http/HttpMiddleware';
import * as HttpRouter from 'effect/http/HttpRouter';
import type * as HttpServerError from 'effect/http/HttpServerError';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import type * as Types from 'effect/Types';
import { type CreateAuthOverrides, createAuth } from './auth.ts';
import { isNamedAccount } from './auth-policy.ts';
import { deleteProvisionalPasskeyById, isPasskeyWrapped } from './db/unlock.ts';
import { getWebOrigin, type RuntimeEnv } from './env.ts';
import {
  type ApiHttpError,
  apiErrorResponse,
  dieOnReject,
  ExecutionCtx,
  isForeignKeyViolation,
  WorkerEnv,
} from './http.ts';
import { AccountRoutes } from './routes/account.ts';
import { AutoconfigRoutes } from './routes/autoconfig.ts';
import { CliKeysRoutes } from './routes/cli-keys.ts';
import { ApproverPairingsRoutes, PublicPairingsRoutes } from './routes/device-pairing.ts';
import { FilesRoutes } from './routes/files.ts';
import { RecordsRoutes } from './routes/records.ts';
import { RelayRoutes } from './routes/relay.ts';
import { UnlockRoutes } from './routes/unlock.ts';

/** Every JSON body the API takes is far below this; a file is the one larger body. */
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

/** A file's route bounds its body itself, by the length it declares. */
const isFilePath = (pathname: string) =>
  pathname === '/api/v1/vault/files' || pathname.startsWith('/api/v1/vault/files/');

/** The body's bytes, or `undefined` as soon as more than `limit` arrive: the rest is never read. */
const readAtMost = async (
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  limit: number,
): Promise<Blob | undefined> => {
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(read.value);
  }
  return new Blob(chunks);
};

/** Only the web app's origin may read responses, with its cookie and the account header. */
const Cors = HttpRouter.middleware(
  // Annotated: a generic `Effect.fn` takes no parameter type from the middleware's signature.
  Effect.fn(function* (
    httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
  ) {
    const webOrigin = getWebOrigin(yield* WorkerEnv);
    return yield* HttpMiddleware.cors({
      allowedOrigins: origin => origin === webOrigin,
      allowedMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      // No `Authorization`: only the CLI sends a bearer, and it is no browser.
      allowedHeaders: ['Content-Type', ACCOUNT_HEADER],
      credentials: true,
    })(httpEffect);
  }),
  { global: true },
);

/**
 * Bounds every body but a file's before a route reads it, the declared length first and then the
 * bytes that arrive, so a body sent without a `Content-Length` is bounded too.
 */
const JsonBodyLimit = HttpRouter.middleware(
  // Annotated: a generic `Effect.fn` takes no parameter type from the middleware's signature.
  Effect.fn(function* (
    httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { source } = request;
    if (
      request.method === 'GET' ||
      request.method === 'HEAD' ||
      !(source instanceof Request) ||
      source.body === null ||
      isFilePath(new URL(source.url).pathname)
    ) {
      return yield* httpEffect;
    }
    const tooLarge = apiErrorResponse(
      413,
      'PAYLOAD_TOO_LARGE',
      'Request payload exceeds maximum allowed size',
    );
    if (Number(request.headers['content-length'] ?? 0) > MAX_JSON_BODY_BYTES) return tooLarge;

    const { body } = source;
    const bytes = yield* dieOnReject(() => readAtMost(body, MAX_JSON_BODY_BYTES));
    if (bytes === undefined) return tooLarge;
    const read = new Request(source.url, {
      method: source.method,
      headers: source.headers,
      body: bytes,
    });
    return yield* Effect.provideService(
      httpEffect,
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(read),
    );
  }),
  { global: true },
);

/**
 * A fault answers 500 and says nothing of what failed. A write that lost a race with account
 * deletion trips a foreign key, and is answered as the dead account it is.
 */
const faultResponse = (fault: unknown) =>
  isForeignKeyViolation(Cause.isUnknownError(fault) ? fault.cause : fault)
    ? apiErrorResponse(401, 'UNAUTHORIZED', 'This account no longer exists')
    : apiErrorResponse(500, 'INTERNAL_ERROR', 'Internal server error');

/** Every refusal, unmatched route and fault in the API's `{ error: { code, message } }` shape. */
const ErrorHandling = HttpRouter.middleware<{
  handles: ApiHttpError | HttpServerError.HttpServerError;
}>()(
  httpEffect =>
    httpEffect.pipe(
      Effect.catchTag('ApiHttpError', ({ status, code, message }) =>
        Effect.succeed(apiErrorResponse(status, code, message)),
      ),
      Effect.catchReason(
        'HttpServerError',
        'RouteNotFound',
        () => Effect.succeed(apiErrorResponse(404, 'NOT_FOUND', 'Not found')),
        ({ cause }) => Effect.succeed(faultResponse(cause)),
      ),
      Effect.catchCauseFilter(Cause.findDefect, defect => Effect.succeed(faultResponse(defect))),
    ),
  { global: true },
);

const HealthRoute = HttpRouter.add(
  'GET',
  '/health',
  Effect.sync(() => HttpServerResponse.jsonUnsafe({ status: 'ok' })),
);

/**
 * Atomic replacement for Better Auth's `/passkey/delete-passkey`. Checking `vault_passkey_wrap` in
 * a `before` hook before Better Auth's own `DELETE` leaves a window where a concurrent
 * `finalizePasskeyUnlock` wraps the row and the delete still removes it; doing the guarded delete
 * in one SQL statement closes that window while preserving Better Auth's `{ status }` / `{ code }`
 * response contract.
 */
const deleteProvisionalPasskey = (overrides: CreateAuthOverrides | undefined) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const env = yield* WorkerEnv;
    const headers = new Headers(request.headers);
    if (headers.get('origin') !== getWebOrigin(env)) {
      return HttpServerResponse.jsonUnsafe(
        { code: 'FORBIDDEN', message: 'Forbidden' },
        { status: 403 },
      );
    }

    const session = yield* dieOnReject(() =>
      createAuth(env, overrides).api.getSession({ headers }),
    );
    if (session === null) {
      return HttpServerResponse.jsonUnsafe(
        { code: 'UNAUTHORIZED', message: 'Passkey deletion requires a session' },
        { status: 401 },
      );
    }
    if (!isNamedAccount(headers, session.user.id)) {
      return HttpServerResponse.jsonUnsafe(
        { code: 'ACCOUNT_MISMATCH', message: 'This browser is signed in to another account now' },
        { status: 403 },
      );
    }

    const parsed = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
    const passkeyId =
      typeof parsed === 'object' &&
      parsed !== null &&
      'id' in parsed &&
      typeof parsed.id === 'string'
        ? parsed.id
        : '';
    if (passkeyId === '') {
      return HttpServerResponse.jsonUnsafe(
        { code: 'BAD_REQUEST', message: 'Passkey deletion requires a passkey id' },
        { status: 400 },
      );
    }

    const isDeleted = yield* dieOnReject(() =>
      deleteProvisionalPasskeyById(env.DB, session.user.id, passkeyId),
    );
    if (isDeleted) return HttpServerResponse.jsonUnsafe({ status: true });

    const isWrapped = yield* dieOnReject(() =>
      isPasskeyWrapped(env.DB, session.user.id, passkeyId),
    );
    if (isWrapped) {
      return HttpServerResponse.jsonUnsafe(
        { code: 'PASSKEY_IN_USE', message: 'Cannot delete active wrapped passkey' },
        { status: 403 },
      );
    }
    return HttpServerResponse.jsonUnsafe(
      { code: 'PASSKEY_NOT_FOUND', message: 'Passkey not found' },
      { status: 404 },
    );
  });

const authRoutes = (overrides: CreateAuthOverrides | undefined) => {
  const handler = Effect.gen(function* () {
    const auth = createAuth(yield* WorkerEnv, overrides);
    return yield* HttpEffect.fromWebHandler(auth.handler);
  });
  return HttpRouter.addAll([
    HttpRouter.route(
      'POST',
      '/api/auth/passkey/delete-passkey',
      deleteProvisionalPasskey(overrides),
    ),
    HttpRouter.route('GET', '/api/auth/*', handler),
    HttpRouter.route('POST', '/api/auth/*', handler),
  ]);
};

/** For a request made without one: a route that reaches for `waitUntil` fails loudly. */
const NO_EXECUTION_CONTEXT = {
  waitUntil: () => {
    throw new Error('No ExecutionContext provided');
  },
};

/**
 * The provided-last global middleware runs outermost: `Cors` wraps everything, so every answer
 * carries its headers; then error handling, so a body-read defect stays in the JSON error contract;
 * then the JSON body limit, ahead of anything that reads a body.
 */
export const createApp = (overrides?: CreateAuthOverrides) => {
  const { handler } = HttpRouter.toWebHandler(
    Layer.mergeAll(
      HealthRoute,
      authRoutes(overrides),
      AccountRoutes,
      FilesRoutes,
      RecordsRoutes,
      ApproverPairingsRoutes,
      PublicPairingsRoutes,
      CliKeysRoutes,
      UnlockRoutes,
      RelayRoutes,
      AutoconfigRoutes,
    ).pipe(
      Layer.provide(JsonBodyLimit),
      Layer.provide(ErrorHandling),
      Layer.provide(Cors),
      Layer.provideMerge(Logger.layer([Logger.consoleJson])),
    ),
    {
      disableLogger: true,
      // A WebAuthn credential id is longer than the router's default 100-character parameter.
      routerConfig: {
        maxParamLength: 2048,
        caseSensitive: true,
        ignoreTrailingSlash: false,
        ignoreDuplicateSlashes: false,
      },
    },
  );

  const fetch = (request: Request, env: RuntimeEnv, ctx: ExecutionCtx['Service']) =>
    handler(request, Context.make(WorkerEnv, env).pipe(Context.add(ExecutionCtx, ctx)));

  return {
    fetch,
    /** A request made in-process, as the tests make one; `ctx` is needed only for `waitUntil`. */
    request: (
      input: string | URL,
      init: RequestInit,
      env: RuntimeEnv,
      ctx: ExecutionCtx['Service'] = NO_EXECUTION_CONTEXT,
    ) => fetch(new Request(new URL(input, 'http://localhost'), init), env, ctx),
  };
};
