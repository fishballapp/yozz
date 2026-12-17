export const CONTENT_TYPES = {
  change_cipher_spec: 0x14,
  alert: 0x15,
  handshake: 0x16,
  application_data: 0x17,
} as const;
export type ContentType = keyof typeof CONTENT_TYPES;
export const CONTENT_TYPE_BY_CODE: Readonly<Record<number, ContentType>> = {
  20: 'change_cipher_spec',
  21: 'alert',
  22: 'handshake',
  23: 'application_data',
};

export const HANDSHAKE_TYPES = {
  /** TLS 1.2 only, as are `server_key_exchange`, `server_hello_done` and `client_key_exchange`. */
  hello_request: 0,
  client_hello: 1,
  server_hello: 2,
  new_session_ticket: 4,
  end_of_early_data: 5,
  encrypted_extensions: 8,
  certificate: 11,
  server_key_exchange: 12,
  certificate_request: 13,
  server_hello_done: 14,
  certificate_verify: 15,
  client_key_exchange: 16,
  finished: 20,
  key_update: 24,
  /** Never sent: stands in for ClientHello1 in a retried transcript (RFC 9846 §4.1). */
  message_hash: 254,
} as const;
export type HandshakeType = keyof typeof HANDSHAKE_TYPES;

const reverseLookup = <K extends string>(
  table: Readonly<Record<K, number>>,
): ((code: number) => K | undefined) => {
  const byCode = new Map<number, K>(
    (Object.entries(table) as [K, number][]).map(([name, code]) => [code, name]),
  );
  return code => byCode.get(code);
};

export const NAMED_GROUPS = { secp256r1: 0x0017, secp384r1: 0x0018, x25519: 0x001d } as const;
export type NamedGroup = keyof typeof NAMED_GROUPS;
/**
 * In offer order; the first carries the key share. P-384 is required: `posteo.de` refuses X25519
 * and P-256.
 */
export const SUPPORTED_GROUPS: readonly NamedGroup[] = ['x25519', 'secp256r1', 'secp384r1'];
export const namedGroupFromCode = reverseLookup(NAMED_GROUPS);

/**
 * In offer order. The security boundary, not a preference: RFC 9846 §4.5.2 lets a server sign a
 * CertificateVerify only with a scheme offered here.
 */
export const SIGNATURE_SCHEMES = {
  ecdsa_secp256r1_sha256: 0x0403,
  ecdsa_secp384r1_sha384: 0x0503,
  rsa_pss_rsae_sha256: 0x0804,
  rsa_pss_rsae_sha384: 0x0805,
  rsa_pss_rsae_sha512: 0x0806,
  ed25519: 0x0807,
} as const;
export type SignatureScheme = keyof typeof SIGNATURE_SCHEMES;
export const SUPPORTED_SIGNATURE_SCHEMES: readonly SignatureScheme[] = Object.keys(
  SIGNATURE_SCHEMES,
) as SignatureScheme[];
export const signatureSchemeFromCode = reverseLookup(SIGNATURE_SCHEMES);

export type TlsProtocolVersion = 'TLS 1.2' | 'TLS 1.3';
export type LegacyRsaSignatureScheme = 'rsa_pkcs1_sha256' | 'rsa_pkcs1_sha384' | 'rsa_pkcs1_sha512';
/**
 * What a TLS 1.2 ServerKeyExchange may be signed with. A type apart from `SignatureScheme`, so
 * RSA-PKCS1 never becomes a CertificateVerify scheme (RFC 9846 §4.5.2). Under TLS 1.2 the ECDSA
 * codes name a hash only, not a curve (RFC 5246 §7.4.1.4.1).
 */
