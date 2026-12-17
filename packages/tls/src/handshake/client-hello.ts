import type { PeerName } from '@yozz.app/x509';
import { EMPTY_BYTES } from '../bytes.ts';
import { encodeProductionClientHello } from '../client-hello-encode.ts';
import { extensionTypeCode, findExtension } from '../handshake-extensions.ts';
import { decodeHandshakeMessage } from '../handshake-messages.ts';
import { CIPHER_SUITES } from '../key-schedule.ts';
import { generateKeyShare, importPrivateShare, type KeySharePair } from '../key-share.ts';
import {
  bindClientHello,
  isSessionOfferable,
  obfuscatedTicketAge,
  type TlsSession,
} from '../session.ts';
import type { Transcript } from '../transcript.ts';
import {
  LEGACY_RECORD_VERSION,
  type NamedGroup,
  SUPPORTED_GROUPS,
  SUPPORTED_SIGNATURE_SCHEMES,
  SUPPORTED_TLS_1_2_SIGNATURE_SCHEMES,
  TLS_VERSION,
  type Tls12SignatureScheme,
  type TlsProtocolVersion,
} from '../wire.ts';
import {
  type HandshakeFailure,
  type HandshakePeer,
  TRUNCATED,
  writeClientHelloRecords,
} from './peer.ts';

/** Test-only: published ClientHellos and their private keys, sent in place of our own. */
export type ReplayClientHelloHooks = {
  readonly clientHelloMessages: readonly Uint8Array[];
  readonly clientEphemeralPrivateKeys: readonly Uint8Array[];
};

export type SentClientHello = {
  readonly minVersion: TlsProtocolVersion;
  readonly maxVersion: TlsProtocolVersion;
  readonly offeredGroups: readonly NamedGroup[];
  /** The caller's policy, which still binds what we accept when a replay offers more. */
  readonly offeredSchemes: readonly Tls12SignatureScheme[];
  /** Both read back off the bytes sent: a replay's offers are not ours. */
  readonly offeredExtensionCodes: ReadonlySet<number>;
  readonly offeredGroupCodes: ReadonlySet<number>;
  readonly random: Uint8Array;
  readonly sessionId: Uint8Array;
  readonly shareGroup: NamedGroup;
  /** Absent when TLS 1.2 is the most we offer: its share goes in ClientKeyExchange. */
  readonly clientShare: KeySharePair | undefined;
  readonly offeredSession: TlsSession | undefined;
};

type ClientHelloDraft = Pick<
  SentClientHello,
  'minVersion' | 'random' | 'sessionId' | 'shareGroup' | 'clientShare' | 'offeredSession'
> & { readonly message: Uint8Array };

const assertOffer = (name: string, item: string, offered: readonly string[]): void => {
  if (offered.length === 0) throw new Error(`${name} must offer at least one ${item}`);
  if (new Set(offered).size !== offered.length) {
    throw new Error(`${name} must not repeat a ${item}`);
  }
};

/** The session as `encodeProductionClientHello` offers it, its age read at the moment of sending. */
const pskOffer = (session: TlsSession | undefined, at: Temporal.Instant) =>
  session && {
    identity: session.ticket,
    obfuscatedTicketAge: obfuscatedTicketAge(session, at),
    binderLength: CIPHER_SUITES[session.suite].hashLength,
  };

