import { EMPTY_BYTES } from './bytes.ts';
import type { Extension } from './handshake-extensions.ts';
import { encodeHandshakeMessage } from './handshake-messages.ts';
import { CIPHER_SUITES } from './key-schedule.ts';
import {
  CERTIFICATE_SIGNATURE_SCHEMES,
  NAMED_GROUPS,
  type NamedGroup,
  OFFERED_CERTIFICATE_SIGNATURE_SCHEMES,
  PSK_KEY_EXCHANGE_MODES,
  SUPPORTED_GROUPS,
  SUPPORTED_SIGNATURE_SCHEMES,
  SUPPORTED_TLS_1_2_CIPHER_SUITES,
  SUPPORTED_TLS_1_2_SIGNATURE_SCHEMES,
  TLS_1_2_CIPHER_SUITES,
  TLS_1_2_SIGNATURE_SCHEMES,
  TLS_VERSION,
  type Tls12SignatureScheme,
  type TlsProtocolVersion,
} from './wire.ts';

export type ProductionClientHelloOptions = {
  readonly serverName: string;
  readonly minVersion?: TlsProtocolVersion;
  readonly group?: NamedGroup;
  /** What `supported_groups` offers. The share sits on `group`, not on the first of these. */
  readonly supportedGroups?: readonly NamedGroup[];
  /** RSA-PKCS1 here can sign a TLS 1.2 ServerKeyExchange only, never a CertificateVerify. */
  readonly signatureSchemes?: readonly Tls12SignatureScheme[];
  readonly random?: Uint8Array;
  readonly legacySessionId?: Uint8Array;
  readonly cookie?: Uint8Array;
  /** The binder is left as zeroes; `bindClientHello` fills it in. */
  readonly psk?: {
    readonly identity: Uint8Array;
    readonly obfuscatedTicketAge: number;
    readonly binderLength: number;
  };
} & (
  | { readonly maxVersion?: 'TLS 1.3'; readonly keySharePublicKey: Uint8Array }
  | { readonly maxVersion: 'TLS 1.2'; readonly keySharePublicKey?: Uint8Array }
);

/** The tail of a ClientHello with a PSK: the list's length, the one entry's length, the binder. */
export const binderListLength = (binderLength: number): number => 3 + binderLength;

/**
 * RFC 7685 §4: a ClientHello of 256..511 octets is padded to 512. The extension's own four-octet
 * header counts, so a 509-octet message takes an empty one and lands at 513.
 */
export const paddingFor = (length: number): number | null =>
  length < 256 || length >= 512 ? null : Math.max(0, 512 - length - 4);

const TLS_1_3_SUITE_CODES: readonly number[] = Object.values(CIPHER_SUITES).map(({ code }) => code);
const TLS_1_2_SUITE_CODES: readonly number[] = SUPPORTED_TLS_1_2_CIPHER_SUITES.map(
  suite => TLS_1_2_CIPHER_SUITES[suite].code,
);
/**
 * Not derived from the caller's `signatureSchemes`: that is policy about CertificateVerify, this is
 * what `@yozz.app/x509` can verify in a chain (RFC 9846 §4.3.3).
 */
const CERTIFICATE_SCHEME_CODES: readonly number[] = OFFERED_CERTIFICATE_SIGNATURE_SCHEMES.map(
  scheme => CERTIFICATE_SIGNATURE_SCHEMES[scheme].code,
);
const NULL_COMPRESSION = Uint8Array.of(0);
/** RFC 8422 §5.1.2: the one format left. */
const UNCOMPRESSED_POINT_FORMAT = 0;

