import { connect } from 'cloudflare:sockets';
import { env } from 'cloudflare:test';
import { RELAY_CLOSE_CODES } from '@yozz.app/vault-contract/relay';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import type { EmailSender } from '../src/email.ts';
import { getWebOrigin } from '../src/env.ts';
import { resolvePublicAddress } from '../src/relay/resolve.ts';
import { isPublicIp, parseRelayTarget } from '../src/relay/target.ts';
import { CONNECT_TIMEOUT_MS } from '../src/routes/relay.ts';
import { applyMigrations } from './apply-migrations.ts';

vi.mock('cloudflare:sockets', () => ({ connect: vi.fn() }));

describe('Relay pure target and IP validation', () => {
  describe('parseRelayTarget', () => {
    it('accepts valid hosts on port 993 and 465', () => {
      const imapParams = new URLSearchParams('host=imap.gmail.com&port=993');
      expect(parseRelayTarget(imapParams)).toEqual({
        hostname: 'imap.gmail.com',
        port: 993,
      });

      const smtpParams = new URLSearchParams('host=SMTP.FASTMAIL.COM&port=465');
      expect(parseRelayTarget(smtpParams)).toEqual({
        hostname: 'smtp.fastmail.com',
        port: 465,
      });
    });

    it('rejects disallowed ports 587, 143, 443, 80', () => {
      for (const port of ['587', '143', '443', '80', '25', '995']) {
        const params = new URLSearchParams(`host=imap.gmail.com&port=${port}`);
        expect(parseRelayTarget(params)).toBeNull();
      }
    });

    it('rejects IP literals, localhost, single-label names, empty hosts, and trailing dots', () => {
      const invalidHosts = [
        '127.0.0.1',
        '8.8.8.8',
        '::1',
        '2606:4700::1111',
        'localhost',
        'singlelabel',
        '',
        'imap.gmail.com.',
        '10.0.0.1',
        '192.168.1.1',
      ];
      for (const host of invalidHosts) {
        const params = new URLSearchParams(`host=${encodeURIComponent(host)}&port=993`);
        expect(parseRelayTarget(params)).toBeNull();
      }
    });
  });

  describe('isPublicIp', () => {
    it('accepts public IPv4 and IPv6 addresses', () => {
      expect(isPublicIp('8.8.8.8')).toBe(true);
      expect(isPublicIp('1.1.1.1')).toBe(true);
      expect(isPublicIp('172.15.255.255')).toBe(true);
      expect(isPublicIp('172.32.0.0')).toBe(true);
      expect(isPublicIp('100.63.255.255')).toBe(true);
      expect(isPublicIp('100.128.0.0')).toBe(true);
      expect(isPublicIp('2606:4700::1111')).toBe(true);
      expect(isPublicIp('2001:4860:4860::8888')).toBe(true);
      expect(isPublicIp('::ffff:8.8.8.8')).toBe(true);
      expect(isPublicIp('::8.8.8.8')).toBe(true);
    });

    it('rejects private, loopback, link-local, multicast, and reserved IP ranges', () => {
      expect(isPublicIp('127.0.0.1')).toBe(false);
      expect(isPublicIp('127.255.255.255')).toBe(false);
      expect(isPublicIp('::1')).toBe(false);

      expect(isPublicIp('10.0.0.1')).toBe(false);
      expect(isPublicIp('10.255.255.255')).toBe(false);
      expect(isPublicIp('172.16.0.1')).toBe(false);
      expect(isPublicIp('172.31.255.255')).toBe(false);
      expect(isPublicIp('192.168.0.1')).toBe(false);
      expect(isPublicIp('192.168.255.255')).toBe(false);

      expect(isPublicIp('169.254.169.254')).toBe(false);
      expect(isPublicIp('fe80::1')).toBe(false);
      expect(isPublicIp('febf::1')).toBe(false);

      expect(isPublicIp('100.64.0.1')).toBe(false);
      expect(isPublicIp('100.127.255.255')).toBe(false);

      expect(isPublicIp('0.0.0.0')).toBe(false);

      expect(isPublicIp('224.0.0.1')).toBe(false);
      expect(isPublicIp('239.255.255.255')).toBe(false);
      expect(isPublicIp('240.0.0.1')).toBe(false);
      expect(isPublicIp('255.255.255.255')).toBe(false);
      expect(isPublicIp('ff00::1')).toBe(false);
      expect(isPublicIp('ff02::1')).toBe(false);

      expect(isPublicIp('fc00::1')).toBe(false);
      expect(isPublicIp('fd12:3456:789a::1')).toBe(false);

      expect(isPublicIp('::')).toBe(false);

      expect(isPublicIp('::ffff:10.0.0.1')).toBe(false);
      expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);
      expect(isPublicIp('::ffff:192.168.1.1')).toBe(false);
      expect(isPublicIp('::10.0.0.1')).toBe(false);
      expect(isPublicIp('::127.0.0.1')).toBe(false);
    });

    it('rejects garbage and malformed strings', () => {
      const garbage = [
        'not an ip',
        '1.2.3',
        '1.2.3.4.5',
        '256.0.0.1',
        '1.2.3.01',
        '',
        '::ffff:999.0.0.1',
        'fe80:::1',
        '2001:xyz::1',
      ];
      for (const str of garbage) {
        expect(isPublicIp(str)).toBe(false);
      }
    });
  });
});

