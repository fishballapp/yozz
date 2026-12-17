import { connect } from 'cloudflare:sockets';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { endpoint, rejectRequest } from '../http.ts';
import { requireOrigin, requireSession } from '../http-auth.ts';
import { requireRateLimit } from '../rate-limit.ts';
import { pipeSocket } from '../relay/pipe.ts';
import { resolvePublicAddress } from '../relay/resolve.ts';
import { parseRelayTarget } from '../relay/target.ts';

/**
 * The relay is a byte pipe: TLS runs in the browser. `secureTransport: 'on'` would move it into the
 * Worker, which would then read every password.
 */
const connectWithoutTls = async (address: string, port: number): Promise<Socket> => {
  const socket = connect(
    { hostname: address, port },
    { secureTransport: 'off', allowHalfOpen: true },
  );
  try {
    await socket.opened;
  } catch {
    await socket.close().catch(() => {});
    rejectRequest(502, 'Upstream host unreachable', 'UPSTREAM_UNREACHABLE');
  }
  return socket;
};

export const RelayRoutes = HttpRouter.addAll([
  /** A browser cannot set headers on a WebSocket, so the session goes without naming its account. */
  endpoint('GET', '/api/v1/relay', async context => {
    const { request, env, executionContext } = context;
    if (request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      rejectRequest(426, 'WebSocket upgrade required', 'UPGRADE_REQUIRED');
    }
    // CORS never applies to an upgrade, so this is the cross-site check.
    requireOrigin(context);
    const { user } = await requireSession(context);

    const target = parseRelayTarget(new URL(request.originalUrl).searchParams);
    if (!target) rejectRequest(400, 'Invalid relay target');
    await requireRateLimit(env.RELAY_RATE_LIMIT, user.id);

    // Connect to the address that passed the check, not the name.
    const address = await resolvePublicAddress(target.hostname);
    if (!address) rejectRequest(403, 'Host is not publicly routable');
    const socket = await connectWithoutTls(address, target.port);

    const { 0: clientWebSocket, 1: serverWebSocket } = new WebSocketPair();
    serverWebSocket.accept();
    pipeSocket(serverWebSocket, socket, target, executionContext);
    return HttpServerResponse.raw(new Response(null, { status: 101, webSocket: clientWebSocket }));
  }),
]);
