import type { PeerName } from '@yozz.app/x509';
import { chunksOf, EMPTY_BYTES } from '../bytes.ts';
import { decodeHandshakeMessage, encodeHandshakeMessage } from '../handshake-messages.ts';
import {
  CIPHER_SUITES,
  type CipherSuite,
  exportKeyingMaterial,
  hkdfExpandLabel,
  trafficKeys,
} from '../key-schedule.ts';
import {
  type AeadObserver,
  hasSyncAesGcm,
  MAX_RECORD_PLAINTEXT,
  openAead,
  openAeadSync,
  sealAead,
  sealAeadSyncInto,
  TLS_1_3_RECORD_OVERHEAD,
} from '../record.ts';
import { sessionFromTicket, type TlsSession } from '../session.ts';
import type { ContentType } from '../wire.ts';
import {
  createConnectionShell,
  MAX_AES_GCM_RECORDS,
  type TlsConnection,
} from './connection-shell.ts';
import { createEpoch, openInEpoch, sealInEpoch } from './epoch.ts';
import type { HandshakePeer } from './peer.ts';
import type { CompletedTls13Flight } from './tls13-flight.ts';

/**
 * BoringSSL's ceiling, pinned by BoGo. It counts CONSECUTIVE KeyUpdates and resets when application
 * data arrives, so a long IMAP session outlives its 33rd rekey.
 */
const MAX_CONSECUTIVE_KEY_UPDATES = 32;
/** Ours, counted the same way: each ticket costs an HKDF expansion and a call into the caller's store. */
const MAX_CONSECUTIVE_TICKETS = 32;

export const createTls13Connection = async ({
  peer,
  suite,
  flight,
  serverName,
  expectedPeerName,
  onSession,
  now,
  onAeadRecord,
}: {
  readonly peer: HandshakePeer;
  readonly suite: CipherSuite;
  readonly flight: CompletedTls13Flight;
  readonly serverName: string;
  readonly expectedPeerName: PeerName | null;
  readonly onSession?: (session: TlsSession) => void | Promise<void>;
  readonly now: () => Temporal.Instant;
  readonly onAeadRecord?: AeadObserver;
}): Promise<TlsConnection> => {
  let clientSecret = flight.clientAppTrafficSecret;
  let serverSecret = flight.serverAppTrafficSecret;
  const clientEpochFrom = async (secret: Uint8Array) =>
    createEpoch(await trafficKeys(suite, secret), 'encrypt', onAeadRecord);
  const serverEpochFrom = async (secret: Uint8Array) =>
    createEpoch(await trafficKeys(suite, secret), 'decrypt', onAeadRecord);
  let clientEpoch = await clientEpochFrom(clientSecret);
  let serverEpoch = await serverEpochFrom(serverSecret);
  const nextSecret = (secret: Uint8Array) =>
    hkdfExpandLabel(suite, secret, 'traffic upd', EMPTY_BYTES, CIPHER_SUITES[suite].hashLength);
  const sealRecord = (type: ContentType, payload: Uint8Array) =>
    sealInEpoch(sealAead, clientEpoch, type, payload);
  peer.setRecordSealer(sealRecord);

  /** Inside the write queue: the KeyUpdate is the last record sealed under the keys it retires. */
  const updateClientKeys = async () => {
    const keyUpdate = encodeHandshakeMessage({ kind: 'key_update', requestUpdate: false });
    await peer.transport.write(await sealRecord('handshake', keyUpdate));
    clientSecret = await nextSecret(clientSecret);
    clientEpoch = await clientEpochFrom(clientSecret);
  };
  // RFC 9846 §4.7.3 wants an answer but sets no deadline, so any number of requests are answered
  // once, on the next write, inside the write queue.
  let isKeyUpdateOwed = false;
  const answerKeyUpdateRequest = async () => {
    if (!isKeyUpdateOwed) return;
    isKeyUpdateOwed = false;
    await updateClientKeys();
  };

  let consecutiveKeyUpdates = 0;
  let consecutiveTickets = 0;

  return createConnectionShell(peer, {
    isTls13: true,
    openRecord: record => openInEpoch(openAead, serverEpoch, record),
    sealRecord,
    ...(hasSyncAesGcm && {
      syncRecords: {
        open: record =>
          openAeadSync(
            serverEpoch.key,
            serverEpoch.iv,
            serverEpoch.sequence++,
            record,
            serverEpoch,
          ),
        sealBatch: plaintext => {
          const payloads = chunksOf(plaintext, MAX_RECORD_PLAINTEXT);
          const records = new Uint8Array(
            plaintext.length + payloads.length * TLS_1_3_RECORD_OVERHEAD,
          );
          let offset = 0;
          for (const payload of payloads) {
            offset += sealAeadSyncInto(
              clientEpoch.key,
              clientEpoch.iv,
              clientEpoch.sequence++,
              'application_data',
              payload,
              records,
              offset,
              clientEpoch,
            );
          }
          return records;
        },
      },
    }),
    beforeWrite: async () => {
      await answerKeyUpdateRequest();
      if (clientEpoch.sequence >= MAX_AES_GCM_RECORDS) await updateClientKeys();
      return 'ok';
    },
    beforeClose: answerKeyUpdateRequest,
    onApplicationData: () => {
      consecutiveKeyUpdates = 0;
      consecutiveTickets = 0;
    },
    onHandshakeMessage: async bytes => {
      const decoded = decodeHandshakeMessage(bytes);
      if (!decoded.ok) return { alert: decoded.description };
      const message = decoded.value;
      if (message.kind === 'new_session_ticket') {
        if (++consecutiveTickets > MAX_CONSECUTIVE_TICKETS) return { alert: 'unexpected_message' };
        if (onSession === undefined) return 'continue';
        const { ticket, ticketNonce, ticketAgeAdd, ticketLifetime } = message;
        const session = await sessionFromTicket({
          ...flight,
          serverName,
          expectedPeerName,
          suite,
          receivedAt: now(),
          ticket,
          ticketNonce,
          ticketAgeAdd,
          ticketLifetime,
        });
        if (session === undefined) return 'continue';
        try {
          await onSession(session);
        } catch {
          // The caller could not store it, which costs a resumption and nothing else. Awaited above,
          // so an async rejection lands here too.
        }
        return 'continue';
      }
      if (message.kind === 'key_update') {
        if (++consecutiveKeyUpdates > MAX_CONSECUTIVE_KEY_UPDATES) {
          return { alert: 'unexpected_message' };
        }
        serverSecret = await nextSecret(serverSecret);
        serverEpoch = await serverEpochFrom(serverSecret);
        isKeyUpdateOwed ||= message.requestUpdate;
        return 'continue';
      }
      return { alert: 'unexpected_message' };
    },
    exportKeyingMaterial: (label, context, length) =>
      exportKeyingMaterial(suite, flight.exporterMaster, label, context ?? EMPTY_BYTES, length),
  });
};
