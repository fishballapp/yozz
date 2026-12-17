import { uint16At } from './bytes.ts';
import { MAX_RECORD_CIPHERTEXT, RECORD_HEADER_LENGTH } from './record.ts';
import type { AlertDescription } from './wire.ts';

export type RecordReaderResult =
  | { readonly ok: true; readonly kind: 'record'; readonly record: Uint8Array }
  | { readonly ok: true; readonly kind: 'eof' }
  | { readonly ok: false; readonly kind: 'truncated' }
  | { readonly ok: false; readonly kind: 'alert'; readonly description: AlertDescription };

/** How many spent chunks to leave in place before paying to shift the rest down. */
const MAX_SPENT_CHUNKS = 64;

/**
 * Cuts a transport's chunks into whole records. A record inside one chunk comes back as a view of
 * it; only one that spans chunks is copied.
 */
export class RecordReader {
  private chunks: Uint8Array[] = [];
  /** Index of the first chunk with unread bytes, and where in it they start. */
  private headIndex = 0;
  private headOffset = 0;
  private unreadLength = 0;
  private readonly readChunk: () => Promise<Uint8Array | null>;

  constructor(readChunk?: () => Promise<Uint8Array | null>) {
    this.readChunk = readChunk ?? (() => Promise.resolve(null));
  }

  feed(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.unreadLength += chunk.length;
  }

  private dropSpentChunks(): void {
    if (this.headIndex === this.chunks.length) {
      this.chunks.length = 0;
      this.headIndex = 0;
    } else if (this.headIndex >= MAX_SPENT_CHUNKS) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  private advanceInHeadChunk(head: Uint8Array, count: number): void {
    this.headOffset += count;
    if (this.headOffset < head.length) return;
    this.headIndex++;
    this.headOffset = 0;
  }

  /** The length field of the next record, whose header is buffered whole. */
  private peekRecordLength(): number {
    const head = this.chunks[this.headIndex];
    if (head !== undefined && this.headOffset + RECORD_HEADER_LENGTH <= head.length) {
      return uint16At(head, this.headOffset + 3);
    }
    return (this.peekByte(3) << 8) | this.peekByte(4);
  }

  private peekByte(index: number): number {
    let remaining = index;
    let chunkOffset = this.headOffset;
    for (let i = this.headIndex; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (chunk === undefined) break;
      const unreadInChunk = chunk.length - chunkOffset;
      if (remaining < unreadInChunk) return chunk[chunkOffset + remaining] ?? 0;
      remaining -= unreadInChunk;
      chunkOffset = 0;
    }
    return 0;
  }

  private take(length: number): Uint8Array {
    this.unreadLength -= length;
    const head = this.chunks[this.headIndex];
    if (head !== undefined && this.headOffset + length <= head.length) {
      const view = head.subarray(this.headOffset, this.headOffset + length);
      this.advanceInHeadChunk(head, length);
      this.dropSpentChunks();
      return view;
    }
    const joined = new Uint8Array(length);
    for (let written = 0; written < length; ) {
      const chunk = this.chunks[this.headIndex];
      if (chunk === undefined) break;
      const count = Math.min(chunk.length - this.headOffset, length - written);
      joined.set(chunk.subarray(this.headOffset, this.headOffset + count), written);
      written += count;
      this.advanceInHeadChunk(chunk, count);
    }
    this.dropSpentChunks();
    return joined;
  }

  /** The next record if it is already buffered whole, else `null`. */
  tryReadRecordSync(): RecordReaderResult | null {
    if (this.unreadLength < RECORD_HEADER_LENGTH) return null;
    const length = this.peekRecordLength();
    if (length > MAX_RECORD_CIPHERTEXT) {
      return { ok: false, kind: 'alert', description: 'record_overflow' };
    }
    const recordLength = RECORD_HEADER_LENGTH + length;
    return this.unreadLength < recordLength
      ? null
      : { ok: true, kind: 'record', record: this.take(recordLength) };
  }

  async readRecord(): Promise<RecordReaderResult> {
    for (;;) {
      const buffered = this.tryReadRecordSync();
      if (buffered !== null) return buffered;
      const chunk = await this.readChunk();
      if (chunk === null) {
        return this.unreadLength === 0
          ? { ok: true, kind: 'eof' }
          : { ok: false, kind: 'truncated' };
      }
      this.feed(chunk);
    }
  }
}
