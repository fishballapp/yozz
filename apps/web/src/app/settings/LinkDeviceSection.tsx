import { VaultApiError } from '@yozz.app/mail/vault/api';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { PageSection, proseClass } from '../../ui/PageSection';
import { QrCode } from '../../ui/QrCode';
import { vaultApi } from '../../vault/api';
import { approveDevicePairing, PAIRING_POLL_INTERVAL_MS, pairLinkUrl } from '../../vault/pairing';
import { vaultErrorMessage } from '../../vault/screen-policy';
import type { UnlockedVaultSession } from '../../vault/unlock';
import {
  PAIRING_COPY,
  PairingCheckedValue,
  PairingGrantBox,
  useCountdown,
  usePairingCode,
} from '../pairing-ui';
import type { Action } from './SignInChange';

const COPY = {
  label: 'Other devices',
  note: 'Log in on another browser without typing your password or setting up a passkey there first.',
  linkButton: 'Link a device',
  creating: 'Starting…',
  scanPrompt: "Scan this code with your other device's camera, or copy the link and open it there.",
  qrLabel: 'QR code to link another device to YOZZ',
  approveHeading: 'Approve another browser',
  codeNote:
    'Check that the other browser shows this same code. If it shows another, someone else opened the link: deny it.',
  approved: 'Approved. The other browser takes it from here.',
  denied: 'Denied. The other browser was not logged in.',
  expired: 'This code expired. Start a new one to link a device.',
  copyFailed: "Couldn't copy the link. Try again.",
  freshSignIn:
    'You logged in more than a day ago. Linking another device needs a fresh login, so a session someone else got hold of cannot do it. Your code appears right after.',
} as const;

/** What **Confirm it's you** says when linking another device asks for a fresh session. */
export const LINK_DEVICE_FRESH_SIGN_IN = COPY.freshSignIn;

type LinkState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'awaiting_peer';
      readonly store: RecordStore;
      readonly pairingId: string;
      readonly localExpiresAt: number;
    }
  | {
      readonly kind: 'claimed';
      readonly store: RecordStore;
      readonly pairingId: string;
      readonly devicePublicKey: string;
      readonly localExpiresAt: number;
    }
  | { readonly kind: 'approved'; readonly store: RecordStore }
  | { readonly kind: 'denied'; readonly store: RecordStore }
  | { readonly kind: 'expired'; readonly store: RecordStore };

/**
 * Direction A on the unlocked device (`Settings → Account → Other devices`).
 * Available for both passkey and password accounts, including non-PRF browsers.
 */
