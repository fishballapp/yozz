import { ApiErrorCodeSchema, CliTokenSchema } from '@yozz.app/vault-contract';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Schema from 'effect/Schema';
import type { z } from 'zod';
import { createAuth, SESSION_FRESH_AGE_SECONDS } from './auth.ts';
import { isNamedAccount } from './auth-policy.ts';
import { isTokenOf } from './cli-token.ts';
import { findCliKey } from './db/cli-keys.ts';
import { getWebOrigin, type RuntimeEnv } from './env.ts';

/** The Workers `env` of the request being served: `fetch` hands it to the handler per request. */
export class WorkerEnv extends Context.Service<WorkerEnv, RuntimeEnv>()(
  '@yozz.app/worker-api/WorkerEnv',
) {}

/** The Workers `ctx` of the request being served, for work the response does not wait for. */
export class ExecutionCtx extends Context.Service<
  ExecutionCtx,
  Pick<ExecutionContext, 'waitUntil'>
>()('@yozz.app/worker-api/ExecutionCtx') {}

export type AuthSession = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createAuth>['api']['getSession']>>
>;

export const apiErrorResponse = (status: number, code: ApiHttpError['code'], message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

/** A request refused with the API's `{ error: { code, message } }` answer. */
export class ApiHttpError extends Schema.TaggedError<ApiHttpError>()('ApiHttpError', {
  status: Schema.Literals([400, 401, 403, 404, 409, 411, 413, 426, 429, 500, 502]),
  code: Schema.Literals(ApiErrorCodeSchema.options),
  message: Schema.String,
}) {}

/** A promise whose rejection is a fault: it dies, and the error contract answers for it. */
export const dieOnReject = <A>(evaluate: () => Promise<A>): Effect.Effect<A> =>
  Effect.tryPromise(evaluate).pipe(Effect.orDie);

/**
 * Forks `work` detached and keeps the isolate alive until it settles, so neither the response
 * being sent nor a dropped connection cuts it short.
 */
export const forkKeptAlive = Effect.fn(function* <A, E>(work: Effect.Effect<A, E>) {
  const ctx = yield* ExecutionCtx;
  const fiber = yield* Effect.forkDetach(work);
  ctx.waitUntil(new Promise<void>(resolve => fiber.addObserver(() => resolve())));
  return fiber;
});

/** Best-effort work after the response: it is logged if it fails, and the response stands. */
export const afterResponse = Effect.fn(function* (work: Effect.Effect<void>, message: string) {
  yield* forkKeptAlive(work.pipe(Effect.ignoreCause({ log: true, message })));
});

/** `work` beside the request rather than in it: it runs to the end even if the client goes. */
export const runKeptAlive = Effect.fn(function* <A, E>(work: Effect.Effect<A, E>) {
  return yield* Fiber.join(yield* forkKeptAlive(work));
});

/** The request's headers as the Web `Headers` the Better Auth API and our policies read. */
const requestHeaders = Effect.map(
  HttpServerRequest.HttpServerRequest,
  ({ headers }) => new Headers(headers),
);

export const requireSession = Effect.gen(function* () {
  const env = yield* WorkerEnv;
  const headers = yield* requestHeaders;
  const session = yield* dieOnReject(() => createAuth(env).api.getSession({ headers }));
  if (session === null) {
    return yield* new ApiHttpError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }
  return session;
});

/**
 * After `requireSession`, on every vault route, before anything is read or written: a request one
 * tab made for its account can arrive with the session another tab signed in since.
 */
export const requireNamedAccount = Effect.fn(function* (userId: string) {
  if (!isNamedAccount(yield* requestHeaders, userId)) {
    return yield* new ApiHttpError({
      status: 403,
      code: 'ACCOUNT_MISMATCH',
      message: 'This browser is signed in to another account now',
    });
  }
});

/** `requireSession`, then `requireNamedAccount`: the guard of every session-only vault route. */
export const requireNamedSession = Effect.gen(function* () {
  const session = yield* requireSession;
  yield* requireNamedAccount(session.user.id);
  return session;
});

/** Explicit same-app origin check for routes that cannot rely on CORS preflight alone. */
export const requireOrigin = Effect.gen(function* () {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  if (headers.origin !== getWebOrigin(yield* WorkerEnv)) {
    return yield* new ApiHttpError({ status: 403, code: 'FORBIDDEN', message: 'Forbidden' });
  }
});

/** Buffer subtracted from freshness on Direction A create: 3m slot + 1m redeem + 5m passkey save. */
export const PAIRING_CREATE_FRESH_BUFFER_SECONDS = 540;

/** Buffer subtracted from freshness on pairing approve: leaves ≥5 min before the 24h boundary to save a passkey. */
export const PAIRING_APPROVE_FRESH_BUFFER_SECONDS = 300;

/** Better Auth types a session's `createdAt` as a `Date`; it arrives as one or as its ISO string. */
export const sessionCreatedAtMs = (session: AuthSession['session']): number =>
  // biome-ignore lint/plugin/no-date: Better Auth types a session's createdAt as Date.
  new Date(session.createdAt).getTime();

/** The same age rule Better Auth applies to passkey registration. It guards what a stolen cookie must not do: change how the vault opens, or delete the account. */
const requireSessionFresherThan = Effect.fn(function* (
  session: AuthSession['session'],
  bufferSeconds: number,
) {
  const now = yield* Clock.currentTimeMillis;
  // Positive comparison so an unparseable `createdAt` (`NaN`) fails closed.
  if (!(now - sessionCreatedAtMs(session) < (SESSION_FRESH_AGE_SECONDS - bufferSeconds) * 1000)) {
    return yield* new ApiHttpError({
      status: 403,
      code: 'SESSION_NOT_FRESH',
      message: 'Sign in again to make this change',
    });
  }
});

/** After `requireSession`. */
export const requireFreshSession = (session: AuthSession['session']) =>
  requireSessionFresherThan(session, 0);

/** After `requireSession`, on Direction A create: leaves ≥9 min so a slot cannot age out mid-flow before approve. */
export const requirePairingCreateFreshSession = (session: AuthSession['session']) =>
  requireSessionFresherThan(session, PAIRING_CREATE_FRESH_BUFFER_SECONDS);

/** After `requireSession`, on pairing approve: leaves ≥5 min before the 24h freshness boundary. */
export const requirePairingApproveFreshSession = (session: AuthSession['session']) =>
  requireSessionFresherThan(session, PAIRING_APPROVE_FRESH_BUFFER_SECONDS);

/**
 * The vault tables reference `user`, so a write that passed its session check and then lost a race
 * with account deletion fails here, not as a row under a dead user id.
 */
export const isForeignKeyViolation = (err: unknown): boolean =>
  err instanceof Error && /FOREIGN KEY constraint failed/.test(err.message);

export const readJsonBody = Effect.fn(function* <S extends z.ZodType>(schema: S, what: string) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const json = yield* request.json.pipe(
    Effect.mapError(
      () => new ApiHttpError({ status: 400, code: 'BAD_REQUEST', message: 'Invalid JSON body' }),
    ),
  );
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return yield* new ApiHttpError({
      status: 400,
      code: 'BAD_REQUEST',
      message: `Invalid ${what}`,
    });
  }
  return parsed.data;
});

