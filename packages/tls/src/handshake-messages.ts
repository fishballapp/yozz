import { ByteWriter, uint16At, uint24At, uint32At } from './bytes.ts';
import {
  DECODE_ERROR,
  type DecodeResult,
  decoded,
  ILLEGAL_PARAMETER,
  UNEXPECTED_MESSAGE,
} from './decode-result.ts';
import {
  absentOctetsIn,
  decodeExtensions,
  type Extension,
  type ExtensionContext,
  TRUNCATED_BINDERS_LENGTH,
  writeExtensions,
} from './handshake-extensions.ts';
import { HANDSHAKE_TYPES, HRR_MAGIC_RANDOM, TLS_VERSION } from './wire.ts';

export type CertificateEntry = {
  readonly certData: Uint8Array;
  readonly extensions: readonly Extension[];
  readonly rawExtensions?: Uint8Array;
};
export type HandshakeMessage =
  | {
      readonly kind: 'client_hello';
      readonly legacyVersion: number;
      readonly random: Uint8Array;
      readonly legacySessionId: Uint8Array;
      readonly cipherSuites: readonly number[];
      readonly legacyCompressionMethods: Uint8Array;
      readonly extensions: readonly Extension[];
    }
  | {
      readonly kind: 'server_hello';
      readonly legacyVersion: number;
      readonly random: Uint8Array;
      readonly legacySessionIdEcho: Uint8Array;
      readonly cipherSuite: number;
      readonly legacyCompressionMethod: number;
      readonly extensions: readonly Extension[];
    }
  | { readonly kind: 'encrypted_extensions'; readonly extensions: readonly Extension[] }
  | {
      readonly kind: 'certificate';
      readonly certificateRequestContext: Uint8Array;
      readonly certificateList: readonly CertificateEntry[];
    }
  | {
      readonly kind: 'certificate_request';
      readonly certificateRequestContext: Uint8Array;
      readonly extensions: readonly Extension[];
    }
  | { readonly kind: 'certificate_verify'; readonly scheme: number; readonly signature: Uint8Array }
  | { readonly kind: 'finished'; readonly verifyData: Uint8Array }
  | {
      readonly kind: 'new_session_ticket';
      readonly ticketLifetime: number;
      readonly ticketAgeAdd: number;
      readonly ticketNonce: Uint8Array;
      readonly ticket: Uint8Array;
      readonly extensions: readonly Extension[];
    }
  | { readonly kind: 'key_update'; readonly requestUpdate: boolean }
  | { readonly kind: 'end_of_early_data' };
/** `msg_type` and a uint24 length come before every body. */
export const HANDSHAKE_HEADER_LENGTH = 4;
/**
 * RFC 9846 §4's uint24 allows 16 MB; a declared length past this is refused before it is buffered.
 * BoGo's `LargeMessage` sends a 23 KB chain and expects it to arrive.
 */
export const MAX_HANDSHAKE_MESSAGE_BODY = 65_536;
const RANDOM_LENGTH = 32;

const writeBody = (writer: ByteWriter, message: HandshakeMessage): void => {
  switch (message.kind) {
    case 'client_hello':
      writer.u16(message.legacyVersion);
      writer.bytes(message.random);
      writer.vector(1, message.legacySessionId);
      writer.u16Vector(2, message.cipherSuites);
      writer.vector(1, message.legacyCompressionMethods);
      writeExtensions(writer, message.extensions);
      return;
    case 'server_hello':
      writer.u16(message.legacyVersion);
      writer.bytes(message.random);
      writer.vector(1, message.legacySessionIdEcho);
      writer.u16(message.cipherSuite);
      writer.u8(message.legacyCompressionMethod);
      writeExtensions(writer, message.extensions);
      return;
    case 'encrypted_extensions':
      writeExtensions(writer, message.extensions);
      return;
    case 'certificate': {
      writer.vector(1, message.certificateRequestContext);
      const listStart = writer.begin24();
      for (const { certData, extensions, rawExtensions } of message.certificateList) {
        writer.vector(3, certData);
        if (rawExtensions !== undefined) {
          writer.bytes(rawExtensions);
        } else {
          writeExtensions(writer, extensions);
        }
      }
      writer.end24(listStart);
      return;
    }
    case 'certificate_request':
      writer.vector(1, message.certificateRequestContext);
      writeExtensions(writer, message.extensions);
      return;
    case 'certificate_verify':
      writer.u16(message.scheme);
      writer.vector(2, message.signature);
      return;
    case 'finished':
      writer.bytes(message.verifyData);
      return;
    case 'new_session_ticket':
      writer.u32(message.ticketLifetime);
      writer.u32(message.ticketAgeAdd);
      writer.vector(1, message.ticketNonce);
      writer.vector(2, message.ticket);
      writeExtensions(writer, message.extensions);
      return;
    case 'key_update':
      writer.u8(message.requestUpdate ? 1 : 0);
      return;
    case 'end_of_early_data':
      return;
  }
};

