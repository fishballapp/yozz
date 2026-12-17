import { type AlertDescription, decodeAlert, encodeAlert, type TlsFailure } from '../alert.ts';
import { chunksOf, concat } from '../bytes.ts';
import { MAX_RECORD_PLAINTEXT, type OpenRecordResult } from '../record.ts';
import type { RecordReaderResult } from '../record-reader.ts';
import { CONTENT_TYPES, type ContentType } from '../wire.ts';
import { type ExtractResult, type HandshakePeer, MAX_WARNING_ALERTS } from './peer.ts';

export type TlsConnection = {
  readonly read: () => Promise<TlsReadResult>;
  readonly write: (plaintext: Uint8Array) => Promise<TlsWriteResult>;
  readonly close: () => Promise<TlsCloseResult>;
  /**
   * RFC 9846 §7.5 (TLS 1.3) or RFC 5705 (TLS 1.2), for channel binding (RFC 9266 `tls-exporter`).
   * On TLS 1.3 a `null` context is an empty one and `label` may not be empty; on TLS 1.2 `null`
   * leaves the context out, and Extended Master Secret is required.
   */
  readonly exportKeyingMaterial: (
    label: string,
    context: Uint8Array | null,
    length: number,
  ) => Promise<Uint8Array>;
};
export type TlsReadResult =
  | { readonly ok: true; readonly kind: 'data'; readonly bytes: Uint8Array }
  | { readonly ok: true; readonly kind: 'closed' }
  | { readonly ok: false; readonly reason: TlsFailure };
export type TlsWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: TlsFailure };
export type TlsCloseResult = TlsWriteResult;

/** BoringSSL's ceiling, pinned by BoGo. Consecutive: it resets when application data arrives. */
const MAX_CONSECUTIVE_EMPTY_RECORDS = 32;
/** AES-GCM's record limit: TLS 1.3 rekeys there, TLS 1.2 has no KeyUpdate and closes. */
export const MAX_AES_GCM_RECORDS = 2n ** 24n;
/** How many records one transport write, or one coalesced read, covers. */
const BATCH_RECORDS = 16;
/** A payload this large says a download is under way, which is worth merging records for. */
const MIN_COALESCED_PAYLOAD = 4096;

const CLOSE_NOTIFY = { level: 'warning', description: 'close_notify' } as const;
const CLOSED_FOR_WRITING: TlsWriteResult = {
  ok: false,
  reason: { kind: 'alert-sent', alert: CLOSE_NOTIFY },
};
const NEEDS_MORE: ExtractResult = { kind: 'need-more' };

/** Where the two versions differ. Everything that seals runs inside the shell's write queue. */
export type ConnectionProtocol = {
  readonly isTls13: boolean;
  readonly openRecord: (record: Uint8Array) => Promise<OpenRecordResult>;
  /** Takes its sequence number when called, so a batch is numbered in call order. */
  readonly sealRecord: (type: ContentType, payload: Uint8Array) => Promise<Uint8Array>;
  /** The bulk path, without a promise per record, where the runtime has synchronous AES-GCM. */
  readonly syncRecords?: {
    readonly open: (record: Uint8Array) => OpenRecordResult;
    /** Seals up to `BATCH_RECORDS` records' worth into one buffer. */
    readonly sealBatch: (plaintext: Uint8Array) => Uint8Array;
  };
  readonly beforeWrite: (recordCount: number) => Promise<'ok' | 'close-limit'>;
  readonly beforeClose?: () => Promise<void>;
  readonly onHandshakeMessage: (
    bytes: Uint8Array,
  ) => Promise<'continue' | { readonly alert: AlertDescription }>;
  readonly onApplicationData?: () => void;
  readonly exportKeyingMaterial: TlsConnection['exportKeyingMaterial'];
};

