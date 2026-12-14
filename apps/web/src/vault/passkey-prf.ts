import { PRF_INPUT_LABEL, passkeyRpIdOf, WEBAUTHN_TIMEOUT_MS } from '@yozz.app/vault-contract';

export class PasskeyPrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasskeyPrfError';
  }
}

/**
 * A prompt the person dismissed, or that timed out, where the browser or Better Auth reported it as
 * a value rather than a `NotAllowedError`. `isPasskeyCancelled` recognises it by its name.
 */
export class PasskeyCancelledError extends PasskeyPrfError {
  constructor() {
    super('The passkey prompt was dismissed.');
    this.name = 'PasskeyCancelledError';
  }
}

/** The browser can do PRF, but this authenticator will not give YOZZ a key. */
export const AUTHENTICATOR_LACKS_PRF =
  "This authenticator doesn't support passkey encryption. Try another authenticator.";

/** The probe says this browser cannot do PRF at all. */
export const BROWSER_LACKS_PRF =
  "This browser doesn't support passkey encryption, so passkeys aren't available here.";

/**
 * `getClientCapabilities()` is Chrome 133+ and uneven elsewhere, so its absence is not "no PRF".
 * A fast negative only; `prf.enabled` on the registration result is the authoritative answer.
 */
export type PrfCapability = 'supported' | 'unsupported' | 'unknown';

export const checkPasskeyPrfCapability = async (): Promise<PrfCapability> => {
  if (typeof window === 'undefined' || typeof window.PublicKeyCredential === 'undefined') {
    return 'unsupported';
  }

  const getClientCapabilities = (
    window.PublicKeyCredential as unknown as {
      getClientCapabilities?: () => Promise<Record<string, boolean>>;
    }
  ).getClientCapabilities;

  if (typeof getClientCapabilities !== 'function') {
    return 'unknown';
  }

  try {
    const capabilities = await getClientCapabilities();
    const prf = capabilities['extension:prf'];
    if (prf === true) return 'supported';
    if (prf === false) return 'unsupported';
    return 'unknown';
  } catch {
    return 'unknown';
  }
};

/**
 * Enable-only, no `eval`: MDN says evaluating a PRF at `create()` may not be supported, and an
 * authenticator returning `enabled: true` with no `results` once made enrolment delete its own
 * passkey. `evalByCredential` here makes `create()` reject with `NotSupportedError`.
 */
export const getPrfEnableInput = () => ({ prf: {} });

/** Evaluate the PRF over the versioned label. */
export const getPrfEvalInput = () => ({
  prf: { eval: { first: new TextEncoder().encode(PRF_INPUT_LABEL) } },
});

const prfOutputs = (
  clientExtensionResults: unknown,
): { enabled?: boolean; results?: { first?: unknown } } | undefined => {
  if (!clientExtensionResults || typeof clientExtensionResults !== 'object') return undefined;
  return (clientExtensionResults as { prf?: { enabled?: boolean; results?: { first?: unknown } } })
    .prf;
};

/** `enabled: false` means this authenticator cannot do PRF at all; no earlier probe knows it. */
export const isPrfEnabled = (clientExtensionResults: unknown): boolean =>
  prfOutputs(clientExtensionResults)?.enabled === true;

/** The 32 bytes from a `get()`. `enabled` is a `create()` thing and is not in MDN's authentication output. */
export const extractPrfOutput = (clientExtensionResults: unknown): Uint8Array => {
  const rawFirst = prfOutputs(clientExtensionResults)?.results?.first;
  if (rawFirst === undefined || rawFirst === null) {
    throw new PasskeyPrfError(AUTHENTICATOR_LACKS_PRF);
  }

  // The spec says `BufferSource`; 1Password's extension has shipped a plain array.
  const bytes = (() => {
    if (rawFirst instanceof ArrayBuffer) return new Uint8Array(rawFirst);
    if (ArrayBuffer.isView(rawFirst)) {
      return new Uint8Array(rawFirst.buffer, rawFirst.byteOffset, rawFirst.byteLength);
    }
    if (Array.isArray(rawFirst)) return Uint8Array.from(rawFirst);
    return null;
  })();

  if (!bytes || bytes.length !== 32) {
    throw new PasskeyPrfError(AUTHENTICATOR_LACKS_PRF);
  }

  return bytes;
};

const defaultRpId = (): string | undefined => {
  const hostname = globalThis.location?.hostname;
  return hostname ? passkeyRpIdOf(hostname) : undefined;
};

/**
 * A local assertion, never sent anywhere. Better Auth's `signIn.passkey` cannot serve: it cannot
 * scope `allowCredentials` to the credential just created, and it verifies to the server,
 * replacing the session. The challenge is random only so the ceremony is well-formed.
 *
 * `rpId` must match what the server registered the passkey under (`yozz.app` on `mail.yozz.app`):
 * omitting it makes the browser default to the page's own host, which cannot see the credential.
 */
export const evaluatePrfForCredential = async (
  credentialId: string,
  rpId: string | undefined = defaultRpId(),
): Promise<Uint8Array> => {
  const credential = await navigator.credentials.get({
    publicKey: {
      ...(rpId !== undefined ? { rpId } : {}),
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [
        { id: Uint8Array.fromBase64(credentialId, { alphabet: 'base64url' }), type: 'public-key' },
      ],
      userVerification: 'required',
      timeout: WEBAUTHN_TIMEOUT_MS,
      extensions: getPrfEvalInput() as AuthenticationExtensionsClientInputs,
    },
  });

  if (!credential) {
    throw new PasskeyCancelledError();
  }

  return extractPrfOutput((credential as PublicKeyCredential).getClientExtensionResults());
};
