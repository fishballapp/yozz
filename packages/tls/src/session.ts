import { asciiLower, type PeerName } from '@yozz.app/x509';
import { binderListLength } from './client-hello-encode.ts';
import {
  CIPHER_SUITES,
  type CipherSuite,
  deriveSecret,
  earlySecret,
  finishedKey,
  hkdfExpandLabel,
  transcriptHash,
  verifyData,
} from './key-schedule.ts';
import { type SignatureScheme, SUPPORTED_SIGNATURE_SCHEMES } from './wire.ts';

export type PeerCertificateChain = {
  readonly leafDer: Uint8Array;
  readonly intermediateDer: readonly Uint8Array[];
};
/** Carried forward unchanged through every renewal: see `inheritedAuthentication`. */
export type PeerAuthentication = {
  /** When the certificate was last verified, which bounds the life of renewed keys (RFC 9846 §4.7.1). */
  readonly authenticatedAt: Temporal.Instant;
  readonly peerSignatureScheme: SignatureScheme;
  /** Kept so a resumption can re-validate it against today's clock and anchors (`reverifyOnResume`). */
  readonly peerCertificateChain: PeerCertificateChain;
};
/** Neither structured clone nor JSON keeps a `Temporal.Instant`: a store encodes the two here. */
export type TlsSession = PeerAuthentication & {
  /** Offering a ticket to a different host would tell it where else we have been. */
  readonly serverName: string;
  /** The identity the issuing connection checked; a resumed handshake has no certificate to check. */
  readonly expectedPeerName: PeerName | null;
  /** RFC 9846 §4.3.11 allows resumption only under the same hash, which the binder runs on too. */
  readonly suite: CipherSuite;
  /** Travels as the PSK identity. */
  readonly ticket: Uint8Array;
  /** §4.7.1's `PSK`, already expanded through the ticket's own nonce. */
  readonly preSharedKey: Uint8Array;
  /** The server's random offset for `obfuscated_ticket_age`. */
  readonly ticketAgeAdd: number;
  readonly receivedAt: Temporal.Instant;
  readonly lifetimeSeconds: number;
};

/**
 * RFC 9846 §4.7.1: a ticket lives seven days at most, whatever its lifetime says. The certificate
 * check behind it ages by the same limit, since no revocation is checked.
 */
const MAX_LIFETIME_SECONDS = 604_800;
/** It must ride back inside a uint16 extension block. Real tickets are a few hundred octets. */
const MAX_STORED_TICKET_LENGTH = 16_384;
const withinWeek = (at: Temporal.Instant, now: Temporal.Instant) => {
  const age = now.epochMilliseconds - at.epochMilliseconds;
  return age >= 0 && age < MAX_LIFETIME_SECONDS * 1000;
};

/** `undefined` for a ticket that could never be used, so the caller stores nothing. */
export const sessionFromTicket = async (
  input: PeerAuthentication & {
    readonly serverName: string;
    readonly expectedPeerName: PeerName | null;
    readonly suite: CipherSuite;
    readonly resumptionSecret: Uint8Array;
    readonly receivedAt: Temporal.Instant;
    readonly ticket: Uint8Array;
    readonly ticketNonce: Uint8Array;
    readonly ticketAgeAdd: number;
    readonly ticketLifetime: number;
  },
): Promise<TlsSession | undefined> => {
  if (
    input.ticketLifetime === 0 ||
    input.ticket.length > MAX_STORED_TICKET_LENGTH ||
    !withinWeek(input.authenticatedAt, input.receivedAt)
  ) {
    return undefined;
  }
  return {
    serverName: input.serverName,
    expectedPeerName: input.expectedPeerName,
    suite: input.suite,
    ticket: input.ticket,
    ticketAgeAdd: input.ticketAgeAdd,
    receivedAt: input.receivedAt,
    authenticatedAt: input.authenticatedAt,
    peerSignatureScheme: input.peerSignatureScheme,
    peerCertificateChain: input.peerCertificateChain,
    lifetimeSeconds: Math.min(input.ticketLifetime, MAX_LIFETIME_SECONDS),
    preSharedKey: await hkdfExpandLabel(
      input.suite,
      input.resumptionSecret,
      'resumption',
      input.ticketNonce,
      CIPHER_SUITES[input.suite].hashLength,
    ),
  };
};

