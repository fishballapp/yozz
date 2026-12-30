import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import type { ByteDuplex } from '@yozz.app/tls';
import { type RelayCloseReason, relayCloseReasonOf } from '@yozz.app/vault-contract/relay';
import { getApiBaseUrl } from '../vault/api-base-url';

export type RelayTransport = ByteDuplex & {
  readonly flush: () => Promise<void>;
  readonly close: () => void;
  /**
   * The relay's `4xxx` refusal reason if the server closed this socket; awaits the pending `close`
   * event when the socket is already `CLOSING` so a `write()` race cannot hide the code.
   */
  readonly relayCloseReason: () => Promise<RelayCloseReason | undefined>;
};

const WRITE_WINDOW_BYTES = 512 * 1024;
const ACK_STALL_MS = 60 * 1000;

export const openRelayTransport = (
  host: string,
  port: 993 | 465,
  signal?: AbortSignal,
  onProgress?: () => void,
): Promise<Result<RelayTransport, MailConnectionFailure>> =>
  new Promise(resolve => {
    if (signal?.aborted === true) {
      resolve({ ok: false, error: { kind: 'cancelled' } });
      return;
    }
    const base = getApiBaseUrl()
      .replace(/^https:\/\//, 'wss://')
      .replace(/^http:\/\//, 'ws://');
    let socket: WebSocket;
    try {
      socket = new WebSocket(
        `${base.replace(/\/$/, '')}/api/v1/relay?host=${encodeURIComponent(host)}&port=${port}`,
      );
      socket.binaryType = 'arraybuffer';
    } catch {
      resolve({ ok: false, error: { kind: 'relay', reason: 'unreachable' } });
      return;
    }

    let hasOpened = false;
    let isEnded = false;
    let isLocallyClosed = false;
    let serverCloseCode: number | null = null;
    const closed = Promise.withResolvers<number | null>();
    const chunks: Uint8Array[] = [];
    let head = 0;
    let waiter: ((chunk: Uint8Array | null) => void) | null = null;
    let sentBytes = 0;
    let ackedBytes = 0;
    const ackWaiters: PromiseWithResolvers<void>[] = [];
    let ackStall: ReturnType<typeof setTimeout> | undefined;

    const deliver = (chunk: Uint8Array | null) => {
      const pending = waiter;
      if (pending === null) return;
      waiter = null;
      pending(chunk);
    };

    const end = (reason = 'Relay connection closed', isLocal = true) => {
      if (isEnded) return;
      isEnded = true;
      if (isLocal) {
        isLocallyClosed = true;
        closed.resolve(null);
        if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
          socket.close();
        }
      }
      clearTimeout(ackStall);
      deliver(null);
      for (const ack of ackWaiters.splice(0)) ack.reject(new Error(reason));
    };

    const waitForAck = (): Promise<void> => {
      if (isEnded) return Promise.reject(new Error('Relay connection closed'));
      ackStall ??= setTimeout(() => end('Relay stopped acknowledging writes'), ACK_STALL_MS);
      const ack = Promise.withResolvers<void>();
      ackWaiters.push(ack);
      return ack.promise;
    };

    const onAck = (text: string) => {
      const n = Number(text);
      if (!/^\d+$/.test(text) || n > sentBytes) {
        end();
        return;
      }
      ackedBytes = n;
      clearTimeout(ackStall);
      ackStall = undefined;
      for (const ack of ackWaiters.splice(0)) ack.resolve();
      onProgress?.();
    };

    const cleanup = () => {
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
    };

    const onOpen = () => {
      hasOpened = true;
      cleanup();
      socket.addEventListener('message', event => {
        if (typeof event.data === 'string') return onAck(event.data);
        if (!(event.data instanceof ArrayBuffer)) return end();
        const chunk = new Uint8Array(event.data);
        if (waiter !== null) {
          deliver(chunk);
        } else {
          chunks.push(chunk);
        }
      });
      // No post-open `error` listener: per WHATWG WebSocket, `close` always follows and carries
      // the server's 4xxx code. Closing locally on `error` would mask that code.
      socket.addEventListener('close', event => {
        const code = typeof event.code === 'number' ? event.code : null;
        serverCloseCode = code;
        closed.resolve(code);
        end('Relay connection closed', false);
      });
      resolve({
        ok: true,
        value: {
          read: () => {
            if (head < chunks.length) {
              const next = chunks[head++] as Uint8Array;
              if (head === chunks.length) {
                chunks.length = 0;
                head = 0;
              }
              return Promise.resolve(next);
            }
            if (isEnded) return Promise.resolve(null);
            return new Promise(res => {
              waiter = res;
            });
          },
          write: async bytes => {
            const copy = bytes.slice();
            while (sentBytes - ackedBytes >= WRITE_WINDOW_BYTES) await waitForAck();
            if (isEnded || socket.readyState !== WebSocket.OPEN) {
              throw new Error('Relay connection closed');
            }
            sentBytes += copy.byteLength;
            socket.send(copy.buffer);
          },
          flush: async () => {
            const target = sentBytes;
            while (ackedBytes < target) await waitForAck();
          },
          close: () => end(),
          relayCloseReason: async () => {
            if (serverCloseCode !== null) return relayCloseReasonOf(serverCloseCode);
            if (isLocallyClosed) return undefined;
            if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
              const code = await closed.promise;
              return code === null ? undefined : relayCloseReasonOf(code);
            }
            return undefined;
          },
        },
      });
    };

    const failOpen = () => {
      if (hasOpened) return;
      cleanup();
      resolve({ ok: false, error: { kind: 'relay', reason: 'unreachable' } });
    };
    const onError = failOpen;
    const onClose = failOpen;

    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    signal?.addEventListener(
      'abort',
      () => {
        if (hasOpened) return end();
        cleanup();
        socket.close();
        resolve({ ok: false, error: { kind: 'cancelled' } });
      },
      { once: true },
    );
  });
