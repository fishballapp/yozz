import { VaultApiError } from '@yozz.app/mail/vault/api';
import { VaultError, type VaultFailureCode } from '@yozz.app/vault';
import type { ApiErrorCode } from '@yozz.app/vault-contract';
import { BROWSER_LACKS_PRF, PasskeyPrfError, type PrfCapability } from './passkey-prf';
import { UnlockError } from './unlock';

/** What a PRF probe permits a screen to OFFER. `unknown` still offers passkey. */
export const PASSKEY_OFFER: Record<
  PrfCapability,
  { readonly canOffer: boolean; readonly note: string | null }
> = {
  supported: { canOffer: true, note: null },
  unknown: {
    canOffer: true,
    note: "This browser doesn't report whether it supports passkey encryption. You can still try, or set a password below.",
  },
  unsupported: { canOffer: false, note: BROWSER_LACKS_PRF },
};

/**
 * What each refusal says, and whether it is one the person could not have caused or fixed, which
 * is when a screen offers Report a problem beside it. A wrong password, a stale link or a limit
 * is the person's to act on; a 500, a malformed answer or an unreachable YOZZ is ours.
 */
const API_ERRORS: Record<
  ApiErrorCode | 'NETWORK_ERROR',
  { readonly message: string; readonly isReportable: boolean }
> = {
  NETWORK_ERROR: {
    message: "Couldn't reach YOZZ. Check your connection and try again.",
    isReportable: true,
  },
  UNAUTHORIZED: { message: 'Your login has expired. Request a new link.', isReportable: false },
  FORBIDDEN: { message: "That isn't allowed.", isReportable: false },
  NOT_FOUND: {
    message:
      'This passkey is not set up for your account. Log in on a device that already works, then add this one from Settings.',
    isReportable: false,
  },
  CONFLICT: {
    message:
      'Another tab or device set up your account first. Log in there instead of setting it up again.',
    isReportable: false,
  },
  BAD_REQUEST: { message: 'Something went wrong. Try again.', isReportable: true },
  PAYLOAD_TOO_LARGE: {
    message: 'That is too large to save. Remove some of it and try again.',
    isReportable: false,
  },
  FILE_TOO_LARGE: {
    message: 'That file is too large to attach. Choose a smaller one.',
    isReportable: false,
  },
  STORAGE_FULL: {
    message: 'Your file storage is full. Remove an attachment and try again.',
    isReportable: false,
  },
  INTERNAL_ERROR: { message: 'Something went wrong on our side. Try again.', isReportable: true },
  INVALID_MODE: {
    message:
      "This account doesn't log in that way. Try a passkey or password instead, or link with a device where you're already logged in.",
    isReportable: false,
  },
  SESSION_NOT_FRESH: {
    message:
      "Your login is more than a day old. Confirm it's you, or do this on a device where you can log in directly.",
    isReportable: false,
  },
  WRONG_PASSWORD: { message: 'That is not your current password.', isReportable: false },
  ACCOUNT_MISMATCH: {
    message:
      'This browser logged in to another account since this page opened, so nothing was changed. Log in again to go on.',
    isReportable: false,
  },
  UPGRADE_REQUIRED: { message: 'Something went wrong. Try again.', isReportable: true },
  RATE_LIMITED: { message: 'Too many requests. Try again in a moment.', isReportable: false },
  UPSTREAM_UNREACHABLE: {
    message: "Couldn't reach your mail server. Check the host and port.",
    isReportable: false,
  },
};

const VAULT_ERRORS: Record<
  VaultFailureCode,
  { readonly message: string; readonly isReportable: boolean }
> = {
  unreadable: {
    message:
      'That did not unlock your saved addresses. Try again, and check your password if you used one.',
    isReportable: false,
  },
  malformed: {
    message: 'Something went wrong reading your saved addresses. Reload and try again.',
    isReportable: true,
  },
  stale: {
    message:
      'YOZZ returned an older copy of your saved addresses than this device has seen, so nothing was read. Reload and try again.',
    isReportable: true,
  },
};

const PASSKEY_CANCELLED = 'The passkey prompt was cancelled or timed out. Try again.';

/**
 * A dismissed or timed-out WebAuthn prompt arrives as `NotAllowedError` (or `AbortError`), re-thrown
 * by SimpleWebAuthn as a plain Error carrying the spec boilerplate, replaced by Better Auth's passkey
 * client with its `AUTH_CANCELLED` / `ERROR_CEREMONY_ABORTED` message, or as our own
 * `PasskeyCancelledError` (matched by name: tests stand the module it lives in in for a stub).
 */
export const isPasskeyCancelled = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'NotAllowedError' ||
    error.name === 'AbortError' ||
    error.name === 'PasskeyCancelledError' ||
    /timed out or was not allowed/i.test(error.message) ||
    error.message === 'Auth cancelled' ||
    error.message === 'Registration cancelled');

/** A failure as a screen shows it: the sentence, and whether to offer Report a problem beside it. */
export type ScreenFailure = { readonly message: string; readonly isReportable: boolean };

/** Every failure a vault screen can catch, as one sentence the reader can act on. */
export const vaultFailureOf = (error: unknown): ScreenFailure => {
  if (error instanceof Error && isPasskeyCancelled(error)) {
    return { message: PASSKEY_CANCELLED, isReportable: false };
  }
  if (error instanceof VaultApiError) return API_ERRORS[error.code];
  if (error instanceof VaultError) return VAULT_ERRORS[error.code];
  // Both are worded for the person and name something they can do.
  if (error instanceof PasskeyPrfError || error instanceof UnlockError) {
    return { message: error.message, isReportable: false };
  }
  if (error instanceof Error) return { message: error.message, isReportable: true };
  return { message: 'Something went wrong. Try again.', isReportable: true };
};

export const vaultErrorMessage = (error: unknown): string => vaultFailureOf(error).message;
