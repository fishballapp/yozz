import type { AlertDescription } from '../alert.ts';
import { type Extension, extensionTypeCode } from '../handshake-extensions.ts';
import { EXTENSION_TYPES } from '../wire.ts';

/** Extensions we never offer, named only to complete RFC 9846 §4.3's table. */
const UNOFFERED_EXTENSION_TYPES = {
  max_fragment_length: 1,
  status_request: 5,
  use_srtp: 14,
  heartbeat: 15,
  application_layer_protocol_negotiation: 16,
  signed_certificate_timestamp: 18,
  client_certificate_type: 19,
  server_certificate_type: 20,
  record_size_limit: 28,
} as const;

/** What each message may carry: RFC 9846 §4.3's table, and RFC 5246 §7.4.1.4 for TLS 1.2. */
const PERMITTED_EXTENSIONS = {
  tls12ServerHello: [
    EXTENSION_TYPES.server_name,
    // Not allowed here, and sent by F5 BigIP all the same; its body is ignored.
    EXTENSION_TYPES.supported_groups,
    EXTENSION_TYPES.ec_point_formats,
    EXTENSION_TYPES.extended_master_secret,
    EXTENSION_TYPES.renegotiation_info,
  ],
  tls13ServerHello: [
    EXTENSION_TYPES.pre_shared_key,
    EXTENSION_TYPES.supported_versions,
    EXTENSION_TYPES.key_share,
  ],
  helloRetryRequest: [
    EXTENSION_TYPES.supported_versions,
    EXTENSION_TYPES.cookie,
    EXTENSION_TYPES.key_share,
  ],
  encryptedExtensions: [
    EXTENSION_TYPES.server_name,
    UNOFFERED_EXTENSION_TYPES.max_fragment_length,
    EXTENSION_TYPES.supported_groups,
    UNOFFERED_EXTENSION_TYPES.use_srtp,
    UNOFFERED_EXTENSION_TYPES.heartbeat,
    UNOFFERED_EXTENSION_TYPES.application_layer_protocol_negotiation,
    UNOFFERED_EXTENSION_TYPES.client_certificate_type,
    UNOFFERED_EXTENSION_TYPES.server_certificate_type,
    UNOFFERED_EXTENSION_TYPES.record_size_limit,
    EXTENSION_TYPES.early_data,
  ],
  certificateEntry: [
    UNOFFERED_EXTENSION_TYPES.status_request,
    UNOFFERED_EXTENSION_TYPES.signed_certificate_timestamp,
  ],
} as const satisfies Record<string, readonly number[]>;

/**
 * RFC 9846 §4.3: an answer to an offer we never made is `unsupported_extension`; an offered one in
 * a message where it is not defined is `illegal_parameter`.
 */
export const misplacedExtensionAlert = (
  message: keyof typeof PERMITTED_EXTENSIONS,
  extensions: readonly Extension[],
  offeredTypeCodes: ReadonlySet<number>,
): AlertDescription | null => {
  const permitted: readonly number[] = PERMITTED_EXTENSIONS[message];
  for (const extension of extensions) {
    const typeCode = extensionTypeCode(extension);
    if (!offeredTypeCodes.has(typeCode)) return 'unsupported_extension';
    if (!permitted.includes(typeCode)) return 'illegal_parameter';
  }
  return null;
};
