import { resolveTxt } from 'node:dns/promises';
import { type TLSSocket, connect as tlsConnect } from 'node:tls';
import type { ImapClient, ImapUntagged } from '@yozz.app/imap';
import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import type { TxtLookup } from '@yozz.app/mail/threads/dkim';
import type { SmtpClient } from '@yozz.app/smtp';
import * as Context from 'effect/Context';
import * as Layer from 'effect/Layer';

/** Where an address's mail server is, and how it logs in. */
type ServerAccount = AddressRecord['smtp'];
type ConnectionResult<Connection> = Result<Connection, MailConnectionFailure>;

export type ByteDuplex = Readonly<{
  /** The next bytes the server sent; null once it has closed. */
  read: () => Promise<Uint8Array | null>;
  write: (bytes: Uint8Array) => Promise<void>;
}>;
export type MailSocket = Readonly<{
  duplex: ByteDuplex;
  /** How long the server may say nothing before the connection is given up; 0 for no limit. */
  setQuietLimit: (limitMs: number) => void;
  destroy: () => void;
}>;
export type ImapConnection = Readonly<{
  client: ImapClient;
  setQuietLimit: (limitMs: number) => void;
  close: () => Promise<void>;
}>;
export type SmtpConnection = Readonly<{ client: SmtpClient; close: () => Promise<void> }>;
export const QUIET_LIMIT_MS = 60_000;

const errorCodeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error ? String(error.code) : '';

/** The TXT records of a name: none when it has none, null when the lookup got no answer. */
const lookupTxt: TxtLookup = async name => {
  try {
    const records = await resolveTxt(name);
    return records.map(chunks => chunks.join(''));
  } catch (error) {
    return ['ENOTFOUND', 'ENODATA'].includes(errorCodeOf(error)) ? [] : null;
  }
};

const socketDuplex = (socket: TLSSocket): ByteDuplex => {
  // Read from `nextChunkIndex` on rather than shifted, which would move every chunk left behind it.
  const unreadChunks: Uint8Array[] = [];
  let nextChunkIndex = 0;
  let hasEnded = false;
  let resolvePendingRead: ((chunk: Uint8Array | null) => void) | null = null;
  const answerPendingRead = (chunk: Uint8Array | null) => {
    const resolveRead = resolvePendingRead;
    resolvePendingRead = null;
    resolveRead?.(chunk);
  };

  socket.on('data', (chunk: Buffer) => {
    if (resolvePendingRead === null) {
      unreadChunks.push(chunk);
    } else {
      answerPendingRead(chunk);
    }
  });
  for (const endEvent of ['end', 'close', 'error'] as const) {
    socket.on(endEvent, () => {
      hasEnded = true;
      answerPendingRead(null);
    });
  }

  return {
    read: () => {
      const chunk = unreadChunks[nextChunkIndex];
      if (chunk !== undefined) {
        nextChunkIndex += 1;
        if (nextChunkIndex === unreadChunks.length) {
          unreadChunks.length = 0;
          nextChunkIndex = 0;
        }
        return Promise.resolve(chunk);
      }
      if (hasEnded) return Promise.resolve(null);
      return new Promise(resolve => {
        resolvePendingRead = resolve;
      });
    },
    write: bytes =>
      new Promise((resolve, reject) => {
        socket.write(bytes, error => (error == null ? resolve() : reject(error)));
      }),
  };
};

const openTls = (
  { host, port }: ServerAccount,
  signal?: AbortSignal,
): Promise<ConnectionResult<MailSocket>> =>
  new Promise(resolve => {
    const socket = tlsConnect({ host, port, servername: host });
    signal?.addEventListener('abort', () => socket.destroy(new Error('cancelled')), { once: true });
    socket.setTimeout(QUIET_LIMIT_MS, () => socket.destroy(new Error(`${host} stopped answering`)));
    socket.once('secureConnect', () =>
      resolve({
        ok: true,
        value: {
          duplex: socketDuplex(socket),
          setQuietLimit: limitMs => socket.setTimeout(limitMs),
          destroy: () => socket.destroy(),
        },
      }),
    );
    socket.once('error', error => {
      socket.destroy();
      // Node leaves the message empty when every address of a host refused; the code still says why.
      resolve({ ok: false, error: { kind: 'tls', detail: error.message || errorCodeOf(error) } });
    });
  });