export const encodeHandshakeMessage = (message: HandshakeMessage): Uint8Array<ArrayBuffer> => {
  const writer = new ByteWriter();
  writer.u8(HANDSHAKE_TYPES[message.kind]);
  const bodyStart = writer.begin24();
  writeBody(writer, message);
  writer.end24(bodyStart, message.kind === 'client_hello' ? absentOctetsIn(message.extensions) : 0);
  return writer.finish();
};

/** Decodes a whole message, header included, whose length `decodeHandshakeMessage` has checked. */
type MessageDecoder<T> = (message: Uint8Array) => DecodeResult<T>;

/** A hello's extension block is absent, not empty, in a message that ends before it. */
const decodeHelloExtensions = (
  message: Uint8Array,
  start: number,
  context: ExtensionContext,
): DecodeResult<readonly Extension[]> =>
  start === message.length
    ? decoded<readonly Extension[]>([])
    : decodeExtensions(message, start, message.length, context);

/** Where both hellos start the same: `legacy_version`, `random`, then the session ID's length. */
const RANDOM_START = HANDSHAKE_HEADER_LENGTH + 2;
const SESSION_ID_LENGTH_OFFSET = RANDOM_START + RANDOM_LENGTH;
const SESSION_ID_START = SESSION_ID_LENGTH_OFFSET + 1;

const decodeClientHello: MessageDecoder<HandshakeMessage> = message => {
  if (message.length < SESSION_ID_START) return DECODE_ERROR;
  const sessionIdEnd = SESSION_ID_START + (message[SESSION_ID_LENGTH_OFFSET] ?? 0);
  const suitesStart = sessionIdEnd + 2;
  if (suitesStart > message.length) return DECODE_ERROR;
  const suitesLength = uint16At(message, sessionIdEnd);
  const suitesEnd = suitesStart + suitesLength;
  if (suitesEnd + 1 > message.length || suitesLength % 2 !== 0) return DECODE_ERROR;
  const cipherSuites: number[] = [];
  for (let position = suitesStart; position < suitesEnd; position += 2) {
    cipherSuites.push(uint16At(message, position));
  }
  const compressionMethodsStart = suitesEnd + 1;
  const compressionMethodsEnd = compressionMethodsStart + (message[suitesEnd] ?? 0);
  if (compressionMethodsEnd > message.length) return DECODE_ERROR;
  const extensions = decodeHelloExtensions(message, compressionMethodsEnd, 'client_hello');
  if (!extensions.ok) return extensions;
  return decoded({
    kind: 'client_hello',
    legacyVersion: uint16At(message, HANDSHAKE_HEADER_LENGTH),
    random: message.subarray(RANDOM_START, SESSION_ID_LENGTH_OFFSET),
    legacySessionId: message.subarray(SESSION_ID_START, sessionIdEnd),
    cipherSuites,
    legacyCompressionMethods: message.subarray(compressionMethodsStart, compressionMethodsEnd),
    extensions: extensions.value,
  });
};

