import {
  PRF_INPUT_LABEL,
  passkeyRpIdOf,
  WEBAUTHN_TIMEOUT_MS,
} from '@yozz.app/vault-contract/unlock';

export class PasskeyPrfError extends Error {
  override name = 'PasskeyPrfError';
}
export class PasskeyCancelledError extends PasskeyPrfError {
  override name = 'PasskeyCancelledError';
  constructor() {
    super('The passkey prompt was dismissed.');
  }
}

export const AUTHENTICATOR_LACKS_PRF =
  "This authenticator doesn't support passkey encryption. Try another authenticator.";
export const BROWSER_LACKS_PRF =
  "This browser doesn't support passkey encryption, so passkeys aren't available here.";
export type PrfCapability = 'supported' | 'unsupported' | 'unknown';

type PkWithCaps = { getClientCapabilities?: () => Promise<Record<string, boolean>> };
type PrfExt = { prf?: { enabled?: boolean; results?: { first?: unknown } } };

export const checkPasskeyPrfCapability = async (): Promise<PrfCapability> => {
  const pkc = typeof window === 'undefined' ? undefined : window.PublicKeyCredential;
  if (typeof pkc === 'undefined') return 'unsupported';
  const getCaps = (pkc as unknown as PkWithCaps).getClientCapabilities;
  if (typeof getCaps !== 'function') return 'unknown';
  try {
    const prf = (await getCaps())['extension:prf'];
    if (typeof prf !== 'boolean') return 'unknown';
    return prf ? 'supported' : 'unsupported';
  } catch {
    return 'unknown';
  }
};

export const getPrfEnableInput = () => ({ prf: {} });
export const getPrfEvalInput = () => ({
  prf: { eval: { first: new TextEncoder().encode(PRF_INPUT_LABEL) } },
});
const prfOf = (r: unknown) => (r && typeof r === 'object' ? (r as PrfExt).prf : undefined);
export const isPrfEnabled = (res: unknown): boolean => prfOf(res)?.enabled === true;

const toBytes = (raw: unknown): Uint8Array | null => {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return Array.isArray(raw) ? Uint8Array.from(raw) : null;
};
export const extractPrfOutput = (res: unknown): Uint8Array => {
  const bytes = toBytes(prfOf(res)?.results?.first);
  if (!bytes || bytes.length !== 32) throw new PasskeyPrfError(AUTHENTICATOR_LACKS_PRF);
  return bytes;
};

export const evaluatePrfForCredential = async (
  credentialId: string,
  rpId = globalThis.location?.hostname ? passkeyRpIdOf(globalThis.location.hostname) : undefined,
): Promise<Uint8Array> => {
  const id = Uint8Array.fromBase64(credentialId, { alphabet: 'base64url' });
  const cred = await navigator.credentials.get({
    publicKey: {
      ...(rpId !== undefined && { rpId }),
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ id, type: 'public-key' }],
      userVerification: 'required',
      timeout: WEBAUTHN_TIMEOUT_MS,
      extensions: getPrfEvalInput() as AuthenticationExtensionsClientInputs,
    },
  });
  if (!cred) throw new PasskeyCancelledError();
  return extractPrfOutput((cred as PublicKeyCredential).getClientExtensionResults());
};
