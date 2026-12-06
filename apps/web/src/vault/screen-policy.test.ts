import { VaultApiError } from '@yozz.app/mail/vault/api';
import { VaultError, type VaultFailureCode } from '@yozz.app/vault';
import { ApiErrorCodeSchema } from '@yozz.app/vault-contract';
import { describe, expect, it } from 'vitest';
import { PasskeyPrfError } from './passkey-prf';
import { PASSKEY_OFFER, vaultErrorMessage } from './screen-policy';
import { UnlockError } from './unlock';

describe('PASSKEY_OFFER', () => {
  it('offers passkey for supported and unknown, and refuses unsupported', () => {
    expect(PASSKEY_OFFER.unsupported.canOffer).toBe(false);
    expect(PASSKEY_OFFER.supported.canOffer).toBe(true);
    expect(PASSKEY_OFFER.unknown.canOffer).toBe(true);
  });

  it('has notes for unsupported and unknown, and none for supported', () => {
    expect(PASSKEY_OFFER.unsupported.note).not.toBeNull();
    expect(PASSKEY_OFFER.unknown.note).not.toBeNull();
    expect(PASSKEY_OFFER.supported.note).toBeNull();
  });
});

describe('vaultErrorMessage', () => {
  it('covers every ApiErrorCode and NETWORK_ERROR with a non-empty string', () => {
    const codes = [...ApiErrorCodeSchema.options, 'NETWORK_ERROR'] as const;
    for (const code of codes) {
      const message = vaultErrorMessage(new VaultApiError(code, 'raw'));
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toBe('raw');
    }
  });

  it('covers every VaultFailureCode with a non-empty string', () => {
    const codes: VaultFailureCode[] = ['unreadable', 'malformed', 'stale'];
    for (const code of codes) {
      const message = vaultErrorMessage(new VaultError(code, 'detail'));
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain('detail');
    }
  });

  it('passes typed screen errors through, normalises WebAuthn cancellations, and falls back on non-errors', () => {
    const prfMessage = 'PRF refused on this authenticator.';
    expect(vaultErrorMessage(new PasskeyPrfError(prfMessage))).toBe(prfMessage);

    const unlockMessage =
      'This account already logs in with a password. Switch modes to keep it, or start again first — creating one now would leave every saved record unreadable.';
    expect(vaultErrorMessage(new UnlockError(unlockMessage))).toBe(unlockMessage);

    const cancelled = 'The passkey prompt was cancelled or timed out. Try again.';
    expect(vaultErrorMessage(new DOMException('', 'NotAllowedError'))).toBe(cancelled);
    // SimpleWebAuthn re-throws the same dismissal as a plain Error carrying the spec boilerplate,
    // and Better Auth hands that message on; it must not reach the screen.
    expect(
      vaultErrorMessage(
        new PasskeyPrfError(
          'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.',
        ),
      ),
    ).toBe(cancelled);
    // Better Auth's passkey sign-in swaps the browser's error for its own AUTH_CANCELLED copy.
    expect(vaultErrorMessage(new PasskeyPrfError('Auth cancelled'))).toBe(cancelled);
    expect(vaultErrorMessage(new Error('plain failure'))).toBe('plain failure');
    expect(vaultErrorMessage('thrown string')).toBe('Something went wrong. Try again.');
  });
});
