import { RELAY_CLOSE_CODES } from '@yozz.app/vault-contract/relay';
import { describe, expect, it, vi } from 'vitest';
import {
  ACK_BATCH_BYTES,
  MAX_QUEUED_BYTES,
  pipeSocket,
  type RelayDialResult,
  WS_CLOSE_NORMAL,
  WS_CLOSE_TOO_LARGE,
  WS_CLOSE_UNSUPPORTED,
} from '../src/relay/pipe.ts';

/** A write `pipeSocket` handed to TCP, held open until the test lets TCP take it. */
type PendingWrite = {
  readonly chunk: Uint8Array;
  readonly accept: () => void;
};

/** What the relay writes lands in `nextWrite()`; what the "mail server" says goes in through `peer`. */
const fakeSocket = () => {
  const writes: PendingWrite[] = [];
  const waiters: Array<(write: PendingWrite) => void> = [];
  const writeSideEnded = Promise.withResolvers<'closed' | 'aborted'>();
  const toTcp = new WritableStream<Uint8Array>(
    {
      write: chunk => {
        const done = Promise.withResolvers<void>();
        const entry: PendingWrite = { chunk, accept: () => done.resolve() };
        const waiter = waiters.shift();
        if (waiter === undefined) {
          writes.push(entry);
        } else {
          waiter(entry);
        }
        return done.promise;
      },
      close: () => {
        writeSideEnded.resolve('closed');
      },
      abort: () => {
        writeSideEnded.resolve('aborted');
      },
    },
    { highWaterMark: 1 },
  );
  const fromTcp = new TransformStream<Uint8Array, Uint8Array>();
  let isSocketClosed = false;
  const socket = {
    readable: fromTcp.readable,
    writable: toTcp,
    closed: Promise.resolve(),
    opened: Promise.resolve({}),
    close: async () => {
      isSocketClosed = true;
    },
  } as unknown as Socket;
  const nextWrite = (): Promise<PendingWrite> => {
    const queued = writes.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    const pending = Promise.withResolvers<PendingWrite>();
    waiters.push(pending.resolve);
    return pending.promise;
  };
  const takeChunk = async (): Promise<Uint8Array> => {
    const write = await nextWrite();
    write.accept();
    return write.chunk;
  };
  return {
    socket,
    peer: fromTcp.writable.getWriter(),
    nextWrite,
    takeChunk,
    writeSideEnded: writeSideEnded.promise,
    isClosed: () => isSocketClosed,
  };
};

const TARGET = { hostname: 'imap.example.com', port: 993 } as const;

const pipe = (
  options: {
    readonly overrideSend?: () => void;
    readonly dial?: (signal: AbortSignal) => Promise<RelayDialResult>;
  } = {},
) => {
  const tcp = fakeSocket();
  const pair = new WebSocketPair();
  pair[1].accept();
  if (options.overrideSend !== undefined) pair[1].send = options.overrideSend;
  const sendSpy = vi.spyOn(pair[1], 'send');
  const pendingWork: Promise<unknown>[] = [];
  const dial = options.dial ?? (async () => ({ ok: true, socket: tcp.socket }) as const);
  pipeSocket(pair[1], dial, TARGET, { waitUntil: work => pendingWork.push(work) });

  // Registered after `pipeSocket`, so its own listeners have already updated queue/close state.
  let receivedFrames = 0;
  const frameWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  pair[1].addEventListener('message', () => {
    receivedFrames += 1;
    for (let index = frameWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = frameWaiters[index];
      if (waiter !== undefined && receivedFrames >= waiter.count) {
        frameWaiters.splice(index, 1);
        waiter.resolve();
      }
    }
  });
  const serverClosed = Promise.withResolvers<void>();
  pair[1].addEventListener('close', () => serverClosed.resolve());

  const client = pair[0];
  client.accept();
  const closeCode = new Promise<number>(resolve =>
    client.addEventListener('close', event => resolve(event.code)),
  );
  const acks: number[] = [];
  const ackWaiters: Array<{ readonly minimum: number; readonly resolve: (value: number) => void }> =
    [];
  client.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    const total = Number(event.data);
    acks.push(total);
    for (let index = ackWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = ackWaiters[index];
      if (waiter !== undefined && total >= waiter.minimum) {
        ackWaiters.splice(index, 1);
        waiter.resolve(total);
      }
    }
  });

  const waitForFrames = (count: number): Promise<void> => {
    if (receivedFrames >= count) return Promise.resolve();
    const pending = Promise.withResolvers<void>();
    frameWaiters.push({ count, resolve: pending.resolve });
    return pending.promise;
  };
  const waitForAck = (minimum: number): Promise<number> => {
    const latest = acks.at(-1);
    if (latest !== undefined && latest >= minimum) return Promise.resolve(latest);
    const pending = Promise.withResolvers<number>();
    ackWaiters.push({ minimum, resolve: pending.resolve });
    return pending.promise;
  };

  return {
    ...tcp,
    client,
    closeCode,
    serverClosed: serverClosed.promise,
    acks,
    sendSpy,
    waitForFrames,
    waitForAck,
    settled: () => Promise.all(pendingWork),
  };
};

