import type { AlertDescription } from '../alert.ts';
import { isSameBytes } from '../bytes.ts';
import { findExtension } from '../handshake-extensions.ts';
import { decodeHandshakeMessage, type HandshakeMessage } from '../handshake-messages.ts';
import { CIPHER_SUITES, type CipherSuite, tls13SuiteFromCode } from '../key-schedule.ts';
import { deriveSharedSecret, isWellFormedPublicKey, type KeySharePair } from '../key-share.ts';
import { openPlain } from '../record.ts';
import type { TlsSession } from '../session.ts';
import type { Transcript } from '../transcript.ts';
import {
  DOWNGRADE_SENTINEL_TLS_1_1,
  DOWNGRADE_SENTINEL_TLS_1_2,
  EXTENSION_TYPES,
  HRR_MAGIC_RANDOM,
  NAMED_GROUPS,
  type NamedGroup,
  namedGroupFromCode,
  TLS_VERSION,
  type Tls12CipherSuite,
  tls12SuiteFromCode,
} from '../wire.ts';
import {
  type ReplayClientHelloHooks,
  type SentClientHello,
  sendRetriedClientHello,
} from './client-hello.ts';
import { misplacedExtensionAlert } from './extension-policy.ts';
import { createWarningAlertHandler, type HandshakeFailure, type HandshakePeer } from './peer.ts';

type ServerHello = Extract<HandshakeMessage, { readonly kind: 'server_hello' }>;
type ReceivedServerHello = {
  readonly bytes: Uint8Array;
  readonly serverHello: ServerHello;
  readonly isHelloRetryRequest: boolean;
};

export type NegotiatedTls12 = {
  readonly suite: Tls12CipherSuite;
  readonly serverRandom: Uint8Array;
  readonly hasExtendedMasterSecret: boolean;
  readonly transcriptMessages: readonly Uint8Array[];
};
export type NegotiatedTls13 = {
  readonly suite: CipherSuite;
  readonly negotiatedGroup: NamedGroup;
  readonly isHelloRetryRequested: boolean;
  /** The offered session, once the server has said it took it. */
  readonly resumedSession: TlsSession | undefined;
  readonly sharedSecret: Uint8Array;
  readonly transcript: Transcript;
};

/** Real cookies are tens of bytes; one near the legal maximum makes a ClientHello we cannot encode. */
const MAX_COOKIE_LENGTH = 16_384;
/** RFC 5246 §7.4.1.2: `opaque SessionID<0..32>`. */
const MAX_SESSION_ID_LENGTH = 32;
const DOWNGRADE_SENTINEL_OFFSET = 24;

const hasDowngradeSentinel = ({ random }: ServerHello): boolean => {
  const suffix = random.subarray(DOWNGRADE_SENTINEL_OFFSET);
  return (
    isSameBytes(suffix, DOWNGRADE_SENTINEL_TLS_1_2) ||
    isSameBytes(suffix, DOWNGRADE_SENTINEL_TLS_1_1)
  );
};
const isSameHash = (session: TlsSession, suite: CipherSuite): boolean =>
  CIPHER_SUITES[session.suite].hash === CIPHER_SUITES[suite].hash;

const readServerHello = async (
  peer: HandshakePeer,
  { minVersion, maxVersion }: SentClientHello,
  isAfterRetry: boolean,
): Promise<({ readonly ok: true } & ReceivedServerHello) | HandshakeFailure> => {
  const read = await peer.readHandshakeMessage(openPlain, {
    ignoreCcs: maxVersion === 'TLS 1.3',
    rejectAppData: true,
    // While TLS 1.2 is still on the table a server may warn first, e.g. `unrecognized_name`.
    onAlert:
      minVersion === 'TLS 1.2' && !isAfterRetry ? createWarningAlertHandler(peer) : undefined,
  });
  if (!read.ok) return read;
  const { bytes } = read;
  const decoded = decodeHandshakeMessage(bytes);
  if (!decoded.ok) return peer.failAlert(decoded.description);
  const serverHello = decoded.value;
  if (serverHello.kind !== 'server_hello') return peer.failAlert('unexpected_message');
  if (serverHello.legacyCompressionMethod !== 0) return peer.failAlert('illegal_parameter');
  const isHelloRetryRequest = isSameBytes(serverHello.random, HRR_MAGIC_RANDOM);
  return { ok: true, bytes, serverHello, isHelloRetryRequest };
};

