import { createImapClient, type ImapClient, type ImapUntagged } from '@yozz.app/imap';
import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { type ByteDuplex, createSmtpClient, type SmtpClient } from '@yozz.app/smtp';
import { startTls, type TlsFailure, type TlsSession } from '@yozz.app/tls';
import type { RelayCloseReason } from '@yozz.app/vault-contract/relay';
import { YOZZ_VALIDATOR } from '@yozz.app/x509';
import { trustAnchors } from './anchors';
import { peerKey, saveSession, takeSession } from './session-store';
import { openRelayTransport } from './transport';

export type MailConnection = Readonly<{
  client: ImapClient;
  close: () => Promise<void>;
  resumed: boolean;
}>;
export type SmtpConnection = Readonly<{ client: SmtpClient; close: () => Promise<void> }>;

type MailResult<T> = Result<T, MailConnectionFailure>;
const fail = (error: MailConnectionFailure): MailResult<never> => ({ ok: false, error });

const failureFromRelayReason = (reason: RelayCloseReason, port: number): MailConnectionFailure => {
  switch (reason) {
    case 'signed-out':
    case 'rate-limited':
    case 'lookup-failed':
      return { kind: 'relay', reason };
    case 'invalid-target':
    case 'host-not-found':
    case 'not-public':
    case 'connect-failed':
    case 'connect-timed-out':
      return { kind: 'unreachable', reason, port };
  }
};

export const describeTlsFailure = (f: TlsFailure): string => {
  if (f.kind === 'truncated') return 'connection truncated';
  if (f.kind === 'alert-received-unknown') return `server sent unknown alert ${f.code}`;
  if (f.kind === 'certificate') {
    return `certificate ${f.reason.code} (${f.alert.description}, chain=${f.chain})`;
  }
  const d = f.alert.description;
  if (d === 'protocol_version') return 'unsupported TLS version (protocol_version)';
  if (f.kind === 'alert-sent') return `we sent ${d}`;
  return d === 'handshake_failure' || d === 'insufficient_security'
    ? `server refused the handshake (${d}); it may require older TLS or a client certificate`
    : `server sent ${d}`;
};

const errorText = (e: unknown): string => {
  if (!(e instanceof Error)) return String(e);
  return e.message || String('code' in e ? ((e as { code: unknown }).code ?? e.name) : e.name);
};

const step = async <T>(
  kind: 'tls' | 'error',
  run: () => Promise<T>,
  prefix = '',
): Promise<MailResult<T>> => {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return fail({ kind, detail: `${prefix}${errorText(error)}` });
  }
};

const onceClose = (graceful: () => Promise<unknown>, closeTls: () => Promise<void>) => {
  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    await graceful().catch(() => {});
    await closeTls();
  };
};

type TlsDuplex = Readonly<{
  duplex: ByteDuplex & { readonly close: () => Promise<void> };
  close: () => Promise<void>;
  resumed: boolean;
}>;

