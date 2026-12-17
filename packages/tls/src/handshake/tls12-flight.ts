import type { SubjectPublicKeyInfo } from '@yozz.app/x509';
import { deriveSharedSecret, generateKeyShare, isWellFormedPublicKey } from '../key-share.ts';
import { publicKeyPin } from '../pinning.ts';
import {
  type AeadObserver,
  openPlain,
  openTls12Aead,
  sealPlain,
  sealTls12Aead,
} from '../record.ts';
import {
  decodeTls12HandshakeMessage,
  encodeTls12HandshakeMessage,
  type Tls12HandshakeMessage,
} from '../tls12-handshake-messages.ts';
import {
  isTls12VerifyDataValid,
  tls12ExtendedMasterSecret,
  tls12KeyBlock,
  tls12MasterSecret,
  tls12TranscriptHash,
  tls12VerifyData,
} from '../tls12-key-schedule.ts';
import { PUBLIC_KEY_OIDS, spkiEcNamedGroup, verifyServerKeyExchange } from '../verify.ts';
import {
  HANDSHAKE_TYPES,
  NAMED_GROUPS,
  type NamedGroup,
  namedGroupFromCode,
  TLS_1_2_CIPHER_SUITES,
  type Tls12CipherSuite,
  type Tls12SignatureScheme,
  tls12SignatureSchemeFromCode,
} from '../wire.ts';
import { createEpoch, type Epoch, openInEpoch, sealInEpoch } from './epoch.ts';
import {
  createWarningAlertHandler,
  type HandshakeFailure,
  type HandshakePeer,
  TRUNCATED,
} from './peer.ts';
import { validateServerCertificate } from './server-certificate.ts';

export type CompletedTls12Flight = {
  readonly negotiatedGroup: NamedGroup;
  readonly peerSignatureScheme: Tls12SignatureScheme;
  readonly peerPublicKeyPin: string;
  readonly masterSecret: Uint8Array;
  /** Each carries on from the Finished it has already counted. */
  readonly clientEpoch: Epoch;
  readonly serverEpoch: Epoch;
};

type Tls12MessageKind = Tls12HandshakeMessage['kind'];
type Tls12MessageOf<Kind extends Tls12MessageKind> = Extract<
  Tls12HandshakeMessage,
  { readonly kind: Kind }
>;
const isMessageOf = <Kind extends Tls12MessageKind>(
  message: Tls12HandshakeMessage,
  kinds: readonly Kind[],
): message is Tls12MessageOf<Kind> => kinds.some(kind => kind === message.kind);

const CHANGE_CIPHER_SPEC = 1;

/** The leaf key must suit the negotiated suite's authentication, and a curve we offered. */
const isLeafKeyUsable = (
  { algorithm: { oid }, der }: SubjectPublicKeyInfo,
  suite: Tls12CipherSuite,
  offeredGroupCodes: ReadonlySet<number>,
): boolean => {
  if (TLS_1_2_CIPHER_SUITES[suite].auth === 'rsa') return oid === PUBLIC_KEY_OIDS.rsa;
  // RFC 8422 §5.1.1: Ed25519 authenticates under the ECDSA suites.
  if (oid === PUBLIC_KEY_OIDS.ed25519) return true;
  if (oid !== PUBLIC_KEY_OIDS.ec) return false;
  // §5.3: unlike in TLS 1.3, `supported_groups` constrains the certificate's curve too.
  const curve = spkiEcNamedGroup(der);
  return curve !== undefined && offeredGroupCodes.has(NAMED_GROUPS[curve]);
};

