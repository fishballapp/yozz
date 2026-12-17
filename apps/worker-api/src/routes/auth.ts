import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { type CreateAuthOverrides, createAuth, getSessionFast, isNamedAccount } from '../auth.ts';
import { getWebOrigin } from '../env.ts';
import {
  ApiHttpError,
  endpoint,
  MAX_JSON_BODY_BYTES,
  PAYLOAD_TOO_LARGE_MESSAGE,
  type RouteContext,
  readAtMost,
  readUnknownJson,
  rejectRequest,
  webHeaders,
} from '../http.ts';
import { WRONG_ACCOUNT_MESSAGE } from '../http-auth.ts';

/** Better Auth's flat error shape, which its client reads, not the API's `{ error }`. */
const authErrorResponse = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ code, message }, { status });

const readPasskeyId = async (request: RouteContext['request']): Promise<string | null> => {
  try {
    const body = await readUnknownJson(request);
    const id = (body as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch (error) {
    // A body that is no JSON names no passkey; one that is too large is refused as such.
    if (error instanceof ApiHttpError && error.status === 413) throw error;
    return null;
  }
};

/**
 * Served ahead of Better Auth's own `DELETE`, whose `before` hook leaves a window where a concurrent
 * `finalizePasskeyUnlock` wraps the row and the delete still removes it. One guarded statement
 * closes that window, and the answers keep Better Auth's contract.
 */
const deleteUnwrappedPasskey = async (
  { request, env, database }: RouteContext,
  authOverrides: CreateAuthOverrides | undefined,
) => {
  if (request.headers.origin !== getWebOrigin(env)) {
    return authErrorResponse(403, 'FORBIDDEN', 'Forbidden');
  }
  const headers = webHeaders(request);
  const authSession = await getSessionFast(env, headers, authOverrides);
  if (!authSession) {
    return authErrorResponse(401, 'UNAUTHORIZED', 'Passkey deletion requires a session');
  }
  const userId = authSession.user.id;
  if (!isNamedAccount(headers, userId)) {
    return authErrorResponse(403, 'ACCOUNT_MISMATCH', WRONG_ACCOUNT_MESSAGE);
  }
  const passkeyId = await readPasskeyId(request);
  if (passkeyId === null) {
    return authErrorResponse(400, 'BAD_REQUEST', 'Passkey deletion requires a passkey id');
  }

  const deletedCount = await database.run`
    DELETE FROM passkey
    WHERE id = ${passkeyId} AND userId = ${userId}
      AND NOT EXISTS (
        SELECT 1 FROM vault_passkey_wrap
        WHERE vault_passkey_wrap.user_id = passkey.userId
          AND vault_passkey_wrap.passkey_id = passkey.id
      )`;
  if (deletedCount === 1) return { status: true };
  const isWrapped = await database.has`
    SELECT 1 FROM vault_passkey_wrap WHERE user_id = ${userId} AND passkey_id = ${passkeyId}`;
  return isWrapped
    ? authErrorResponse(403, 'PASSKEY_IN_USE', 'Cannot delete active wrapped passkey')
    : authErrorResponse(404, 'PASSKEY_NOT_FOUND', 'Passkey not found');
};

/** `request` with its body read under the JSON limit, so one sent with no length is bounded too. */
const withBoundedBody = async (request: Request): Promise<Request> => {
  if (request.method === 'GET' || request.method === 'HEAD' || !request.body) return request;
  const body = await readAtMost(request.body, MAX_JSON_BODY_BYTES);
  if (body === undefined) rejectRequest(413, PAYLOAD_TOO_LARGE_MESSAGE);
  return new Request(request.url, { method: request.method, headers: request.headers, body });
};

/** Better Auth's own endpoints; which of them answer, and to whom, is the policy in `auth.ts`. */
export const createAuthRoutes = (authOverrides?: CreateAuthOverrides) => {
  const forwardToBetterAuth = async ({ request: { source }, env }: RouteContext) => {
    if (!(source instanceof Request)) rejectRequest(500, 'Internal server error');
    const response = await createAuth(env, authOverrides).handler(await withBoundedBody(source));
    return HttpServerResponse.fromWeb(response);
  };

  return HttpRouter.addAll([
    endpoint('POST', '/api/auth/passkey/delete-passkey', async context =>
      deleteUnwrappedPasskey(context, authOverrides),
    ),
    endpoint('GET', '/api/auth/*', forwardToBetterAuth),
    endpoint('POST', '/api/auth/*', forwardToBetterAuth),
  ]);
};
