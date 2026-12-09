import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { lookupMailServers } from '../autoconfig/lookup.ts';
import { ApiHttpError, dieOnReject, requireSession, WorkerEnv } from '../http.ts';
import { parseHostname } from '../relay/target.ts';

export const AutoconfigRoutes = HttpRouter.add(
  'GET',
  '/api/v1/autoconfig',
  Effect.gen(function* () {
    const { user } = yield* requireSession;
    const { originalUrl } = yield* HttpServerRequest.HttpServerRequest;
    const domain = parseHostname(new URL(originalUrl).searchParams.get('domain') ?? '');
    if (domain === null) {
      return yield* new ApiHttpError({
        status: 400,
        code: 'BAD_REQUEST',
        message: 'Invalid domain',
      });
    }

    // Shares the relay's budget: a lookup precedes a relay connection.
    const env = yield* WorkerEnv;
    const { success } = yield* dieOnReject(() => env.RELAY_RATE_LIMIT.limit({ key: user.id }));
    if (!success) {
      return yield* new ApiHttpError({
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
      });
    }

    const found = yield* dieOnReject(() => lookupMailServers(domain));
    if (found === null) {
      return yield* new ApiHttpError({
        status: 404,
        code: 'NOT_FOUND',
        message: 'No mail configuration is published for that domain',
      });
    }
    return HttpServerResponse.jsonUnsafe(found, {
      headers: { 'Cache-Control': 'private, max-age=86400' },
    });
  }),
);
