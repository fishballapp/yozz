/**
 * TLS 1.2's own messages (RFC 5246 §7.4). Certificate and CertificateRequest share their type codes
 * with TLS 1.3 but not their layout, so they are decoded only once the version is known.
 */
import { ByteWriter, uint16At, uint24At } from './bytes.ts';
import {
  DECODE_ERROR,
  type DecodeResult,
  decoded,
  ILLEGAL_PARAMETER,
  UNEXPECTED_MESSAGE,
} from './decode-result.ts';
import { HANDSHAKE_HEADER_LENGTH } from './handshake-messages.ts';
import { HANDSHAKE_TYPES } from './wire.ts';

export type Tls12HandshakeMessage =
  | { readonly kind: 'hello_request' }
  | { readonly kind: 'server_hello_done' }
  | { readonly kind: 'certificate'; readonly certificateList: readonly Uint8Array[] }
  | {
      readonly kind: 'server_key_exchange';
      /** RFC 8422 §5.4: `named_curve`, the only curve type left. */
      readonly curveType: 3;
      readonly namedCurve: number;
      readonly publicKey: Uint8Array;
      /** The `ServerECDHParams` bytes exactly as received, which the signature covers. */
      readonly serverParams: Uint8Array;
      readonly scheme: number;
      readonly signature: Uint8Array;
    }
  | {
      readonly kind: 'certificate_request';
      readonly certificateTypes: readonly number[];
      readonly signatureSchemes: readonly number[];
      /** Unparsed: we never pick a certificate by its CA. */
      readonly rawAuthorities: Uint8Array;
    }
  | { readonly kind: 'client_key_exchange'; readonly publicKey: Uint8Array }
  | { readonly kind: 'finished'; readonly verifyData: Uint8Array };

const writeBody = (writer: ByteWriter, message: Tls12HandshakeMessage): void => {
  switch (message.kind) {
    case 'certificate': {
      const listStart = writer.begin24();
      for (const certificate of message.certificateList) writer.vector(3, certificate);
      writer.end24(listStart);
      return;
    }
    case 'server_key_exchange':
      writer.u8(message.curveType);
      writer.u16(message.namedCurve);
      writer.vector(1, message.publicKey);
      writer.u16(message.scheme);
      writer.vector(2, message.signature);
      return;
    case 'certificate_request':
      writer.u8Vector(message.certificateTypes);
      writer.u16Vector(2, message.signatureSchemes);
      writer.vector(2, message.rawAuthorities);
      return;
    case 'client_key_exchange':
      writer.vector(1, message.publicKey);
      return;
    case 'finished':
      writer.bytes(message.verifyData);
      return;
    case 'hello_request':
    case 'server_hello_done':
      return;
  }
};

export const encodeTls12HandshakeMessage = (
  message: Tls12HandshakeMessage,
): Uint8Array<ArrayBuffer> => {
  const writer = new ByteWriter();
  writer.u8(HANDSHAKE_TYPES[message.kind]);
  const bodyStart = writer.begin24();
  writeBody(writer, message);
  writer.end24(bodyStart);
  return writer.finish();
};

/** Decodes a whole message, header included, whose length `decodeTls12HandshakeMessage` has checked. */
type Tls12MessageDecoder = (message: Uint8Array) => DecodeResult<Tls12HandshakeMessage>;

const emptyBodyDecoder =
  (kind: 'hello_request' | 'server_hello_done'): Tls12MessageDecoder =>
  message =>
    message.length === HANDSHAKE_HEADER_LENGTH ? decoded({ kind }) : DECODE_ERROR;

const decodeCertificateMessage: Tls12MessageDecoder = message => {
  const listStart = HANDSHAKE_HEADER_LENGTH + 3;
  if (
    listStart > message.length ||
    listStart + uint24At(message, HANDSHAKE_HEADER_LENGTH) !== message.length
  ) {
    return DECODE_ERROR;
  }
  const certificateList: Uint8Array[] = [];
  for (let position = listStart; position < message.length; ) {
    const certificateStart = position + 3;
    if (certificateStart > message.length) return DECODE_ERROR;
    const certificateEnd = certificateStart + uint24At(message, position);
    // RFC 5246 §7.4.2: `opaque ASN.1Cert<1..2^24-1>`.
    if (certificateEnd === certificateStart || certificateEnd > message.length) return DECODE_ERROR;
    certificateList.push(message.subarray(certificateStart, certificateEnd));
    position = certificateEnd;
  }
  return decoded({ kind: 'certificate', certificateList });
};

