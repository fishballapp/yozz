import { type ByteWriter, uint16At, uint32At, utf8Decoder, utf8Encoder } from './bytes.ts';
import { DECODE_ERROR, type DecodeResult, decoded, ILLEGAL_PARAMETER } from './decode-result.ts';
import { EXTENSION_TYPES, TLS_VERSION } from './wire.ts';

export type KeyShareEntry = { readonly group: number; readonly keyExchange: Uint8Array };
export type PskIdentity = { readonly identity: Uint8Array; readonly obfuscatedTicketAge: number };
/** RFC 9846 §4.3.8: three layouts under one code point, told apart by the message. */
export type KeyShareExtension = { readonly kind: 'key_share' } & (
  | { readonly message: 'client_hello'; readonly clientShares: readonly KeyShareEntry[] }
  | { readonly message: 'server_hello'; readonly serverShare: KeyShareEntry }
  | { readonly message: 'hello_retry_request'; readonly selectedGroup: number }
);
/**
 * RFC 9846 §4.3.11. A HelloRetryRequest may not carry one; read as a ServerHello's, it still meets
 * the wrong-message rule, which wants `illegal_parameter`.
 */
export type PreSharedKeyExtension = { readonly kind: 'pre_shared_key' } & (
  | {
      readonly message: 'client_hello';
      readonly identities: readonly PskIdentity[];
      /** `null` in a ClientHello cut before its binders: see `TRUNCATED_BINDERS_LENGTH`. */
      readonly binders: readonly Uint8Array[] | null;
    }
  | { readonly message: 'server_hello'; readonly selectedIdentity: number }
);
export type Extension =
  | { readonly kind: 'server_name'; readonly serverNames: readonly string[] }
  | { readonly kind: 'supported_groups'; readonly groups: readonly number[] }
  | {
      readonly kind: 'signature_algorithms' | 'signature_algorithms_cert';
      readonly schemes: readonly number[];
    }
  /** RFC 7685: only the length carries meaning. */
  | { readonly kind: 'padding'; readonly length: number }
  | {
      readonly kind: 'supported_versions';
      readonly versions: readonly number[];
      readonly isServerHello?: boolean;
    }
  | KeyShareExtension
  | { readonly kind: 'cookie'; readonly cookie: Uint8Array }
  | PreSharedKeyExtension
  | { readonly kind: 'psk_key_exchange_modes'; readonly modes: readonly number[] }
  | { readonly kind: 'early_data'; readonly maxEarlyDataSize?: number }
  // TLS 1.2 hellos only, from here to `renegotiation_info`.
  | { readonly kind: 'ec_point_formats'; readonly formats: readonly number[] }
  /** RFC 7627 §5.1: an empty body. */
  | { readonly kind: 'extended_master_secret' }
  /** RFC 5746 §3.2: empty on an initial handshake. */
  | { readonly kind: 'renegotiation_info'; readonly renegotiatedConnection: Uint8Array }
  | { readonly kind: 'unknown'; readonly typeCode: number; readonly data: Uint8Array };

/**
 * The binder list's octets under a SHA-256 PSK. A binder is computed over the ClientHello cut
 * before that list (RFC 9846 §4.3.11.2), whose lengths still count the octets that are missing.
 */
export const TRUNCATED_BINDERS_LENGTH = 35;
const isCutBeforeBinders = (extension: Extension): boolean =>
  extension.kind === 'pre_shared_key' &&
  extension.message === 'client_hello' &&
  extension.binders === null;
/** The octets a message declares and leaves out, at every length prefix around the binder list. */
export const absentOctetsIn = (extensions: readonly Extension[]): number =>
  extensions.some(isCutBeforeBinders) ? TRUNCATED_BINDERS_LENGTH : 0;

export const findExtension = <Kind extends Extension['kind']>(
  extensions: readonly Extension[],
  kind: Kind,
): Extract<Extension, { readonly kind: Kind }> | undefined =>
  extensions.find(
    (extension): extension is Extract<Extension, { readonly kind: Kind }> =>
      extension.kind === kind,
  );
