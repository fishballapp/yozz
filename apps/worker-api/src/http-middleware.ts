import { ACCOUNT_HEADER } from '@yozz.app/vault-contract/constants';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import type * as HttpServerError from 'effect/http/HttpServerError';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { getWebOrigin } from './env.ts';
import {
  type ApiHttpError,
  errorResponse,
  MAX_JSON_BODY_BYTES,
  PAYLOAD_TOO_LARGE_MESSAGE,
  WorkerContext,
} from './http.ts';

const BASE_CORS_HEADERS = { 'access-control-allow-credentials': 'true', vary: 'Origin' };
const PREFLIGHT_HEADERS = {
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  // No `Authorization`: only the CLI sends a bearer, and it is no browser.
  'access-control-allow-headers': `Content-Type,${ACCOUNT_HEADER}`,
  ...BASE_CORS_HEADERS,
};

// Built once and shared: an Effect response is immutable, and `setHeaders` returns a new one.
const PAYLOAD_TOO_LARGE = errorResponse(413, 'PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
const NOT_FOUND = errorResponse(404, 'NOT_FOUND', 'Not found');
const INTERNAL_ERROR = errorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
const ACCOUNT_GONE = errorResponse(401, 'UNAUTHORIZED', 'This account no longer exists');

const withCorsHeaders = (
  response: HttpServerResponse.HttpServerResponse,
  allowedOrigin: string | undefined,
) => {
  const { vary } = response.headers;
  return HttpServerResponse.setHeaders(response, {
    ...BASE_CORS_HEADERS,
    ...(allowedOrigin !== undefined && { 'access-control-allow-origin': allowedOrigin }),
    ...(vary !== undefined && { vary: vary.includes('Origin') ? vary : `${vary}, Origin` }),
  });
};

/** A file's route bounds its body itself, by the length it declares. */
const FILE_URL = /^\/api\/v1\/vault\/files(?:[/?]|$)/;

const declaresOversizedJsonBody = ({
  method,
  url,
  headers,
}: HttpServerRequest.HttpServerRequest) => {
  if (method === 'GET' || method === 'HEAD') return false;
  return Number(headers['content-length'] ?? 0) > MAX_JSON_BODY_BYTES && !FILE_URL.test(url);
};

/**
 * A fault answers 500 and says nothing of what failed. A write that passed its session check and
 * then lost a race with account deletion trips a foreign key to `user`, and is answered as the dead
 * account it is.
 */
const faultResponse = (fault: unknown) => {
  const error = Cause.isUnknownError(fault) ? fault.cause : fault;
  return error instanceof Error && /FOREIGN KEY constraint failed/.test(error.message)
    ? ACCOUNT_GONE
    : INTERNAL_ERROR;
};

/**
 * CORS, the declared JSON body limit and the error contract, fused into one middleware because it
 * runs on every request. CORS is outermost, so every answer carries its headers.
 */
export const ApiMiddleware = HttpRouter.middleware<{
  handles: ApiHttpError | HttpServerError.HttpServerError;
}>()(
  httpEffect =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, request =>
      Effect.flatMap(WorkerContext, ({ env }) => {
        const { origin } = request.headers;
        const allowedOrigin = origin && origin === getWebOrigin(env) ? origin : undefined;

        if (request.method === 'OPTIONS') {
          return Effect.succeed(
            HttpServerResponse.empty({
              status: 204,
              headers: {
                ...PREFLIGHT_HEADERS,
                ...(allowedOrigin !== undefined && {
                  'access-control-allow-origin': allowedOrigin,
                }),
              },
            }),
          );
        }
        if (declaresOversizedJsonBody(request)) {
          return Effect.succeed(withCorsHeaders(PAYLOAD_TOO_LARGE, allowedOrigin));
        }

        return httpEffect.pipe(
          Effect.catchTags({
            ApiHttpError: ({ status, code, message }) =>
              Effect.succeed(errorResponse(status, code, message)),
            HttpServerError: ({ reason }) =>
              Effect.succeed(
                reason._tag === 'RouteNotFound' ? NOT_FOUND : faultResponse(reason.cause),
              ),
          }),
          Effect.catchCauseFilter(Cause.findDefect, defect =>
            Effect.succeed(faultResponse(defect)),
          ),
          Effect.map(response => withCorsHeaders(response, allowedOrigin)),
        );
      }),
    ),
  { global: true },
);
