import type { Validator } from '@yozz.app/x509';
import { toBufferSource } from './bytes.ts';

/** RFC 7469 §2.1.1: base64 of SHA-256 over the SPKI DER. A string, so it survives a JSON store. */
export const publicKeyPin = async (subjectPublicKeyInfoDer: Uint8Array): Promise<string> =>
  new Uint8Array(
    await crypto.subtle.digest('SHA-256', toBufferSource(subjectPublicKeyInfoDer)),
  ).toBase64();

/**
 * Trust on first use, on top of CA validation: the inner validator's failure is returned untouched,
 * and a mismatch is `rejected-by-policy`, since the chain is fine. Learn a pin only from the
 * `peerPublicKeyPin` of a COMPLETED handshake: certificates are public, and only CertificateVerify
 * proves the peer holds the key.
 */
export const pinnedValidator = ({
  validator,
  pin,
}: {
  readonly validator: Validator;
  readonly pin: string;
}): Validator => ({
  name: `${validator.name}+spki-pin`,
  validatePath: async request => {
    const result = await validator.validatePath(request);
    if (!result.ok) return result;
    const seen = await publicKeyPin(result.path.leafSubjectPublicKeyInfoDer);
    return seen === pin ? result : { ok: false, reason: { code: 'rejected-by-policy' } };
  },
});