const decodeServerHello: MessageDecoder<HandshakeMessage> = message => {
  if (message.length < SESSION_ID_LENGTH_OFFSET) return DECODE_ERROR;
  const legacyVersion = uint16At(message, HANDSHAKE_HEADER_LENGTH);
  // RFC 9846 §4.2.3 names the alert. Checked before parsing on, since an SSL 3.0 ServerHello has no extension block.
  if (legacyVersion !== TLS_VERSION.V1_2) return { ok: false, description: 'protocol_version' };
  if (message.length < SESSION_ID_START) return DECODE_ERROR;
  const sessionIdEnd = SESSION_ID_START + (message[SESSION_ID_LENGTH_OFFSET] ?? 0);
  const extensionsStart = sessionIdEnd + 3;
  if (extensionsStart > message.length) return DECODE_ERROR;
  const isHelloRetryRequest = HRR_MAGIC_RANDOM.every(
    (octet, i) => message[RANDOM_START + i] === octet,
  );
  const extensions = decodeHelloExtensions(
    message,
    extensionsStart,
    isHelloRetryRequest ? 'hello_retry_request' : 'server_hello',
  );
  if (!extensions.ok) return extensions;
  return decoded({
    kind: 'server_hello',
    legacyVersion,
    random: message.subarray(RANDOM_START, SESSION_ID_LENGTH_OFFSET),
    legacySessionIdEcho: message.subarray(SESSION_ID_START, sessionIdEnd),
    cipherSuite: uint16At(message, sessionIdEnd),
    legacyCompressionMethod: message[sessionIdEnd + 2] ?? 0,
    extensions: extensions.value,
  });
};

const decodeNewSessionTicket: MessageDecoder<HandshakeMessage> = message => {
  const lifetimeStart = HANDSHAKE_HEADER_LENGTH;
  const ageAddStart = lifetimeStart + 4;
  const nonceStart = ageAddStart + 5;
  if (message.length < nonceStart) return DECODE_ERROR;
  const nonceEnd = nonceStart + (message[nonceStart - 1] ?? 0);
  const ticketStart = nonceEnd + 2;
  if (ticketStart > message.length) return DECODE_ERROR;
  const ticketEnd = ticketStart + uint16At(message, nonceEnd);
  // RFC 9846 §4.7.1: `opaque ticket<1..2^16-1>`.
  if (ticketEnd === ticketStart || ticketEnd > message.length) return DECODE_ERROR;
  const extensions = decodeExtensions(message, ticketEnd, message.length);
  if (!extensions.ok) return extensions;
  return decoded({
    kind: 'new_session_ticket',
    ticketLifetime: uint32At(message, lifetimeStart),
    ticketAgeAdd: uint32At(message, ageAddStart),
    ticketNonce: message.subarray(nonceStart, nonceEnd),
    ticket: message.subarray(ticketStart, ticketEnd),
    extensions: extensions.value,
  });
};

const decodeEncryptedExtensions: MessageDecoder<HandshakeMessage> = message => {
  const extensions = decodeExtensions(message, HANDSHAKE_HEADER_LENGTH, message.length);
  if (!extensions.ok) return extensions;
  return decoded({ kind: 'encrypted_extensions', extensions: extensions.value });
};

const decodeCertificateMessage: MessageDecoder<HandshakeMessage> = message => {
  const contextStart = HANDSHAKE_HEADER_LENGTH + 1;
  const contextEnd = contextStart + (message[HANDSHAKE_HEADER_LENGTH] ?? 0);
  const listStart = contextEnd + 3;
  if (listStart > message.length) return DECODE_ERROR;
  if (listStart + uint24At(message, contextEnd) !== message.length) return DECODE_ERROR;
  const certificateList: CertificateEntry[] = [];
  for (let position = listStart; position < message.length; ) {
    const certStart = position + 3;
    if (certStart > message.length) return DECODE_ERROR;
    const certEnd = certStart + uint24At(message, position);
    const extensionsStart = certEnd + 2;
    if (extensionsStart > message.length) return DECODE_ERROR;
    const entryEnd = extensionsStart + uint16At(message, certEnd);
    if (entryEnd > message.length) return DECODE_ERROR;
    const extensions = decodeExtensions(message, certEnd, entryEnd);
    if (!extensions.ok) return extensions;
    certificateList.push({
      certData: message.subarray(certStart, certEnd),
      extensions: extensions.value,
      rawExtensions: message.subarray(certEnd, entryEnd),
    });
    position = entryEnd;
  }
  return decoded({
    kind: 'certificate',
    certificateRequestContext: message.subarray(contextStart, contextEnd),
    certificateList,
  });
};