/** RFC 8422 §5.4: explicit curves are deprecated, so nothing else is accepted. */
const NAMED_CURVE_TYPE = 3;
const decodeServerKeyExchange: Tls12MessageDecoder = message => {
  const paramsStart = HANDSHAKE_HEADER_LENGTH;
  const publicKeyStart = paramsStart + 4;
  if (publicKeyStart > message.length) return DECODE_ERROR;
  if (message[paramsStart] !== NAMED_CURVE_TYPE) return ILLEGAL_PARAMETER;
  const paramsEnd = publicKeyStart + (message[publicKeyStart - 1] ?? 0);
  const signatureStart = paramsEnd + 4;
  if (
    paramsEnd === publicKeyStart ||
    signatureStart > message.length ||
    signatureStart + uint16At(message, paramsEnd + 2) !== message.length
  ) {
    return DECODE_ERROR;
  }
  return decoded({
    kind: 'server_key_exchange',
    curveType: NAMED_CURVE_TYPE,
    namedCurve: uint16At(message, paramsStart + 1),
    publicKey: message.subarray(publicKeyStart, paramsEnd),
    serverParams: message.subarray(paramsStart, paramsEnd),
    scheme: uint16At(message, paramsEnd),
    signature: message.subarray(signatureStart),
  });
};

const decodeCertificateRequest: Tls12MessageDecoder = message => {
  const typesStart = HANDSHAKE_HEADER_LENGTH + 1;
  const typesEnd = typesStart + (message[HANDSHAKE_HEADER_LENGTH] ?? 0);
  const schemesStart = typesEnd + 2;
  // `certificate_types<1..2^8-1>`, then `supported_signature_algorithms<2..2^16-2>`.
  if (typesEnd === typesStart || schemesStart > message.length) return DECODE_ERROR;
  const schemesLength = uint16At(message, typesEnd);
  const schemesEnd = schemesStart + schemesLength;
  const authoritiesStart = schemesEnd + 2;
  if (
    schemesLength === 0 ||
    schemesLength % 2 !== 0 ||
    authoritiesStart > message.length ||
    authoritiesStart + uint16At(message, schemesEnd) !== message.length
  ) {
    return DECODE_ERROR;
  }
  const signatureSchemes: number[] = [];
  for (let position = schemesStart; position < schemesEnd; position += 2) {
    signatureSchemes.push(uint16At(message, position));
  }
  return decoded({
    kind: 'certificate_request',
    certificateTypes: [...message.subarray(typesStart, typesEnd)],
    signatureSchemes,
    rawAuthorities: message.subarray(authoritiesStart),
  });
};

const decodeClientKeyExchange: Tls12MessageDecoder = message => {
  const publicKeyStart = HANDSHAKE_HEADER_LENGTH + 1;
  const publicKeyLength = message[HANDSHAKE_HEADER_LENGTH] ?? 0;
  // RFC 8422 §5.7: `opaque point <1..2^8-1>`.
  if (publicKeyLength === 0 || publicKeyStart + publicKeyLength !== message.length) {
    return DECODE_ERROR;
  }
  return decoded({ kind: 'client_key_exchange', publicKey: message.subarray(publicKeyStart) });
};

const TLS_1_2_MESSAGE_DECODERS: Readonly<Record<number, Tls12MessageDecoder>> = {
  [HANDSHAKE_TYPES.hello_request]: emptyBodyDecoder('hello_request'),
  [HANDSHAKE_TYPES.certificate]: decodeCertificateMessage,
  [HANDSHAKE_TYPES.server_key_exchange]: decodeServerKeyExchange,
  [HANDSHAKE_TYPES.certificate_request]: decodeCertificateRequest,
  [HANDSHAKE_TYPES.server_hello_done]: emptyBodyDecoder('server_hello_done'),
  [HANDSHAKE_TYPES.client_key_exchange]: decodeClientKeyExchange,
  [HANDSHAKE_TYPES.finished]: message =>
    decoded({ kind: 'finished', verifyData: message.subarray(HANDSHAKE_HEADER_LENGTH) }),
};

export const decodeTls12HandshakeMessage = (
  message: Uint8Array,
): DecodeResult<Tls12HandshakeMessage> => {
  if (
    message.length < HANDSHAKE_HEADER_LENGTH ||
    message.length !== HANDSHAKE_HEADER_LENGTH + uint24At(message, 1)
  ) {
    return DECODE_ERROR;
  }
  return TLS_1_2_MESSAGE_DECODERS[message[0] ?? 0]?.(message) ?? UNEXPECTED_MESSAGE;
};