export const extensionTypeCode = (extension: Extension): number =>
  extension.kind === 'unknown' ? extension.typeCode : EXTENSION_TYPES[extension.kind];

/** RFC 6066 §3's only name type. */
const HOST_NAME_TYPE = 0;

const writeKeyShareEntry = (writer: ByteWriter, { group, keyExchange }: KeyShareEntry): void => {
  writer.u16(group);
  writer.vector(2, keyExchange);
};

const writeKeyShare = (writer: ByteWriter, extension: KeyShareExtension): void => {
  switch (extension.message) {
    case 'client_hello': {
      const listStart = writer.begin16();
      for (const clientShare of extension.clientShares) writeKeyShareEntry(writer, clientShare);
      writer.end16(listStart);
      return;
    }
    case 'server_hello':
      writeKeyShareEntry(writer, extension.serverShare);
      return;
    case 'hello_retry_request':
      writer.u16(extension.selectedGroup);
      return;
  }
};

const writePreSharedKey = (writer: ByteWriter, extension: PreSharedKeyExtension): void => {
  if (extension.message === 'server_hello') {
    writer.u16(extension.selectedIdentity);
    return;
  }
  const { identities, binders } = extension;
  const identitiesStart = writer.begin16();
  for (const { identity, obfuscatedTicketAge } of identities) {
    writer.vector(2, identity);
    writer.u32(obfuscatedTicketAge);
  }
  writer.end16(identitiesStart);
  if (binders === null) return;
  const bindersStart = writer.begin16();
  for (const binder of binders) writer.vector(1, binder);
  writer.end16(bindersStart);
};

const writeExtensionData = (writer: ByteWriter, extension: Extension): void => {
  switch (extension.kind) {
    case 'server_name': {
      if (extension.serverNames.length === 0) return;
      const listStart = writer.begin16();
      for (const serverName of extension.serverNames) {
        writer.u8(HOST_NAME_TYPE);
        writer.vector(2, utf8Encoder.encode(serverName));
      }
      writer.end16(listStart);
      return;
    }
    case 'supported_groups':
      writer.u16Vector(2, extension.groups);
      return;
    case 'signature_algorithms':
    case 'signature_algorithms_cert':
      writer.u16Vector(2, extension.schemes);
      return;
    case 'padding':
      writer.zeros(extension.length);
      return;
    case 'supported_versions':
      if (extension.isServerHello) {
        writer.u16(extension.versions[0] ?? TLS_VERSION.V1_3);
      } else {
        writer.u16Vector(1, extension.versions);
      }
      return;
    case 'key_share':
      writeKeyShare(writer, extension);
      return;
    case 'cookie':
      writer.vector(2, extension.cookie);
      return;
    case 'pre_shared_key':
      writePreSharedKey(writer, extension);
      return;
    case 'psk_key_exchange_modes':
      writer.u8Vector(extension.modes);
      return;
    case 'early_data':
      if (extension.maxEarlyDataSize !== undefined) writer.u32(extension.maxEarlyDataSize);
      return;
    case 'ec_point_formats':
      writer.u8Vector(extension.formats);
      return;
    case 'extended_master_secret':
      return;
    case 'renegotiation_info':
      writer.vector(1, extension.renegotiatedConnection);
      return;
    case 'unknown':
      writer.bytes(extension.data);
      return;
  }
};

export const writeExtensions = (writer: ByteWriter, extensions: readonly Extension[]): void => {
  const blockStart = writer.begin16();
  for (const extension of extensions) {
    const typeCode = extensionTypeCode(extension);
    if (typeCode === undefined) throw new Error(`Unknown extension: ${extension.kind}`);
    writer.u16(typeCode);
    const dataStart = writer.begin16();
    writeExtensionData(writer, extension);
    writer.end16(dataStart, isCutBeforeBinders(extension) ? TRUNCATED_BINDERS_LENGTH : 0);
  }
  writer.end16(blockStart, absentOctetsIn(extensions));
};

/** Which message an extension block came from, where that decides an extension's layout. */
export type ExtensionContext = 'client_hello' | 'server_hello' | 'hello_retry_request' | 'other';