/** Implicit-TLS connection; validates chain every time and offers any stored session once. */
export const openTlsDuplex = async (
  { host, port }: { readonly host: string; readonly port: number },
  expectedPort: 993 | 465,
  onTraffic: () => void = () => {},
  signal?: AbortSignal,
): Promise<MailResult<TlsDuplex>> => {
  if (port !== expectedPort) {
    return fail({ kind: 'unreachable', reason: 'invalid-target', port, expectedPort });
  }
  const anchors = await step('tls', trustAnchors, 'Trust anchor compilation failed: ');
  if (!anchors.ok) return anchors;
  const peer = peerKey(host, port);
  const stored = await step('error', () => takeSession(peer), 'Session store: ');
  if (!stored.ok) return stored;

  let offered: TlsSession | null = stored.value;
  for (;;) {
    const opened = await openRelayTransport(host, port, signal, onTraffic);
    if (!opened.ok) return opened;
    const transport = opened.value;
    // The relay dials upstream inside the WebSocket, so a failed dial surfaces here as an aborted
    // or truncated handshake. Read the 4xxx close code before closing locally.
    const tls = await step('tls', () =>
      startTls({
        transport,
        serverName: host,
        trustAnchors: anchors.value,
        validationTime: Temporal.Now.instant(),
        validator: YOZZ_VALIDATOR,
        session: offered ?? undefined,
        onSession: next => saveSession(peer, next),
      }),
    );
    if (!tls.ok) {
      const relayReason = await transport.relayCloseReason();
      transport.close();
      if (relayReason !== undefined) return fail(failureFromRelayReason(relayReason, port));
      return signal?.aborted === true ? fail({ kind: 'cancelled' }) : tls;
    }
    if (tls.value.ok) {
      const { connection: tlsConn, isResumed: resumed } = tls.value;
      const close = async () => {
        await tlsConn.close().catch(() => {});
        try {
          transport.close();
        } catch {}
      };
      return {
        ok: true,
        value: {
          resumed,
          close,
          duplex: {
            read: async () => {
              const res = await tlsConn.read();
              if (!res.ok || res.kind === 'closed') return null;
              onTraffic();
              return res.bytes;
            },
            write: async bytes => {
              onTraffic();
              const res = await tlsConn.write(bytes);
              if (!res.ok) throw new Error(`TLS write error: ${describeTlsFailure(res.reason)}`);
            },
            flush: transport.flush,
            close,
          },
        },
      };
    }
    const relayReason = await transport.relayCloseReason();
    transport.close();
    if (relayReason !== undefined) return fail(failureFromRelayReason(relayReason, port));
    if (signal?.aborted === true) return fail({ kind: 'cancelled' });
    const { reason } = tls.value;
    if (reason.kind === 'certificate' && reason.chain === 'session-stored' && offered !== null) {
      offered = null;
      continue;
    }
    return fail({ kind: 'tls', detail: describeTlsFailure(reason) });
  }
};

const abortTls = async (
  closeTls: () => Promise<void>,
  error: MailConnectionFailure,
  quit?: () => Promise<unknown>,
) => {
  await quit?.().catch(() => {});
  await closeTls();
  return fail(error);
};

export const connectImap = async (
  imap: AddressRecord['imap'] & {},
  options?: {
    onUntagged?: (r: ImapUntagged) => void;
    onTraffic?: () => void;
    signal?: AbortSignal;
  },
): Promise<MailResult<MailConnection>> => {
  const tls = await openTlsDuplex(imap, 993, options?.onTraffic, options?.signal);
  if (!tls.ok) return tls;
  const { duplex, close: closeTls, resumed } = tls.value;
  const client = createImapClient(duplex, { onUntagged: options?.onUntagged });
  const greeting = await client.greeting();
  if (!greeting.ok) return abortTls(closeTls, { kind: 'imap', reason: greeting.reason });
  const auth = await client.authenticate(imap.username, imap.password);
  if (!auth.ok) {
    return abortTls(
      closeTls,
      auth.reason.kind === 'no'
        ? { kind: 'auth', text: auth.reason.text }
        : { kind: 'imap', reason: auth.reason },
      () => client.logout(),
    );
  }
  return {
    ok: true,
    value: { client, close: onceClose(() => client.logout(), closeTls), resumed },
  };
};

export const connectSmtp = async (
  smtp: AddressRecord['smtp'],
): Promise<MailResult<SmtpConnection>> => {
  const controller = new AbortController();
  const limit = setTimeout(() => controller.abort(), 60_000);
  const tls = await openTlsDuplex(smtp, 465, undefined, controller.signal);
  clearTimeout(limit);
  if (!tls.ok) return controller.signal.aborted ? fail({ kind: 'stalled' }) : tls;
  const { duplex, close: closeTls } = tls.value;
  const client = createSmtpClient(duplex);
  const banner = await client.greeting();
  if (!banner.ok) return abortTls(closeTls, { kind: 'smtp', reason: banner.reason });
  const caps = await client.ehlo('yozz.app');
  if (!caps.ok) return abortTls(closeTls, { kind: 'smtp', reason: caps.reason });
  const auth = await client.authenticate(smtp.username, smtp.password);
  if (!auth.ok) {
    return abortTls(
      closeTls,
      auth.reason.kind === 'reply' && auth.reason.code >= 500
        ? { kind: 'auth', text: auth.reason.text }
        : { kind: 'smtp', reason: auth.reason },
      () => client.quit(),
    );
  }
  return { ok: true, value: { client, close: onceClose(() => client.quit(), closeTls) } };
};