const replayDraft = async (
  {
    clientHelloMessages: [message],
    clientEphemeralPrivateKeys: [privateKey],
  }: ReplayClientHelloHooks,
  minVersion: TlsProtocolVersion | undefined,
  offeredSession: TlsSession | undefined,
): Promise<ClientHelloDraft> => {
  if (message === undefined || privateKey === undefined) {
    throw new Error('Replay missing CH1 or key');
  }
  // RFC 8448's first ClientHello shares x25519 in every trace.
  const shareGroup = 'x25519';
  const clientShare = await importPrivateShare(shareGroup, privateKey);
  const decoded = decodeHandshakeMessage(message);
  if (!decoded.ok || decoded.value.kind !== 'client_hello') throw new Error('Malformed replay CH1');
  const { random, legacySessionId, extensions } = decoded.value;
  const versions = findExtension(extensions, 'supported_versions')?.versions;
  const isTls12Offered = versions === undefined || versions.includes(TLS_VERSION.V1_2);
  return {
    message,
    minVersion: minVersion ?? (isTls12Offered ? 'TLS 1.2' : 'TLS 1.3'),
    random,
    sessionId: legacySessionId,
    shareGroup,
    clientShare,
    offeredSession,
  };
};

export const sendClientHello = async ({
  peer,
  transcript,
  serverName,
  expectedPeerName,
  minVersion: requestedMinVersion,
  maxVersion = 'TLS 1.3',
  supportedGroups = SUPPORTED_GROUPS,
  signatureSchemes,
  session,
  now,
  replay,
}: {
  readonly peer: HandshakePeer;
  readonly transcript: Transcript;
  readonly serverName: string;
  readonly expectedPeerName: PeerName | null;
  readonly minVersion?: TlsProtocolVersion;
  readonly maxVersion?: TlsProtocolVersion;
  readonly supportedGroups?: readonly NamedGroup[];
  readonly signatureSchemes?: readonly Tls12SignatureScheme[];
  readonly session?: TlsSession;
  readonly now: () => Temporal.Instant;
  readonly replay?: ReplayClientHelloHooks;
}): Promise<{ readonly ok: true; readonly value: SentClientHello } | HandshakeFailure> => {
  const minVersion = requestedMinVersion ?? 'TLS 1.2';
  if (minVersion === 'TLS 1.3' && maxVersion === 'TLS 1.2') {
    throw new Error('minVersion TLS 1.3 is above maxVersion TLS 1.2');
  }
  // Copied: a retried ClientHello must offer the same, whatever the caller does to the array.
  const offeredGroups = [...supportedGroups];
  const offeredSchemes = [
    ...(signatureSchemes ??
      (minVersion === 'TLS 1.2'
        ? SUPPORTED_TLS_1_2_SIGNATURE_SCHEMES
        : SUPPORTED_SIGNATURE_SCHEMES)),
  ];
  assertOffer('supportedGroups', 'group', offeredGroups);
  assertOffer('signatureSchemes', 'scheme', offeredSchemes);
  const [firstGroup] = offeredGroups;
  if (firstGroup === undefined) throw new Error('supportedGroups is empty');

  const sentAt = now();
  const offerableSession =
    session !== undefined && isSessionOfferable(session, serverName, expectedPeerName, sentAt)
      ? session
      : undefined;

  const draftOwn = async (): Promise<ClientHelloDraft> => {
    const random = crypto.getRandomValues(new Uint8Array(32));
    const offer = {
      serverName,
      minVersion,
      supportedGroups: offeredGroups,
      signatureSchemes: offeredSchemes,
      random,
    };
    if (maxVersion === 'TLS 1.2') {
      const sessionId = EMPTY_BYTES;
      return {
        message: encodeProductionClientHello({ ...offer, maxVersion, legacySessionId: sessionId }),
        minVersion,
        random,
        sessionId,
        shareGroup: firstGroup,
        clientShare: undefined,
        offeredSession: undefined,
      };
    }
    const clientShare = await generateKeyShare(firstGroup);
    const sessionId = crypto.getRandomValues(new Uint8Array(32));
    const unbound = encodeProductionClientHello({
      ...offer,
      maxVersion,
      keySharePublicKey: clientShare.publicKey,
      group: firstGroup,
      legacySessionId: sessionId,
      psk: pskOffer(offerableSession, sentAt),
    });
    return {
      message:
        offerableSession === undefined
          ? unbound
          : await bindClientHello(offerableSession, unbound, []),
      minVersion,
      random,
      sessionId,
      shareGroup: firstGroup,
      clientShare,
      offeredSession: offerableSession,
    };
  };
  const { message, ...draft } =
    replay === undefined
      ? await draftOwn()
      : await replayDraft(replay, requestedMinVersion, offerableSession);

  const decoded = decodeHandshakeMessage(message);
  if (!decoded.ok || decoded.value.kind !== 'client_hello') {
    throw new Error('our own ClientHello does not decode');
  }
  const { extensions } = decoded.value;
  peer.setCompatibilityCcsPending(maxVersion === 'TLS 1.3' && draft.sessionId.length > 0);
  transcript.add(message);
  if (!(await writeClientHelloRecords(peer, message, LEGACY_RECORD_VERSION.FIRST_CLIENT_HELLO))) {
    return TRUNCATED;
  }
  return {
    ok: true,
    value: {
      ...draft,
      maxVersion,
      offeredGroups,
      offeredSchemes,
      offeredExtensionCodes: new Set(extensions.map(extensionTypeCode)),
      offeredGroupCodes: new Set(findExtension(extensions, 'supported_groups')?.groups),
    },
  };
};