/**
 * Decodes the extension data `[start, end)`; `null` is a `decode_error`. `declaredLength` exceeds
 * `end - start` only in a ClientHello cut before its binders.
 */
type ExtensionDataDecoder = (
  bytes: Uint8Array,
  start: number,
  end: number,
  context: ExtensionContext,
  declaredLength: number,
) => Extension | null;

const readUint16Vector = (
  bytes: Uint8Array,
  start: number,
  end: number,
  lengthOctets: 1 | 2,
): number[] | null => {
  const listStart = start + lengthOctets;
  if (listStart > end) return null;
  const listLength = lengthOctets === 1 ? (bytes[start] ?? 0) : uint16At(bytes, start);
  if (listStart + listLength !== end || listLength % 2 !== 0) return null;
  const values: number[] = [];
  for (let position = listStart; position < end; position += 2) {
    values.push(uint16At(bytes, position));
  }
  return values;
};
const readNonEmptyUint8Vector = (
  bytes: Uint8Array,
  start: number,
  end: number,
): number[] | null => {
  const listLength = start < end ? (bytes[start] ?? 0) : 0;
  return listLength > 0 && start + 1 + listLength === end
    ? [...bytes.subarray(start + 1, end)]
    : null;
};

const decodeServerName: ExtensionDataDecoder = (bytes, start, end) => {
  if (start === end) return { kind: 'server_name', serverNames: [] };
  const listStart = start + 2;
  if (listStart > end || listStart + uint16At(bytes, start) !== end) return null;
  const serverNames: string[] = [];
  for (let position = listStart; position < end; ) {
    const nameStart = position + 3;
    if (nameStart > end) return null;
    const nameEnd = nameStart + uint16At(bytes, position + 1);
    if (nameEnd > end) return null;
    if (bytes[position] === HOST_NAME_TYPE) {
      serverNames.push(utf8Decoder.decode(bytes.subarray(nameStart, nameEnd)));
    }
    position = nameEnd;
  }
  return { kind: 'server_name', serverNames };
};

const decodeSupportedGroups: ExtensionDataDecoder = (bytes, start, end) => {
  const groups = readUint16Vector(bytes, start, end, 2);
  return groups && { kind: 'supported_groups', groups };
};

const schemesDecoder =
  (kind: 'signature_algorithms' | 'signature_algorithms_cert'): ExtensionDataDecoder =>
  (bytes, start, end) => {
    const schemes = readUint16Vector(bytes, start, end, 2);
    return schemes && { kind, schemes };
  };

const decodeSupportedVersions: ExtensionDataDecoder = (bytes, start, end, context) => {
  if (context === 'client_hello') {
    const versions = readUint16Vector(bytes, start, end, 1);
    return versions && { kind: 'supported_versions', versions, isServerHello: false };
  }
  if (end - start !== 2) return null;
  return { kind: 'supported_versions', versions: [uint16At(bytes, start)], isServerHello: true };
};

const decodeKeyShare: ExtensionDataDecoder = (bytes, start, end, context) => {
  if (context === 'hello_retry_request') {
    return end - start === 2
      ? { kind: 'key_share', message: context, selectedGroup: uint16At(bytes, start) }
      : null;
  }
  if (context === 'server_hello') {
    const keyStart = start + 4;
    if (keyStart > end || keyStart + uint16At(bytes, start + 2) !== end) return null;
    const serverShare = {
      group: uint16At(bytes, start),
      keyExchange: bytes.subarray(keyStart, end),
    };
    return { kind: 'key_share', message: context, serverShare };
  }
  const listStart = start + 2;
  if (listStart > end || listStart + uint16At(bytes, start) !== end) return null;
  const clientShares: KeyShareEntry[] = [];
  for (let position = listStart; position < end; ) {
    const keyStart = position + 4;
    if (keyStart > end) return null;
    const keyEnd = keyStart + uint16At(bytes, position + 2);
    if (keyEnd > end) return null;
    const group = uint16At(bytes, position);
    clientShares.push({ group, keyExchange: bytes.subarray(keyStart, keyEnd) });
    position = keyEnd;
  }
  return { kind: 'key_share', message: 'client_hello', clientShares };
};

