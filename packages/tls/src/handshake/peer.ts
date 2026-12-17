import type { PeerName, TrustAnchorSource, ValidatedPath, Validator } from '@yozz.app/x509';
import {
  type Alert,
  alertForValidationFailure,
  decodeAlert,
  encodeAlert,
  type TlsFailure,
} from '../alert.ts';
import { concat, readUint24 } from '../bytes.ts';
import { HANDSHAKE_HEADER_LENGTH, MAX_HANDSHAKE_MESSAGE_BODY } from '../handshake-messages.ts';
import { MAX_RECORD_PLAINTEXT, type OpenRecordResult, sealPlain } from '../record.ts';
import { RecordReader } from '../record-reader.ts';
import type { PeerCertificateChain } from '../session.ts';
import type { ByteDuplex } from '../transport.ts';
import { CONTENT_TYPES, type ContentType } from '../wire.ts';

/** BoringSSL's ceiling on consecutive warnings, pinned by BoGo. */
export const MAX_WARNING_ALERTS = 4;

export type HandshakeFailure = { readonly ok: false; readonly reason: TlsFailure };
export type ExtractResult =
  | { readonly kind: 'message'; readonly bytes: Uint8Array }
  | { readonly kind: 'need-more' }
  | { readonly kind: 'overflow' };
export type RecordSealer = (type: ContentType, payload: Uint8Array) => Promise<Uint8Array>;

/** The peer hung up, or the transport failed under a write. */
export const TRUNCATED: HandshakeFailure = { ok: false, reason: { kind: 'truncated' } };
const CHANGE_CIPHER_SPEC_BODY = Uint8Array.of(1);

/** RFC 9846 §5.1 allows fragmenting, and a peer-sized ticket or cookie can overrun one record. */
export const writeClientHelloRecords = async (
  peer: HandshakePeer,
  message: Uint8Array,
  legacyVersion: number,
): Promise<boolean> => {
  for (let offset = 0; offset < message.length; offset += MAX_RECORD_PLAINTEXT) {
    const fragment = message.subarray(offset, offset + MAX_RECORD_PLAINTEXT);
    if (!(await peer.writeToPeer(sealPlain('handshake', fragment, legacyVersion)))) return false;
  }
  return true;
};

/** TLS 1.2 lets a server send warnings mid-handshake (RFC 5246 §7.2.2); ignored up to a ceiling. */
export const createWarningAlertHandler = (peer: HandshakePeer) => {
  let warningCount = 0;
  return (payload: Uint8Array): Promise<HandshakeFailure> | 'ignore' => {
    const decoded = decodeAlert(payload);
    if (
      !decoded.ok ||
      decoded.alert.level !== 'warning' ||
      decoded.alert.description === 'close_notify'
    ) {
      return peer.failAlertPayload(payload);
    }
    return ++warningCount > MAX_WARNING_ALERTS ? peer.failAlert('unexpected_message') : 'ignore';
  };
};

