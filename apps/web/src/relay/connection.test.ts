import 'fake-indexeddb/auto';
import type { StartTlsOptions, TlsFailure, TlsSession } from '@yozz.app/tls';
import type { RelayCloseReason } from '@yozz.app/vault-contract/relay';
import { YOZZ_VALIDATOR } from '@yozz.app/x509';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Chain validation and session resumption wiring, with the relay and handshake faked. */

const startTls = vi.fn();
vi.mock('@yozz.app/tls', async importOriginal => ({
  ...(await importOriginal<typeof import('@yozz.app/tls')>()),
  startTls: (options: StartTlsOptions) => startTls(options),
}));
vi.mock('./anchors', () => ({ trustAnchors: async () => ({ anchors: [] }) }));
const relayFlush = vi.fn(async () => {});
const relayCloseReason = vi.fn<() => Promise<RelayCloseReason | undefined>>(async () => undefined);
const openRelayTransport = vi.fn(async (..._args: unknown[]) => ({
  ok: true as const,
  value: {
    read: async () => null,
    write: async () => {},
    flush: relayFlush,
    close() {},
    relayCloseReason,
  },
}));
vi.mock('./transport', () => ({
  openRelayTransport: (...args: unknown[]) => openRelayTransport(...args),
}));

const { connectSmtp, openTlsDuplex } = await import('./connection');
const { peerKey, saveSession, takeSession } = await import('./session-store');

const HOST = { host: 'imap.example.net', port: 993 } as const;
const PEER = peerKey(HOST.host, HOST.port);

const completed = (options: StartTlsOptions) => ({
  ok: true,
  connection: {
    read: async () => ({ ok: true, kind: 'closed' }),
    close: async () => ({ ok: true }),
  },
  isResumed: options.session !== undefined,
});

const expired = (chain: 'peer-sent' | 'session-stored') => ({
  ok: false,
  // `certificate-expired` also names a certificate, which nothing here reads.
  reason: {
    kind: 'certificate',
    reason: { code: 'certificate-expired' },
    alert: { level: 'fatal', description: 'certificate_unknown' },
    chain,
  } as unknown as TlsFailure,
});

const PINNED_INSTANT = Temporal.Instant.from('2026-08-24T00:00:00Z');

const session = (): TlsSession => ({
  serverName: HOST.host,
  expectedPeerName: { kind: 'dns', value: HOST.host },
  suite: 'TLS_AES_128_GCM_SHA256',
  ticket: new Uint8Array([1]),
  preSharedKey: new Uint8Array(32),
  ticketAgeAdd: 0,
  receivedAt: PINNED_INSTANT,
  lifetimeSeconds: 3600,
  authenticatedAt: PINNED_INSTANT,
  peerSignatureScheme: 'ecdsa_secp256r1_sha256',
  peerCertificateChain: { leafDer: new Uint8Array([0x30]), intermediateDer: [] },
});

const optionsOf = (call: number): StartTlsOptions => {
  const options = startTls.mock.calls[call]?.[0];
  if (options === undefined) throw new Error(`startTls was not called ${call + 1} times`);
  return options;
};