const decodeCookie: ExtensionDataDecoder = (bytes, start, end) => {
  // RFC 9846 §4.3.2: `opaque cookie<1..2^16-1>`.
  const cookieStart = start + 2;
  if (cookieStart >= end || cookieStart + uint16At(bytes, start) !== end) return null;
  return { kind: 'cookie', cookie: bytes.subarray(cookieStart, end) };
};

const readPskIdentities = (
  bytes: Uint8Array,
  start: number,
  end: number,
): readonly PskIdentity[] | null => {
  const identities: PskIdentity[] = [];
  for (let position = start; position < end; ) {
    const identityStart = position + 2;
    if (identityStart + 4 > end) return null;
    const identityEnd = identityStart + uint16At(bytes, position);
    if (identityEnd + 4 > end) return null;
    identities.push({
      identity: bytes.subarray(identityStart, identityEnd),
      obfuscatedTicketAge: uint32At(bytes, identityEnd),
    });
    position = identityEnd + 4;
  }
  return identities;
};
const readPskBinders = (
  bytes: Uint8Array,
  start: number,
  end: number,
): readonly Uint8Array[] | null => {
  const binders: Uint8Array[] = [];
  for (let position = start; position < end; ) {
    const binderStart = position + 1;
    const binderEnd = binderStart + (bytes[position] ?? 0);
    if (binderEnd > end) return null;
    binders.push(bytes.subarray(binderStart, binderEnd));
    position = binderEnd;
  }
  return binders;
};
const decodePreSharedKey: ExtensionDataDecoder = (bytes, start, end, context, declaredLength) => {
  const length = end - start;
  if (context !== 'client_hello') {
    return length === 2
      ? {
          kind: 'pre_shared_key',
          message: 'server_hello',
          selectedIdentity: uint16At(bytes, start),
        }
      : null;
  }
  if (length < 4) return null;
  const identitiesStart = start + 2;
  const identitiesEnd = identitiesStart + uint16At(bytes, start);
  if (identitiesEnd > end) return null;
  const identities = readPskIdentities(bytes, identitiesStart, identitiesEnd);
  if (identities === null) return null;
  if (identitiesEnd === end && declaredLength === length + TRUNCATED_BINDERS_LENGTH) {
    return { kind: 'pre_shared_key', message: 'client_hello', identities, binders: null };
  }
  const bindersStart = identitiesEnd + 2;
  if (bindersStart > end || bindersStart + uint16At(bytes, identitiesEnd) !== end) return null;
  const binders = readPskBinders(bytes, bindersStart, end);
  return binders && { kind: 'pre_shared_key', message: 'client_hello', identities, binders };
};

// RFC 9846 §4.3.9 `ke_modes<1..255>`, RFC 8422 §5.1.2 `ec_point_format_list<1..2^8-1>`: neither
// list may be empty.
const decodePskKeyExchangeModes: ExtensionDataDecoder = (bytes, start, end) => {
  const modes = readNonEmptyUint8Vector(bytes, start, end);
  return modes && { kind: 'psk_key_exchange_modes', modes };
};

const decodeEarlyData: ExtensionDataDecoder = (bytes, start, end) => ({
  kind: 'early_data',
  ...(end - start === 4 && { maxEarlyDataSize: uint32At(bytes, start) }),
});

const decodeEcPointFormats: ExtensionDataDecoder = (bytes, start, end) => {
  const formats = readNonEmptyUint8Vector(bytes, start, end);
  return formats && { kind: 'ec_point_formats', formats };
};

/** RFC 5746 §3.2: `opaque renegotiated_connection<0..255>`. */
const decodeRenegotiationInfo: ExtensionDataDecoder = (bytes, start, end) => {
  const connectionStart = start + 1;
  if (connectionStart > end || connectionStart + (bytes[start] ?? 0) !== end) return null;
  return {
    kind: 'renegotiation_info',
    renegotiatedConnection: bytes.subarray(connectionStart, end),
  };
};

