import { Link, Navigate, useLocation } from '@tanstack/react-router';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { cn } from 'cn';
import { useEffect, useMemo, useState } from 'react';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { Button, buttonClass } from '../ui/Button';
import { AuthColumn, authActionClass, authHeadingClass, authProseClass } from '../vault/AuthColumn';
import { vaultApi } from '../vault/api';
import {
  approveDevicePairing,
  loginPairApproveHash,
  type PairApproveFragment,
  parsePairApproveFragment,
} from '../vault/pairing';
import { type ScreenFailure, vaultFailureOf } from '../vault/screen-policy';
import { useVault } from '../vault/session';
import {
  PAIRING_COPY,
  PairingCheckedValue,
  PairingGrantBox,
  useCountdown,
  usePairingCode,
  useScrubbedHash,
} from './pairing-ui';
import { useSignInChange } from './settings/SignInChange';

const COPY = {
  invalidTitle: "This link isn't a YOZZ device pairing link",
  invalidBody:
    'Part of it is missing or damaged. Start a new code on the device you want to log in to.',
  inactiveTitle: 'This pairing request is no longer active',
  inactiveBody:
    'It may have expired, been cancelled, or already been used. Start a new code on the other device.',
  openApp: 'Open YOZZ',
  backToLogin: 'Back to logging in',
  title: 'Approve another browser',
  description: 'Another browser is asking to open your YOZZ account.',
  checking: 'Checking pairing request…',
  codeWarning:
    'Only approve if you started this on your own device and it shows this exact code. If someone sent you this link, deny it.',
  approved: 'Approved. The other browser takes it from here.',
  denied: 'Denied. The other browser was not logged in.',
  freshSignIn:
    'You logged in more than a day ago. Approving another device needs a fresh login, so a session someone else got hold of cannot do it. Your approval goes through right after.',
} as const;

type LivenessState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'live'; readonly localExpiresAt: number }
  | { readonly kind: 'inactive' }
  | { readonly kind: 'error'; readonly failure: ScreenFailure };

/**
 * `/pair/approve`: Direction B unlocked-device commit point.
 * Reads `#<pairingId>.<devicePublicKey>`, scrubs the fragment immediately, bounces locked sessions
 * through `/login#pair-approve=…` (never a query string), checks liveness, and approves or denies.
 */
export const PairApprove = ({ initialHash }: { readonly initialHash?: string }) => {
  const { session, isResuming } = useVault();
  const routerHash = useLocation({ select: location => location.hash });
  const { rawHash, revision } = useScrubbedHash(routerHash, initialHash);
  const fragment = useMemo(() => parsePairApproveFragment(rawHash), [rawHash]);

  if (fragment === null) {
    return (
      <AuthColumn title={COPY.invalidTitle}>
        <p className={authProseClass}>{COPY.invalidBody}</p>
        <Link
          to={session !== null ? '/m/$view' : '/login'}
          params={session !== null ? { view: 'unified' } : undefined}
          search={previous => previous}
          className={cn(buttonClass({ variant: 'secondary' }), 'mt-6', authActionClass)}
        >
          {session !== null ? COPY.openApp : COPY.backToLogin}
        </Link>
      </AuthColumn>
    );
  }

  if (isResuming) return null;

  if (session === null) {
    return <Navigate to="/login" hash={loginPairApproveHash(fragment)} replace />;
  }

  return <PairApprovalCommit key={revision} fragment={fragment} />;
};

