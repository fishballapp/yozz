import { Navigate, useLocation } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AuthColumn } from '../vault/AuthColumn';
import { vaultApi } from '../vault/api';
import {
  approveDevicePairing,
  loginPairApproveHash,
  type PairApproveFragment,
  parsePairApproveFragment,
} from '../vault/pairing';
import { type ScreenFailure, vaultFailureOf } from '../vault/screen-policy';
import { useVault } from '../vault/session';
import * as P from './pairing-ui';
import { freshReason, useSignInChange } from './settings/SignInChange';

type Liveness =
  | { kind: 'checking' | 'inactive' }
  | { kind: 'live'; expiresAt: number }
  | { kind: 'error'; failure: ScreenFailure };
const isLiveSlot = (
  res: { status: string; direction?: string; devicePublicKey?: string },
  key: string,
) => res.status === 'claimed' && res.direction === 'from-new-device' && res.devicePublicKey === key;

export const PairApprove = ({ initialHash }: { readonly initialHash?: string }) => {
  const { session, isResuming } = useVault();
  const routerHash = useLocation({ select: l => l.hash });
  const { rawHash, revision } = P.useScrubbedHash(routerHash, initialHash);
  const fragment = useMemo(() => parsePairApproveFragment(rawHash), [rawHash]);
  if (!fragment) {
    return (
      <P.AuthScreen
        title="This link isn't a YOZZ device pairing link"
        body="Part of it is missing or damaged. Start a new code on the device you want to log in to."
        action={<P.AppReturnLink isSignedIn={session !== null} />}
      />
    );
  }
  if (isResuming) return null;
  if (!session) return <Navigate to="/login" hash={loginPairApproveHash(fragment)} replace />;
  return <PairApprovalCommit key={revision} fragment={fragment} />;
};

const PairApprovalCommit = ({ fragment }: { readonly fragment: PairApproveFragment }) => {
  const { session } = useVault();
  const { busy, failures, run, confirmDialog } = useSignInChange<'approve' | 'deny'>({
    approve: freshReason('Approving another device', 'Your approval goes through'),
  });
  const [liveness, setLiveness] = useState<Liveness>({ kind: 'checking' });
  const [answer, setAnswer] = useState<'approved' | 'denied' | null>(null);
  const userId = session?.userId ?? null;

  const check = async (
    isBoundary: boolean,
    isCurrent: () => boolean,
  ): Promise<'continue' | 'retry' | 'stop'> => {
    if (!userId) return 'stop';
    try {
      const res = await vaultApi.forAccount(userId).getPairingStatus(fragment.pairingId);
      if (!isCurrent()) return 'stop';
      if (isLiveSlot(res, fragment.devicePublicKey)) {
        if (isBoundary && res.expiresInMs <= 0) return 'retry';
        setLiveness({ kind: 'live', expiresAt: Date.now() + res.expiresInMs });
        return 'continue';
      }
      setLiveness({ kind: 'inactive' });
    } catch (cause) {
      if (!isCurrent()) return 'stop';
      if (P.isNotFoundError(cause)) {
        setLiveness({ kind: 'inactive' });
      } else if (!isBoundary) {
        setLiveness({ kind: 'error', failure: vaultFailureOf(cause) });
      }
    }
    return 'stop';
  };
  const checkRef = useRef(check);
  checkRef.current = check;

  useEffect(() => {
    if (!userId) return;
    let isCancelled = false;
    setLiveness({ kind: 'checking' });
    void checkRef.current(false, () => !isCancelled);
    return () => {
      isCancelled = true;
    };
  }, [userId]);

  const isLive = userId !== null && liveness.kind === 'live' && answer === null;
  const { remainingMs } = P.usePairingPoller(
    isLive ? fragment.pairingId : null,
    isLive ? liveness.expiresAt : null,
    undefined,
    (_isBoundary, isCurrent) => check(true, isCurrent),
  );

  if (!session) return null;
  const title = 'Approve another browser';
  const desc = 'Another browser is asking to open your YOZZ account.';
  if (liveness.kind === 'checking') {
    return (
      <P.AuthScreen title={title} description={desc} body="Checking pairing request…" isStatus />
    );
  }
  // A slot already answered from here is inactive too, and the answer is what to say.
  if (liveness.kind === 'inactive' && answer === null) {
    return (
      <P.AuthScreen
        title="This pairing request is no longer active"
        body="It may have expired, been cancelled, or already been used. Start a new code on the other device."
        action={<P.AppReturnLink isSignedIn />}
      />
    );
  }
  if (liveness.kind === 'error') {
    return (
      <P.AuthScreen title={title} action={<P.PairingError className="" {...liveness.failure} />} />
    );
  }

  return (
    <AuthColumn title={title} description={desc}>
      <P.PairingCommitView
        publicKey={fragment.devicePublicKey}
        codeNote="Only approve if you started this on your own device and it shows this exact code. If someone sent you this link, deny it."
        email={session.email}
        remainingMs={answer === null ? remainingMs : undefined}
        isDisabled={busy !== null || answer !== null}
        isApproving={busy === 'approve'}
        isDenying={busy === 'deny'}
        onApprove={() =>
          void run('approve', async isCurrent => {
            const r = await approveDevicePairing({
              session,
              direction: 'from-new-device',
              ...fragment,
              isCurrent,
            });
            if (r.outcome === 'approved' && isCurrent()) setAnswer('approved');
          })
        }
        onDeny={() =>
          void run('deny', async isCurrent => {
            await vaultApi.forAccount(session.userId).rejectPairing(fragment.pairingId);
            if (isCurrent()) setAnswer('denied');
          })
        }
        answer={answer && { text: P.PAIRING_COPY[answer], showOpenApp: true }}
        error={failures.approve ?? failures.deny ?? null}
      />
      {confirmDialog}
    </AuthColumn>
  );
};