const decodeCertificateRequest: MessageDecoder<HandshakeMessage> = message => {
  const contextStart = HANDSHAKE_HEADER_LENGTH + 1;
  const contextEnd = contextStart + (message[HANDSHAKE_HEADER_LENGTH] ?? 0);
  if (contextEnd > message.length) return DECODE_ERROR;
  const extensions = decodeExtensions(message, contextEnd, message.length);
  if (!extensions.ok) return extensions;
  return decoded({
    kind: 'certificate_request',
    certificateRequestContext: message.subarray(contextStart, contextEnd),
    extensions: extensions.value,
  });
};

const decodeCertificateVerify: MessageDecoder<HandshakeMessage> = message => {
  const signatureLengthStart = HANDSHAKE_HEADER_LENGTH + 2;
  const signatureStart = signatureLengthStart + 2;
  if (
    signatureStart > message.length ||
    signatureStart + uint16At(message, signatureLengthStart) !== message.length
  ) {
    return DECODE_ERROR;
  }
  return decoded({
    kind: 'certificate_verify',
    scheme: uint16At(message, HANDSHAKE_HEADER_LENGTH),
    signature: message.subarray(signatureStart),
  });
};

const decodeKeyUpdate: MessageDecoder<HandshakeMessage> = message => {
  if (message.length !== HANDSHAKE_HEADER_LENGTH + 1) return DECODE_ERROR;
  const requestUpdate = message[HANDSHAKE_HEADER_LENGTH];
  if (requestUpdate !== 0 && requestUpdate !== 1) return ILLEGAL_PARAMETER;
  return decoded({ kind: 'key_update', requestUpdate: requestUpdate === 1 });
};

const MESSAGE_DECODERS: Readonly<Record<number, MessageDecoder<HandshakeMessage>>> = {
  [HANDSHAKE_TYPES.client_hello]: decodeClientHello,
  [HANDSHAKE_TYPES.server_hello]: decodeServerHello,
  [HANDSHAKE_TYPES.new_session_ticket]: decodeNewSessionTicket,
  [HANDSHAKE_TYPES.end_of_early_data]: message =>
    message.length === HANDSHAKE_HEADER_LENGTH
      ? decoded({ kind: 'end_of_early_data' })
      : DECODE_ERROR,
  [HANDSHAKE_TYPES.encrypted_extensions]: decodeEncryptedExtensions,
  [HANDSHAKE_TYPES.certificate]: decodeCertificateMessage,
  [HANDSHAKE_TYPES.certificate_request]: decodeCertificateRequest,
  [HANDSHAKE_TYPES.certificate_verify]: decodeCertificateVerify,
  [HANDSHAKE_TYPES.finished]: message =>
    decoded({ kind: 'finished', verifyData: message.subarray(HANDSHAKE_HEADER_LENGTH) }),
  [HANDSHAKE_TYPES.key_update]: decodeKeyUpdate,
};

export const decodeHandshakeMessage = (message: Uint8Array): DecodeResult<HandshakeMessage> => {
  if (message.length < HANDSHAKE_HEADER_LENGTH) return DECODE_ERROR;
  const typeCode = message[0] ?? 0;
  const declaredLength = HANDSHAKE_HEADER_LENGTH + uint24At(message, 1);
  const isTruncatedClientHello =
    typeCode === HANDSHAKE_TYPES.client_hello &&
    message.length === declaredLength - TRUNCATED_BINDERS_LENGTH;
  if (message.length !== declaredLength && !isTruncatedClientHello) return DECODE_ERROR;
  return MESSAGE_DECODERS[typeCode]?.(message) ?? UNEXPECTED_MESSAGE;
};

export const decodeHandshakeMessages = (
  bytes: Uint8Array,
): DecodeResult<readonly HandshakeMessage[]> => {
  const messages: HandshakeMessage[] = [];
  for (let position = 0; position < bytes.length; ) {
    const bodyStart = position + HANDSHAKE_HEADER_LENGTH;
    if (bodyStart > bytes.length) return DECODE_ERROR;
    const bodyLength = uint24At(bytes, position + 1);
    const messageEnd = bodyStart + bodyLength;
    if (bodyLength > MAX_HANDSHAKE_MESSAGE_BODY || messageEnd > bytes.length) return DECODE_ERROR;
    const message = decodeHandshakeMessage(bytes.subarray(position, messageEnd));
    if (!message.ok) return message;
    messages.push(message.value);
    position = messageEnd;
  }
  return decoded(messages);
};
