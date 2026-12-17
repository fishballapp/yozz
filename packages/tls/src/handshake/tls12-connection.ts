import { openTls12Aead, sealTls12Aead } from '../record.ts';
import { decodeTls12HandshakeMessage } from '../tls12-handshake-messages.ts';
import { tls12ExportKeyingMaterial } from '../tls12-key-schedule.ts';
import { HANDSHAKE_TYPES, type Tls12CipherSuite } from '../wire.ts';
import {
  createConnectionShell,
  MAX_AES_GCM_RECORDS,
  type TlsConnection,
} from './connection-shell.ts';
import { openInEpoch, sealInEpoch } from './epoch.ts';
import type { HandshakePeer } from './peer.ts';
import type { CompletedTls12Flight } from './tls12-flight.ts';

export const createTls12Connection = ({
  peer,
  suite,
  flight: { masterSecret, clientEpoch, serverEpoch },
  hasExtendedMasterSecret,
  clientRandom,
  serverRandom,
}: {
  readonly peer: HandshakePeer;
  readonly suite: Tls12CipherSuite;
  readonly flight: CompletedTls12Flight;
  readonly hasExtendedMasterSecret: boolean;
  readonly clientRandom: Uint8Array;
  readonly serverRandom: Uint8Array;
}): TlsConnection =>
  createConnectionShell(peer, {
    isTls13: false,
    openRecord: record => openInEpoch(openTls12Aead, serverEpoch, record),
    sealRecord: (type, payload) => sealInEpoch(sealTls12Aead, clientEpoch, type, payload),
    // No KeyUpdate to rekey with, so a write that would cross the limit closes before it starts.
    beforeWrite: async recordCount =>
      clientEpoch.sequence + BigInt(recordCount) > MAX_AES_GCM_RECORDS ? 'close-limit' : 'ok',
    // A HelloRequest, the one message a server may still send, asks for what we never do.
    onHandshakeMessage: async bytes => {
      if (bytes[0] !== HANDSHAKE_TYPES.hello_request) return { alert: 'unexpected_message' };
      const decoded = decodeTls12HandshakeMessage(bytes);
      return { alert: decoded.ok ? 'no_renegotiation' : decoded.description };
    },
    exportKeyingMaterial: async (label, context, length) => {
      // RFC 7627 §5.4, RFC 9266 §4.2: without EMS the master secret does not name one connection.
      if (!hasExtendedMasterSecret) {
        throw new Error('TLS 1.2 exportKeyingMaterial requires Extended Master Secret');
      }
      return tls12ExportKeyingMaterial(
        suite,
        masterSecret,
        clientRandom,
        serverRandom,
        label,
        context,
        length,
      );
    },
  });
