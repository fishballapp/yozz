import { drainFetchSummaries } from './fetch-fast.ts';
import type { ImapMessageSummary } from './fetch-projection.ts';
import type { ConnectionLifecycle } from './lifecycle.ts';
import { type ImapResponse, parseResponse } from './response.ts';
import type { ImapResult } from './result.ts';
import { type ReadLineResume, readLogicalLine, tokenizeLogicalLine } from './tokenizer.ts';

const MIN_BUFFER_LENGTH = 16 * 1024;

type LineReaderOptions = {
  /** Null once the transport has ended. */
  readonly readChunk: () => Promise<Uint8Array | null>;
  readonly lifecycle: ConnectionLifecycle;
  readonly maxLiteralBytes: number;
};

/**
 * Cuts a transport's chunks into whole responses. The unread bytes sit in one buffer that is reused,
 * so whatever a response keeps of it must be copied out, as `readLogicalLine` does with literals.
 */
export class LineReader {
  private readonly readChunk: () => Promise<Uint8Array | null>;
  private readonly lifecycle: ConnectionLifecycle;
  private readonly maxLiteralBytes: number;
  private buffer = new Uint8Array(0);
  /** The unread bytes are `buffer[unreadStart..unreadEnd]`. */
  private unreadStart = 0;
  private unreadEnd = 0;
  /** Set while the general parser is partway through the response at `unreadStart`. */
  private partialLine: ReadLineResume | null = null;

  constructor({ readChunk, lifecycle, maxLiteralBytes }: LineReaderOptions) {
    this.readChunk = readChunk;
    this.lifecycle = lifecycle;
    this.maxLiteralBytes = maxLiteralBytes;
  }

  /** Makes room for `byteCount` bytes after the unread ones, moving those to the front if need be. */
  private reserve(byteCount: number): void {
    const unreadLength = this.unreadEnd - this.unreadStart;
    if (unreadLength > 0 && this.unreadEnd + byteCount <= this.buffer.length) return;
    const neededLength = unreadLength + byteCount;
    if (neededLength <= this.buffer.length) {
      this.buffer.copyWithin(0, this.unreadStart, this.unreadEnd);
    } else {
      const grown = new Uint8Array(
        Math.max(neededLength, this.buffer.length * 2, MIN_BUFFER_LENGTH),
      );
      grown.set(this.buffer.subarray(this.unreadStart, this.unreadEnd));
      this.buffer = grown;
    }
    this.unreadStart = 0;
    this.unreadEnd = unreadLength;
  }

  private async readMore(): Promise<ImapResult<void>> {
    const chunk = await this.readChunk().catch(() => null);
    if (chunk === null) return this.lifecycle.failClosed({ kind: 'closed' });
    this.reserve(chunk.length);
    this.buffer.set(chunk, this.unreadEnd);
    this.unreadEnd += chunk.length;
    return { ok: true, value: undefined };
  }

  /** The next response by the general parser, or null when it is not buffered whole. */
  private tryReadLine(): ImapResult<ImapResponse> | null {
    const unreadLength = this.unreadEnd - this.unreadStart;
    if (unreadLength === 0 || unreadLength < (this.partialLine?.needBytes ?? 0)) return null;
    const read = readLogicalLine(
      this.buffer.subarray(this.unreadStart, this.unreadEnd),
      this.maxLiteralBytes,
      this.partialLine ?? undefined,
      { copyLiterals: true },
    );
    if (read.status === 'failure') return this.lifecycle.failClosed(read.failure);
    if (read.status === 'incomplete') {
      this.partialLine = read;
      return null;
    }
    this.partialLine = null;
    this.unreadStart += read.consumedBytes;
    const tokenized = tokenizeLogicalLine(read.line);
    if (!tokenized.ok) return this.lifecycle.failClosed(tokenized.reason);
    const parsed = parseResponse(tokenized.value);
    return parsed.ok ? parsed : this.lifecycle.failClosed(parsed.reason);
  }

  /**
   * The next response if it is already buffered whole, else null. With `summaries`, the FETCH
   * responses the fast path can read are appended there instead, and the next one that it cannot
   * read is returned.
   */
  tryReadBuffered(summaries?: ImapMessageSummary[]): ImapResult<ImapResponse> | null {
    const { ended } = this.lifecycle;
    if (ended !== null) return ended;
    if (summaries !== undefined && this.partialLine === null) {
      const { consumedBytes, remainder } = drainFetchSummaries(
        this.buffer.subarray(this.unreadStart, this.unreadEnd),
        this.maxLiteralBytes,
        summaries,
      );
      this.unreadStart += consumedBytes;
      if (remainder === 'needs-more-input') return null;
    }
    return this.tryReadLine();
  }

  /** As `tryReadBuffered`, reading from the transport for as long as that has nothing to return. */
  async readNextResponse(summaries?: ImapMessageSummary[]): Promise<ImapResult<ImapResponse>> {
    for (;;) {
      const buffered = this.tryReadBuffered(summaries);
      if (buffered !== null) return buffered;
      const more = await this.readMore();
      if (!more.ok) return more;
    }
  }
}
