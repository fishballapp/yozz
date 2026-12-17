import type { RelayTarget } from './target.ts';

export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_UNSUPPORTED = 1003;
export const WS_CLOSE_TOO_LARGE = 1009;
export const WS_CLOSE_INTERNAL_ERROR = 1011;

export const MAX_QUEUED_BYTES = 1024 * 1024;
/** How far the written total may run ahead of the last acknowledgement while frames are queued. */
export const ACK_BATCH_BYTES = 64 * 1024;
/** Below this many taken frames, compacting the queue costs more than the slots it frees. */
const MIN_FRAMES_TO_COMPACT = 32;

type QueuedFrame = { readonly data: unknown; readonly size: number };

/** A binary frame arrives as a `Blob`, and `new Uint8Array(blob)` is silently zero bytes. */
const toBytes = async (data: unknown): Promise<Uint8Array | null> => {
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (!ArrayBuffer.isView(data)) return null;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

/**
 * Copies bytes both ways between the browser's WebSocket and the mail server's TCP socket. A
 * WebSocket has no backpressure, so the browser keeps to a window: each text frame it gets is the
 * total of its bytes TCP has taken so far.
 */
export const pipeSocket = (
  server: WebSocket,
  socket: Socket,
  target: RelayTarget,
  executionContext: Pick<ExecutionContext, 'waitUntil'>,
): void => {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();

  let isWebSocketClosed = false;
  let isWriterEnded = false;

  const queue: QueuedFrame[] = [];
  let nextFrameIndex = 0;
  let draining: Promise<void> | null = null;

  let queuedBytes = 0;
  let writtenBytes = 0;
  let acknowledgedBytes = 0;

  const log = (reason: string, error?: unknown) => {
    const { hostname, port } = target;
    // biome-ignore lint/suspicious/noConsole: the relay's only diagnostics channel
    console.error(
      JSON.stringify({
        event: 'relay',
        hostname,
        port,
        reason,
        error: error instanceof Error ? error.message : error,
      }),
    );
  };

  const closeWebSocket = (code: number, reason: string) => {
    if (isWebSocketClosed) return;
    isWebSocketClosed = true;
    try {
      server.close(code, reason);
    } catch {
      // The browser closed it in the same moment.
    }
  };

  const clearQueue = () => {
    queue.length = 0;
    nextFrameIndex = 0;
  };

  const abort = (code: number, reason: string) => {
    log(reason);
    closeWebSocket(code, reason);
    isWriterEnded = true;
    clearQueue();
    void writer.abort(new Error(reason)).catch(() => {});
    void socket.close().catch(() => {});
  };

  /** First in, first out by an index: `shift()` would move every frame behind it. */
  const takeNextFrame = (): QueuedFrame | undefined => {
    const frame = queue[nextFrameIndex];
    if (frame === undefined) {
      clearQueue();
      return undefined;
    }
    nextFrameIndex += 1;
    if (nextFrameIndex > MIN_FRAMES_TO_COMPACT && nextFrameIndex * 2 >= queue.length) {
      queue.splice(0, nextFrameIndex);
      nextFrameIndex = 0;
    }
    return frame;
  };

  /** Batched while frames are queued; the last of them always reports the whole total. */
  const acknowledge = () => {
    if (isWebSocketClosed || writtenBytes === acknowledgedBytes) return;
    if (queuedBytes > 0 && writtenBytes - acknowledgedBytes < ACK_BATCH_BYTES) return;
    acknowledgedBytes = writtenBytes;
    try {
      server.send(String(writtenBytes));
    } catch {
      // The browser closed in the same moment; the frames behind this still drain to the FIN.
    }
  };

  const writeFrame = async ({ data, size }: QueuedFrame) => {
    try {
      const bytes = await toBytes(data);
      if (bytes === null) throw new Error('unsupported frame type');
      await writer.write(bytes);
      writtenBytes += size;
    } catch (error) {
      if (!isWriterEnded) {
        log('TCP write failed', error);
        abort(WS_CLOSE_INTERNAL_ERROR, 'TCP write failed');
      }
    } finally {
      queuedBytes -= size;
      acknowledge();
    }
  };

  const drainQueue = async () => {
    for (let frame = takeNextFrame(); frame !== undefined; frame = takeNextFrame()) {
      await writeFrame(frame);
    }
    // The FIN, behind everything queued before it.
    if (isWriterEnded) await writer.close().catch(() => {});
    draining = null;
  };

  /**
   * Runs one drain at a time: a running one picks up what was queued since. Called only with a frame
   * queued or the writer ended, so a drain always has something to wait for.
   */
  const drain = () => {
    draining ??= drainQueue();
  };

  const endWriter = () => {
    if (isWriterEnded) return;
    isWriterEnded = true;
    drain();
  };

  server.addEventListener('message', ({ data }) => {
    if (isWebSocketClosed || isWriterEnded) return;
    if (typeof data === 'string') {
      abort(WS_CLOSE_UNSUPPORTED, 'string frame on a binary relay');
      return;
    }
    const size = data instanceof Blob ? data.size : (data as ArrayBufferLike).byteLength;
    if (typeof size !== 'number') {
      abort(WS_CLOSE_UNSUPPORTED, 'unsupported frame type');
      return;
    }
    if (queuedBytes + size > MAX_QUEUED_BYTES) {
      abort(WS_CLOSE_TOO_LARGE, 'WS->TCP queue exceeded MAX_QUEUED_BYTES');
      return;
    }
    queuedBytes += size;
    queue.push({ data, size });
    drain();
  });

  // Only our write side ends, and the read loop runs on: closing with bytes unread sends a RST.
  const onBrowserGone = () => {
    isWebSocketClosed = true;
    endWriter();
  };
  server.addEventListener('close', onBrowserGone);
  server.addEventListener('error', onBrowserGone);

  const copyTcpToWebSocket = async () => {
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        if (!isWebSocketClosed) server.send(read.value);
      }
      endWriter();
      await draining;
      closeWebSocket(WS_CLOSE_NORMAL, 'peer closed');
    } catch (error) {
      log('TCP read failed', error);
      closeWebSocket(WS_CLOSE_INTERNAL_ERROR, 'TCP read failed');
    } finally {
      await socket.close().catch(() => {});
    }
  };
  executionContext.waitUntil(copyTcpToWebSocket());
};
