import { decodeCertificate, type SubjectPublicKeyInfo } from '@yozz.app/x509';
import type { PeerCertificateChain } from '../session.ts';
import type { HandshakeFailure, HandshakePeer } from './peer.ts';

export type ValidatedServerCertificate = {
  /** Of the certificate the server sent, whose key must sign the handshake. */
  readonly publicKey: SubjectPublicKeyInfo;
  /** Of the path the validator returned: the copy `pinnedValidator` compares. */
  readonly validatedSpkiDer: Uint8Array;
};

/** Public until the handshake signature verifies: so far the peer has only sent certificates. */
export const validateServerCertificate = async (
  peer: HandshakePeer,
  chain: PeerCertificateChain,
): Promise<({ readonly ok: true } & ValidatedServerCertificate) | HandshakeFailure> => {
  const validated = await peer.validateChain(chain, 'peer-sent');
  if (!validated.ok) return validated;
  const publicKey = (() => {
    try {
      return decodeCertificate(chain.leafDer).subjectPublicKeyInfo;
    } catch {
      return null;
    }
  })();
  if (publicKey === null) return peer.failAlert('bad_certificate');
  return { ok: true, publicKey, validatedSpkiDer: validated.path.leafSubjectPublicKeyInfoDer };
};