export const encodeProductionClientHello = ({
  serverName,
  minVersion = 'TLS 1.2',
  maxVersion = 'TLS 1.3',
  group = 'x25519',
  keySharePublicKey,
  supportedGroups = SUPPORTED_GROUPS,
  signatureSchemes,
  random = crypto.getRandomValues(new Uint8Array(32)),
  legacySessionId,
  cookie,
  psk,
}: ProductionClientHelloOptions): Uint8Array<ArrayBuffer> => {
  if (minVersion === 'TLS 1.3' && maxVersion === 'TLS 1.2') {
    throw new Error('minVersion TLS 1.3 is above maxVersion TLS 1.2');
  }
  const isTls12Offered = minVersion === 'TLS 1.2';
  const isTls13Offered = maxVersion === 'TLS 1.3';
  const offeredSchemes =
    signatureSchemes ??
    (isTls12Offered ? SUPPORTED_TLS_1_2_SIGNATURE_SCHEMES : SUPPORTED_SIGNATURE_SCHEMES);

  const extensions: Extension[] = [
    { kind: 'server_name', serverNames: [serverName] },
    { kind: 'supported_groups', groups: supportedGroups.map(name => NAMED_GROUPS[name]) },
  ];
  if (isTls12Offered) {
    extensions.push({ kind: 'ec_point_formats', formats: [UNCOMPRESSED_POINT_FORMAT] });
  }
  extensions.push(
    {
      kind: 'signature_algorithms',
      schemes: offeredSchemes.map(scheme => TLS_1_2_SIGNATURE_SCHEMES[scheme]),
    },
    { kind: 'signature_algorithms_cert', schemes: CERTIFICATE_SCHEME_CODES },
  );
  if (isTls12Offered) {
    // RFC 7627 is what makes a TLS 1.2 master secret safe; RFC 5746's empty body says we never renegotiate.
    extensions.push(
      { kind: 'extended_master_secret' },
      { kind: 'renegotiation_info', renegotiatedConnection: EMPTY_BYTES },
    );
  }
  if (isTls13Offered) {
    if (keySharePublicKey === undefined) throw new Error('TLS 1.3 needs keySharePublicKey');
    extensions.push(
      {
        kind: 'supported_versions',
        versions: isTls12Offered ? [TLS_VERSION.V1_3, TLS_VERSION.V1_2] : [TLS_VERSION.V1_3],
        isServerHello: false,
      },
      {
        kind: 'key_share',
        message: 'client_hello',
        clientShares: [{ group: NAMED_GROUPS[group], keyExchange: keySharePublicKey }],
      },
    );
    if (cookie !== undefined) extensions.push({ kind: 'cookie', cookie });
    // Offered even without a session: RFC 9846 §4.7.1 lets a server withhold a ticket otherwise.
    extensions.push({
      kind: 'psk_key_exchange_modes',
      modes: [PSK_KEY_EXCHANGE_MODES.psk_dhe_ke],
    });
  }
  // RFC 9846 §4.3.11: `pre_shared_key` must be the last extension, so padding goes before it.
  // `bindClientHello` relies on it, cutting a fixed-size tail off the message.
  const lastExtensions: readonly Extension[] =
    isTls13Offered && psk !== undefined
      ? [
          {
            kind: 'pre_shared_key',
            message: 'client_hello',
            identities: [{ identity: psk.identity, obfuscatedTicketAge: psk.obfuscatedTicketAge }],
            binders: [new Uint8Array(psk.binderLength)],
          },
        ]
      : [];

  const hello = {
    kind: 'client_hello' as const,
    legacyVersion: TLS_VERSION.V1_2,
    random,
    legacySessionId:
      legacySessionId ??
      (isTls13Offered ? crypto.getRandomValues(new Uint8Array(32)) : EMPTY_BYTES),
    cipherSuites: [
      ...(isTls13Offered ? TLS_1_3_SUITE_CODES : []),
      ...(isTls12Offered ? TLS_1_2_SUITE_CODES : []),
    ],
    legacyCompressionMethods: NULL_COMPRESSION,
  };
  const unpadded = encodeHandshakeMessage({
    ...hello,
    extensions: [...extensions, ...lastExtensions],
  });
  const paddingLength = paddingFor(unpadded.length);
  if (paddingLength === null) return unpadded;
  return encodeHandshakeMessage({
    ...hello,
    extensions: [...extensions, { kind: 'padding', length: paddingLength }, ...lastExtensions],
  });
};
