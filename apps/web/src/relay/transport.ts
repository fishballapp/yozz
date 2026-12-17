import type { ByteDuplex } from '@yozz.app/tls';
import { getApiBaseUrl } from '../vault/api-base-url';

export type RelayErrorKind = 'refused';

export class RelayError extends Error {
  readonly kind: RelayErrorKind;
  constructor(kind: RelayErrorKind, message?: string) {
    super(message ?? `Relay connection ${kind}`);
    this.name = 'RelayError';
    this.kind = kind;
  }
}

export type RelayTransport = ByteDuplex & {
  readonly flush: () => Promise<void>;
  readonly close: () => void;
};

const WRITE_WINDOW_BYTES = 512 * 1024;
const ACK_STALL_MS = 60 * 1000;

export const openRelayTransport = (
  host: string,
  port: 993 | 465,
  signal?: AbortSignal,
  onProgress?: () => void,
): Promise<RelayTransport> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new RelayError('refused', 'Cancelled before the connection was opened'));
      return;
    }
    const base = getApiBaseUrl()
      .replace(/^https:\/\//, 'wss://')
      .replace(/^http:\/\//, 'ws://');
    const socket = new WebSocket(
      `${base.replace(/\/$/, '')}/api/v1/relay?host=${encodeURIComponent(host)}&port=${port}`,
    );
    socket.binaryType = 'arraybuffer';

    let hasOpened = false;
    let isEnded = false;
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

    const end = (reason = 'Relay connection closed') => {
      if (isEnded) return;
      isEnded = true;
      socket.close();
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
      socket.addEventListener('close', () => end());
      socket.addEventListener('error', () => end());
      resolve({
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
      });
    };

    const failOpen = (message: string) => () => {
      if (hasOpened) return;
      cleanup();
      reject(new RelayError('refused', message));
    };
    const onError = failOpen('WebSocket error before connection established');
    const onClose = failOpen('WebSocket closed before connection established');

    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    signal?.addEventListener(
      'abort',
      () => {
        if (hasOpened) return end();
        cleanup();
        socket.close();
        reject(new RelayError('refused', 'Cancelled before the connection was opened'));
      },
      { once: true },
    );
  });