export type Tls12SignatureScheme = SignatureScheme | LegacyRsaSignatureScheme;
/** RSA-PKCS1 last: many TLS 1.2 servers sign with nothing else, but every modern scheme beats it. */
export const TLS_1_2_SIGNATURE_SCHEMES: Readonly<Record<Tls12SignatureScheme, number>> = {
  ...SIGNATURE_SCHEMES,
  rsa_pkcs1_sha256: 0x0401,
  rsa_pkcs1_sha384: 0x0501,
  rsa_pkcs1_sha512: 0x0601,
};
export const SUPPORTED_TLS_1_2_SIGNATURE_SCHEMES: readonly Tls12SignatureScheme[] = Object.keys(
  TLS_1_2_SIGNATURE_SCHEMES,
) as Tls12SignatureScheme[];
export const tls12SignatureSchemeFromCode = reverseLookup(TLS_1_2_SIGNATURE_SCHEMES);

/** Ephemeral ECDHE with AES-GCM only: no CBC, no RSA key exchange, no DHE. */
export type Tls12CipherSuite =
  | 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256'
  | 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256'
  | 'TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384'
  | 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384';
export type Tls12CipherSuiteParameters = {
  readonly code: number;
  /** The PRF's hash (RFC 5246 §5; RFC 5289 §3). */
  readonly hash: 'SHA-256' | 'SHA-384';
  readonly hashLength: 32 | 48;
  readonly keyLength: 16 | 32;
  /** RFC 5288 §3: the half of the GCM nonce taken from the key block. */
  readonly implicitIvLength: 4;
  /** RFC 5288 §3: the half sent in each record. */
  readonly explicitNonceLength: 8;
  /** What the server's certificate key must be. */
  readonly auth: 'ecdsa' | 'rsa';
};
const tls12Suite = (
  code: number,
  auth: 'ecdsa' | 'rsa',
  sha384: boolean,
): Tls12CipherSuiteParameters => ({
  code,
  hash: sha384 ? 'SHA-384' : 'SHA-256',
  hashLength: sha384 ? 48 : 32,
  keyLength: sha384 ? 32 : 16,
  implicitIvLength: 4,
  explicitNonceLength: 8,
  auth,
});
/** In offer order: AES-128 first, as for TLS 1.3. */
export const TLS_1_2_CIPHER_SUITES: Readonly<Record<Tls12CipherSuite, Tls12CipherSuiteParameters>> =
  {
    TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256: tls12Suite(0xc02b, 'ecdsa', false),
    TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256: tls12Suite(0xc02f, 'rsa', false),
    TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384: tls12Suite(0xc02c, 'ecdsa', true),
    TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384: tls12Suite(0xc030, 'rsa', true),
  };
export const SUPPORTED_TLS_1_2_CIPHER_SUITES: readonly Tls12CipherSuite[] = Object.keys(
  TLS_1_2_CIPHER_SUITES,
) as Tls12CipherSuite[];
const TLS12_SUITES_BY_CODE = new Map<number, Tls12CipherSuite>(
  SUPPORTED_TLS_1_2_CIPHER_SUITES.map(name => [TLS_1_2_CIPHER_SUITES[name].code, name]),
);
export const tls12SuiteFromCode = (code: number): Tls12CipherSuite | undefined =>
  TLS12_SUITES_BY_CODE.get(code);

/**
 * What `signature_algorithms_cert` offers (RFC 9846 §4.3.3): the signatures `@yozz.app/x509` can
 * verify, ECDSA first for smaller chains. A table apart, so RSA-PKCS1, which most of the WebPKI is
 * signed with, never becomes a CertificateVerify scheme. `wire.test.ts` checks the OIDs against x509's.
 */
export const CERTIFICATE_SIGNATURE_SCHEMES = {
  ecdsa_secp256r1_sha256: {
    code: 0x0403,
    algorithmOid: '1.2.840.10045.4.3.2',
    curveOid: '1.2.840.10045.3.1.7',
  },
  ecdsa_secp384r1_sha384: {
    code: 0x0503,
    algorithmOid: '1.2.840.10045.4.3.3',
    curveOid: '1.3.132.0.34',
  },
  // A curve an intermediate may already be signed with; not an offer of the P-521 group.
  ecdsa_secp521r1_sha512: {
    code: 0x0603,
    algorithmOid: '1.2.840.10045.4.3.4',
    curveOid: '1.3.132.0.35',
  },
  rsa_pkcs1_sha256: { code: 0x0401, algorithmOid: '1.2.840.113549.1.1.11', curveOid: null },
  rsa_pkcs1_sha384: { code: 0x0501, algorithmOid: '1.2.840.113549.1.1.12', curveOid: null },
  rsa_pkcs1_sha512: { code: 0x0601, algorithmOid: '1.2.840.113549.1.1.13', curveOid: null },
} as const;
export type CertificateSignatureScheme = keyof typeof CERTIFICATE_SIGNATURE_SCHEMES;
export const OFFERED_CERTIFICATE_SIGNATURE_SCHEMES: readonly CertificateSignatureScheme[] =
  Object.keys(CERTIFICATE_SIGNATURE_SCHEMES) as CertificateSignatureScheme[];