type DecoderEntry = readonly [typeCode: number, decode: ExtensionDataDecoder];
const ANYWHERE: readonly DecoderEntry[] = [
  [EXTENSION_TYPES.server_name, decodeServerName],
  [EXTENSION_TYPES.supported_groups, decodeSupportedGroups],
  [EXTENSION_TYPES.signature_algorithms, schemesDecoder('signature_algorithms')],
  [EXTENSION_TYPES.signature_algorithms_cert, schemesDecoder('signature_algorithms_cert')],
  [EXTENSION_TYPES.padding, (_bytes, start, end) => ({ kind: 'padding', length: end - start })],
  [EXTENSION_TYPES.early_data, decodeEarlyData],
];
const IN_ANY_HELLO: readonly DecoderEntry[] = [
  ...ANYWHERE,
  [EXTENSION_TYPES.ec_point_formats, decodeEcPointFormats],
  [
    EXTENSION_TYPES.extended_master_secret,
    (_bytes, start, end) => (start === end ? { kind: 'extended_master_secret' } : null),
  ],
  [EXTENSION_TYPES.pre_shared_key, decodePreSharedKey],
  [EXTENSION_TYPES.supported_versions, decodeSupportedVersions],
  [EXTENSION_TYPES.cookie, decodeCookie],
  [EXTENSION_TYPES.key_share, decodeKeyShare],
  [EXTENSION_TYPES.renegotiation_info, decodeRenegotiationInfo],
];
/**
 * An extension is parsed only where its layout is defined. Elsewhere it stays `unknown`, for RFC
 * 9846 §4.3's wrong-message rule, which wants `illegal_parameter` rather than `decode_error`.
 */
const EXTENSION_DECODERS: Readonly<
  Record<ExtensionContext, ReadonlyMap<number, ExtensionDataDecoder>>
> = {
  client_hello: new Map([
    ...IN_ANY_HELLO,
    [EXTENSION_TYPES.psk_key_exchange_modes, decodePskKeyExchangeModes],
  ]),
  server_hello: new Map(IN_ANY_HELLO),
  hello_retry_request: new Map(IN_ANY_HELLO),
  other: new Map(ANYWHERE),
};

/** Decodes the extension block `[start, end)`, its length prefix included. */
export const decodeExtensions = (
  bytes: Uint8Array,
  start: number,
  end: number,
  context: ExtensionContext = 'other',
): DecodeResult<readonly Extension[]> => {
  const blockStart = start + 2;
  if (blockStart > end) return DECODE_ERROR;
  const declaredEnd = blockStart + uint16At(bytes, start);
  const isTruncated = context === 'client_hello' && declaredEnd === end + TRUNCATED_BINDERS_LENGTH;
  if (declaredEnd !== end && !isTruncated) return DECODE_ERROR;

  if (blockStart === end) return decoded([]);
  const decoders = EXTENSION_DECODERS[context];
  const seenTypeCodes = new Set<number>();
  const extensions: Extension[] = [];
  for (let position = blockStart; position < end; ) {
    const dataStart = position + 4;
    if (dataStart > end) return DECODE_ERROR;
    const typeCode = uint16At(bytes, position);
    const declaredLength = uint16At(bytes, position + 2);
    if (seenTypeCodes.has(typeCode)) return ILLEGAL_PARAMETER;
    seenTypeCodes.add(typeCode);
    const isCutShort = dataStart + declaredLength > end;
    if (isCutShort && !(isTruncated && typeCode === EXTENSION_TYPES.pre_shared_key)) {
      return DECODE_ERROR;
    }
    const dataEnd = isCutShort ? end : dataStart + declaredLength;

    const decode = decoders.get(typeCode);
    const extension: Extension | null =
      decode === undefined
        ? { kind: 'unknown', typeCode, data: bytes.subarray(dataStart, dataEnd) }
        : decode(bytes, dataStart, dataEnd, context, declaredLength);
    if (extension === null) return DECODE_ERROR;
    extensions.push(extension);
    position = dataEnd;
  }
  return decoded(extensions);
};