describe('resolvePublicAddress DNS-over-HTTPS', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns not-public when DNS answers contain only private IP addresses without querying AAAA', async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      fetchedUrls.push(url.toString());
      return new Response(
        JSON.stringify({
          Status: 0,
          Answer: [
            { name: 'internal.corp', type: 1, data: '10.0.0.5' },
            { name: 'internal.corp', type: 1, data: '192.168.1.10' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    expect(await resolvePublicAddress('internal.corp')).toEqual({ status: 'not-public' });
    expect(fetchedUrls).toHaveLength(1);
    expect(fetchedUrls[0]).toContain('type=A');
  });

  it('returns public address when DNS answers contain a mix of private and public IPs', async () => {
    vi.stubGlobal('fetch', async () => {
      return new Response(
        JSON.stringify({
          Status: 0,
          Answer: [
            { name: 'mixed.example.com', type: 1, data: '10.0.0.5' },
            { name: 'mixed.example.com', type: 1, data: '93.184.216.34' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    expect(await resolvePublicAddress('mixed.example.com')).toEqual({
      status: 'ok',
      address: '93.184.216.34',
    });
  });

  it('falls through to AAAA when A returns only a CNAME for an IPv6-only host', async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      const urlStr = url.toString();
      fetchedUrls.push(urlStr);
      if (urlStr.includes('type=AAAA')) {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [
              { name: 'v6only.example.com', type: 5, data: 'v6target.example.com.' },
              { name: 'v6target.example.com', type: 28, data: '2606:4700::1111' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          Status: 0,
          Answer: [{ name: 'v6only.example.com', type: 5, data: 'v6target.example.com.' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    expect(await resolvePublicAddress('v6only.example.com')).toEqual({
      status: 'ok',
      address: '2606:4700::1111',
    });
    expect(fetchedUrls).toHaveLength(2);
    expect(fetchedUrls[0]).toContain('type=A');
    expect(fetchedUrls[1]).toContain('type=AAAA');
  });

  it('returns host-not-found immediately on NXDOMAIN without querying AAAA', async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      fetchedUrls.push(url.toString());
      return new Response(JSON.stringify({ Status: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    expect(await resolvePublicAddress('missing.example.test')).toEqual({
      status: 'host-not-found',
    });
    expect(fetchedUrls).toHaveLength(1);
    expect(fetchedUrls[0]).toContain('type=A');
  });

  it('maps SERVFAIL to host-not-found with its DNS status rather than lookup-failed', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ Status: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    expect(await resolvePublicAddress('broken-dnssec.example.test')).toEqual({
      status: 'host-not-found',
      error: 'DNS status 2',
    });
  });

  it('returns lookup-failed when DNS responds with an HTTP error or missing/malformed fields', async () => {
    vi.stubGlobal('fetch', async () => new Response('upstream error', { status: 503 }));
    expect(await resolvePublicAddress('error.example.test')).toEqual({
      status: 'lookup-failed',
      error: 'DNS HTTP 503',
    });

    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    expect(await resolvePublicAddress('empty.example.test')).toEqual({
      status: 'lookup-failed',
      error: 'Malformed DNS response',
    });

    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ Status: 0, Answer: 'not-an-array' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    expect(await resolvePublicAddress('malformed.example.test')).toEqual({
      status: 'lookup-failed',
      error: 'Malformed DNS response',
    });
  });
});

describe('Relay route HTTP checks', () => {
  beforeEach(async () => {
    vi.mocked(connect).mockReset();
    await applyMigrations(env.DB);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const readCloseCode = async (res: Response): Promise<number> => {
    expect(res.status).toBe(101);
    const socket = res.webSocket;
    if (!socket) throw new Error('expected a WebSocket on 101 response');
    const closed = Promise.withResolvers<number>();
    socket.accept();
    socket.addEventListener('close', event => closed.resolve(event.code));
    return closed.promise;
  };

  const getSessionCookie = async () => {
    let capturedMail: { to: string; url: string; token: string } | null = null;
    const emailSender: EmailSender = async mail => {
      capturedMail = mail;
    };
    const authApp = createApp({ emailSender });

    await authApp.request(
      'http://localhost/api/auth/sign-in/magic-link',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: getWebOrigin(env) },
        body: JSON.stringify({ email: 'relayuser@example.com', name: 'Relay User' }),
      },
      env,
    );

    if (!capturedMail) throw new Error('Magic link email not sent');
    const mail: { to: string; url: string; token: string } = capturedMail;
    const verifyRes = await authApp.request(mail.url, { method: 'GET' }, env);
    return verifyRes.headers.get('set-cookie') ?? '';
  };

  it('rejects requests without Upgrade: websocket with 426 UPGRADE_REQUIRED', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/v1/relay?host=imap.gmail.com&port=993',
      {
        method: 'GET',
        headers: { Origin: getWebOrigin(env) },
      },
      env,
    );

    expect(res.status).toBe(426);
    const body = await res.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('UPGRADE_REQUIRED');
  });

  it('rejects HEAD requests even when carrying Upgrade: websocket with 426', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/v1/relay?host=imap.gmail.com&port=993',
      {
        method: 'HEAD',
        headers: { Upgrade: 'websocket', Origin: getWebOrigin(env) },
      },
      env,
    );

    expect(res.status).toBe(426);
  });

  it('closes with 4401 signed-out when Upgrade carries the app Origin but no session', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/v1/relay?host=imap.gmail.com&port=993',
      {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Origin: getWebOrigin(env),
        },
      },
      env,
    );

    expect(await readCloseCode(res)).toBe(RELAY_CLOSE_CODES['signed-out']);
    expect(connect).not.toHaveBeenCalled();
  });

  it('rejects requests with session but bad Origin with 403 FORBIDDEN', async () => {
    const app = createApp();
    const cookie = await getSessionCookie();

    const res = await app.request(
      'http://localhost/api/v1/relay?host=imap.gmail.com&port=993',
      {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://evil.attacker.com',
          Cookie: cookie,
        },
      },
      env,
    );

    expect(res.status).toBe(403);
    const body = await res.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('closes with 4400 invalid-target for a disallowed port and logs a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cookie = await getSessionCookie();

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=imap.gmail.com&port=587',
      {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Origin: getWebOrigin(env),
          Cookie: cookie,
        },
      },
      env,
    );

    expect(await readCloseCode(res)).toBe(RELAY_CLOSE_CODES['invalid-target']);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('closes with 4429 rate-limited when the user exceeds the relay limit', async () => {
    const cookie = await getSessionCookie();

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=imap.example.com&port=993',
      {
        headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie },
      },
      { ...env, RELAY_RATE_LIMIT: { limit: async () => ({ success: false }) } },
    );

    expect(await readCloseCode(res)).toBe(RELAY_CLOSE_CODES['rate-limited']);
    expect(connect).not.toHaveBeenCalled();
  });

  it('closes with 4403 not-public for private DNS answers and warns without firing error logs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cookie = await getSessionCookie();
    vi.stubGlobal('fetch', async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: '192.168.1.1' }] }),
    );
    const piped: Promise<unknown>[] = [];

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=private.internal&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => piped.push(work) },
    );

    expect(await readCloseCode(res)).toBe(RELAY_CLOSE_CODES['not-public']);
    await Promise.all(piped);
    expect(connect).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
  });

  it('closes with 4404 on NXDOMAIN/SERVFAIL (warn) and 4503 on resolver outage (error)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cookie = await getSessionCookie();

    vi.stubGlobal('fetch', async () => Response.json({ Status: 3 }));
    const missingPiped: Promise<unknown>[] = [];
    const missing = await createApp().request(
      'http://localhost/api/v1/relay?host=missing.example.test&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => missingPiped.push(work) },
    );
    expect(await readCloseCode(missing)).toBe(RELAY_CLOSE_CODES['host-not-found']);
    await Promise.all(missingPiped);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();

    vi.stubGlobal('fetch', async () => Response.json({ Status: 2 }));
    const servfailPiped: Promise<unknown>[] = [];
    const servfail = await createApp().request(
      'http://localhost/api/v1/relay?host=servfail.example.test&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => servfailPiped.push(work) },
    );
    expect(await readCloseCode(servfail)).toBe(RELAY_CLOSE_CODES['host-not-found']);
    await Promise.all(servfailPiped);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(warn.mock.calls[1]?.[0]))).toMatchObject({
      reason: 'host-not-found',
      error: 'DNS status 2',
    });
    expect(error).not.toHaveBeenCalled();

    vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
    const outagePiped: Promise<unknown>[] = [];
    const outage = await createApp().request(
      'http://localhost/api/v1/relay?host=outage.example.test&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => outagePiped.push(work) },
    );
    expect(await readCloseCode(outage)).toBe(RELAY_CLOSE_CODES['lookup-failed']);
    await Promise.all(outagePiped);
    expect(error).toHaveBeenCalledOnce();
  });

  it('closes with 4502 connect-failed and logs the underlying socket error when opened rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const closeSocket = vi.fn(async () => {});
    vi.mocked(connect).mockImplementation(
      () =>
        ({
          opened: Promise.reject(new Error('proxy request failed')),
          close: closeSocket,
        }) as unknown as Socket,
    );
    const cookie = await getSessionCookie();
    vi.stubGlobal('fetch', async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }),
    );
    const piped: Promise<unknown>[] = [];

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=refused.example.com&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => piped.push(work) },
    );

    expect(await readCloseCode(res)).toBe(RELAY_CLOSE_CODES['connect-failed']);
    await Promise.all(piped);
    expect(closeSocket).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'relay',
      code: RELAY_CLOSE_CODES['connect-failed'],
      reason: 'connect-failed',
      hostname: 'refused.example.com',
      port: 993,
      address: '93.184.216.34',
      error: 'proxy request failed',
    });
  });

  it('closes with 4504 connect-timed-out after CONNECT_TIMEOUT_MS and triggers socket.close() without awaiting it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const neverOpens = Promise.withResolvers<SocketInfo>();
    const neverCloses = Promise.withResolvers<void>();
    const closeSocket = vi.fn(() => neverCloses.promise);
    vi.mocked(connect).mockImplementation(
      () =>
        ({
          opened: neverOpens.promise,
          close: closeSocket,
        }) as unknown as Socket,
    );
    const cookie = await getSessionCookie();
    vi.stubGlobal('fetch', async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: '198.51.100.10' }] }),
    );
    const piped: Promise<unknown>[] = [];

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=mail.example.test&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => piped.push(work) },
    );

    const closed = readCloseCode(res);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(await closed).toBe(RELAY_CLOSE_CODES['connect-timed-out']);
    await Promise.all(piped);
    expect(closeSocket).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'relay',
      code: RELAY_CLOSE_CODES['connect-timed-out'],
      reason: 'connect-timed-out',
      hostname: 'mail.example.test',
      port: 993,
      address: '198.51.100.10',
    });
  });

  it('closes the pending TCP socket and logs nothing when the browser leaves mid-dial', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const neverOpens = Promise.withResolvers<SocketInfo>();
    const closeSocket = vi.fn(async () => {});
    vi.mocked(connect).mockImplementation(
      () =>
        ({
          opened: neverOpens.promise,
          close: closeSocket,
        }) as unknown as Socket,
    );
    const cookie = await getSessionCookie();
    vi.stubGlobal('fetch', async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: '198.51.100.10' }] }),
    );
    const piped: Promise<unknown>[] = [];

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=slow.example.test&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => piped.push(work) },
    );
    const browser = res.webSocket;
    if (!browser) throw new Error('expected a WebSocket on 101 response');
    browser.accept();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    browser.close(1000);
    await Promise.all(piped);
    expect(closeSocket).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('brackets IPv6 addresses when calling connect() for an IPv6-only host behind a CNAME', async () => {
    const fromMailServer = new TransformStream<Uint8Array, Uint8Array>();
    const toMailServer = new TransformStream<Uint8Array, Uint8Array>();
    vi.mocked(connect).mockImplementation(
      () =>
        ({
          readable: fromMailServer.readable,
          writable: toMailServer.writable,
          opened: Promise.resolve({}),
          closed: Promise.resolve(),
          close: async () => {},
        }) as unknown as Socket,
    );
    const cookie = await getSessionCookie();
    vi.stubGlobal('fetch', async (url: string | URL | Request) =>
      url.toString().includes('type=AAAA')
        ? Response.json({
            Status: 0,
            Answer: [
              { type: 5, data: 'v6target.example.test.' },
              { type: 28, data: '2606:4700::1111' },
            ],
          })
        : Response.json({
            Status: 0,
            Answer: [{ type: 5, data: 'v6target.example.test.' }],
          }),
    );
    const piped: Promise<unknown>[] = [];

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=v6only.example.test&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => piped.push(work) },
    );
    const browser = res.webSocket;
    if (!browser) throw new Error('expected a WebSocket on 101 response');
    browser.accept();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    expect(vi.mocked(connect).mock.calls).toEqual([
      [
        { hostname: '[2606:4700::1111]', port: 993 },
        { secureTransport: 'off', allowHalfOpen: true },
      ],
    ]);
    await fromMailServer.writable.close();
    await Promise.all(piped);
  });

  it('opens the socket with TLS off, to the address that was checked, and pipes it', async () => {
    const fromMailServer = new TransformStream<Uint8Array, Uint8Array>();
    const toMailServer = new TransformStream<Uint8Array, Uint8Array>();
    vi.mocked(connect).mockReturnValue({
      readable: fromMailServer.readable,
      writable: toMailServer.writable,
      opened: Promise.resolve({}),
      closed: Promise.resolve(),
      close: async () => {},
    } as unknown as Socket);
    const cookie = await getSessionCookie();
    vi.stubGlobal('fetch', async () =>
      Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }),
    );
    const piped: Promise<unknown>[] = [];

    const res = await createApp().request(
      'http://localhost/api/v1/relay?host=imap.example.com&port=993',
      { headers: { Upgrade: 'websocket', Origin: getWebOrigin(env), Cookie: cookie } },
      env,
      { waitUntil: work => piped.push(work) },
    );

    expect(res.status).toBe(101);

    const browser = res.webSocket;
    if (!browser) throw new Error('The upgrade answered no WebSocket');
    browser.accept();
    browser.send(new Uint8Array([22, 3, 1]));
    const { value: bytesAtMailServer } = await toMailServer.readable.getReader().read();
    expect(bytesAtMailServer).toEqual(new Uint8Array([22, 3, 1]));
    expect(vi.mocked(connect).mock.calls).toEqual([
      [
        { hostname: '93.184.216.34', port: 993 },
        { secureTransport: 'off', allowHalfOpen: true },
      ],
    ]);

    await fromMailServer.writable.close();
    await Promise.all(piped);
  });
});
