import type { HandshakeMessage } from '../handshake-messages.ts';
import { decodeHandshakeMessage, encodeHandshakeMessage } from '../handshake-messages.ts';
import {
  CIPHER_SUITES,
  type CipherSuite,
  deriveSecret,
  earlySecret,
  finishedKey,
  handshakeSecret,
  hkdfExpandLabel,
  isVerifyDataValid,
  masterSecret,
  trafficKeys,
  verifyData,
} from '../key-schedule.ts';
import { publicKeyPin } from '../pinning.ts';
import { type AeadObserver, openAead, sealAead } from '../record.ts';
import {
  inheritedAuthentication,
  type PeerAuthentication,
  type PeerCertificateChain,
  type TlsSession,
} from '../session.ts';
import type { Transcript } from '../transcript.ts';
import { verifyCertificateVerify } from '../verify.ts';
import { SIGNATURE_SCHEMES, signatureSchemeFromCode, type Tls12SignatureScheme } from '../wire.ts';
import { createEpoch, openInEpoch, sealInEpoch } from './epoch.ts';
import { misplacedExtensionAlert } from './extension-policy.ts';
import { type HandshakeFailure, type HandshakePeer, TRUNCATED } from './peer.ts';
import { validateServerCertificate } from './server-certificate.ts';

export type CompletedTls13Flight = PeerAuthentication & {
  readonly clientAppTrafficSecret: Uint8Array;
  readonly serverAppTrafficSecret: Uint8Array;
  readonly exporterMaster: Uint8Array;
  readonly resumptionSecret: Uint8Array;
  /** Of whichever path was validated; `null` on a resumption that trusts what it stored. */
  readonly peerPublicKeyPin: string | null;
};

type ReceivedMessage = { readonly bytes: Uint8Array; readonly message: HandshakeMessage };
type ReadMessage = () => Promise<({ readonly ok: true } & ReceivedMessage) | HandshakeFailure>;

/** BoringSSL's ceiling on consecutive ChangeCipherSpec records, pinned by BoGo. */
const MAX_CONSECUTIVE_CCS = 32;

type ServerAuthentication = {
  /** Set when the server asked for a client certificate, which we answer with an empty one. */
  readonly certificateRequestContext: Uint8Array | null;
  readonly authentication: PeerAuthentication;
  readonly peerPublicKeyPin: string;
};

/** Certificate and CertificateVerify, with the CertificateRequest that may come first. */
const authenticateServer = async ({
  peer,
  transcript,
  readMessage,
  offeredExtensionCodes,
  offeredSchemes,
  now,
}: {
  readonly peer: HandshakePeer;
  readonly transcript: Transcript;
  readonly readMessage: ReadMessage;
  readonly offeredExtensionCodes: ReadonlySet<number>;
  readonly offeredSchemes: readonly Tls12SignatureScheme[];
  readonly now: () => Temporal.Instant;
}): Promise<({ readonly ok: true } & ServerAuthentication) | HandshakeFailure> => {
  let certificateRequestContext: Uint8Array | null = null;
  let certificate = await readMessage();
  while (certificate.ok && certificate.message.kind === 'certificate_request') {
    certificateRequestContext = certificate.message.certificateRequestContext;
    transcript.add(certificate.bytes);
    certificate = await readMessage();
  }
  if (!certificate.ok) return certificate;
  if (certificate.message.kind !== 'certificate') return peer.failAlert('unexpected_message');
  const [leaf, ...intermediates] = certificate.message.certificateList;
  // RFC 9846 §4.5.1: an empty list is `decode_error`.
  if (leaf === undefined) return peer.failAlert('decode_error');
  for (const { extensions } of certificate.message.certificateList) {
    const misplaced = misplacedExtensionAlert(
      'certificateEntry',
      extensions,
      offeredExtensionCodes,
    );
    if (misplaced !== null) return peer.failAlert(misplaced);
  }
  transcript.add(certificate.bytes);
  const signedTranscriptHash = await transcript.hash();

  const certificateVerify = await readMessage();
  if (!certificateVerify.ok) return certificateVerify;
  if (certificateVerify.message.kind !== 'certificate_verify') {
    return peer.failAlert('unexpected_message');
  }
  const { scheme: schemeCode, signature } = certificateVerify.message;
  const peerSignatureScheme = signatureSchemeFromCode(schemeCode);
  // RFC 9846 §4.5.2. Checked before the far costlier path build.
  if (peerSignatureScheme === undefined || !offeredSchemes.includes(peerSignatureScheme)) {
    return peer.failAlert('illegal_parameter');
  }
  const peerCertificateChain: PeerCertificateChain = {
    leafDer: leaf.certData,
    intermediateDer: intermediates.map(({ certData }) => certData),
  };
  const validated = await validateServerCertificate(peer, peerCertificateChain);
  if (!validated.ok) return validated;
  const { publicKey, validatedSpkiDer } = validated;
  const verified = await verifyCertificateVerify({
    scheme: SIGNATURE_SCHEMES[peerSignatureScheme],
    signature,
    spkiDer: publicKey.der,
    algorithmOid: publicKey.algorithm.oid,
    transcriptHash: signedTranscriptHash,
  });
  if (!verified.ok) return peer.failAlert(verified.description);
  transcript.add(certificateVerify.bytes);
  return {
    ok: true,
    certificateRequestContext,
    authentication: { authenticatedAt: now(), peerSignatureScheme, peerCertificateChain },
    peerPublicKeyPin: await publicKeyPin(validatedSpkiDer),
  };
};