beforeEach(() => {
  startTls.mockReset();
  relayCloseReason.mockReset();
  relayCloseReason.mockResolvedValue(undefined);
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('connectSmtp', () => {
  const SMTP = { host: 'smtp.example.net', port: 465, username: 'me', password: 'p' };
  const relaySignal = () => {
    const signal = openRelayTransport.mock.lastCall?.[2];
    if (!(signal instanceof AbortSignal)) throw new Error('the relay was handed no signal');
    return signal;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives up on a handshake that never ends, so a send cannot wait on it for ever', async () => {
    // What the relay does on abort: the socket closes, and the handshake fails on what it reads.
    startTls.mockImplementationOnce(
      () =>
        new Promise(resolve =>
          relaySignal().addEventListener('abort', () =>
            resolve({
              ok: false,
              reason: { kind: 'truncated', alert: null } as unknown as TlsFailure,
            }),
          ),
        ),
    );
    const connecting = connectSmtp(SMTP);
    await vi.waitFor(() => expect(startTls).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await connecting).toEqual({ ok: false, error: { kind: 'stalled' } });
  });

  it('leaves a connection past its handshake alone, however long the send then takes', async () => {
    startTls.mockImplementationOnce(async (o: StartTlsOptions) => completed(o));
    await connectSmtp(SMTP);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(relaySignal().aborted).toBe(false);
  });
});

describe('openTlsDuplex', () => {
  it('validates the chain alone, and keeps nothing about the key', async () => {
    startTls.mockImplementationOnce(async (o: StartTlsOptions) => completed(o));
    const res = await openTlsDuplex(HOST, 993);
    expect(res.ok).toBe(true);
    expect(optionsOf(0).validator).toBe(YOZZ_VALIDATOR);
    expect(optionsOf(0).session).toBeUndefined();
  });

  it('offers a stored session once', async () => {
    await saveSession(PEER, session());
    startTls.mockImplementationOnce(async (o: StartTlsOptions) => completed(o));
    const res = await openTlsDuplex(HOST, 993);
    expect(res.ok).toBe(true);
    expect(optionsOf(0).session?.ticket).toEqual(new Uint8Array([1]));
    expect(await takeSession(PEER)).toBeNull();
  });

  it('a stale stored chain evicts the session and retries exactly once, without one', async () => {
    await saveSession(PEER, session());
    startTls
      .mockResolvedValueOnce(expired('session-stored'))
      .mockImplementationOnce(async (o: StartTlsOptions) => completed(o));
    const res = await openTlsDuplex(HOST, 993);
    expect(res.ok).toBe(true);
    expect(startTls).toHaveBeenCalledTimes(2);
    expect(optionsOf(0).session?.ticket).toEqual(new Uint8Array([1]));
    expect(optionsOf(1).session).toBeUndefined();
  });

  it('a refused peer-sent chain is not retried, even with a session in hand', async () => {
    await saveSession(PEER, session());
    startTls.mockResolvedValueOnce(expired('peer-sent'));
    const res = await openTlsDuplex(HOST, 993);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error.kind).toBe('tls');
    expect(startTls).toHaveBeenCalledTimes(1);
  });

  it('keeps the tickets a connection hands back', async () => {
    startTls.mockImplementationOnce(async (o: StartTlsOptions) => {
      await o.onSession?.(session());
      return completed(o);
    });
    await openTlsDuplex(HOST, 993);
    expect((await takeSession(PEER))?.ticket).toEqual(new Uint8Array([1]));
  });

  it("carries the relay's flush, and counts its acknowledgements as traffic", async () => {
    startTls.mockImplementationOnce(async (o: StartTlsOptions) => completed(o));
    const onTraffic = () => {};
    const res = await openTlsDuplex(HOST, 993, onTraffic);
    if (!res.ok) throw new Error('the connection did not open');
    expect(openRelayTransport.mock.lastCall?.[3]).toBe(onTraffic);
    await res.value.duplex.flush?.();
    expect(relayFlush).toHaveBeenCalledOnce();
  });

  it('reports wrong or swapped ports with expectedPort without touching the relay', async () => {
    openRelayTransport.mockClear();
    expect(await openTlsDuplex({ host: 'smtp.example.net', port: 587 }, 465)).toEqual({
      ok: false,
      error: { kind: 'unreachable', reason: 'invalid-target', port: 587, expectedPort: 465 },
    });
    expect(await openTlsDuplex({ host: 'imap.example.net', port: 465 }, 993)).toEqual({
      ok: false,
      error: { kind: 'unreachable', reason: 'invalid-target', port: 465, expectedPort: 993 },
    });
    expect(await openTlsDuplex({ host: 'smtp.example.net', port: 993 }, 465)).toEqual({
      ok: false,
      error: { kind: 'unreachable', reason: 'invalid-target', port: 993, expectedPort: 465 },
    });
    expect(openRelayTransport).not.toHaveBeenCalled();
  });

  it('returns cancelled when the caller aborts mid-handshake', async () => {
    const controller = new AbortController();
    startTls.mockImplementationOnce(async () => {
      controller.abort();
      return {
        ok: false,
        reason: { kind: 'truncated', alert: null } as unknown as TlsFailure,
      };
    });
    expect(await openTlsDuplex(HOST, 993, undefined, controller.signal)).toEqual({
      ok: false,
      error: { kind: 'cancelled' },
    });
  });

  it('surfaces a 4xxx relay close code when TLS truncates or throws mid-dial', async () => {
    startTls.mockResolvedValueOnce({
      ok: false,
      reason: { kind: 'truncated', alert: null } as unknown as TlsFailure,
    });
    relayCloseReason.mockResolvedValueOnce('connect-timed-out');
    expect(await openTlsDuplex(HOST, 993)).toEqual({
      ok: false,
      error: { kind: 'unreachable', reason: 'connect-timed-out', port: 993 },
    });

    startTls.mockRejectedValueOnce(new Error('Relay connection closed'));
    relayCloseReason.mockResolvedValueOnce('signed-out');
    expect(await openTlsDuplex(HOST, 993)).toEqual({
      ok: false,
      error: { kind: 'relay', reason: 'signed-out' },
    });
  });
});
