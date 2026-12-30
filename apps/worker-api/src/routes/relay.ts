import { connect } from 'cloudflare:sockets';
import { RELAY_CLOSE_CODES, type RelayCloseReason } from '@yozz.app/vault-contract/relay';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { endpoint, rejectRequest } from '../http.ts';
import { readSession, requireOrigin } from '../http-auth.ts';
import { pipeSocket, type RelayDialResult } from '../relay/pipe.ts';
import { resolvePublicAddress } from '../relay/resolve.ts';
import { parseRelayTarget, type RelayTarget } from '../relay/target.ts';

/** Fires before workerd's ~20 s TCP connect timeout so timeouts are reported distinctly. */
export const CONNECT_TIMEOUT_MS = 15_000;

type DialFailureLog = {
  readonly reason: RelayCloseReason;
  readonly target?: RelayTarget;
  readonly address?: string;
  readonly durationMs?: number;
  readonly error?: string;
};

/**
 * Expected mail-server and user-input failures log as `warn` so typos and provider firewalls do
 * not wake Workers Issues triage; our own DNS faults log as `error`.
 */
const logDialFailure = ({ reason, target, address, durationMs, error }: DialFailureLog) => {
  const payload = JSON.stringify({
    event: 'relay',
    code: RELAY_CLOSE_CODES[reason],
    reason,
    ...(target !== undefined && { hostname: target.hostname, port: target.port }),
    ...(address !== undefined && { address }),
    ...(durationMs !== undefined && { durationMs }),
    ...(error !== undefined && { error }),
  });
  if (reason === 'lookup-failed') {
    // biome-ignore lint/suspicious/noConsole: the relay's only diagnostics channel
    console.error(payload);
    return;
  }
  // biome-ignore lint/suspicious/noConsole: the relay's only diagnostics channel
  console.warn(payload);
};

/** Browsers hide HTTP status on failed WebSocket upgrades, so post-origin refusals close with a 4xxx code. */
const rejectWebSocket = (reason: RelayCloseReason) => {
  const { 0: clientWebSocket, 1: serverWebSocket } = new WebSocketPair();
  serverWebSocket.accept();
  serverWebSocket.close(RELAY_CLOSE_CODES[reason], reason);
  return HttpServerResponse.raw(new Response(null, { status: 101, webSocket: clientWebSocket }));
};

type ConnectOutcome =
  | { readonly status: 'opened'; readonly socket: Socket }
  | { readonly status: 'timed-out' }
  | { readonly status: 'aborted' }
  | { readonly status: 'failed'; readonly error: string };

/**
 * The relay is a byte pipe: TLS runs in the browser. `secureTransport: 'on'` would move it into the
 * Worker, which would then read every password.
 */
const connectWithoutTls = async (
  address: string,
  port: number,
  signal: AbortSignal,
): Promise<ConnectOutcome> => {
  if (signal.aborted) return { status: 'aborted' };
  // workerd requires IPv6 literals in brackets when passed to `connect()`.
  const connectHostname = address.includes(':') ? `[${address}]` : address;
  const socket = connect(
    { hostname: connectHostname, port },
    { secureTransport: 'off', allowHalfOpen: true },
  );
  const race = Promise.withResolvers<ConnectOutcome>();
  const timer = setTimeout(() => race.resolve({ status: 'timed-out' }), CONNECT_TIMEOUT_MS);
  const onAbort = () => race.resolve({ status: 'aborted' });
  signal.addEventListener('abort', onAbort, { once: true });

  void socket.opened.then(
    () => race.resolve({ status: 'opened', socket }),
    error =>
      race.resolve({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }),
  );

  const outcome = await race.promise;
  clearTimeout(timer);
  signal.removeEventListener('abort', onAbort);
  if (outcome.status !== 'opened') {
    // Do not await: workerd keeps `socket.close()` pending while a hanging dial has not settled.
    void socket.close().catch(() => {});
  }
  return outcome;
};

const dialUpstream = async (target: RelayTarget, signal: AbortSignal): Promise<RelayDialResult> => {
  const startedAt = Date.now();
  const resolved = await resolvePublicAddress(target.hostname, { signal });
  if (signal.aborted) return { ok: false, reason: 'connect-failed' };
  if (resolved.status !== 'ok') {
    logDialFailure({
      reason: resolved.status,
      target,
      durationMs: Date.now() - startedAt,
      ...('error' in resolved && resolved.error !== undefined && { error: resolved.error }),
    });
    return { ok: false, reason: resolved.status };
  }

  // Connect to the address that passed the check, not the name.
  const connected = await connectWithoutTls(resolved.address, target.port, signal);
  if (connected.status === 'opened') return { ok: true, socket: connected.socket };
  if (connected.status === 'aborted') return { ok: false, reason: 'connect-failed' };

  const reason = connected.status === 'timed-out' ? 'connect-timed-out' : 'connect-failed';
  logDialFailure({
    reason,
    target,
    address: resolved.address,
    durationMs: Date.now() - startedAt,
    ...(connected.status === 'failed' && { error: connected.error }),
  });
  return { ok: false, reason };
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
    const authSession = await readSession(context);
    if (!authSession) return rejectWebSocket('signed-out');

    const target = parseRelayTarget(new URL(request.originalUrl).searchParams);
    if (!target) {
      logDialFailure({ reason: 'invalid-target' });
      return rejectWebSocket('invalid-target');
    }
    const { success } = await env.RELAY_RATE_LIMIT.limit({ key: authSession.user.id });
    if (!success) return rejectWebSocket('rate-limited');

    const { 0: clientWebSocket, 1: serverWebSocket } = new WebSocketPair();
    serverWebSocket.accept();
    pipeSocket(serverWebSocket, signal => dialUpstream(target, signal), target, executionContext);
    return HttpServerResponse.raw(new Response(null, { status: 101, webSocket: clientWebSocket }));
  }),
]);
