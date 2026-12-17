import type { PeerName, TrustAnchorSource, Validator } from '@yozz.app/x509';
import type { TlsFailure } from './alert.ts';
import { type ReplayClientHelloHooks, sendClientHello } from './handshake/client-hello.ts';
import {
  createTls12Connection,
  createTls13Connection,
  type TlsCloseResult,
  type TlsConnection,
  type TlsReadResult,
  type TlsWriteResult,
} from './handshake/connection.ts';
import { createHandshakePeer } from './handshake/peer.ts';
import { receiveServerHello } from './handshake/server-hello.ts';
import { completeTls12Flight } from './handshake/tls12-flight.ts';
import { completeTls13Flight } from './handshake/tls13-flight.ts';
import type { AeadObserver } from './record.ts';
import { assertUsableSession, type TlsSession } from './session.ts';
import { Transcript } from './transcript.ts';
import type { ByteDuplex } from './transport.ts';
import type {
  NamedGroup,
  SignatureScheme,
  Tls12SignatureScheme,
  TlsProtocolVersion,
} from './wire.ts';

export type { TlsCloseResult, TlsConnection, TlsReadResult, TlsWriteResult };
/** Test-only, and so a second argument: nothing in `StartTlsOptions` reaches either. */
export type InternalHandshakeOptions = {
  readonly replay?: ReplayClientHelloHooks;
  readonly onAeadRecord?: AeadObserver;
};

export type StartTlsOptions = {
  readonly transport: ByteDuplex;
  readonly serverName: string;
  readonly trustAnchors: TrustAnchorSource;
  readonly validationTime: Temporal.Instant;
  readonly validator: Validator;
  readonly expectedPeerName?: PeerName | null;
  /** Defaults to `'TLS 1.2'`. */
  readonly minVersion?: TlsProtocolVersion;
  /** Defaults to `'TLS 1.3'`. */
  readonly maxVersion?: TlsProtocolVersion;
  /** In preference order; the first carries the key share. */
  readonly supportedGroups?: readonly NamedGroup[];
  /** In preference order. RSA-PKCS1 is accepted under TLS 1.2 only, whatever is offered. */
  readonly signatureSchemes?: readonly Tls12SignatureScheme[];
  /**
   * Offer each session once (RFC 9846 App. C.4: reuse lets observers correlate connections): evict
   * what you pass and keep what `onSession` hands back. Offered only if `serverName` and
   * `expectedPeerName` match the issuing connection.
   */
  readonly session?: TlsSession;
  /**
   * Whether a resumption re-validates the stored chain against today's clock and anchors. Default
   * `true`. Failure is `{ kind: 'certificate', chain: 'session-stored' }`: evict and reconnect.
   */
  readonly reverifyOnResume?: boolean;
  /** Tickets arrive after the handshake, so this fires from `read()`. Without it they are dropped. */
  readonly onSession?: (session: TlsSession) => void | Promise<void>;
  /** The running clock ticket ages need, unlike `validationTime`, which a caller may freeze. */
  readonly now?: () => Temporal.Instant;
};

export type HandshakeResult<Tls12Scheme extends Tls12SignatureScheme = Tls12SignatureScheme> =
  | {
      readonly ok: true;
      readonly protocolVersion: 'TLS 1.3';
      readonly connection: TlsConnection;
      readonly negotiatedGroup: NamedGroup;
      readonly isResumed: boolean;
      readonly isHelloRetryRequested: boolean;
      readonly peerSignatureScheme: SignatureScheme;
      /** From the validated path; `null` on a resumption with `reverifyOnResume` off. */
      readonly peerPublicKeyPin: string | null;
    }
  | {
      readonly ok: true;
      readonly protocolVersion: 'TLS 1.2';
      readonly connection: TlsConnection;
      readonly negotiatedGroup: NamedGroup;
      readonly isResumed: false;
      readonly isHelloRetryRequested: false;
      readonly peerSignatureScheme: Tls12Scheme;
      readonly hasExtendedMasterSecret: boolean;
      readonly peerPublicKeyPin: string;
    }
  | { readonly ok: false; readonly reason: TlsFailure };

