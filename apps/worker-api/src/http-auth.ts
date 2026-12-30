import { CliTokenSchema } from '@yozz.app/vault-contract/cli-keys';
import { ACCOUNT_HEADER } from '@yozz.app/vault-contract/constants';
import type * as HttpRouter from 'effect/http/HttpRouter';
import type * as HttpServerRequest from 'effect/http/HttpServerRequest';
import { type createAuth, getSessionFast, SESSION_FRESH_AGE_SECONDS } from './auth.ts';
import { isTokenOf } from './cli-token.ts';
import type { QueryDb } from './db/sql.ts';
import { getWebOrigin } from './env.ts';
import {
  endpoint,
  type HandlerResult,
  type HttpMethod,
  type RouteContext,
  rejectRequest,
  webHeaders,
} from './http.ts';

export const SESSION_ENDED_MESSAGE = 'This session ended while the change was being made';
export const WRONG_ACCOUNT_MESSAGE = 'This browser is signed in to another account now';

const ACCOUNT_HEADER_KEY = ACCOUNT_HEADER.toLowerCase();
const BEARER = /^Bearer (?<token>\S+)$/;

export type AuthSession = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createAuth>['api']['getSession']>>
>;

type SessionCaller = { kind: 'session'; userId: string; session: AuthSession['session'] };
type CliKeyCaller = { kind: 'cli-key'; userId: string; keyId: string };
/** Who a route that a CLI key may reach is acting for. */
export type Caller = SessionCaller | CliKeyCaller;

/** The same-app check for a route that cannot rely on a CORS preflight alone. */
export const requireOrigin = ({ request, env }: RouteContext) => {
  if (request.headers.origin !== getWebOrigin(env)) rejectRequest(403, 'Forbidden');
};

/**
 * The session cookie belongs to the browser, so a request one tab made for its account can arrive
 * with the session another tab signed in since. Every vault route names the account it means.
 */
const requireNamedAccount = (
  request: HttpServerRequest.HttpServerRequest,
  userId: string,
  mismatchMessage: string,
) => {
  if (request.headers[ACCOUNT_HEADER_KEY] !== userId) {
    rejectRequest(403, mismatchMessage, 'ACCOUNT_MISMATCH');
  }
};

/** The browser's session, or `null` when absent or expired. */
export const readSession = async ({ request, env }: RouteContext): Promise<AuthSession | null> =>
  request.headers.cookie ? getSessionFast(env, webHeaders(request)) : null;

/** The browser's session, whichever account it is for. */
export const requireSession = async (context: RouteContext): Promise<AuthSession> => {
  const authSession = await readSession(context);
  if (!authSession) rejectRequest(401, 'Authentication required');
  return authSession;
};

/** The browser's session, for the account the request names. */
export const requireNamedSession = async (context: RouteContext): Promise<AuthSession> => {
  const authSession = await requireSession(context);
  requireNamedAccount(context.request, authSession.user.id, WRONG_ACCOUNT_MESSAGE);
  return authSession;
};

/** Better Auth types a session's `createdAt` as a `Date`; it arrives as one or as its ISO string. */
export const sessionCreatedAtMs = ({ createdAt }: AuthSession['session']): number =>
  // biome-ignore lint/plugin/no-date: Better Auth types a session's createdAt as Date.
  new Date(createdAt).getTime();

/**
 * Guards what a stolen cookie must not do: change how the vault opens, or delete the account.
 * `freshForSeconds` asks for a session that stays fresh that much longer.
 */
export const requireFreshSession = (
  { now }: RouteContext,
  session: AuthSession['session'],
  freshForSeconds = 0,
) => {
  const maxAgeMs = (SESSION_FRESH_AGE_SECONDS - freshForSeconds) * 1000;
  // Stated positively so an unparseable `createdAt` (`NaN`) fails closed.
  const isFresh = now - sessionCreatedAtMs(session) < maxAgeMs;
  if (!isFresh) rejectRequest(403, 'Sign in again to make this change', 'SESSION_NOT_FRESH');
};

/** After a guarded write applied nothing: whether that was because its session is gone. */
export const requireSessionStillExists = async (
  database: QueryDb,
  { sessionId, userId }: Record<'sessionId' | 'userId', string>,
) => {
  const isSessionThere =
    await database.has`SELECT 1 FROM session WHERE id = ${sessionId} AND userId = ${userId}`;
  if (!isSessionThere) rejectRequest(401, SESSION_ENDED_MESSAGE);
};

/** The key a bearer names, if the token hashes to what its row keeps; `null` for anything else. */
const findCliKeyCaller = async (
  database: QueryDb,
  authorization: string,
): Promise<CliKeyCaller | null> => {
  const parsedToken = CliTokenSchema.safeParse(BEARER.exec(authorization)?.groups?.token);
  if (!parsedToken.success) return null;
  const { keyId, token } = parsedToken.data;
  const cliKey = await database.one<Record<'userId' | 'tokenHash', string>>`
    SELECT user_id AS userId, token_hash AS tokenHash FROM vault_cli_key WHERE id = ${keyId}`;
  if (!cliKey || !(await isTokenOf(token, cliKey.tokenHash))) return null;
  return { kind: 'cli-key', userId: cliKey.userId, keyId };
};

/** A CLI key's bearer only, for the named account. */
const requireCliKey = async (
  { request, database }: RouteContext,
  refusalMessage = 'A CLI key is required',
): Promise<CliKeyCaller> => {
  const { authorization } = request.headers;
  const caller =
    authorization === undefined ? null : await findCliKeyCaller(database, authorization);
  if (!caller) rejectRequest(401, refusalMessage);
  requireNamedAccount(request, caller.userId, 'This CLI key belongs to another account');
  return caller;
};

/**
 * A browser session or a CLI key, for the named account. A request carrying a bearer is judged on
 * the bearer alone, never on a cookie beside it.
 */
const requireCaller = async (context: RouteContext): Promise<Caller> => {
  if (context.request.headers.authorization !== undefined) {
    return requireCliKey(context, 'Authentication required');
  }
  const { user, session } = await requireNamedSession(context);
  return { kind: 'session', userId: user.id, session };
};

/** A route for the named account's browser session; a CLI key cannot reach it. */
export const sessionEndpoint = (
  method: HttpMethod,
  path: HttpRouter.PathInput,
  handler: (context: RouteContext, authSession: AuthSession) => Promise<HandlerResult>,
) => endpoint(method, path, async context => handler(context, await requireNamedSession(context)));

/** A `sessionEndpoint` whose session must also be fresh (`requireFreshSession`). */
export const freshSessionEndpoint = (
  method: HttpMethod,
  path: HttpRouter.PathInput,
  handler: (context: RouteContext, authSession: AuthSession) => Promise<HandlerResult>,
) =>
  sessionEndpoint(method, path, async (context, authSession) => {
    requireFreshSession(context, authSession.session);
    return handler(context, authSession);
  });

/** A route for the named account's browser session or one of its CLI keys. */
export const callerEndpoint = (
  method: HttpMethod,
  path: HttpRouter.PathInput,
  handler: (context: RouteContext, caller: Caller) => Promise<HandlerResult>,
) => endpoint(method, path, async context => handler(context, await requireCaller(context)));

/** A route for one of the named account's CLI keys; a browser session cannot reach it. */
export const cliKeyEndpoint = (
  method: HttpMethod,
  path: HttpRouter.PathInput,
  handler: (context: RouteContext, cliKey: CliKeyCaller) => Promise<HandlerResult>,
) => endpoint(method, path, async context => handler(context, await requireCliKey(context)));