export class MailServers extends Context.Service<
  MailServers,
  Readonly<{
    open: (server: ServerAccount, signal?: AbortSignal) => Promise<ConnectionResult<MailSocket>>;
    lookupTxt: TxtLookup;
  }>
>()('@yozz.app/cli/MailServers') {
  static readonly layerTls = Layer.succeed(
    MailServers,
    MailServers.of({ open: openTls, lookupTxt }),
  );
}

/** Says goodbye and drops the socket, the first time only. */
const closeOnce = (sayGoodbye: () => Promise<unknown>, destroy: () => void) => {
  let isClosed = false;
  return async () => {
    if (isClosed) return;
    isClosed = true;
    await sayGoodbye().catch(() => {});
    destroy();
  };
};
const fail = (error: MailConnectionFailure): Result<never, MailConnectionFailure> => ({
  ok: false,
  error,
});
const wrongPort = (port: number, expectedPort: 993 | 465, protocol: string) =>
  fail({ kind: 'error', detail: `Port ${port} is not the ${protocol} port (${expectedPort})` });

export const connectImap = async (
  { open }: MailServers['Service'],
  imap: ServerAccount,
  {
    onUntagged,
    signal,
  }: Readonly<{ onUntagged: (response: ImapUntagged) => void; signal: AbortSignal }>,
): Promise<ConnectionResult<ImapConnection>> => {
  if (imap.port !== 993) return wrongPort(imap.port, 993, 'IMAPS');
  if (signal.aborted) return fail({ kind: 'cancelled' });
  const [{ createImapClient }, opened] = await Promise.all([
    import('@yozz.app/imap'),
    open(imap, signal),
  ]);
  if (!opened.ok) return opened;
  const { duplex, setQuietLimit, destroy } = opened.value;
  if (signal.aborted) destroy();
  signal.addEventListener('abort', destroy, { once: true });
  const client = createImapClient(duplex, { onUntagged });
  const greeting = await client.greeting();
  if (!greeting.ok) {
    destroy();
    return fail({ kind: 'imap', reason: greeting.reason });
  }
  const authenticated = await client.authenticate(imap.username, imap.password);
  if (!authenticated.ok) {
    await client.logout().catch(() => {});
    destroy();
    return fail(
      authenticated.reason.kind === 'no'
        ? { kind: 'auth', text: authenticated.reason.text }
        : { kind: 'imap', reason: authenticated.reason },
    );
  }
  return {
    ok: true,
    value: { client, setQuietLimit, close: closeOnce(() => client.logout(), destroy) },
  };
};

export const connectSmtp = async (
  { open }: MailServers['Service'],
  smtp: ServerAccount,
): Promise<ConnectionResult<SmtpConnection>> => {
  if (smtp.port !== 465) return wrongPort(smtp.port, 465, 'SMTPS');
  const [{ createSmtpClient, DATA_END_TIMEOUT_MS }, opened] = await Promise.all([
    import('@yozz.app/smtp'),
    open(smtp),
  ]);
  if (!opened.ok) return opened;
  const { duplex, setQuietLimit, destroy } = opened.value;
  setQuietLimit(DATA_END_TIMEOUT_MS);
  const client = createSmtpClient(duplex);
  const greeting = await client.greeting();
  if (!greeting.ok) {
    destroy();
    return fail({ kind: 'smtp', reason: greeting.reason });
  }
  const capabilities = await client.ehlo('yozz.app');
  if (!capabilities.ok) {
    destroy();
    return fail({ kind: 'smtp', reason: capabilities.reason });
  }
  const authenticated = await client.authenticate(smtp.username, smtp.password);
  if (!authenticated.ok) {
    await client.quit().catch(() => {});
    destroy();
    return fail(
      authenticated.reason.kind === 'reply' && authenticated.reason.code >= 500
        ? { kind: 'auth', text: authenticated.reason.text }
        : { kind: 'smtp', reason: authenticated.reason },
    );
  }
  return { ok: true, value: { client, close: closeOnce(() => client.quit(), destroy) } };
};