/** What both versions share: the write queue, the read loop, alerts and close_notify. */
export const createConnectionShell = (
  peer: HandshakePeer,
  protocol: ConnectionProtocol,
): TlsConnection => {
  const { syncRecords } = protocol;
  let writeTail: Promise<unknown> = Promise.resolve();
  /** One at a time, or one AES-GCM (key, nonce) could come to cover two plaintexts. */
  const queueWrite = <T>(write: () => Promise<T>): Promise<T> => {
    const queued = writeTail.then(write, write);
    writeTail = queued.catch(() => {});
    return queued;
  };

  let terminalFailure: TlsFailure | null = null;
  const fail = (reason: TlsFailure) => {
    terminalFailure ??= reason;
    return { ok: false as const, reason };
  };
  /** The failure is set before the alert queues, so a write already waiting gives up unsent. */
  const abort = async (description: AlertDescription) => {
    const failure = fail({ kind: 'alert-sent', alert: { level: 'fatal', description } });
    await queueWrite(() => peer.sendFatalAlert(description));
    return failure;
  };

  // RFC 9846 §6.1: each direction closes on its own, so the peer's close_notify leaves ours writing.
  let isClosedByPeer = false;
  let isClosedForWriting = false;
  let hasSentCloseNotify = false;
  /** Inside the write queue. `false` if the transport failed; a crypto error propagates instead. */
  const sendCloseNotify = async (): Promise<boolean> => {
    if (hasSentCloseNotify) return true;
    hasSentCloseNotify = true;
    await protocol.beforeClose?.();
    const record = await protocol.sealRecord('alert', encodeAlert(CLOSE_NOTIFY));
    return peer.writeToPeer(record);
  };

  // What coalescing read ahead and could not merge, for the next read to take up in order. At most
  // one is set: a record that ends the run unopened, or one already opened.
  let deferredRecord: RecordReaderResult | null = null;
  let deferredOpened: OpenRecordResult | null = null;

  const readNextRecord = async (): Promise<
    | Extract<OpenRecordResult, { readonly ok: true }>
    | Extract<TlsReadResult, { readonly ok: false }>
  > => {
    const openedEarlier = deferredOpened;
    deferredOpened = null;
    if (openedEarlier !== null) {
      return openedEarlier.ok ? openedEarlier : abort(openedEarlier.description);
    }
    const result =
      deferredRecord ?? peer.reader.tryReadRecordSync() ?? (await peer.reader.readRecord());
    deferredRecord = null;
    if (result.kind === 'truncated' || result.kind === 'eof') return fail({ kind: 'truncated' });
    if (!result.ok) return abort(result.description);
    const { record } = result;
    // Not even a ChangeCipherSpec: TLS 1.3 tolerates one only until the peer's Finished.
    if (protocol.isTls13 && record[0] !== CONTENT_TYPES.application_data) {
      return abort('unexpected_message');
    }
    const opened =
      syncRecords === undefined ? await protocol.openRecord(record) : syncRecords.open(record);
    return opened.ok ? opened : abort(opened.description);
  };

  /** Merges the application data already buffered behind `first`, so a download takes fewer reads. */
  const coalesceBuffered = (first: Uint8Array): Uint8Array => {
    if (syncRecords === undefined || first.length < MIN_COALESCED_PAYLOAD) return first;
    const payloads = [first];
    while (payloads.length < BATCH_RECORDS) {
      const next = peer.reader.tryReadRecordSync();
      if (next === null) break;
      if (next.kind !== 'record' || next.record[0] !== CONTENT_TYPES.application_data) {
        deferredRecord = next;
        break;
      }
      const opened = syncRecords.open(next.record);
      if (!opened.ok || opened.type !== 'application_data' || opened.payload.length === 0) {
        deferredOpened = opened;
        break;
      }
      payloads.push(opened.payload);
    }
    return payloads.length === 1 ? first : concat(...payloads);
  };

  let consecutiveEmptyRecords = 0;
  let consecutiveWarnings = 0;

  /** `null` means the alert is one to ignore, and the read goes on. */
  const receiveAlert = async (payload: Uint8Array): Promise<TlsReadResult | null> => {
    const decoded = decodeAlert(payload);
    if (!decoded.ok) {
      const { unknownDescriptionCode: code, description } = decoded;
      return code === undefined
        ? abort(description)
        : fail({ kind: 'alert-received-unknown', code });
    }
    const { alert } = decoded;
    if (alert.description === 'close_notify') {
      isClosedByPeer = true;
      return { ok: true, kind: 'closed' };
    }
    // RFC 9846 §6.1 ignores `user_canceled` alone; RFC 5246 §7.2.2 lets any warning pass.
    const isIgnored = protocol.isTls13
      ? alert.description === 'user_canceled'
      : alert.level === 'warning';
    if (!isIgnored) return fail({ kind: 'alert-received', alert });
    return ++consecutiveWarnings > MAX_WARNING_ALERTS ? abort('unexpected_message') : null;
  };

  /** Reads on until the message `fragment` starts is whole, then hands it to the protocol. */
  const receiveHandshakeFragment = async (fragment: Uint8Array): Promise<TlsReadResult | null> => {
    peer.pushHandshakeBytes(fragment);
    let extracted = peer.extractNextHandshakeMessage();
    while (extracted.kind === 'need-more') {
      const next = await readNextRecord();
      if (!next.ok) return next;
      const isEmptyInTls12 = !protocol.isTls13 && next.payload.length === 0;
      if (next.type !== 'handshake' || isEmptyInTls12) return abort('unexpected_message');
      peer.pushHandshakeBytes(next.payload);
      extracted = peer.extractNextHandshakeMessage();
    }
    return receiveHandshakeMessage(extracted);
  };
  const receiveHandshakeMessage = async (
    extracted: Exclude<ExtractResult, { readonly kind: 'need-more' }>,
  ): Promise<TlsReadResult | null> => {
    if (extracted.kind === 'overflow') return abort('decode_error');
    const handled = await protocol.onHandshakeMessage(extracted.bytes);
    return handled === 'continue' ? null : abort(handled.alert);
  };

  return {
    read: async () => {
      for (;;) {
        if (terminalFailure !== null) return { ok: false, reason: terminalFailure };
        if (isClosedByPeer) return { ok: true, kind: 'closed' };
        // One record can carry several messages.
        const buffered = protocol.isTls13 ? peer.extractNextHandshakeMessage() : NEEDS_MORE;
        if (buffered.kind !== 'need-more') {
          const result = await receiveHandshakeMessage(buffered);
          if (result !== null) return result;
          continue;
        }

        const next = await readNextRecord();
        if (!next.ok) return next;
        const { type, payload } = next;
        if (type === 'application_data') {
          // RFC 9846 §5.4: an empty record is traffic-analysis cover, not data.
          if (payload.length === 0) {
            if (++consecutiveEmptyRecords > MAX_CONSECUTIVE_EMPTY_RECORDS) {
              return abort('unexpected_message');
            }
            continue;
          }
          consecutiveEmptyRecords = 0;
          consecutiveWarnings = 0;
          protocol.onApplicationData?.();
          return { ok: true, kind: 'data', bytes: coalesceBuffered(payload) };
        }
        if (type === 'change_cipher_spec') return abort('unexpected_message');
        if (type === 'handshake' && payload.length === 0 && !protocol.isTls13) {
          return abort('unexpected_message');
        }
        const result = await (type === 'alert'
          ? receiveAlert(payload)
          : receiveHandshakeFragment(payload));
        if (result !== null) return result;
      }
    },

    write: async plaintext => {
      if (terminalFailure !== null) return { ok: false, reason: terminalFailure };
      if (isClosedForWriting) return CLOSED_FOR_WRITING;
      return queueWrite(async () => {
        if (terminalFailure !== null) return { ok: false, reason: terminalFailure };
        const recordCount = Math.ceil(plaintext.length / MAX_RECORD_PLAINTEXT);
        if ((await protocol.beforeWrite(recordCount)) === 'close-limit') {
          isClosedForWriting = true;
          await sendCloseNotify();
          return CLOSED_FOR_WRITING;
        }
        for (const batch of chunksOf(plaintext, MAX_RECORD_PLAINTEXT * BATCH_RECORDS)) {
          if (syncRecords !== undefined) {
            await peer.transport.write(syncRecords.sealBatch(batch));
            continue;
          }
          const records = await Promise.all(
            chunksOf(batch, MAX_RECORD_PLAINTEXT).map(payload =>
              protocol.sealRecord('application_data', payload),
            ),
          );
          for (const record of records) await peer.transport.write(record);
        }
        return { ok: true };
      });
    },

    close: async () => {
      if (isClosedForWriting) return { ok: true };
      isClosedForWriting = true;
      return queueWrite(async () =>
        (await sendCloseNotify()) ? { ok: true } : { ok: false, reason: { kind: 'truncated' } },
      );
    },

    // Not queued: it reads a fixed secret and touches no sequence number.
    exportKeyingMaterial: protocol.exportKeyingMaterial,
  };
};