export const EXTENSION_TYPES = {
  server_name: 0,
  supported_groups: 10,
  /** RFC 8422 §5.1.2, TLS 1.2 only. */
  ec_point_formats: 11,
  signature_algorithms: 13,
  signature_algorithms_cert: 50,
  /** RFC 7685. Sent, never read: a server has no reason to echo it. */
  padding: 21,
  /** RFC 7627, TLS 1.2 only. */
  extended_master_secret: 23,
  pre_shared_key: 41,
  early_data: 42,
  supported_versions: 43,
  cookie: 44,
  psk_key_exchange_modes: 45,
  key_share: 51,
  /** RFC 5746, TLS 1.2 only: sent empty, to say we never renegotiate. */
  renegotiation_info: 65281,
} as const;
export type ExtensionType = keyof typeof EXTENSION_TYPES;
/** RFC 9846 §4.3.9. Only `psk_dhe_ke` is offered: `psk_ke` gives up forward secrecy. */
export const PSK_KEY_EXCHANGE_MODES = { psk_ke: 0, psk_dhe_ke: 1 } as const;

export const ALERT_DESCRIPTIONS = {
  close_notify: 0,
  unexpected_message: 10,
  bad_record_mac: 20,
  record_overflow: 22,
  handshake_failure: 40,
  bad_certificate: 42,
  unsupported_certificate: 43,
  certificate_revoked: 44,
  certificate_expired: 45,
  certificate_unknown: 46,
  illegal_parameter: 47,
  unknown_ca: 48,
  access_denied: 49,
  decode_error: 50,
  decrypt_error: 51,
  protocol_version: 70,
  insufficient_security: 71,
  internal_error: 80,
  inappropriate_fallback: 86,
  user_canceled: 90,
  /** RFC 5246 §7.2.2, TLS 1.2 only. */
  no_renegotiation: 100,
  missing_extension: 109,
  unsupported_extension: 110,
  unrecognized_name: 112,
  bad_certificate_status_response: 113,
  unknown_psk_identity: 115,
  certificate_required: 116,
  /** New in RFC 9846 §6.2. */
  general_error: 117,
  no_application_protocol: 120,
} as const;
export type AlertDescription = keyof typeof ALERT_DESCRIPTIONS;

/** RFC 9846 §5.1: the first ClientHello may say 0x0301, for middleboxes; nothing after it does. */
export const LEGACY_RECORD_VERSION = { FIRST_CLIENT_HELLO: 0x0301, STANDARD: 0x0303 } as const;
export const TLS_VERSION = { V1_0: 0x0301, V1_2: 0x0303, V1_3: 0x0304 } as const;
/** RFC 9846 §4.2.3: SHA-256("HelloRetryRequest"), the only thing that tells one from a ServerHello. */
export const HRR_MAGIC_RANDOM: Uint8Array<ArrayBuffer> = Uint8Array.fromHex(
  'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c',
);
/**
 * RFC 9846 §4.2.3: the last 8 octets of `random` when a TLS 1.3 server was talked down to TLS 1.2,
 * or to TLS 1.1 and below.
 */
export const DOWNGRADE_SENTINEL_TLS_1_2: Uint8Array<ArrayBuffer> =
  Uint8Array.fromHex('444f574e47524401');
export const DOWNGRADE_SENTINEL_TLS_1_1: Uint8Array<ArrayBuffer> =
  Uint8Array.fromHex('444f574e47524400');