/**
 * The query string as one value per key, the first where a key repeats. Unknown keys stay, so a
 * strict schema refuses them.
 */
export const queryRecord = Effect.map(HttpServerRequest.HttpServerRequest, ({ originalUrl }) => {
  const { searchParams } = new URL(originalUrl);
  return Object.fromEntries(searchParams.keys().map(key => [key, searchParams.get(key) ?? '']));
});

/**
 * Who a route that a CLI key may reach is acting for. A CLI key reaches the record and file routes
 * and its own key, nothing else: every other route takes `requireSession`, which reads the cookie alone.
 */
export type Caller =
  | {
      readonly kind: 'session';
      readonly userId: string;
      readonly session: AuthSession['session'];
    }
  | { readonly kind: 'cli-key'; readonly userId: string; readonly keyId: string };

export type CliKeyCaller = Extract<Caller, { kind: 'cli-key' }>;

const BEARER = /^Bearer (?<token>\S+)$/;

/** The key a bearer names, if the token hashes to what its row keeps; `null` for anything else. */
const cliKeyOf = async (db: D1Database, authorization: string): Promise<CliKeyCaller | null> => {
  const parsed = CliTokenSchema.safeParse(BEARER.exec(authorization)?.groups?.token);
  if (!parsed.success) return null;
  const { token, keyId } = parsed.data;
  const key = await findCliKey(db, keyId);
  if (key === null || !(await isTokenOf(token, key.tokenHash))) return null;
  return { kind: 'cli-key', userId: key.userId, keyId };
};

const sessionOf = async (env: RuntimeEnv, headers: Headers): Promise<Caller | null> => {
  const session = await createAuth(env).api.getSession({ headers });
  return session === null
    ? null
    : { kind: 'session', userId: session.user.id, session: session.session };
};

/** A CLI key answers for its own account only, as a session does (`requireNamedAccount`). */
const refuseUnnamedAccount = Effect.fn(function* (caller: Caller) {
  if (isNamedAccount(yield* requestHeaders, caller.userId)) return;
  return yield* new ApiHttpError({
    status: 403,
    code: 'ACCOUNT_MISMATCH',
    message:
      caller.kind === 'session'
        ? 'This browser is signed in to another account now'
        : 'This CLI key belongs to another account',
  });
});

/**
 * A browser session or a CLI key, for the named account. A request carrying a bearer is judged on
 * the bearer alone, never on a cookie beside it.
 */
export const requireCaller = Effect.gen(function* () {
  const env = yield* WorkerEnv;
  const headers = yield* requestHeaders;
  const authorization = headers.get('Authorization');
  const caller = yield* dieOnReject(() =>
    authorization === null ? sessionOf(env, headers) : cliKeyOf(env.DB, authorization),
  );
  if (caller === null) {
    return yield* new ApiHttpError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  }
  yield* refuseUnnamedAccount(caller);
  return caller;
});

/** A CLI key's bearer only, for the named account. */
export const requireCliKey = Effect.gen(function* () {
  const env = yield* WorkerEnv;
  const authorization = (yield* requestHeaders).get('Authorization');
  const cliKey =
    authorization === null ? null : yield* dieOnReject(() => cliKeyOf(env.DB, authorization));
  if (cliKey === null) {
    return yield* new ApiHttpError({
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'A CLI key is required',
    });
  }
  yield* refuseUnnamedAccount(cliKey);
  return cliKey;
});

/** After `requireCaller`, on a change a CLI key may make to itself: a session making it must be fresh. */
export const requireFreshCaller = Effect.fn(function* (caller: Caller) {
  if (caller.kind === 'session') yield* requireFreshSession(caller.session);
});