describe('pipeSocket', () => {
  it('forwards a binary frame to TCP and TCP bytes back to the client', async () => {
    const { client, peer, takeChunk } = pipe();
    // Inside the Worker a binary frame arrives as a Blob.
    const fromClient = Promise.withResolvers<Uint8Array>();
    client.addEventListener('message', event => {
      if (typeof event.data === 'string') return;
      void (async () => {
        fromClient.resolve(new Uint8Array(await (event.data as Blob).arrayBuffer()));
      })();
    });
    client.send(new Uint8Array([1, 2, 3]));
    expect(await takeChunk()).toEqual(new Uint8Array([1, 2, 3]));
    await peer.write(new Uint8Array([9]));
    expect(await fromClient.promise).toEqual(new Uint8Array([9]));
  });

  it('closes the client with 1000 once the TCP peer sends FIN', async () => {
    const { peer, closeCode, isClosed } = pipe();
    await peer.close();
    expect(await closeCode).toBe(WS_CLOSE_NORMAL);
    expect(isClosed()).toBe(true);
  });

  it('FINs the TCP write side after the client closes, without aborting it', async () => {
    const { client, takeChunk, writeSideEnded } = pipe();
    client.send(new Uint8Array([7]));
    client.close(1000);
    expect(await takeChunk()).toEqual(new Uint8Array([7]));
    expect(await writeSideEnded).toBe('closed');
  });

  it('refuses a string frame with 1003', async () => {
    const { client, closeCode } = pipe();
    client.send('hello');
    expect(await closeCode).toBe(WS_CLOSE_UNSUPPORTED);
  });

  it('refuses a frame that would overflow the queue with 1009', async () => {
    const { client, closeCode } = pipe();
    client.send(new Uint8Array(MAX_QUEUED_BYTES + 1));
    expect(await closeCode).toBe(WS_CLOSE_TOO_LARGE);
  });

  describe('acknowledgements', () => {
    it('reports a small tail, and only once TCP has taken it', async () => {
      const { client, nextWrite, acks, sendSpy, waitForAck } = pipe();
      client.send(new Uint8Array(3));
      const write = await nextWrite();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(acks).toEqual([]);
      write.accept();
      expect(await waitForAck(3)).toBe(3);
      expect(acks).toEqual([3]);
    });

    it('counts cumulatively, and batches while the queue has a backlog', async () => {
      const { client, takeChunk, acks, waitForFrames, waitForAck } = pipe();
      const frames = 40;
      const size = 16 * 1024;
      for (let i = 0; i < frames; i += 1) client.send(new Uint8Array(size));
      await waitForFrames(frames);
      for (let i = 0; i < frames; i += 1) await takeChunk();
      await waitForAck(frames * size);
      expect(acks.at(-1)).toBe(frames * size);
      expect(acks.length).toBeLessThanOrEqual((frames * size) / ACK_BATCH_BYTES + 1);
      expect(acks).toEqual(acks.toSorted((a, b) => a - b));
    });

    it('carries a stream far past the queue ceiling when the sender keeps to its window', async () => {
      const { client, takeChunk, closeCode, waitForAck } = pipe();
      const size = 16 * 1024;
      const frames = 640; // 10 MiB, ten times the ceiling
      const window = 512 * 1024;
      let isClosed = false;
      void (async () => {
        await closeCode;
        isClosed = true;
      })();
      const sender = (async () => {
        for (let i = 0; i < frames; i += 1) {
          const requiredAck = (i + 1) * size - window;
          if (requiredAck > 0) await waitForAck(requiredAck);
          client.send(new Uint8Array(size).fill(i % 251));
        }
      })();
      for (let i = 0; i < frames; i += 1) {
        const value = await takeChunk();
        expect(value[0]).toBe(i % 251);
      }
      await sender;
      expect(await waitForAck(frames * size)).toBe(frames * size);
      expect(isClosed).toBe(false);
    });

    it('sends none into a closed socket, and still drains to the FIN', async () => {
      const send = vi.fn();
      const { client, takeChunk, serverClosed, writeSideEnded } = pipe({ overrideSend: send });
      client.send(new Uint8Array(1));
      client.send(new Uint8Array(1));
      client.close(1000);
      await serverClosed; // the relay has seen the close, with both writes still queued
      await takeChunk();
      await takeChunk();
      expect(await writeSideEnded).toBe('closed');
      expect(send).not.toHaveBeenCalled();
    });

    it('survives a send that throws, without taking it for a TCP failure', async () => {
      const sendAttempted = Promise.withResolvers<void>();
      const { client, takeChunk } = pipe({
        overrideSend: () => {
          sendAttempted.resolve();
          throw new TypeError('send() after close');
        },
      });
      client.send(new Uint8Array(1));
      expect(await takeChunk()).toEqual(new Uint8Array(1));
      await sendAttempted.promise;
      client.send(new Uint8Array(2));
      expect(await takeChunk()).toEqual(new Uint8Array(2));
    });
  });

  describe('dialing phase', () => {
    it('queues binary frames sent before TCP opens and flushes them once connected', async () => {
      const dial = Promise.withResolvers<RelayDialResult>();
      const tcp = fakeSocket();
      const { client, waitForFrames, waitForAck } = pipe({ dial: () => dial.promise });
      client.send(new Uint8Array([22, 3, 1]));
      await waitForFrames(1);

      dial.resolve({ ok: true, socket: tcp.socket });
      expect(await tcp.takeChunk()).toEqual(new Uint8Array([22, 3, 1]));
      expect(await waitForAck(3)).toBe(3);
    });

    it('closes with the typed 4xxx code and drops queued frames when the dial fails', async () => {
      const dial = Promise.withResolvers<RelayDialResult>();
      const { client, closeCode, waitForFrames, settled } = pipe({ dial: () => dial.promise });
      client.send(new Uint8Array([22, 3, 1]));
      await waitForFrames(1);

      dial.resolve({ ok: false, reason: 'connect-timed-out' });
      expect(await closeCode).toBe(RELAY_CLOSE_CODES['connect-timed-out']);
      await settled();
    });

    it('aborts the dial and closes a late socket without draining when the browser leaves mid-dial', async () => {
      const dial = Promise.withResolvers<RelayDialResult>();
      const tcp = fakeSocket();
      let dialSignal: AbortSignal | undefined;
      const { client, serverClosed, settled } = pipe({
        dial: signal => {
          dialSignal = signal;
          return dial.promise;
        },
      });
      client.send(new Uint8Array([22, 3, 1]));
      client.close(1000);
      await serverClosed;
      expect(dialSignal?.aborted).toBe(true);

      dial.resolve({ ok: true, socket: tcp.socket });
      await settled();
      expect(tcp.isClosed()).toBe(true);
    });
  });
});
