/**
 * A peer still writing when we close must not have its write fail. Under `destroy()` the peer
 * still received our parting bytes; what a RST breaks is the peer's write, which is BoGo's
 * `write: broken pipe` where `bad record MAC` was expected. The shim exits the moment the close
 * resolves, and exiting closes the socket outright, so a close that returns before the peer has
 * stopped writing breaks it just the same. The `destroy` case is the control.
 */
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import { endGracefully } from './socket-transport.ts';

const UNREAD = Uint8Array.from([1, 2, 3, 4]);
/** The alert, in the real shape. */
const LAST_WORD = Uint8Array.from([0x15, 0x03, 0x03]);

const writeChunk = (socket: Socket, bytes: Uint8Array): Promise<string | null> =>
  new Promise(resolve => {
    socket.write(bytes, error => {
      if (error == null) {
        resolve(null);
        return;
      }
      const errno = error as NodeJS.ErrnoException;
      resolve(errno.code ?? errno.message);
    });
  });

const addressOf = (server: Server): AddressInfo => {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error(`expected a TCP address, got ${JSON.stringify(address)}`);
  }
  return address;
};

let open: Server | undefined;
afterEach(async () => {
  vi.useRealTimers();
  const server = open;
  open = undefined;
  if (server === undefined) return;
  await new Promise<void>(resolve => server.close(() => resolve()));
});

type Aftermath = {
  /** The error code the peer's write failed with, or `'landed'`. */
  readonly write: string;
  /** Asserted on the graceful side only; `destroy()` was measured delivering them too. */
  readonly heardLastWord: boolean;
  /** Bytes drained by the client without attaching a test `'data'` listener. */
  readonly clientBytesRead: number;
};

/**
 * The client never reads on its own, so `UNREAD` sits in its receive buffer when it closes, and
 * the peer goes on writing while the close is under way, as the runner's flight does.
 */
const peerWriteDuringClose = async (
  close: (socket: Socket) => Promise<void>,
  expectFailure: boolean,
): Promise<Aftermath> => {
  // Node auto-ends its side on a FIN by default; BoGo's peer is Go, and Go keeps writing.
  const server = createServer({ allowHalfOpen: true });
  open = server;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = addressOf(server);

  const accepted = new Promise<Socket>(resolve => server.once('connection', resolve));
  const client = await new Promise<Socket>(resolve => {
    const socket = connect({ port, host: '127.0.0.1' }, () => resolve(socket));
  });
  let peer: Socket | undefined;
  try {
    peer = await accepted;

    const errors: string[] = [];
    peer.on('error', (error: NodeJS.ErrnoException) => errors.push(error.code ?? error.message));

    await writeChunk(peer, UNREAD);

    const heard: number[] = [];
    peer.on('data', (chunk: Buffer) => heard.push(...chunk));
    const peerSawPeerClose = Promise.withResolvers<void>();
    for (const event of ['end', 'close', 'error'] as const) {
      peer.once(event, () => peerSawPeerClose.resolve());
    }

    if (!expectFailure) {
      // Control `endGracefully`'s quiet linger timer so slow runners never finish before drain.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    }

    client.write(LAST_WORD);
    const closed = close(client);
    await peerSawPeerClose.promise;

    if (expectFailure) {
      // The first write after a reset can still land in the send buffer; probe until the peer sees the reset.
      await vi.waitFor(async () => {
        if (errors.length === 0 && peer !== undefined) {
          const writeError = await writeChunk(peer, UNREAD);
          if (writeError !== null) errors.push(writeError);
        }
        expect(errors.length).toBeGreaterThan(0);
      });
    } else {
      const firstError = await writeChunk(peer, UNREAD);
      if (firstError !== null) errors.push(firstError);
      const secondError = await writeChunk(peer, UNREAD);
      if (secondError !== null) errors.push(secondError);
      // `bytesRead` observes `endGracefully`'s own drain without forcing flowing mode in the test.
      await vi.waitFor(() => {
        expect(errors.length > 0 || client.bytesRead >= UNREAD.length * 3).toBe(true);
      });
      await vi.advanceTimersByTimeAsync(errors.length > 0 ? 2_000 : 250);
    }

    await closed;
    const failure = errors[0] ?? 'landed';
    const heardLastWord = heard.length >= LAST_WORD.length;
    const { bytesRead: clientBytesRead } = client;
    return { write: failure, heardLastWord, clientBytesRead };
  } finally {
    peer?.destroy();
    client.destroy();
  }
};

test('ending gracefully, then exiting, leaves the peer able to write and to read our last word', async () => {
  const after = await peerWriteDuringClose(async socket => {
    await endGracefully(socket);
    // What process.exit does to the shim's socket.
    socket.destroy();
  }, false);
  expect(after.write).toBe('landed');
  expect(after.heardLastWord).toBe(true);
  expect(after.clientBytesRead).toBe(UNREAD.length * 3);
});

test("destroy() is what breaks the peer's write — the behaviour endGracefully replaced", async () => {
  const after = await peerWriteDuringClose(async socket => {
    socket.destroy();
  }, true);
  expect(after.write).not.toBe('landed');
  expect(['EPIPE', 'ECONNRESET']).toContain(after.write);
});