/**
 * A revived session's type is a claim: JSON turns a scheme into any string and a byte array into an
 * object. Checked before a byte goes out, and throws: a broken store is the caller's bug, not the peer's.
 */
export const assertUsableSession = (session: TlsSession): void => {
  if (!SUPPORTED_SIGNATURE_SCHEMES.includes(session.peerSignatureScheme)) {
    throw new Error('stored session signature scheme unsupported');
  }
  const chain = session.peerCertificateChain as PeerCertificateChain | undefined;
  if (
    !(chain?.leafDer instanceof Uint8Array) ||
    !Array.isArray(chain.intermediateDer) ||
    !chain.intermediateDer.every(der => der instanceof Uint8Array)
  ) {
    throw new Error('stored session has no usable peer certificate chain');
  }
  // A string here would make every age NaN, and the session would silently never be offered.
  for (const field of ['receivedAt', 'authenticatedAt'] as const) {
    if (!(session[field] instanceof Temporal.Instant)) {
      throw new Error(`the stored session's ${field} is not a Temporal.Instant`);
    }
  }
};

/**
 * A resumed handshake verifies no signature, so a ticket it mints inherits the original
 * authentication. A fresh instant here would defeat the limit on renewed keys silently.
 */
export const inheritedAuthentication = (
  resumed: TlsSession | undefined,
  verifiedNow: PeerAuthentication | undefined,
): PeerAuthentication => {
  if (resumed !== undefined) {
    assertUsableSession(resumed);
    return {
      authenticatedAt: resumed.authenticatedAt,
      peerSignatureScheme: resumed.peerSignatureScheme,
      peerCertificateChain: resumed.peerCertificateChain,
    };
  }
  if (verifiedNow === undefined) {
    throw new Error('a connection authenticated the peer neither freshly nor by resumption');
  }
  return verifiedNow;
};

/** RFC 9846 §4.3.11.1: milliseconds plus the server's offset, modulo 2^32. */
export const obfuscatedTicketAge = (session: TlsSession, now: Temporal.Instant): number =>
  (now.epochMilliseconds - session.receivedAt.epochMilliseconds + session.ticketAgeAdd) %
  0x1_0000_0000;

/** `asciiLower`, not `toLowerCase`: KELVIN SIGN folds to `k` under Unicode, widening a security check. */
const samePeerName = (a: PeerName | null, b: PeerName | null): boolean => {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === 'dns' ? asciiLower(a.value) === asciiLower(b.value) : a.value === b.value;
};

/**
 * Identity first, since a resumed handshake proves nothing new about the peer. Then two clocks: the
 * ticket's age, whose negative would encode as a huge `obfuscated_ticket_age`, and the certificate check's.
 */
export const isSessionOfferable = (
  session: TlsSession,
  serverName: string,
  expectedPeerName: PeerName | null,
  now: Temporal.Instant,
): boolean => {
  const age = now.epochMilliseconds - session.receivedAt.epochMilliseconds;
  return (
    asciiLower(session.serverName) === asciiLower(serverName) &&
    samePeerName(session.expectedPeerName, expectedPeerName) &&
    age >= 0 &&
    age < session.lifetimeSeconds * 1000 &&
    withinWeek(session.authenticatedAt, now)
  );
};

/** RFC 9846 §4.3.11.2, over a transcript that ends in a ClientHello cut before its binders. */
export const pskBinder = async (session: TlsSession, ...transcript: readonly Uint8Array[]) => {
  const early = await earlySecret(session.suite, session.preSharedKey);
  const [binderKey, hash] = await Promise.all([
    deriveSecret(session.suite, early, 'res binder'),
    transcriptHash(session.suite, ...transcript),
  ]);
  return verifyData(session.suite, await finishedKey(session.suite, binderKey), hash);
};

/** The binder covers the message it travels in, so the bytes exist first with the binder zeroed. */
export const bindClientHello = async (
  session: TlsSession,
  clientHello: Uint8Array,
  preceding: readonly Uint8Array[],
): Promise<Uint8Array<ArrayBuffer>> => {
  const binderLength = CIPHER_SUITES[session.suite].hashLength;
  const binder = await pskBinder(
    session,
    ...preceding,
    clientHello.subarray(0, clientHello.length - binderListLength(binderLength)),
  );
  const bound = new Uint8Array(clientHello);
  bound.set(binder, clientHello.length - binderLength);
  return bound;
};