/** Exported for `replay.ts` only, which `index.test.ts` enforces. */
export const runHandshake = async (
  options: StartTlsOptions,
  { replay, onAeadRecord }: InternalHandshakeOptions = {},
): Promise<HandshakeResult> => {
  // `Date.now()`, not `Temporal.Now`, which reads the epoch inside a Worker's Durable Object.
  const now = options.now ?? (() => Temporal.Instant.fromEpochMilliseconds(Date.now()));
  const expectedPeerName =
    options.expectedPeerName !== undefined
      ? options.expectedPeerName
      : ({ kind: 'dns', value: options.serverName } as const);
  if (options.session !== undefined) assertUsableSession(options.session);

  const peer = createHandshakePeer({
    transport: options.transport,
    validator: options.validator,
    trustAnchors: options.trustAnchors,
    validationTime: options.validationTime,
    expectedPeerName,
  });
  const initialTranscript = new Transcript();
  const sent = await sendClientHello({
    ...options,
    peer,
    transcript: initialTranscript,
    expectedPeerName,
    now,
    replay,
  });
  if (!sent.ok) return sent;
  const clientHello = sent.value;
  const negotiated = await receiveServerHello({
    peer,
    initialTranscript,
    clientHello,
    serverName: options.serverName,
    now,
    replay,
  });
  if (!negotiated.ok) return negotiated;

  if (negotiated.version === 'TLS 1.2') {
    const { suite, serverRandom, hasExtendedMasterSecret } = negotiated.value;
    const clientRandom = clientHello.random;
    const completed = await completeTls12Flight({
      ...negotiated.value,
      peer,
      clientRandom,
      offeredGroupCodes: clientHello.offeredGroupCodes,
      offeredSchemes: clientHello.offeredSchemes,
      onAeadRecord,
    });
    if (!completed.ok) return completed;
    const { negotiatedGroup, peerSignatureScheme, peerPublicKeyPin } = completed.value;
    return {
      ok: true,
      protocolVersion: 'TLS 1.2',
      connection: createTls12Connection({
        peer,
        suite,
        flight: completed.value,
        hasExtendedMasterSecret,
        clientRandom,
        serverRandom,
      }),
      negotiatedGroup,
      isResumed: false,
      isHelloRetryRequested: false,
      peerSignatureScheme,
      hasExtendedMasterSecret,
      peerPublicKeyPin,
    };
  }

  const { suite, negotiatedGroup, isHelloRetryRequested, resumedSession } = negotiated.value;
  const completed = await completeTls13Flight({
    ...negotiated.value,
    peer,
    offeredExtensionCodes: clientHello.offeredExtensionCodes,
    offeredSchemes: clientHello.offeredSchemes,
    reverifyOnResume: options.reverifyOnResume ?? true,
    now,
    onAeadRecord,
  });
  if (!completed.ok) return completed;
  const { peerSignatureScheme, peerPublicKeyPin } = completed.value;
  return {
    ok: true,
    protocolVersion: 'TLS 1.3',
    connection: await createTls13Connection({
      peer,
      suite,
      flight: completed.value,
      serverName: options.serverName,
      expectedPeerName,
      onSession: options.onSession,
      now,
      onAeadRecord,
    }),
    negotiatedGroup,
    isResumed: resumedSession !== undefined,
    isHelloRetryRequested,
    peerSignatureScheme,
    peerPublicKeyPin,
  };
};

export function startTls(
  options: StartTlsOptions & { readonly signatureSchemes: readonly SignatureScheme[] },
): Promise<HandshakeResult<SignatureScheme>>;
export function startTls(
  options: StartTlsOptions & { readonly minVersion: 'TLS 1.3' },
): Promise<HandshakeResult<SignatureScheme>>;
export function startTls(options: StartTlsOptions): Promise<HandshakeResult>;
export function startTls(options: StartTlsOptions): Promise<HandshakeResult> {
  return runHandshake(options);
}