/** No `supported_versions`, so the server chose TLS 1.2. */
const acceptTls12ServerHello = async (
  peer: HandshakePeer,
  clientHello: SentClientHello,
  { bytes, serverHello, isHelloRetryRequest }: ReceivedServerHello,
  transcript: Transcript,
): Promise<
  | { readonly ok: true; readonly version: 'TLS 1.2'; readonly value: NegotiatedTls12 }
  | HandshakeFailure
> => {
  const { extensions, legacySessionIdEcho } = serverHello;
  // §4.2.3: the retry random belongs to TLS 1.3 alone.
  if (isHelloRetryRequest) return peer.failAlert('illegal_parameter');
  if (clientHello.minVersion === 'TLS 1.3') return peer.failAlert('protocol_version');
  // RFC 9846 §4.2.3: only when we offered TLS 1.3, since answering a TLS 1.2 client with the
  // sentinel is what a TLS 1.3 server should do.
  if (clientHello.maxVersion === 'TLS 1.3' && hasDowngradeSentinel(serverHello)) {
    return peer.failAlert('illegal_parameter');
  }
  if (legacySessionIdEcho.length > MAX_SESSION_ID_LENGTH) return peer.failAlert('decode_error');
  // An echo of our ID would mean a TLS 1.2 session resumed, and we never hold one.
  if (clientHello.sessionId.length > 0 && isSameBytes(legacySessionIdEcho, clientHello.sessionId)) {
    return peer.failAlert('illegal_parameter');
  }
  peer.setCompatibilityCcsPending(false);
  const suite = tls12SuiteFromCode(serverHello.cipherSuite);
  if (suite === undefined) return peer.failAlert('illegal_parameter');
  const misplaced = misplacedExtensionAlert(
    'tls12ServerHello',
    extensions,
    clientHello.offeredExtensionCodes,
  );
  if (misplaced !== null) return peer.failAlert(misplaced);
  if ((findExtension(extensions, 'server_name')?.serverNames ?? []).length > 0) {
    return peer.failAlert('decode_error');
  }
  const pointFormats = findExtension(extensions, 'ec_point_formats');
  if (pointFormats !== undefined && !pointFormats.formats.includes(0)) {
    return peer.failAlert('illegal_parameter');
  }
  // RFC 5746 §3.5: nothing has been negotiated yet to renegotiate.
  const renegotiation = findExtension(extensions, 'renegotiation_info');
  if (renegotiation !== undefined && renegotiation.renegotiatedConnection.length > 0) {
    return peer.failAlert('handshake_failure');
  }
  // No check for buffered bytes: a TLS 1.2 server may coalesce the rest of its flight behind this.
  return {
    ok: true,
    version: 'TLS 1.2',
    value: {
      suite,
      serverRandom: serverHello.random,
      hasExtendedMasterSecret: findExtension(extensions, 'extended_master_secret') !== undefined,
      transcriptMessages: [...transcript.getMessages(), bytes],
    },
  };
};

/** What a TLS 1.3 ServerHello and a HelloRetryRequest must both satisfy. */
const selectTls13Suite = (
  clientHello: SentClientHello,
  { serverHello, isHelloRetryRequest }: ReceivedServerHello,
):
  | { readonly ok: true; readonly suite: CipherSuite }
  | { readonly ok: false; readonly description: AlertDescription } => {
  if (clientHello.maxVersion !== 'TLS 1.3') {
    return { ok: false, description: 'unsupported_extension' };
  }
  const { extensions, legacySessionIdEcho, cipherSuite } = serverHello;
  if (
    findExtension(extensions, 'supported_versions')?.versions[0] !== TLS_VERSION.V1_3 ||
    !isSameBytes(legacySessionIdEcho, clientHello.sessionId) ||
    hasDowngradeSentinel(serverHello)
  ) {
    return { ok: false, description: 'illegal_parameter' };
  }
  const misplaced = misplacedExtensionAlert(
    isHelloRetryRequest ? 'helloRetryRequest' : 'tls13ServerHello',
    extensions,
    // The cookie is the server's own to start, so it answers no offer.
    new Set([...clientHello.offeredExtensionCodes, EXTENSION_TYPES.cookie]),
  );
  if (misplaced !== null) return { ok: false, description: misplaced };
  const suite = tls13SuiteFromCode(cipherSuite);
  return suite === undefined
    ? { ok: false, description: 'illegal_parameter' }
    : { ok: true, suite };
};

