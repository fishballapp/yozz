import { RELAY_CLOSE_CODES } from '@yozz.app/vault-contract/relay';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openRelayTransport, type RelayTransport } from './transport';

type Listener = (event: { data?: unknown; code?: number }) => void;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  binaryType = 'blob';
  url: string;
  listeners: Record<string, Listener[]> = {};
  sent: ArrayBuffer[] = [];
  readyState = FakeWebSocket.CONNECTING;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(event: string, listener: Listener) {
    this.listeners[event] = this.listeners[event] ?? [];
    this.listeners[event].push(listener);
  }

  removeEventListener(event: string, listener: Listener) {
    if (this.listeners[event]) {
      this.listeners[event] = this.listeners[event].filter(l => l !== listener);
    }
  }

  send(data: ArrayBuffer) {
    if (this.readyState !== FakeWebSocket.OPEN) return; // a real one drops it without a word
    this.sent.push(data);
  }

  close(code = 1000) {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', { code });
  }

  emit(event: string, data: unknown) {
    for (const listener of this.listeners[event] ?? []) {
      listener(data as { data?: unknown; code?: number });
    }
  }

  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open', {});
  }

  simulateMessage(data: unknown) {
    this.emit('message', { data });
  }

  simulateError() {
    this.emit('error', {});
  }
}

const openTransport = async (
  host = 'imap.example.com',
  port: 993 | 465 = 993,
  signal?: AbortSignal,
  onProgress?: () => void,
) => {
  const promise = openRelayTransport(host, port, signal, onProgress);
  const ws = FakeWebSocket.instances.at(-1);
  if (ws === undefined) throw new Error('no socket was opened');
  ws.simulateOpen();
  const opened = await promise;
  if (!opened.ok) throw new Error(`expected transport to open, got ${opened.error.kind}`);
  return { ws, transport: opened.value };
};

