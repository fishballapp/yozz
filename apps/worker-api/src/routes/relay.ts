import { connect } from 'cloudflare:sockets';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { getWebOrigin } from '../env.ts';
import { ApiHttpError, dieOnReject, ExecutionCtx, requireSession, WorkerEnv } from '../http.ts';
import { pipeSocket } from '../relay/pipe.ts';
import { resolvePublicAddress } from '../relay/resolve.ts';
import { parseRelayTarget } from '../relay/target.ts';

/** `secureTransport` is never set on the socket: TLS belongs in the browser. */
export const RelayRoutes = HttpRouter.add(
  'GET',
  '/api/v1/relay',
  Effect.gen(function* () {
    const { method, headers, originalUrl } = yield* HttpServerRequest.HttpServerRequest;
    if (method !== 'GET' || headers.upgrade?.toLowerCase() !== 'websocket') {
      return yield* new ApiHttpError({
        status: 426,
        code: 'UPGRADE_REQUIRED',
        message: 'WebSocket upgrade required',
      });
    }
    // CORS never applies to an upgrade, so this is the cross-site check.
    const env = yield* WorkerEnv;
    if (headers.origin !== getWebOrigin(env)) {
      return yield* new ApiHttpError({ status: 403, code: 'FORBIDDEN', message: 'Forbidden' });
    }
    const { user } = yield* requireSession;

    const target = parseRelayTarget(new URL(originalUrl).searchParams);
    if (!target) {
      return yield* new ApiHttpError({
        status: 400,
        code: 'BAD_REQUEST',
        message: 'Invalid relay target',
      });
    }

    const { success } = yield* dieOnReject(() => env.RELAY_RATE_LIMIT.limit({ key: user.id }));
    if (!success) {
      return yield* new ApiHttpError({
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
      });
    }

    // Connect to the address that passed the check, not the name.
    const address = yield* dieOnReject(() => resolvePublicAddress(target.hostname));
    if (!address) {
      return yield* new ApiHttpError({
        status: 403,
        code: 'FORBIDDEN',
        message: 'Host is not publicly routable',
      });
    }

    const socket = connect({ hostname: address, port: target.port }, { allowHalfOpen: true });
    const isOpen = yield* Effect.tryPromise(() => socket.opened).pipe(
      Effect.match({ onFailure: () => false, onSuccess: () => true }),
    );
    if (!isOpen) {
      yield* Effect.tryPromise(() => socket.close()).pipe(Effect.ignore);
      return yield* new ApiHttpError({
        status: 502,
        code: 'UPSTREAM_UNREACHABLE',
        message: 'Upstream host unreachable',
      });
    }

    const pair = new WebSocketPair();
    pair[1].accept();
    pipeSocket(pair[1], socket, target, yield* ExecutionCtx);
    return HttpServerResponse.raw(new Response(null, { status: 101, webSocket: pair[0] }));
  }),
);