/** From the server's Certificate to its Finished. */
export const completeTls12Flight = async ({
  peer,
  suite,
  clientRandom,
  serverRandom,
  hasExtendedMasterSecret,
  transcriptMessages,
  offeredGroupCodes,
  offeredSchemes,
  onAeadRecord,
}: {
  readonly peer: HandshakePeer;
  readonly suite: Tls12CipherSuite;
  readonly clientRandom: Uint8Array;
  readonly serverRandom: Uint8Array;
  readonly hasExtendedMasterSecret: boolean;
  readonly transcriptMessages: readonly Uint8Array[];
  readonly offeredGroupCodes: ReadonlySet<number>;
  readonly offeredSchemes: readonly Tls12SignatureScheme[];
  readonly onAeadRecord?: AeadObserver;
}): Promise<{ readonly ok: true; readonly value: CompletedTls12Flight } | HandshakeFailure> => {
  const messages: Uint8Array[] = [...transcriptMessages];
  const onAlert = createWarningAlertHandler(peer);
  const readMessage = async <Kind extends Tls12MessageKind>(
    openRecord: Parameters<HandshakePeer['readHandshakeMessage']>[0],
    ...expected: readonly Kind[]
  ): Promise<
    | { readonly ok: true; readonly bytes: Uint8Array; readonly message: Tls12MessageOf<Kind> }
    | HandshakeFailure
  > => {
    const read = await peer.readHandshakeMessage(openRecord, { onAlert });
    if (!read.ok) return read;
    const { bytes } = read;
    // The type before the body, so a malformed message out of turn is still `unexpected_message`.
    if (!expected.some(kind => HANDSHAKE_TYPES[kind] === bytes[0])) {
      return peer.failAlert('unexpected_message');
    }
    const decoded = decodeTls12HandshakeMessage(bytes);
    if (!decoded.ok) return peer.failAlert(decoded.description);
    const message = decoded.value;
    return isMessageOf(message, expected)
      ? { ok: true, bytes, message }
      : peer.failAlert('unexpected_message');
  };

  const certificate = await readMessage(openPlain, 'certificate');
  if (!certificate.ok) return certificate;
  const [leafDer, ...intermediateDer] = certificate.message.certificateList;
  if (leafDer === undefined) return peer.failAlert('decode_error');
  const validated = await validateServerCertificate(peer, { leafDer, intermediateDer });
  if (!validated.ok) return validated;
  const { publicKey, validatedSpkiDer } = validated;
  if (!isLeafKeyUsable(publicKey, suite, offeredGroupCodes)) {
    return peer.failAlert('illegal_parameter');
  }
  messages.push(certificate.bytes);

  const serverKeyExchange = await readMessage(openPlain, 'server_key_exchange');
  if (!serverKeyExchange.ok) return serverKeyExchange;
  const {
    namedCurve,
    publicKey: serverShare,
    scheme: schemeCode,
    signature,
    serverParams,
  } = serverKeyExchange.message;
  const negotiatedGroup = namedGroupFromCode(namedCurve);
  const peerSignatureScheme = tls12SignatureSchemeFromCode(schemeCode);
  if (
    negotiatedGroup === undefined ||
    !offeredGroupCodes.has(namedCurve) ||
    !isWellFormedPublicKey(negotiatedGroup, serverShare) ||
    peerSignatureScheme === undefined ||
    !offeredSchemes.includes(peerSignatureScheme)
  ) {
    return peer.failAlert('illegal_parameter');
  }
  const verified = await verifyServerKeyExchange({
    scheme: schemeCode,
    signature,
    spkiDer: publicKey.der,
    algorithmOid: publicKey.algorithm.oid,
    clientRandom,
    serverRandom,
    serverParams,
  });
  if (!verified.ok) return peer.failAlert(verified.description);
  messages.push(serverKeyExchange.bytes);

  const requestOrDone = await readMessage(openPlain, 'certificate_request', 'server_hello_done');
  if (!requestOrDone.ok) return requestOrDone;
  messages.push(requestOrDone.bytes);
  const isClientCertificateRequested = requestOrDone.message.kind === 'certificate_request';
  if (isClientCertificateRequested) {
    const serverHelloDone = await readMessage(openPlain, 'server_hello_done');
    if (!serverHelloDone.ok) return serverHelloDone;
    messages.push(serverHelloDone.bytes);
  }
  if (peer.hasBufferedHandshakeBytes()) return peer.failAlert('unexpected_message');

  const clientShare = await generateKeyShare(negotiatedGroup);
  const premaster = await (async () => {
    try {
      return await deriveSharedSecret(negotiatedGroup, clientShare.privateKey, serverShare);
    } catch {
      return null;
    }
  })();
  if (premaster === null) return peer.failAlert('illegal_parameter');
  const clientMessages: readonly Tls12HandshakeMessage[] = [
    ...(isClientCertificateRequested
      ? [{ kind: 'certificate' as const, certificateList: [] }]
      : []),
    { kind: 'client_key_exchange', publicKey: clientShare.publicKey },
  ];
  for (const clientMessage of clientMessages) {
    const bytes = encodeTls12HandshakeMessage(clientMessage);
    messages.push(bytes);
    if (!(await peer.writeToPeer(sealPlain('handshake', bytes)))) return TRUNCATED;
  }

  // We never send a CertificateVerify, so this is both RFC 7627 §3's session_hash and what our
  // Finished covers.
  const clientFlightHash = await tls12TranscriptHash(suite, ...messages);
  const masterSecret = hasExtendedMasterSecret
    ? await tls12ExtendedMasterSecret(suite, premaster, clientFlightHash)
    : await tls12MasterSecret(suite, premaster, clientRandom, serverRandom);
  const [keys, clientVerifyData] = await Promise.all([
    tls12KeyBlock(suite, masterSecret, clientRandom, serverRandom),
    tls12VerifyData(suite, masterSecret, 'client', clientFlightHash),
  ]);
  const clientCcs = sealPlain('change_cipher_spec', Uint8Array.of(CHANGE_CIPHER_SPEC));
  if (!(await peer.writeToPeer(clientCcs))) return TRUNCATED;

  const clientEpoch = createEpoch(
    { key: keys.clientWriteKey, iv: keys.clientWriteIv },
    'encrypt',
    onAeadRecord,
  );
  const serverEpoch = createEpoch(
    { key: keys.serverWriteKey, iv: keys.serverWriteIv },
    'decrypt',
    onAeadRecord,
  );
  peer.setRecordSealer((type, payload) => sealInEpoch(sealTls12Aead, clientEpoch, type, payload));
  const clientFinished = encodeTls12HandshakeMessage({
    kind: 'finished',
    verifyData: clientVerifyData,
  });
  messages.push(clientFinished);
  const sealedFinished = await sealInEpoch(sealTls12Aead, clientEpoch, 'handshake', clientFinished);
  if (!(await peer.writeToPeer(sealedFinished))) return TRUNCATED;

  for (;;) {
    const next = await peer.readRecordOrFail();
    if (!next.ok) return next;
    const opened = openPlain(next.record);
    if (!opened.ok) return peer.failAlert(opened.description);
    const { type, payload } = opened;
    if (type === 'alert') {
      const handled = onAlert(payload);
      if (handled === 'ignore') continue;
      return handled;
    }
    if (type !== 'change_cipher_spec') return peer.failAlert('unexpected_message');
    if (payload.length !== 1 || payload[0] !== CHANGE_CIPHER_SPEC) {
      return peer.failAlert('decode_error');
    }
    if (peer.hasBufferedHandshakeBytes()) return peer.failAlert('unexpected_message');
    break;
  }

  const serverFinished = await readMessage(
    record => openInEpoch(openTls12Aead, serverEpoch, record),
    'finished',
  );
  if (!serverFinished.ok) return serverFinished;
  const isServerFinishedValid = await isTls12VerifyDataValid(
    suite,
    masterSecret,
    'server',
    await tls12TranscriptHash(suite, ...messages),
    serverFinished.message.verifyData,
  );
  if (!isServerFinishedValid) return peer.failAlert('decrypt_error');
  if (peer.hasBufferedHandshakeBytes()) return peer.failAlert('unexpected_message');

  return {
    ok: true,
    value: {
      negotiatedGroup,
      peerSignatureScheme,
      peerPublicKeyPin: await publicKeyPin(validatedSpkiDer),
      masterSecret,
      clientEpoch,
      serverEpoch,
    },
  };
};
