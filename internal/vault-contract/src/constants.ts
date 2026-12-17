/** Domain-separation label fed to WebAuthn PRF when deriving the vault wrapping key. */
export const PRF_INPUT_LABEL = 'yozz-vault-prf-v1';

/** WebAuthn Level 3's recommended timeout when user verification is required or preferred (§15.1). */
export const WEBAUTHN_TIMEOUT_MS = 300_000;

/** Below D1's 2 MB row limit. */
export const MAX_CIPHERTEXT_BYTES = 1_000_000;

/** 25 MiB of file, what one message may carry and still fit the relay as base64, plus its 12-byte IV and 16-byte tag. */
export const MAX_FILE_CIPHERTEXT_BYTES = 25 * 1024 * 1024 + 28;

/** Everything one account keeps in the file store, ciphertext sizes summed. */
export const MAX_STORED_BYTES_PER_USER = 1024 * 1024 * 1024;

/** What a person may call a passkey or CLI key; the Worker refuses longer names and clients cap input here. */
export const PASSKEY_NAME_MAX_LENGTH = 60;

/** Names the account a vault request is for so a browser switching accounts cannot silently act on the wrong cookie session. */
export const ACCOUNT_HEADER = 'Yozz-Account';

/** Cross-device QR pairing lifetimes (3 minutes awaiting approval, 60 seconds to redeem once approved). */
export const PAIRING_TTL_MS = 180_000;
export const PAIRING_REDEEM_TTL_MS = 60_000;

/**
 * The WebAuthn relying party for an app host: the registrable domain `yozz.app` for any subdomain
 * so credentials work across `mail.yozz.app` and `yozz.app`, or the bare host locally.
 */
export const passkeyRpIdOf = (hostname: string): string => {
  const lowercaseHostname = hostname.toLowerCase();
  return lowercaseHostname === 'yozz.app' || lowercaseHostname.endsWith('.yozz.app')
    ? 'yozz.app'
    : lowercaseHostname;
};