/** The key share and session behind the ClientHello the server is now answering. */
type OfferedKeys = {
  readonly shareGroup: NamedGroup;
  readonly clientShare: KeySharePair | undefined;
  readonly offeredSession: TlsSession | undefined;
};

const answerHelloRetryRequest = async ({
  peer,
  clientHello,
  retryRequest: { bytes, serverHello },
  suite,
  transcript,
  serverName,
  now,
  replay,
}: {
  readonly peer: HandshakePeer;
  readonly clientHello: SentClientHello;
  readonly retryRequest: ReceivedServerHello;
  readonly suite: CipherSuite;
  readonly transcript: Transcript;
  readonly serverName: string;
  readonly now: () => Temporal.Instant;
  readonly replay?: ReplayClientHelloHooks;
}): Promise<({ readonly ok: true } & OfferedKeys) | HandshakeFailure> => {
  // It ends the server's flight; bytes behind it would be spliced onto the real ServerHello.
  if (peer.hasBufferedHandshakeBytes()) return peer.failAlert('unexpected_message');
  const keyShare = findExtension(serverHello.extensions, 'key_share');
  const cookie = findExtension(serverHello.extensions, 'cookie')?.cookie;
  // RFC 9846 §4.2.4: a retry that changes nothing.
  if (keyShare === undefined && cookie === undefined) return peer.failAlert('illegal_parameter');
  if (cookie !== undefined && cookie.length > MAX_COOKIE_LENGTH) {
    return peer.failAlert('illegal_parameter');
  }
  // §4.3.8: a group we offered and have not already shared.
  const selectedCode =
    keyShare?.message === 'hello_retry_request' ? keyShare.selectedGroup : undefined;
  const newShareGroup = selectedCode === undefined ? undefined : namedGroupFromCode(selectedCode);
  if (
    keyShare !== undefined &&
    (selectedCode === undefined ||
      !clientHello.offeredGroupCodes.has(selectedCode) ||
      newShareGroup === undefined ||
      newShareGroup === clientHello.shareGroup)
  ) {
    return peer.failAlert('illegal_parameter');
  }
  // §4.2.4: no PSK under a hash other than the selected suite's.
  const offeredSession =
    clientHello.offeredSession !== undefined && isSameHash(clientHello.offeredSession, suite)
      ? clientHello.offeredSession
      : undefined;

  await transcript.replaceClientHello1WithMessageHash();
  transcript.add(bytes);
  const sent = await sendRetriedClientHello({
    peer,
    transcript,
    clientHello,
    serverName,
    newShareGroup,
    cookie,
    offeredSession,
    now,
    replay,
  });
  return sent.ok ? { ...sent, offeredSession } : sent;
};

const acceptTls13ServerHello = async ({
  peer,
  received: { bytes, serverHello },
  suite,
  transcript,
  offeredKeys: { shareGroup, clientShare, offeredSession },
  isHelloRetryRequested,
}: {
  readonly peer: HandshakePeer;
  readonly received: ReceivedServerHello;
  readonly suite: CipherSuite;
  readonly transcript: Transcript;
  readonly offeredKeys: OfferedKeys;
  readonly isHelloRetryRequested: boolean;
}): Promise<
  | { readonly ok: true; readonly version: 'TLS 1.3'; readonly value: NegotiatedTls13 }
  | HandshakeFailure