export const LinkDeviceSection = ({
  session,
  isBusy,
  error,
  run,
}: {
  readonly session: UnlockedVaultSession;
  readonly isBusy: boolean;
  readonly error: string | undefined;
  readonly run: (area: 'pairing', action: Action) => Promise<string | null>;
}) => {
  const { store, userId, email } = session;
  const [rawState, setRawState] = useState<LinkState>({ kind: 'idle' });
  const [pollError, setPollError] = useState<string | null>(null);
  const [isCopied, setIsCopied] = useState(false);
  const [localBusy, setLocalBusy] = useState<'create' | 'approve' | 'deny' | 'cancel' | null>(null);

  const state: LinkState =
    rawState.kind === 'idle' || rawState.store === store ? rawState : { kind: 'idle' };

  const copyTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const activeExpiresAt =
    state.kind === 'awaiting_peer' || state.kind === 'claimed' ? state.localExpiresAt : null;
  const activePairingId =
    state.kind === 'awaiting_peer' || state.kind === 'claimed' ? state.pairingId : null;
  const remainingMs = useCountdown(activeExpiresAt);

  useEffect(() => {
    if (activePairingId === null || remainingMs !== 0) return;
    let isCancelled = false;
    let retryTimer: number | null = null;

    const verifyExpiry = async () => {
      try {
        const res = await vaultApi.forAccount(userId).getPairingStatus(activePairingId);
        if (isCancelled) return;
        setPollError(null);
        if (res.status === 'claimed') {
          setRawState({
            kind: 'claimed',
            store,
            pairingId: activePairingId,
            devicePublicKey: res.devicePublicKey,
            localExpiresAt: Date.now() + res.expiresInMs,
          });
          if (res.expiresInMs === 0) {
            retryTimer = window.setTimeout(() => void verifyExpiry(), 1000);
          }
        } else if (res.status === 'awaiting_peer') {
          if (res.expiresInMs > 0) {
            setRawState({
              kind: 'awaiting_peer',
              store,
              pairingId: activePairingId,
              localExpiresAt: Date.now() + res.expiresInMs,
            });
          } else {
            retryTimer = window.setTimeout(() => void verifyExpiry(), 1000);
          }
        } else if (res.status === 'approved') {
          setRawState({ kind: 'approved', store });
        } else if (res.status === 'rejected') {
          setRawState({ kind: 'denied', store });
        }
      } catch (cause) {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          setRawState({ kind: 'expired', store });
        }
      }
    };

    void verifyExpiry();
    return () => {
      isCancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [activePairingId, remainingMs, store, userId]);

  const awaitingPairingId = state.kind === 'awaiting_peer' ? state.pairingId : null;
  useEffect(() => {
    if (awaitingPairingId === null) return;
    let isCancelled = false;
    let inFlight = false;

    const poll = async () => {
      if (inFlight || isCancelled) return;
      inFlight = true;
      try {
        const res = await vaultApi.forAccount(userId).getPairingStatus(awaitingPairingId);
        if (isCancelled) return;
        setPollError(null);
        if (res.status === 'claimed') {
          setRawState({
            kind: 'claimed',
            store,
            pairingId: awaitingPairingId,
            devicePublicKey: res.devicePublicKey,
            localExpiresAt: Date.now() + res.expiresInMs,
          });
        } else if (res.status === 'approved') {
          setRawState({ kind: 'approved', store });
        } else if (res.status === 'rejected') {
          setRawState({ kind: 'denied', store });
        }
      } catch (cause) {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          setRawState({ kind: 'expired', store });
          return;
        }
        setPollError(vaultErrorMessage(cause));
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => void poll(), PAIRING_POLL_INTERVAL_MS);
    return () => {
      isCancelled = true;
      window.clearInterval(timer);
    };
  }, [awaitingPairingId, store, userId]);

  const code = usePairingCode(state.kind === 'claimed' ? state.devicePublicKey : null);
  const link =
    state.kind === 'awaiting_peer' ? pairLinkUrl(window.location.origin, state.pairingId) : null;
  const isActionDisabled = isBusy || localBusy !== null;

  const startPairing = () => {
    setPollError(null);
    setIsCopied(false);
    void run('pairing', async isCurrent => {
      setLocalBusy('create');
      try {
        const created = await vaultApi.forAccount(userId).createPairing();
        if (!isCurrent()) return;
        setRawState({
          kind: 'awaiting_peer',
          store,
          pairingId: created.pairingId,
          localExpiresAt: Date.now() + created.expiresInMs,
        });
      } finally {
        setLocalBusy(null);
      }
    });
  };

  const copyLink = async () => {
    if (link === null) return;
    try {
      await navigator.clipboard.writeText(link);
      setIsCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setIsCopied(false), 2000);
    } catch {
      setPollError(COPY.copyFailed);
    }
  };

  return (
    <PageSection label={COPY.label} note={COPY.note} error={error ?? pollError}>
      {(state.kind === 'idle' ||
        state.kind === 'approved' ||
        state.kind === 'denied' ||
        state.kind === 'expired') && (
        <div className="space-y-3">
          {state.kind === 'approved' && (
            <p role="status" aria-live="polite" className="text-base text-paper-dim">
              {COPY.approved}
            </p>
          )}
          {state.kind === 'denied' && (
            <p role="status" aria-live="polite" className="text-base text-paper-dim">
              {COPY.denied}
            </p>
          )}
          {state.kind === 'expired' && (
            <p role="status" aria-live="polite" className="text-base text-paper-dim">
              {COPY.expired}
            </p>
          )}
          <Button variant="secondary" disabled={isActionDisabled} onClick={startPairing}>
            {localBusy === 'create' ? COPY.creating : COPY.linkButton}
          </Button>
        </div>
      )}

      {state.kind === 'awaiting_peer' && link !== null && (
        <div className="space-y-4">
          <p className={cn('text-paper-dim', proseClass)}>{COPY.scanPrompt}</p>
          <div>
            <QrCode value={link} label={COPY.qrLabel} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" disabled={isActionDisabled} onClick={() => void copyLink()}>
              {isCopied ? PAIRING_COPY.copied : PAIRING_COPY.copyLink}
            </Button>
            <Button
              variant="ghost"
              disabled={isActionDisabled}
              onClick={() => {
                setPollError(null);
                void run('pairing', async isCurrent => {
                  setLocalBusy('cancel');
                  try {
                    await vaultApi.forAccount(userId).cancelPairing(state.pairingId);
                    if (isCurrent()) setRawState({ kind: 'idle' });
                  } finally {
                    setLocalBusy(null);
                  }
                });
              }}
            >
              {PAIRING_COPY.cancel}
            </Button>
          </div>
          <div className="space-y-1">
            <p className="font-mono text-2xs text-paper-faint">
              {PAIRING_COPY.worksOnce(remainingMs)}
            </p>
            <p className="text-2xs text-paper-faint">{PAIRING_COPY.reloadCancels}</p>
          </div>
        </div>
      )}

      {state.kind === 'claimed' && (
        <div className="space-y-5">
          <div>
            <h4 className="text-[15px] leading-snug font-medium text-paper">
              {COPY.approveHeading}
            </h4>
            <p className="label-rule mt-4">{PAIRING_COPY.codeLabel}</p>
            <p className="mt-2 font-mono text-[1.5rem] leading-none tracking-[0.12em] text-paper">
              {code ?? '\u00a0'}
            </p>
            <p className={cn('mt-3 text-paper-dim', proseClass)}>{COPY.codeNote}</p>
          </div>

          <dl>
            <PairingCheckedValue term={PAIRING_COPY.account}>{email}</PairingCheckedValue>
          </dl>

          <PairingGrantBox />

          <p className="font-mono text-2xs text-paper-faint">
            {PAIRING_COPY.worksOnce(remainingMs)}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              disabled={isActionDisabled || code === null}
              onClick={() => {
                let isRetryAfterConfirm = false;
                setPollError(null);
                void run('pairing', async isCurrent => {
                  if (isRetryAfterConfirm) {
                    // Confirming identity minted a new session; the previous Direction A slot was
                    // bound to the old session and can no longer be approved, so start a fresh code.
                    setLocalBusy('create');
                    try {
                      const created = await vaultApi.forAccount(userId).createPairing();
                      if (!isCurrent()) return;
                      setRawState({
                        kind: 'awaiting_peer',
                        store,
                        pairingId: created.pairingId,
                        localExpiresAt: Date.now() + created.expiresInMs,
                      });
                    } finally {
                      setLocalBusy(null);
                    }
                    return;
                  }
                  isRetryAfterConfirm = true;
                  setLocalBusy('approve');
                  try {
                    const result = await approveDevicePairing({
                      session,
                      direction: 'from-unlocked',
                      pairingId: state.pairingId,
                      devicePublicKey: state.devicePublicKey,
                      isCurrent,
                    });
                    if (result.outcome === 'approved' && isCurrent()) {
                      setRawState({ kind: 'approved', store });
                    }
                  } finally {
                    setLocalBusy(null);
                  }
                });
              }}
            >
              {localBusy === 'approve' ? PAIRING_COPY.approving : PAIRING_COPY.approve}
            </Button>
            <Button
              variant="secondary"
              disabled={isActionDisabled}
              onClick={() => {
                setPollError(null);
                void run('pairing', async isCurrent => {
                  setLocalBusy('deny');
                  try {
                    await vaultApi.forAccount(userId).rejectPairing(state.pairingId);
                    if (isCurrent()) setRawState({ kind: 'denied', store });
                  } finally {
                    setLocalBusy(null);
                  }
                });
              }}
            >
              {localBusy === 'deny' ? PAIRING_COPY.denying : PAIRING_COPY.deny}
            </Button>
          </div>
        </div>
      )}
    </PageSection>
  );
};