export const createHandshakePeer = ({
  transport,
  validator,
  trustAnchors,
  validationTime,
  expectedPeerName,
}: {
  readonly transport: ByteDuplex;
  readonly validator: Validator;
  readonly trustAnchors: TrustAnchorSource;
  readonly validationTime: Temporal.Instant;
  readonly expectedPeerName: PeerName | null;
}) => {
  const reader = new RecordReader(() => transport.read());
  const handshakeBuffer: Uint8Array[] = [];
  let bufferedLength = 0;
  let isCompatibilityCcsPending = false;
  let recordSealer: RecordSealer | null = null;

  const pushHandshakeBytes = (bytes: Uint8Array) => {
    if (bytes.length === 0) return;
    handshakeBuffer.push(bytes);
    bufferedLength += bytes.length;
  };
  const extractNextHandshakeMessage = (): ExtractResult => {
    if (bufferedLength < HANDSHAKE_HEADER_LENGTH) return { kind: 'need-more' };
    const [first] = handshakeBuffer;
    const buffered =
      handshakeBuffer.length === 1 && first !== undefined ? first : concat(...handshakeBuffer);
    const bodyLength = readUint24(buffered, 1);
    if (bodyLength > MAX_HANDSHAKE_MESSAGE_BODY) return { kind: 'overflow' };
    const messageLength = HANDSHAKE_HEADER_LENGTH + bodyLength;
    const isComplete = buffered.length >= messageLength;
    const unread = isComplete ? buffered.subarray(messageLength) : buffered;
    handshakeBuffer.length = 0;
    bufferedLength = 0;
    pushHandshakeBytes(unread);
    return isComplete
      ? { kind: 'message', bytes: buffered.subarray(0, messageLength) }
      : { kind: 'need-more' };
  };
  const sendFatalAlert = async (description: Alert['description']): Promise<void> => {
    try {
      const alertBytes = encodeAlert({ level: 'fatal', description });
      await transport.write(
        recordSealer === null
          ? sealPlain('alert', alertBytes)
          : await recordSealer('alert', alertBytes),
      );
    } catch {
      // Aborting anyway.
    }
  };
  const failAlert = async (description: Alert['description']): Promise<HandshakeFailure> => {
    await sendFatalAlert(description);
    return { ok: false, reason: { kind: 'alert-sent', alert: { level: 'fatal', description } } };
  };
  const failAlertPayload = async (payload: Uint8Array): Promise<HandshakeFailure> => {
    const decoded = decodeAlert(payload);
    if (decoded.ok) return { ok: false, reason: { kind: 'alert-received', alert: decoded.alert } };
    const { unknownDescriptionCode: code, description } = decoded;
    return code === undefined
      ? failAlert(description)
      : { ok: false, reason: { kind: 'alert-received-unknown', code } };
  };
  const readRecordOrFail = async (): Promise<
    { readonly ok: true; readonly record: Uint8Array } | HandshakeFailure
  > => {
    const result = await reader.readRecord();
    if (result.kind === 'truncated' || result.kind === 'eof') return TRUNCATED;
    return result.ok ? { ok: true, record: result.record } : failAlert(result.description);
  };

  return {
    transport,
    reader,
    pushHandshakeBytes,
    extractNextHandshakeMessage,
    hasBufferedHandshakeBytes: () => bufferedLength > 0,
    readRecordOrFail,
    readHandshakeMessage: async (
      openRecord: (record: Uint8Array) => OpenRecordResult | Promise<OpenRecordResult>,
      options: {
        readonly ignoreCcs?: boolean;
        readonly maxCcs?: number;
        readonly rejectAppData?: boolean;
        readonly requireAppData?: boolean;
        readonly allowEmptyHandshake?: boolean;
        readonly onAlert?: (payload: Uint8Array) => Promise<HandshakeFailure> | 'ignore';
      } = {},
    ): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | HandshakeFailure> => {
      let consecutiveCcs = 0;
      let extracted = extractNextHandshakeMessage();
      while (extracted.kind === 'need-more') {
        const next = await readRecordOrFail();
        if (!next.ok) return next;
        const { record } = next;
        const outerType = record[0];
        if (options.ignoreCcs && outerType === CONTENT_TYPES.change_cipher_spec) {
          if (++consecutiveCcs > (options.maxCcs ?? Number.POSITIVE_INFINITY)) {
            return failAlert('unexpected_message');
          }
          continue;
        }
        consecutiveCcs = 0;
        const isAppData = outerType === CONTENT_TYPES.application_data;
        if (isAppData ? options.rejectAppData : options.requireAppData) {
          return failAlert('unexpected_message');
        }
        const opened = await openRecord(record);
        if (!opened.ok) return failAlert(opened.description);
        const { type, payload } = opened;
        if (type === 'alert') {
          const handled = (options.onAlert ?? failAlertPayload)(payload);
          if (handled === 'ignore') continue;
          return handled;
        }
        if (type !== 'handshake' || (payload.length === 0 && !options.allowEmptyHandshake)) {
          return failAlert('unexpected_message');
        }
        pushHandshakeBytes(payload);
        extracted = extractNextHandshakeMessage();
      }
      return extracted.kind === 'overflow'
        ? failAlert('decode_error')
        : { ok: true, bytes: extracted.bytes };
    },
    /** RFC 9846 D.4: sent once, just before whatever opens our second flight. */
    setCompatibilityCcsPending: (isPending: boolean) => {
      isCompatibilityCcsPending = isPending;
    },
    sendCompatibilityCcsIfPending: async () => {
      if (!isCompatibilityCcsPending) return;
      isCompatibilityCcsPending = false;
      await transport.write(sealPlain('change_cipher_spec', CHANGE_CIPHER_SPEC_BODY));
    },
    /** How an alert is protected from now on; until this is called it goes out in the clear. */
    setRecordSealer: (sealer: RecordSealer) => {
      recordSealer = sealer;
    },
    writeToPeer: async (record: Uint8Array) => {
      try {
        await transport.write(record);
        return true;
      } catch {
        return false;
      }
    },
    sendFatalAlert,
    failAlert,
    failAlertPayload,
    validateChain: async (
      { leafDer, intermediateDer }: PeerCertificateChain,
      chain: 'peer-sent' | 'session-stored',
    ): Promise<{ readonly ok: true; readonly path: ValidatedPath } | HandshakeFailure> => {
      const result = await validator.validatePath({
        peerCertificateDer: leafDer,
        untrustedIntermediateDer: intermediateDer,
        trustAnchors,
        validationTime,
        expectedPeerName,
        // Names, not OIDs: `@yozz.app/x509` looks these up in its own table.
        requiredKeyUsages: ['digitalSignature'],
        requiredExtendedKeyUsages: ['serverAuth'],
        maximumIntermediateCount: null,
      });
      if (result.ok) return result;
      const { reason } = result;
      const alert = alertForValidationFailure(reason);
      await sendFatalAlert(alert.description);
      return { ok: false, reason: { kind: 'certificate', reason, alert, chain } };
    },
  };
};

export type HandshakePeer = ReturnType<typeof createHandshakePeer>;