describe('openRelayTransport', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sets binaryType to arraybuffer and resolves on open', async () => {
    const { ws, transport } = await openTransport();
    expect(ws.binaryType).toBe('arraybuffer');
    expect(ws.url).toContain('host=imap.example.com');
    expect(ws.url).toContain('port=993');

    transport.close();
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
  });

  it('fails with relay/unreachable on error or close before open', async () => {
    const errored = openRelayTransport('imap.example.com', 993);
    FakeWebSocket.instances[0]?.simulateError();
    expect(await errored).toEqual({
      ok: false,
      error: { kind: 'relay', reason: 'unreachable' },
    });

    const closed = openRelayTransport('imap.example.com', 993);
    FakeWebSocket.instances[1]?.close(1006);
    expect(await closed).toEqual({
      ok: false,
      error: { kind: 'relay', reason: 'unreachable' },
    });
  });

  it('fails with cancelled when aborted before open', async () => {
    const controller = new AbortController();
    const opening = openRelayTransport('imap.example.com', 993, controller.signal);
    controller.abort();
    expect(await opening).toEqual({ ok: false, error: { kind: 'cancelled' } });
  });

  it('fails with relay/unreachable if WebSocket construction throws synchronously', async () => {
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor() {
          throw new DOMException('Blocked by CSP', 'SecurityError');
        }
      },
    );
    expect(await openRelayTransport('imap.example.com', 993)).toEqual({
      ok: false,
      error: { kind: 'relay', reason: 'unreachable' },
    });
  });

  it('unblocks a pending CLOSING close-code wait when aborted', async () => {
    const controller = new AbortController();
    const { ws, transport } = await openTransport('imap.example.com', 993, controller.signal);
    ws.readyState = FakeWebSocket.CLOSING;
    const pendingReason = transport.relayCloseReason();
    controller.abort();
    expect(await pendingReason).toBeUndefined();
  });

  it('records 4xxx server close codes even when error precedes close or write hits CLOSING', async () => {
    const first = await openTransport();
    // Simulate a browser firing error right before a 4xxx close: the code must survive.
    first.ws.simulateError();
    first.ws.close(RELAY_CLOSE_CODES['connect-timed-out']);
    expect(await first.transport.relayCloseReason()).toBe('connect-timed-out');

    const second = await openTransport();
    second.ws.readyState = FakeWebSocket.CLOSING;
    await expect(second.transport.write(new Uint8Array([1]))).rejects.toThrow('closed');
    const pendingReason = second.transport.relayCloseReason();
    second.ws.close(RELAY_CLOSE_CODES['host-not-found']);
    expect(await pendingReason).toBe('host-not-found');

    const third = await openTransport();
    expect(await third.transport.relayCloseReason()).toBeUndefined();
    third.transport.close();
    expect(await third.transport.relayCloseReason()).toBeUndefined();
  });

  it('queues binary frames and reads them in order', async () => {
    const { ws, transport } = await openTransport();

    ws.simulateMessage(new Uint8Array([1, 2, 3]).buffer);
    ws.simulateMessage(new Uint8Array([4, 5]).buffer);

    expect(await transport.read()).toEqual(new Uint8Array([1, 2, 3]));
    expect(await transport.read()).toEqual(new Uint8Array([4, 5]));
  });

  it('resolves a pending read with null on close', async () => {
    const { ws, transport } = await openTransport();
    const readPromise = transport.read();
    ws.close();
    expect(await readPromise).toBeNull();
  });

  it('ends the stream and resolves null when a non-numeric text frame is received', async () => {
    const { ws, transport } = await openTransport();
    const readPromise = transport.read();
    ws.simulateMessage('corrupt text frame');
    expect(await readPromise).toBeNull();
    expect(await transport.read()).toBeNull();
  });

  it('write copies bytes before sending', async () => {
    const { ws, transport } = await openTransport();
    const source = new Uint8Array([10, 20, 30]);
    await transport.write(source);
    source[0] = 99;

    expect(ws.sent.length).toBe(1);
    const sentBuffer = ws.sent[0];
    if (sentBuffer === undefined) throw new Error('no buffer was sent');
    expect(new Uint8Array(sentBuffer)).toEqual(new Uint8Array([10, 20, 30]));
  });

  describe('flow control', () => {
    const RECORD = new Uint8Array(16 * 1024);
    const WINDOW_RECORDS = 32; // 512 KiB

    const open = (onProgress?: () => void) =>
      openTransport('smtp.example.com', 465, undefined, onProgress);

    const fillWindow = async (transport: RelayTransport) => {
      for (let i = 0; i < WINDOW_RECORDS; i += 1) await transport.write(RECORD);
    };

    const isSettled = async (promise: Promise<unknown>) => {
      let hasSettled = false;
      void promise.then(
        () => {
          hasSettled = true;
        },
        () => {
          hasSettled = true;
        },
      );
      for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
      return hasSettled;
    };

    it('holds a write once the window is full, until an acknowledgement frees it', async () => {
      const { ws, transport } = await open();
      await fillWindow(transport);
      const held = transport.write(RECORD);
      expect(await isSettled(held)).toBe(false);
      expect(ws.sent.length).toBe(WINDOW_RECORDS);
      ws.simulateMessage(String(RECORD.length));
      await held;
      expect(ws.sent.length).toBe(WINDOW_RECORDS + 1);
    });

    it('paces a large stream so that no more than the window is ever unacknowledged', async () => {
      const { ws, transport } = await open();
      const records = 640; // 10 MiB
      let acked = 0;
      let peak = 0;
      const sending = (async () => {
        for (let i = 0; i < records; i += 1) await transport.write(RECORD);
      })();
      while (acked < records * RECORD.length) {
        for (let turn = 0; turn < WINDOW_RECORDS + 4; turn += 1) await Promise.resolve();
        const sent = ws.sent.length * RECORD.length;
        if (sent === acked) throw new Error('sender stalled before acknowledging all records');
        peak = Math.max(peak, sent - acked);
        // What the relay does: batches a backlog, and reports all of it once it has drained.
        acked = sent;
        ws.simulateMessage(String(acked));
      }
      await sending;
      expect(ws.sent.length).toBe(records);
      expect(peak).toBeLessThanOrEqual(512 * 1024);
    });

    it('takes an acknowledgement without a read, and never as a read', async () => {
      const { ws, transport } = await open();
      await transport.write(RECORD);
      const read = transport.read();
      ws.simulateMessage(String(RECORD.length));
      expect(await isSettled(read)).toBe(false);
      ws.simulateMessage(new Uint8Array([7]).buffer);
      expect(await read).toEqual(new Uint8Array([7]));
    });

    it('tells of every acknowledgement', async () => {
      const onProgress = vi.fn();
      const { ws, transport } = await open(onProgress);
      await transport.write(RECORD);
      ws.simulateMessage('16');
      ws.simulateMessage(String(RECORD.length));
      expect(onProgress).toHaveBeenCalledTimes(2);
    });

    it('flushes once everything sent so far is acknowledged, tail included', async () => {
      const { ws, transport } = await open();
      await transport.flush(); // nothing sent, nothing to wait for
      await transport.write(new Uint8Array(3));
      const flushed = transport.flush();
      ws.simulateMessage('2');
      expect(await isSettled(flushed)).toBe(false);
      ws.simulateMessage('3');
      await flushed;
    });

    it.each([
      ['the socket closes', (ws: FakeWebSocket) => ws.close()],
      ['the caller closes', (_: FakeWebSocket, t: RelayTransport) => t.close()],
    ])('rejects every writer and flush waiting when %s', async (_label, drop) => {
      const { ws, transport } = await open();
      await fillWindow(transport);
      const waiting = [transport.write(RECORD), transport.write(RECORD), transport.flush()];
      const read = transport.read();
      drop(ws, transport);
      for (const outcome of await Promise.allSettled(waiting)) {
        expect(outcome.status).toBe('rejected');
      }
      expect(await read).toBeNull();
      expect(ws.sent.length).toBe(WINDOW_RECORDS);
    });

    it('rejects a waiting writer on abort', async () => {
      const controller = new AbortController();
      const { transport } = await openTransport('smtp.example.com', 465, controller.signal);
      await fillWindow(transport);
      const held = transport.write(RECORD);
      controller.abort();
      await expect(held).rejects.toThrow('closed');
    });

    it('throws on a write once the socket has closed, or begun to', async () => {
      const closed = await open();
      closed.ws.close();
      await expect(closed.transport.write(RECORD)).rejects.toThrow('closed');

      const closing = await open();
      closing.ws.readyState = FakeWebSocket.CLOSING; // the close event has not fired yet
      await expect(closing.transport.write(RECORD)).rejects.toThrow('closed');
      expect(closing.ws.sent).toEqual([]);
    });

    it('rejects a flush of bytes the relay never confirmed, but not of bytes it did', async () => {
      const { ws, transport } = await open();
      await transport.write(new Uint8Array(3));
      ws.simulateMessage('3');
      ws.close();
      await transport.flush();

      const dropped = await open();
      await dropped.transport.write(new Uint8Array(3));
      dropped.ws.close();
      await expect(dropped.transport.flush()).rejects.toThrow('closed');
    });

    it('ends the stream on an acknowledgement of more than was sent', async () => {
      const { ws, transport } = await open();
      const read = transport.read();
      ws.simulateMessage('1');
      expect(await read).toBeNull();
      await expect(transport.write(RECORD)).rejects.toThrow('closed');
    });

    describe('when acknowledgements stop', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('ends the connection after a minute of no progress, not a minute of waiting', async () => {
        const { ws, transport } = await open();
        await transport.write(new Uint8Array(10));
        const flushed = transport.flush();
        const outcome = flushed.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(50_000);
        ws.simulateMessage('5');
        await vi.advanceTimersByTimeAsync(50_000);
        expect(ws.readyState).toBe(FakeWebSocket.OPEN);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
        expect(await outcome).toEqual(new Error('Relay stopped acknowledging writes'));
      });

      it('never times out a connection nothing is waiting on', async () => {
        const { ws, transport } = await open();
        await transport.write(new Uint8Array(10));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(ws.readyState).toBe(FakeWebSocket.OPEN);
      });
    });
  });
});
