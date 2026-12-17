import { cn } from 'cn';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { PageSection, proseClass, StatusText } from '../../ui/PageSection';
import { QrCode } from '../../ui/QrCode';
import { vaultApi } from '../../vault/api';
import { approveDevicePairing, PAIRING_POLL_INTERVAL_MS, pairLinkUrl } from '../../vault/pairing';
import { vaultErrorMessage } from '../../vault/screen-policy';
import * as P from '../pairing-ui';
import { type Action, freshReason, type SectionProps, useStoreState } from './SignInChange';

export const LINK_DEVICE_FRESH_SIGN_IN = freshReason('Linking another device', 'Your code appears');

type LinkState =
  | { kind: 'idle' | 'approved' | 'denied' | 'expired' }
  | { kind: 'awaiting_peer'; pairingId: string; expiresAt: number }
  | { kind: 'claimed'; pairingId: string; devicePublicKey: string; expiresAt: number };

const OUTCOME_TEXT = {
  approved: P.PAIRING_COPY.approved,
  denied: P.PAIRING_COPY.denied,
  expired: 'This code expired. Start a new one to link a device.',
};

export const LinkDeviceSection = ({ session, isBusy, error, run }: SectionProps<'pairing'>) => {
  const { store, userId, email } = session;
  const [state, setState] = useStoreState<LinkState>(store, { kind: 'idle' });
  const [pollError, setPollError] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState<'create' | 'approve' | 'deny' | 'cancel' | null>(null);

  const active = state.kind === 'awaiting_peer' || state.kind === 'claimed' ? state : null;
  const link =
    state.kind === 'awaiting_peer' ? pairLinkUrl(window.location.origin, state.pairingId) : null;
  const { isCopied, copy, resetCopied } = P.useCopyText(link, () =>
    setPollError("Couldn't copy the link. Try again."),
  );

  const { remainingMs, stopPolling } = P.usePairingPoller(
    active?.pairingId ?? null,
    active?.expiresAt ?? null,
    state.kind === 'awaiting_peer' ? PAIRING_POLL_INTERVAL_MS : undefined,
    async (isBoundary, isCurrent) => {
      if (!active) return 'stop';
      try {
        const res = await vaultApi.forAccount(userId).getPairingStatus(active.pairingId);
        if (!isCurrent()) return 'stop';
        setPollError(null);
        if (res.status === 'claimed') {
          setState({
            kind: 'claimed',
            pairingId: active.pairingId,
            devicePublicKey: res.devicePublicKey,
            expiresAt: Date.now() + res.expiresInMs,
          });
          return isBoundary && res.expiresInMs === 0 ? 'retry' : 'continue';
        }
        if (res.status === 'awaiting_peer') {
          if (isBoundary && res.expiresInMs > 0) {
            setState({
              kind: 'awaiting_peer',
              pairingId: active.pairingId,
              expiresAt: Date.now() + res.expiresInMs,
            });
            return 'continue';
          }
          return isBoundary ? 'retry' : 'continue';
        }
        if (res.status === 'approved' || res.status === 'rejected') {
          setState({ kind: res.status === 'approved' ? 'approved' : 'denied' });
          return 'stop';
        }
      } catch (cause) {
        if (!isCurrent()) return 'stop';
        if (P.isNotFoundError(cause)) {
          setState({ kind: 'expired' });
          return 'stop';
        }
        if (!isBoundary) setPollError(vaultErrorMessage(cause));
      }
      return 'continue';
    },
  );

  const settle = (kind: 'idle' | 'approved' | 'denied') => {
    stopPolling();
    setState({ kind });
  };

  const isDisabled = isBusy || localBusy !== null;
  const openFreshSlot = async (isCurrent: () => boolean) => {
    setLocalBusy('create');
    try {
      const c = await vaultApi.forAccount(userId).createPairing();
      if (isCurrent()) {
        setState({
          kind: 'awaiting_peer',
          pairingId: c.pairingId,
          expiresAt: Date.now() + c.expiresInMs,
        });
      }
    } finally {
      setLocalBusy(null);
    }
  };
  const runAction = (kind: 'approve' | 'deny' | 'cancel', work: Action) => {
    setPollError(null);
    void run('pairing', async isCurrent => {
      setLocalBusy(kind);
      try {
        await work(isCurrent);
      } finally {
        setLocalBusy(null);
      }
    });
  };

  return (
    <PageSection
      label="Other devices"
      note="Log in on another browser without typing your password or setting up a passkey there first."
      error={error ?? pollError}
    >
      {!active && (
        <div className="space-y-3">
          {state.kind !== 'idle' && state.kind !== 'awaiting_peer' && state.kind !== 'claimed' && (
            <StatusText>{OUTCOME_TEXT[state.kind]}</StatusText>
          )}
          <Button
            variant="secondary"
            disabled={isDisabled}
            onClick={() => {
              setPollError(null);
              resetCopied();
              void run('pairing', openFreshSlot);
            }}
          >
            {localBusy === 'create' ? 'Starting…' : 'Link a device'}
          </Button>
        </div>
      )}
      {state.kind === 'awaiting_peer' && link && (
        <div className="space-y-4">
          <p className={cn('text-paper-dim', proseClass)}>
            Scan this code with your other device's camera, or copy the link and open it there.
          </p>
          <div>
            <QrCode value={link} label="QR code to link another device to YOZZ" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" disabled={isDisabled} onClick={() => void copy()}>
              {isCopied ? P.PAIRING_COPY.copied : P.PAIRING_COPY.copyLink}
            </Button>
            <Button
              variant="ghost"
              disabled={isDisabled}
              onClick={() =>
                runAction('cancel', async isCurrent => {
                  await vaultApi.forAccount(userId).cancelPairing(state.pairingId);
                  if (isCurrent()) settle('idle');
                })
              }
            >
              {P.PAIRING_COPY.cancel}
            </Button>
          </div>
          <P.PairingCountdown remainingMs={remainingMs} note={P.PAIRING_COPY.reloadCancels} />
        </div>
      )}
      {state.kind === 'claimed' && (
        <P.PairingCommitView
          heading="Approve another browser"
          publicKey={state.devicePublicKey}
          codeNote="Check that the other browser shows this same code. If it shows another, someone else opened the link: deny it."
          email={email}
          remainingMs={remainingMs}
          isDisabled={isDisabled}
          isApproving={localBusy === 'approve'}
          isDenying={localBusy === 'deny'}
          onApprove={() => {
            let retried = false;
            setPollError(null);
            void run('pairing', async isCurrent => {
              if (retried) return openFreshSlot(isCurrent);
              retried = true;
              setLocalBusy('approve');
              try {
                const r = await approveDevicePairing({
                  session,
                  direction: 'from-unlocked',
                  pairingId: state.pairingId,
                  devicePublicKey: state.devicePublicKey,
                  isCurrent,
                });
                if (r.outcome === 'approved' && isCurrent()) settle('approved');
              } finally {
                setLocalBusy(null);
              }
            });
          }}
          onDeny={() =>
            runAction('deny', async isCurrent => {
              await vaultApi.forAccount(userId).rejectPairing(state.pairingId);
              if (isCurrent()) settle('denied');
            })
          }
        />
      )}
    </PageSection>
  );
};
