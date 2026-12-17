import { VaultApiError } from '@yozz.app/mail/vault/api';
import { VaultError, type VaultFailureCode } from '@yozz.app/vault';
import type { ApiErrorCode } from '@yozz.app/vault-contract';
import { BROWSER_LACKS_PRF, PasskeyPrfError, type PrfCapability } from './passkey-prf';
import { UnlockError } from './unlock';

export type ScreenFailure = { readonly message: string; readonly isReportable: boolean };
type PasskeyOffer = { readonly canOffer: boolean; readonly note: string | null };

export const PASSKEY_OFFER: Record<PrfCapability, PasskeyOffer> = {
  supported: { canOffer: true, note: null },
  unknown: {
    canOffer: true,
    note: "This browser doesn't report whether it supports passkey encryption. You can still try, or set a password below.",
  },
  unsupported: { canOffer: false, note: BROWSER_LACKS_PRF },
};

const API_ERRORS: Record<ApiErrorCode | 'NETWORK_ERROR', string> = {
  NETWORK_ERROR: "Couldn't reach YOZZ. Check your connection and try again.",
  UNAUTHORIZED: 'Your login has expired. Request a new link.',
  FORBIDDEN: "That isn't allowed.",
  NOT_FOUND:
    'This passkey is not set up for your account. Log in on a device that already works, then add this one from Settings.',
  CONFLICT:
    'Another tab or device set up your account first. Log in there instead of setting it up again.',
  BAD_REQUEST: 'Something went wrong. Try again.',
  PAYLOAD_TOO_LARGE: 'That is too large to save. Remove some of it and try again.',
  FILE_TOO_LARGE: 'That file is too large to attach. Choose a smaller one.',
  STORAGE_FULL: 'Your file storage is full. Remove an attachment and try again.',
  INTERNAL_ERROR: 'Something went wrong on our side. Try again.',
  INVALID_MODE:
    "This account doesn't log in that way. Try a passkey or password instead, or link with a device where you're already logged in.",
  SESSION_NOT_FRESH:
    "Your login is more than a day old. Confirm it's you, or do this on a device where you can log in directly.",
  WRONG_PASSWORD: 'That is not your current password.',
  ACCOUNT_MISMATCH:
    'This browser logged in to another account since this page opened, so nothing was changed. Log in again to go on.',
  UPGRADE_REQUIRED: 'Something went wrong. Try again.',
  RATE_LIMITED: 'Too many requests. Try again in a moment.',
  UPSTREAM_UNREACHABLE: "Couldn't reach your mail server. Check the host and port.",
};
const REPORTABLE = new Set(['NETWORK_ERROR', 'BAD_REQUEST', 'INTERNAL_ERROR', 'UPGRADE_REQUIRED']);
const VAULT_ERRORS: Record<VaultFailureCode, string> = {
  unreadable:
    'That did not unlock your saved addresses. Try again, and check your password if you used one.',
  malformed: 'Something went wrong reading your saved addresses. Reload and try again.',
  stale:
    'YOZZ returned an older copy of your saved addresses than this device has seen, so nothing was read. Reload and try again.',
};
const CANCEL_NAMES = new Set(['NotAllowedError', 'AbortError', 'PasskeyCancelledError']);
const CANCEL_MSGS = new Set(['Auth cancelled', 'Registration cancelled']);
const CANCEL_MSG = 'The passkey prompt was cancelled or timed out. Try again.';

export const isPasskeyCancelled = (err: unknown): boolean =>
  err instanceof Error &&
  (CANCEL_NAMES.has(err.name) ||
    CANCEL_MSGS.has(err.message) ||
    /timed out or was not allowed/i.test(err.message));

const fail = (message: string, isReportable = false): ScreenFailure => ({ message, isReportable });

export const vaultFailureOf = (err: unknown): ScreenFailure => {
  if (isPasskeyCancelled(err)) return fail(CANCEL_MSG);
  if (err instanceof VaultApiError) return fail(API_ERRORS[err.code], REPORTABLE.has(err.code));
  if (err instanceof VaultError) return fail(VAULT_ERRORS[err.code], err.code !== 'unreadable');
  if (err instanceof PasskeyPrfError || err instanceof UnlockError) return fail(err.message);
  return fail(err instanceof Error ? err.message : 'Something went wrong. Try again.', true);
};

export const vaultErrorMessage = (err: unknown): string => vaultFailureOf(err).message;