/** From EncryptedExtensions to our Finished, and the secrets the connection then runs on. */
export const completeTls13Flight = async ({
  peer,
  transcript,
  suite,
  sharedSecret,
  resumedSession,
  offeredExtensionCodes,
  offeredSchemes,
  reverifyOnResume,
  now,
  onAeadRecord,
}: {
  readonly peer: HandshakePeer;
  readonly transcript: Transcript;
  readonly suite: CipherSuite;
  readonly sharedSecret: Uint8Array;
  readonly resumedSession: TlsSession | undefined;
  readonly offeredExtensionCodes: ReadonlySet<number>;
  readonly offeredSchemes: readonly Tls12SignatureScheme[];
  readonly reverifyOnResume: boolean;
  readonly now: () => Temporal.Instant;
  readonly onAeadRecord?: AeadObserver;
}): Promise<{ readonly ok: true; readonly value: CompletedTls13Flight } | HandshakeFailure> => {
  const { hashLength } = CIPHER_SUITES[suite];
  const trafficSecret = (secret: Uint8Array, label: string, transcriptHash: Uint8Array) =>
    hkdfExpandLabel(suite, secret, label, transcriptHash, hashLength);

  const [handshake, helloHash] = await Promise.all([
    handshakeSecret(suite, await earlySecret(suite, resumedSession?.preSharedKey), sharedSecret),
    transcript.hash(),
  ]);
  const [clientHandshakeSecret, serverHandshakeSecret] = await Promise.all([
    trafficSecret(handshake, 'c hs traffic', helloHash),
    trafficSecret(handshake, 's hs traffic', helloHash),
  ]);
  const [clientHandshakeKeys, serverHandshakeKeys] = await Promise.all([
    trafficKeys(suite, clientHandshakeSecret),
    trafficKeys(suite, serverHandshakeSecret),
  ]);
  const clientEpoch = createEpoch(clientHandshakeKeys, 'encrypt', onAeadRecord);
  const serverEpoch = createEpoch(serverHandshakeKeys, 'decrypt', onAeadRecord);
  peer.setRecordSealer(async (type, payload) => {
    await peer.sendCompatibilityCcsIfPending();
    return sealInEpoch(sealAead, clientEpoch, type, payload);
  });
  const readMessage: ReadMessage = async () => {
    const read = await peer.readHandshakeMessage(
      record => openInEpoch(openAead, serverEpoch, record),
      {
        ignoreCcs: true,
        maxCcs: MAX_CONSECUTIVE_CCS,
        requireAppData: true,
        allowEmptyHandshake: true,
      },
    );
    if (!read.ok) return read;
    const decoded = decodeHandshakeMessage(read.bytes);
    return decoded.ok
      ? { ok: true, bytes: read.bytes, message: decoded.value }
      : peer.failAlert(decoded.description);
  };

  const encryptedExtensions = await readMessage();
  if (!encryptedExtensions.ok) return encryptedExtensions;
  if (encryptedExtensions.message.kind !== 'encrypted_extensions') {
    return peer.failAlert('unexpected_message');
  }
  const misplaced = misplacedExtensionAlert(
    'encryptedExtensions',
    encryptedExtensions.message.extensions,
    offeredExtensionCodes,
  );
  if (misplaced !== null) return peer.failAlert(misplaced);
  transcript.add(encryptedExtensions.bytes);

  // RFC 9846 §2.2: a resumed handshake carries neither Certificate nor CertificateVerify.
  const server =
    resumedSession === undefined
      ? await authenticateServer({
          peer,
          transcript,
          readMessage,
          offeredExtensionCodes,
          offeredSchemes,
          now,
        })
      : undefined;
  if (server !== undefined && !server.ok) return server;

  const serverFinished = await readMessage();
  if (!serverFinished.ok) return serverFinished;
  if (serverFinished.message.kind !== 'finished') return peer.failAlert('unexpected_message');
  const [serverFinishedKey, authenticatedHash] = await Promise.all([
    finishedKey(suite, serverHandshakeSecret),
    transcript.hash(),
  ]);
  const isServerFinishedValid = await isVerifyDataValid(
    suite,
    serverFinishedKey,
    authenticatedHash,
    serverFinished.message.verifyData,
  );
  if (!isServerFinishedValid) return peer.failAlert('decrypt_error');
  transcript.add(serverFinished.bytes);
  // A key change: nothing may follow Finished inside its flight.
  if (peer.hasBufferedHandshakeBytes()) return peer.failAlert('unexpected_message');

  // After Finished, which proves the flight came from whoever holds the PSK.
  const revalidated =
    resumedSession !== undefined && reverifyOnResume
      ? await peer.validateChain(resumedSession.peerCertificateChain, 'session-stored')
      : undefined;
  if (revalidated !== undefined && !revalidated.ok) return revalidated;
  const peerPublicKeyPin =
    revalidated === undefined
      ? (server?.peerPublicKeyPin ?? null)
      : await publicKeyPin(revalidated.path.leafSubjectPublicKeyInfoDer);

  const [master, serverFinishedHash] = await Promise.all([
    masterSecret(suite, handshake),
    transcript.hash(),
  ]);
  const [clientAppTrafficSecret, serverAppTrafficSecret, exporterMaster, clientFinishedKey] =
    await Promise.all([
      trafficSecret(master, 'c ap traffic', serverFinishedHash),
      trafficSecret(master, 's ap traffic', serverFinishedHash),
      trafficSecret(master, 'exp master', serverFinishedHash),
      finishedKey(suite, clientHandshakeSecret),
    ]);

  await peer.sendCompatibilityCcsIfPending();
  const sendMessage = async (message: Uint8Array): Promise<boolean> => {
    transcript.add(message);
    return peer.writeToPeer(await sealInEpoch(sealAead, clientEpoch, 'handshake', message));
  };
  const certificateRequestContext = server?.certificateRequestContext ?? null;
  if (certificateRequestContext !== null) {
    const emptyCertificate = encodeHandshakeMessage({
      kind: 'certificate',
      certificateRequestContext,
      certificateList: [],
    });
    if (!(await sendMessage(emptyCertificate))) return TRUNCATED;
  }
  const clientFinished = encodeHandshakeMessage({
    kind: 'finished',
    verifyData: await verifyData(suite, clientFinishedKey, await transcript.hash()),
  });
  if (!(await sendMessage(clientFinished))) return TRUNCATED;

  return {
    ok: true,
    value: {
      clientAppTrafficSecret,
      serverAppTrafficSecret,
      exporterMaster,
      // RFC 9846 §7.1: over one message more than the traffic secrets, our Finished.
      resumptionSecret: await deriveSecret(
        suite,
        master,
        'res master',
        ...transcript.getMessages(),
      ),
      ...inheritedAuthentication(resumedSession, server?.authentication),
      peerPublicKeyPin,
    },
  };
};