> => {
  // RFC 9846 §4.3.11: we offer one identity, and its PSK belongs to its suite's hash.
  const preSharedKey = findExtension(serverHello.extensions, 'pre_shared_key');
  if (preSharedKey !== undefined) {
    if (offeredSession === undefined) return peer.failAlert('unsupported_extension');
    const isOurIdentity =
      preSharedKey.message === 'server_hello' && preSharedKey.selectedIdentity === 0;
    if (!isOurIdentity || !isSameHash(offeredSession, suite)) {
      return peer.failAlert('illegal_parameter');
    }
  }
  const resumedSession = preSharedKey === undefined ? undefined : offeredSession;
  // §4.3.11: only `psk_dhe_ke` was offered, so a PSK without a share is `illegal_parameter`; with no
  // PSK either, §9.2 calls the share missing.
  const keyShare = findExtension(serverHello.extensions, 'key_share');
  if (keyShare === undefined) {
    return peer.failAlert(resumedSession === undefined ? 'missing_extension' : 'illegal_parameter');
  }
  if (
    keyShare.message !== 'server_hello' ||
    keyShare.serverShare.group !== NAMED_GROUPS[shareGroup]
  ) {
    return peer.failAlert('illegal_parameter');
  }
  const { serverShare } = keyShare;
  // RFC 9846 §5.1: a handshake message may not span a key change.
  if (peer.hasBufferedHandshakeBytes()) return peer.failAlert('unexpected_message');
  if (!isWellFormedPublicKey(shareGroup, serverShare.keyExchange)) {
    return peer.failAlert('illegal_parameter');
  }
  if (clientShare === undefined) throw new Error('TLS 1.3 ClientHello sent no key share');
  transcript.add(bytes);
  try {
    const sharedSecret = await deriveSharedSecret(
      shareGroup,
      clientShare.privateKey,
      serverShare.keyExchange,
    );
    return {
      ok: true,
      version: 'TLS 1.3',
      value: {
        suite,
        negotiatedGroup: shareGroup,
        isHelloRetryRequested,
        resumedSession,
        sharedSecret,
        transcript,
      },
    };
  } catch {
    return peer.failAlert('illegal_parameter');
  }
};

/** Reads the ServerHello, answering one HelloRetryRequest on the way if the server sends it. */
export const receiveServerHello = async ({
  peer,
  initialTranscript,
  clientHello,
  serverName,
  now,
  replay,
}: {
  readonly peer: HandshakePeer;
  readonly initialTranscript: Transcript;
  readonly clientHello: SentClientHello;
  readonly serverName: string;
  readonly now: () => Temporal.Instant;
  readonly replay?: ReplayClientHelloHooks;
}) => {
  const first = await readServerHello(peer, clientHello, false);
  if (!first.ok) return first;
  if (findExtension(first.serverHello.extensions, 'supported_versions') === undefined) {
    return acceptTls12ServerHello(peer, clientHello, first, initialTranscript);
  }
  const selected = selectTls13Suite(clientHello, first);
  if (!selected.ok) return peer.failAlert(selected.description);
  const { suite } = selected;
  const transcript = initialTranscript.withSuite(suite);
  if (!first.isHelloRetryRequest) {
    return acceptTls13ServerHello({
      peer,
      received: first,
      suite,
      transcript,
      offeredKeys: clientHello,
      isHelloRetryRequested: false,
    });
  }

  const retried = await answerHelloRetryRequest({
    peer,
    clientHello,
    retryRequest: first,
    suite,
    transcript,
    serverName,
    now,
    replay,
  });
  if (!retried.ok) return retried;
  const second = await readServerHello(peer, clientHello, true);
  if (!second.ok) return second;
  // RFC 9846 §4.2.4: the retry settled the version and the suite, and there is only one.
  const reselected = selectTls13Suite(clientHello, second);
  if (!reselected.ok) return peer.failAlert(reselected.description);
  if (reselected.suite !== suite) return peer.failAlert('illegal_parameter');
  if (second.isHelloRetryRequest) return peer.failAlert('unexpected_message');
  return acceptTls13ServerHello({
    peer,
    received: second,
    suite,
    transcript,
    offeredKeys: retried,
    isHelloRetryRequested: true,
  });
};