const PairApprovalCommit = ({ fragment }: { readonly fragment: PairApproveFragment }) => {
  const { session } = useVault();
  const { busy, errors, isReportable, run, confirmDialog } = useSignInChange<'approve' | 'deny'>({
    approve: COPY.freshSignIn,
  });
  const [liveness, setLiveness] = useState<LivenessState>({ kind: 'checking' });
  const [answer, setAnswer] = useState<'approved' | 'denied' | null>(null);
  // Derive `XXXX-XXXX` directly from the scanned/copied fragment's `devicePublicKey`.
  const code = usePairingCode(fragment.devicePublicKey);

  const userId = session?.userId ?? null;
  useEffect(() => {
    if (userId === null) return;
    let isCancelled = false;
    setLiveness({ kind: 'checking' });
    void (async () => {
      try {
        const res = await vaultApi.forAccount(userId).getPairingStatus(fragment.pairingId);
        if (isCancelled) return;
        if (
          res.status === 'claimed' &&
          res.direction === 'from-new-device' &&
          res.devicePublicKey === fragment.devicePublicKey
        ) {
          setLiveness({ kind: 'live', localExpiresAt: Date.now() + res.expiresInMs });
        } else {
          setLiveness({ kind: 'inactive' });
        }
      } catch (cause) {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          setLiveness({ kind: 'inactive' });
          return;
        }
        setLiveness({ kind: 'error', failure: vaultFailureOf(cause) });
      }
    })();
    return () => {
      isCancelled = true;
    };
  }, [fragment.devicePublicKey, fragment.pairingId, userId]);

  const liveExpiresAt =
    liveness.kind === 'live' && answer === null ? liveness.localExpiresAt : null;
  const remainingMs = useCountdown(liveExpiresAt);

  useEffect(() => {
    if (userId === null || liveness.kind !== 'live' || answer !== null || remainingMs !== 0) return;
    let isCancelled = false;
    let retryTimer: number | null = null;

    const verifyExpiry = async () => {
      try {
        const res = await vaultApi.forAccount(userId).getPairingStatus(fragment.pairingId);
        if (isCancelled) return;
        if (
          res.status === 'claimed' &&
          res.direction === 'from-new-device' &&
          res.devicePublicKey === fragment.devicePublicKey
        ) {
          if (res.expiresInMs > 0) {
            setLiveness({ kind: 'live', localExpiresAt: Date.now() + res.expiresInMs });
          } else {
            retryTimer = window.setTimeout(() => void verifyExpiry(), 1000);
          }
          return;
        }
        setLiveness({ kind: 'inactive' });
      } catch (cause) {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          setLiveness({ kind: 'inactive' });
        }
      }
    };

    void verifyExpiry();
    return () => {
      isCancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [answer, fragment.devicePublicKey, fragment.pairingId, liveness.kind, remainingMs, userId]);

  if (session === null) return null;

  if (liveness.kind === 'checking') {
    return (
      <AuthColumn title={COPY.title} description={COPY.description}>
        <p role="status" aria-live="polite" className={authProseClass}>
          {COPY.checking}
        </p>
      </AuthColumn>
    );
  }

  if (liveness.kind === 'inactive') {
    return (
      <AuthColumn title={COPY.inactiveTitle}>
        <p className={authProseClass}>{COPY.inactiveBody}</p>
        <Link
          to="/m/$view"
          params={{ view: 'unified' }}
          search={previous => previous}
          className={cn(buttonClass({ variant: 'secondary' }), 'mt-6', authActionClass)}
        >
          {COPY.openApp}
        </Link>
      </AuthColumn>
    );
  }

  if (liveness.kind === 'error') {
    return (
      <AuthColumn title={COPY.title}>
        <p role="alert" className="text-base text-danger">
          {liveness.failure.message}
          {liveness.failure.isReportable && <ReportProblemLink isPrefixed />}
        </p>
      </AuthColumn>
    );
  }

  const isSettled = busy !== null || answer !== null;
  const actionError = errors.approve ?? errors.deny;
  const actionErrorReportable = isReportable.approve === true || isReportable.deny === true;

  return (
    <AuthColumn title={COPY.title} description={COPY.description}>
      <section>
        <h2 className={authHeadingClass}>{PAIRING_COPY.codeLabel}</h2>
        <p className="mt-3 font-mono text-[1.5rem] leading-none tracking-[0.12em] text-paper">
          {code ?? '\u00a0'}
        </p>
        <p className={cn('mt-3', authProseClass)}>{COPY.codeWarning}</p>
      </section>

      <dl className="mt-6">
        <PairingCheckedValue term={PAIRING_COPY.account}>{session.email}</PairingCheckedValue>
      </dl>

      <PairingGrantBox className="mt-6" />

      {answer === null && (
        <p className="mt-4 font-mono text-2xs text-paper-faint">
          {PAIRING_COPY.worksOnce(remainingMs)}
        </p>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          className={authActionClass}
          disabled={isSettled || code === null}
          onClick={() =>
            void run('approve', async isCurrent => {
              const result = await approveDevicePairing({
                session,
                direction: 'from-new-device',
                pairingId: fragment.pairingId,
                devicePublicKey: fragment.devicePublicKey,
                isCurrent,
              });
              if (result.outcome === 'approved' && isCurrent()) {
                setAnswer('approved');
              }
            })
          }
        >
          {busy === 'approve' ? PAIRING_COPY.approving : PAIRING_COPY.approve}
        </Button>
        <Button
          variant="secondary"
          className={authActionClass}
          disabled={isSettled}
          onClick={() =>
            void run('deny', async isCurrent => {
              await vaultApi.forAccount(session.userId).rejectPairing(fragment.pairingId);
              if (isCurrent()) setAnswer('denied');
            })
          }
        >
          {busy === 'deny' ? PAIRING_COPY.denying : PAIRING_COPY.deny}
        </Button>
      </div>

      {answer !== null && (
        <div className="mt-4 space-y-4">
          <p role="status" aria-live="polite" className="text-base text-paper-dim">
            {answer === 'approved' ? COPY.approved : COPY.denied}
          </p>
          <Link
            to="/m/$view"
            params={{ view: 'unified' }}
            search={previous => previous}
            className={cn(buttonClass({ variant: 'secondary' }), authActionClass)}
          >
            {COPY.openApp}
          </Link>
        </div>
      )}

      {actionError !== undefined && (
        <p role="alert" className="mt-4 text-base text-danger">
          {actionError}
          {actionErrorReportable && <ReportProblemLink isPrefixed />}
        </p>
      )}

      {confirmDialog}
    </AuthColumn>
  );
};