/**
 * Sends the ClientHello a HelloRetryRequest asked for (RFC 9846 §4.2.2): the first one again, with
 * only the share, the cookie and the session's age and binder changed.
 */
export const sendRetriedClientHello = async ({
  peer,
  transcript,
  clientHello,
  serverName,
  newShareGroup,
  cookie,
  offeredSession,
  now,
  replay,
}: {
  readonly peer: HandshakePeer;
  /** The first ClientHello's hash and the HelloRetryRequest, which the binder covers too. */
  readonly transcript: Transcript;
  readonly clientHello: SentClientHello;
  readonly serverName: string;
  /** `undefined` for a cookie-only retry, which keeps the share it already sent. */
  readonly newShareGroup: NamedGroup | undefined;
  readonly cookie: Uint8Array | undefined;
  readonly offeredSession: TlsSession | undefined;
  readonly now: () => Temporal.Instant;
  readonly replay?: ReplayClientHelloHooks;
}): Promise<
  | { readonly ok: true; readonly shareGroup: NamedGroup; readonly clientShare: KeySharePair }
  | HandshakeFailure
> => {
  const shareGroup = newShareGroup ?? clientHello.shareGroup;
  const draftOwn = async () => {
    const clientShare =
      newShareGroup === undefined ? clientHello.clientShare : await generateKeyShare(newShareGroup);
    if (clientShare === undefined) throw new Error('TLS 1.3 CH2 missing key share');
    const unbound = encodeProductionClientHello({
      serverName,
      minVersion: clientHello.minVersion,
      maxVersion: 'TLS 1.3',
      keySharePublicKey: clientShare.publicKey,
      group: shareGroup,
      supportedGroups: clientHello.offeredGroups,
      signatureSchemes: clientHello.offeredSchemes,
      legacySessionId: clientHello.sessionId,
      random: clientHello.random,
      cookie,
      psk: pskOffer(offeredSession, now()),
    });
    const message =
      offeredSession === undefined
        ? unbound
        : await bindClientHello(offeredSession, unbound, transcript.getMessages());
    return { message, clientShare };
  };
  const draftReplay = async ({
    clientHelloMessages: [, message],
    clientEphemeralPrivateKeys: [, privateKey],
  }: ReplayClientHelloHooks) => {
    if (message === undefined || privateKey === undefined) {
      throw new Error('Replay missing CH2 or key');
    }
    return { message, clientShare: await importPrivateShare(shareGroup, privateKey) };
  };
  const { message, clientShare } =
    replay === undefined ? await draftOwn() : await draftReplay(replay);

  await peer.sendCompatibilityCcsIfPending();
  transcript.add(message);
  if (!(await writeClientHelloRecords(peer, message, LEGACY_RECORD_VERSION.STANDARD))) {
    return TRUNCATED;
  }
  return { ok: true, shareGroup, clientShare };
};
