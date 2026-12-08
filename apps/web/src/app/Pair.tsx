import { Link, Navigate, useLocation, useNavigate } from '@tanstack/react-router';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { generatePairingKeyPair, type PairingKeyPair } from '@yozz.app/vault';
import { cn } from 'cn';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { useMail } from '../store/MailProvider';
import { Button, buttonClass } from '../ui/Button';
import { QrCode } from '../ui/QrCode';
import { AuthColumn, authActionClass, authHeadingClass, authProseClass } from '../vault/AuthColumn';
import { pairingApi } from '../vault/api';
import {
  completeDevicePairing,
  PAIRING_POLL_INTERVAL_MS,
  pairApproveLinkUrl,
  parsePairFragment,
} from '../vault/pairing';
import { checkPasskeyPrfCapability, type PrfCapability } from '../vault/passkey-prf';
import { isPasskeyCancelled, type ScreenFailure, vaultFailureOf } from '../vault/screen-policy';
import { useVault } from '../vault/session';
import {
  addPasskeyToSession,
  needsFreshSession,
  PasskeyAlreadyRegisteredError,
  type UnlockedVaultSession,
} from '../vault/unlock';
import { PAIRING_COPY, useCountdown, usePairingCode, useScrubbedHash } from './pairing-ui';

const COPY = {
  invalidTitle: "This link isn't a YOZZ device pairing link",
  invalidBody:
    "Part of it is missing or damaged. Start a new code on the device where you're already logged in.",
  alreadyLoggedInTitle: 'Already logged in',
  alreadyLoggedInLead: "You're already logged in here as ",
  alreadyLoggedInTail: '. Log out first if you want to link a different account.',
  openApp: 'Open YOZZ',
  backToLogin: 'Back to logging in',
  dirATitle: 'Confirm on your other device',
  dirADescription: 'Check that your other device shows this code, then approve there.',
  dirBTitle: 'Link with another device',
  dirBDescription:
    "Scan this code with a device where you're already logged in to YOZZ, or copy the link and open it there.",
  dirBCodeNote: 'Check that your other device shows this same code before approving.',
  dirBQrLabel: 'QR code to approve logging in on this browser',
  connecting: 'Connecting…',
  signingIn: 'Logging in…',
  deniedTitle: 'Approval was denied',
  deniedBody: 'The other device denied this pairing request.',
  expiredTitle: 'This code expired',
  expiredDirABody:
    'Pairing links work once and expire after 3 minutes. Start a new one on your other device.',
  expiredDirBBody: 'Pairing codes expire after 3 minutes.',
  startNewCode: 'Start a new code',
  savePasskeyBody: 'Save a passkey on this device so you can log in directly next time.',
  savePasskeyUnknownNote:
    'This browser does not report whether a passkey can unlock your saved addresses. You can still try, or skip and open your inbox.',
  savePasskey: 'Save passkey',
  savingPasskey: 'Waiting for your authenticator…',
  skip: 'Skip',
  continueToInbox: 'Continue to inbox',
  passkeyAlreadyRegistered:
    "A passkey for this account is already in this device's password manager, so a second one was not saved. You're logged in here now.",
  passkeyWindowPassed:
    "You're logged in, but the window to add a passkey here has passed. You can add one later in Settings → Account.",
  passkeyCancelled: 'Passkey prompt was cancelled. Try again, or skip to open your inbox.',
  nonPrfBody:
    'This browser cannot save a passkey for YOZZ. You will stay logged in while you use it (up to 7 days of inactivity, or until you log out, remove a passkey, or switch to a password), and you can link again from another device when needed.',
  copyFailed: "Couldn't copy the link. Try again.",
} as const;

type InitialMode =
  | { readonly kind: 'dir-a'; readonly pairingId: string }
  | { readonly kind: 'dir-b' }
  | { readonly kind: 'invalid' };

const classifyHash = (rawHash: string): InitialMode => {
  const trimmed = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (trimmed === '') return { kind: 'dir-b' };
  const pairingId = parsePairFragment(trimmed);
  if (pairingId === null) return { kind: 'invalid' };
  return { kind: 'dir-a', pairingId };
};

type ActiveSlot = {
  readonly direction: 'from-unlocked' | 'from-new-device';
  readonly pairingId: string;
  readonly pollToken: string;
  readonly keyPair: PairingKeyPair;
  /** Local deadline derived from `Date.now() + expiresInMs`, immune to client/server clock skew. */
  readonly localExpiresAt: number;
};

type PairStage =
  | { readonly kind: 'initializing' }
  | { readonly kind: 'waiting'; readonly slot: ActiveSlot }
  | { readonly kind: 'redeeming'; readonly slot: ActiveSlot }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'error'; readonly failure: ScreenFailure }
  | { readonly kind: 'final'; readonly session: UnlockedVaultSession };

type FinalOutcome = 'ready' | 'already-registered' | 'stale-session';

/**
 * `/pair`: new-device side of cross-device QR pairing.
 * - With `#<pairingId>` → Direction A (claims the unlocked device's slot, displays `XXXX-XXXX`).
 * - Without a fragment → Direction B (creates an anonymous slot, displays QR + `XXXX-XXXX`).
 */
export const Pair = ({ initialHash }: { readonly initialHash?: string }) => {
  const navigate = useNavigate();
  const routerHash = useLocation({ select: location => location.hash });
  const { rawHash, revision: hashRevision } = useScrubbedHash(routerHash, initialHash);
  const initialMode = useMemo(() => classifyHash(rawHash), [rawHash]);
  const { session, isResuming, setSession } = useVault();
  const { watchSession } = useMail();

  const [attempt, setAttempt] = useState(0);
  const [stage, setStage] = useState<PairStage>({ kind: 'initializing' });
  const [pollError, setPollError] = useState<ScreenFailure | null>(null);
  const [isCopied, setIsCopied] = useState(false);
  const [prf, setPrf] = useState<PrfCapability | null>(null);
  const [finalOutcome, setFinalOutcome] = useState<FinalOutcome>('ready');
  const [isSavingPasskey, setIsSavingPasskey] = useState(false);
  const [passkeyStatus, setPasskeyStatus] = useState<string | null>(null);
  const [passkeyFailure, setPasskeyFailure] = useState<ScreenFailure | null>(null);

  const isMountedRef = useRef(true);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const activeRedeemIdRef = useRef<string | null>(null);
  const boundaryPollRef = useRef<(() => void) | null>(null);
  const boundaryPolledForRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  // Deduplicate one-shot init/redeem across React StrictMode's double-invoke in dev.
  const initPromiseRef = useRef<{
    readonly key: string;
    readonly promise: Promise<ActiveSlot>;
  } | null>(null);
  const redeemPromiseRef = useRef<{
    readonly pairingId: string;
    readonly promise: Promise<UnlockedVaultSession | null>;
  } | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset in-flight pairing state if a new fragment arrives while already mounted on `/pair`.
  const lastResetRevisionRef = useRef(hashRevision);
  useEffect(() => {
    if (hashRevision === lastResetRevisionRef.current) return;
    lastResetRevisionRef.current = hashRevision;
    initPromiseRef.current = null;
    redeemPromiseRef.current = null;
    activeRedeemIdRef.current = null;
    boundaryPolledForRef.current = null;
    setStage({ kind: 'initializing' });
    setPollError(null);
    setIsCopied(false);
    setFinalOutcome('ready');
    setIsSavingPasskey(false);
    setPasskeyStatus(null);
    setPasskeyFailure(null);
  }, [hashRevision]);

  useEffect(() => {
    let isCancelled = false;
    void (async () => {
      try {
        const cap = await checkPasskeyPrfCapability();
        if (!isCancelled) setPrf(cap);
      } catch {
        if (!isCancelled) setPrf('unknown');
      }
    })();
    return () => {
      isCancelled = true;
    };
  }, []);

  const shouldRunPairing =
    !isResuming && session === null && initialMode.kind !== 'invalid' && stage.kind !== 'final';

  useEffect(() => {
    if (!shouldRunPairing) return;

    let isCancelled = false;
    setStage({ kind: 'initializing' });
    setPollError(null);
    setIsCopied(false);

    const initKey = `${hashRevision}:${attempt}`;
    if (initPromiseRef.current?.key !== initKey) {
      const promise = (async (): Promise<ActiveSlot> => {
        const keyPair = await generatePairingKeyPair();
        if (initialMode.kind === 'dir-a') {
          const claimed = await pairingApi.claimPairing({
            pairingId: initialMode.pairingId,
            devicePublicKey: keyPair.publicKey,
          });
          return {
            direction: 'from-unlocked',
            pairingId: initialMode.pairingId,
            pollToken: claimed.pollToken,
            keyPair,
            localExpiresAt: Date.now() + claimed.expiresInMs,
          };
        }
        const created = await pairingApi.createAnonymousPairing(keyPair.publicKey);
        return {
          direction: 'from-new-device',
          pairingId: created.pairingId,
          pollToken: created.pollToken,
          keyPair,
          localExpiresAt: Date.now() + created.expiresInMs,
        };
      })();
      initPromiseRef.current = { key: initKey, promise };
    }

    const activeInit = initPromiseRef.current.promise;
    void activeInit.then(
      slot => {
        if (!isCancelled) setStage({ kind: 'waiting', slot });
      },
      cause => {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          setStage({ kind: 'expired' });
          return;
        }
        setStage({ kind: 'error', failure: vaultFailureOf(cause) });
      },
    );

    return () => {
      isCancelled = true;
    };
  }, [attempt, hashRevision, initialMode, shouldRunPairing]);

  const waitingSlot = stage.kind === 'waiting' ? stage.slot : null;
  const remainingMs = useCountdown(waitingSlot?.localExpiresAt ?? null);

  useEffect(() => {
    if (waitingSlot === null) {
      boundaryPollRef.current = null;
      return;
    }
    let isCancelled = false;
    let isSettled = false;
    let inFlight = false;
    let pendingBoundaryPoll = false;

    const poll = async () => {
      if (isCancelled || isSettled) return;
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await pairingApi.pollPairing({
          pairingId: waitingSlot.pairingId,
          pollToken: waitingSlot.pollToken,
        });
        if (isCancelled) return;
        setPollError(null);
        if (res.status === 'approved') {
          isSettled = true;
          window.clearInterval(timer);
          setStage({ kind: 'redeeming', slot: waitingSlot });
        } else if (res.status === 'rejected') {
          isSettled = true;
          window.clearInterval(timer);
          setStage({ kind: 'rejected' });
        }
      } catch (cause) {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          isSettled = true;
          window.clearInterval(timer);
          setStage({ kind: 'expired' });
          return;
        }
        setPollError(vaultFailureOf(cause));
      } finally {
        inFlight = false;
        if (pendingBoundaryPoll && !isCancelled && !isSettled) {
          pendingBoundaryPoll = false;
          void poll();
        }
      }
    };

    // Never declare expired purely from local time: trigger one authoritative boundary poll when
    // the local countdown hits 0 so an approval right before the 3-minute cutoff still redeems.
    boundaryPollRef.current = () => {
      if (isCancelled || isSettled) return;
      if (inFlight) {
        pendingBoundaryPoll = true;
        return;
      }
      void poll();
    };

    const timer = window.setInterval(() => void poll(), PAIRING_POLL_INTERVAL_MS);
    return () => {
      isCancelled = true;
      boundaryPollRef.current = null;
      window.clearInterval(timer);
    };
  }, [waitingSlot]);

  useEffect(() => {
    if (waitingSlot === null) {
      boundaryPolledForRef.current = null;
      return;
    }
    if (remainingMs === 0 && boundaryPolledForRef.current !== waitingSlot.pairingId) {
      boundaryPolledForRef.current = waitingSlot.pairingId;
      boundaryPollRef.current?.();
    }
  }, [waitingSlot, remainingMs]);

  const redeemingSlot = stage.kind === 'redeeming' ? stage.slot : null;
  useEffect(() => {
    if (redeemingSlot === null) return;
    if (sessionRef.current !== null) return;
    let isCancelled = false;
    activeRedeemIdRef.current = redeemingSlot.pairingId;

    if (redeemPromiseRef.current?.pairingId !== redeemingSlot.pairingId) {
      const pairingId = redeemingSlot.pairingId;
      redeemPromiseRef.current = {
        pairingId,
        promise: completeDevicePairing({
          pairingId,
          pollToken: redeemingSlot.pollToken,
          keyPair: redeemingSlot.keyPair,
          shouldPersist: () =>
            isMountedRef.current &&
            sessionRef.current === null &&
            activeRedeemIdRef.current === pairingId,
        }),
      };
    }

    void redeemPromiseRef.current.promise.then(
      paired => {
        if (isCancelled || paired === null) return;
        setSession(paired, { hasPersistedKeys: true });
        if (paired.mode === 'password') {
          void navigate({
            to: '/m/$view',
            params: { view: 'unified' },
            search: previous => previous,
            replace: true,
          });
          return;
        }
        setStage({ kind: 'final', session: paired });
      },
      cause => {
        if (isCancelled) return;
        if (cause instanceof VaultApiError && cause.code === 'NOT_FOUND') {
          setStage({ kind: 'expired' });
          return;
        }
        setStage({ kind: 'error', failure: vaultFailureOf(cause) });
      },
    );

    return () => {
      isCancelled = true;
    };
  }, [redeemingSlot, navigate, setSession]);

  const code = usePairingCode(waitingSlot?.keyPair.publicKey ?? null);

  const openInbox = () =>
    navigate({
      to: '/m/$view',
      params: { view: 'unified' },
      search: previous => previous,
      replace: true,
    });

  // Final Step on a newly paired passkey session takes precedence over the "already logged in" guard.
  if (stage.kind === 'final') {
    const pairedSession = stage.session;
    const finalBody = (() => {
      if (prf === 'unsupported') {
        return (
          <div className="space-y-6">
            <p className={authProseClass}>{COPY.nonPrfBody}</p>
            <Button variant="primary" className={authActionClass} onClick={() => void openInbox()}>
              {COPY.continueToInbox}
            </Button>
          </div>
        );
      }
      if (finalOutcome === 'already-registered') {
        return (
          <div className="space-y-6">
            <p role="status" aria-live="polite" className={authProseClass}>
              {COPY.passkeyAlreadyRegistered}
            </p>
            <Button variant="primary" className={authActionClass} onClick={() => void openInbox()}>
              {COPY.continueToInbox}
            </Button>
          </div>
        );
      }
      if (finalOutcome === 'stale-session') {
        return (
          <div className="space-y-6">
            <p role="status" aria-live="polite" className={authProseClass}>
              {COPY.passkeyWindowPassed}
            </p>
            <Button variant="primary" className={authActionClass} onClick={() => void openInbox()}>
              {COPY.continueToInbox}
            </Button>
          </div>
        );
      }
      return (
        <div className="space-y-6">
          <p className={authProseClass}>{COPY.savePasskeyBody}</p>
          {prf === 'unknown' && (
            <p className="text-2xs leading-relaxed text-paper-faint">
              {COPY.savePasskeyUnknownNote}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              className={authActionClass}
              disabled={isSavingPasskey || prf === null}
              onClick={() => {
                const isCurrent = watchSession();
                setIsSavingPasskey(true);
                setPasskeyStatus(null);
                setPasskeyFailure(null);
                void (async () => {
                  try {
                    const added = await addPasskeyToSession({
                      currentSession: pairedSession,
                      isCurrent,
                    });
                    if (added.outcome !== 'added' || !isCurrent()) return;
                    void openInbox();
                  } catch (err) {
                    if (!isCurrent()) return;
                    if (err instanceof PasskeyAlreadyRegisteredError) {
                      setFinalOutcome('already-registered');
                      return;
                    }
                    if (needsFreshSession(err)) {
                      setFinalOutcome('stale-session');
                      return;
                    }
                    if (isPasskeyCancelled(err)) {
                      setPasskeyStatus(COPY.passkeyCancelled);
                      return;
                    }
                    setPasskeyFailure(vaultFailureOf(err));
                  } finally {
                    setIsSavingPasskey(false);
                  }
                })();
              }}
            >
              {isSavingPasskey ? COPY.savingPasskey : COPY.savePasskey}
            </Button>
            <Button
              variant="secondary"
              className={authActionClass}
              disabled={isSavingPasskey}
              onClick={() => void openInbox()}
            >
              {COPY.skip}
            </Button>
          </div>
          {passkeyStatus !== null && (
            <p role="status" aria-live="polite" className="text-base text-paper-dim">
              {passkeyStatus}
            </p>
          )}
          {passkeyFailure !== null && (
            <p role="alert" className="text-base text-danger">
              {passkeyFailure.message}
              {passkeyFailure.isReportable && <ReportProblemLink isPrefixed />}
            </p>
          )}
        </div>
      );
    })();

    return (
      <AuthColumn
        title={
          <>
            Logged in as <span className="font-mono">{pairedSession.email}</span>
          </>
        }
      >
        {finalBody}
      </AuthColumn>
    );
  }

  if (initialMode.kind === 'invalid') {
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

  if (session !== null) {
    if (initialMode.kind === 'dir-b') {
      return (
        <Navigate
          to="/m/$view"
          params={{ view: 'unified' }}
          search={previous => previous}
          replace
        />
      );
    }
    return (
      <AuthColumn title={COPY.alreadyLoggedInTitle}>
        <p className={authProseClass}>
          {COPY.alreadyLoggedInLead}
          <span className="font-mono text-paper">{session.email}</span>
          {COPY.alreadyLoggedInTail}
        </p>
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

  const loginFooter = (
    <Link
      to="/login"
      search={previous => previous}
      className="inline-block text-base text-paper-dim underline decoration-rule underline-offset-4 transition-colors hover:text-paper hover:decoration-current max-sm:-my-3 max-sm:py-3"
    >
      {COPY.backToLogin}
    </Link>
  );

  if (stage.kind === 'initializing' || stage.kind === 'redeeming') {
    return (
      <AuthColumn
        title={initialMode.kind === 'dir-a' ? COPY.dirATitle : COPY.dirBTitle}
        footer={stage.kind === 'redeeming' ? undefined : loginFooter}
      >
        <p role="status" aria-live="polite" className={authProseClass}>
          {stage.kind === 'redeeming' ? COPY.signingIn : COPY.connecting}
        </p>
      </AuthColumn>
    );
  }

  if (stage.kind === 'rejected') {
    return (
      <AuthColumn title={COPY.deniedTitle} footer={loginFooter}>
        <p className={authProseClass}>{COPY.deniedBody}</p>
        {initialMode.kind === 'dir-b' && (
          <Button
            variant="secondary"
            className={cn('mt-6', authActionClass)}
            onClick={() => setAttempt(n => n + 1)}
          >
            {COPY.startNewCode}
          </Button>
        )}
      </AuthColumn>
    );
  }

  if (stage.kind === 'expired') {
    return (
      <AuthColumn title={COPY.expiredTitle} footer={loginFooter}>
        <p className={authProseClass}>
          {initialMode.kind === 'dir-a' ? COPY.expiredDirABody : COPY.expiredDirBBody}
        </p>
        {initialMode.kind === 'dir-b' && (
          <Button
            variant="secondary"
            className={cn('mt-6', authActionClass)}
            onClick={() => setAttempt(n => n + 1)}
          >
            {COPY.startNewCode}
          </Button>
        )}
      </AuthColumn>
    );
  }

  if (stage.kind === 'error') {
    return (
      <AuthColumn
        title={initialMode.kind === 'dir-a' ? COPY.dirATitle : COPY.dirBTitle}
        footer={loginFooter}
      >
        <p role="alert" className="text-base text-danger">
          {stage.failure.message}
          {stage.failure.isReportable && <ReportProblemLink isPrefixed />}
        </p>
        {initialMode.kind === 'dir-b' && (
          <Button
            variant="secondary"
            className={cn('mt-6', authActionClass)}
            onClick={() => setAttempt(n => n + 1)}
          >
            {COPY.startNewCode}
          </Button>
        )}
      </AuthColumn>
    );
  }

  const slot = stage.slot;
  const approveUrl =
    slot.direction === 'from-new-device'
      ? pairApproveLinkUrl(window.location.origin, slot.pairingId, slot.keyPair.publicKey)
      : null;

  const copyApproveLink = async () => {
    if (approveUrl === null) return;
    try {
      await navigator.clipboard.writeText(approveUrl);
      setIsCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setIsCopied(false), 2000);
    } catch {
      setPollError({ message: COPY.copyFailed, isReportable: false });
    }
  };

  if (slot.direction === 'from-unlocked') {
    return (
      <AuthColumn title={COPY.dirATitle} description={COPY.dirADescription} footer={loginFooter}>
        <section>
          <h2 className={authHeadingClass}>{PAIRING_COPY.codeLabel}</h2>
          <p className="mt-3 font-mono text-[1.5rem] leading-none tracking-[0.12em] text-paper">
            {code ?? '\u00a0'}
          </p>
        </section>
        <div className="mt-6 space-y-1">
          <p className="font-mono text-2xs text-paper-faint">
            {PAIRING_COPY.worksOnce(remainingMs)}
          </p>
          <p className="text-2xs text-paper-faint">{PAIRING_COPY.reloadCancels}</p>
        </div>
        {pollError !== null && (
          <p role="alert" className="mt-4 text-base text-danger">
            {pollError.message}
            {pollError.isReportable && <ReportProblemLink isPrefixed />}
          </p>
        )}
      </AuthColumn>
    );
  }

  return (
    <AuthColumn title={COPY.dirBTitle} description={COPY.dirBDescription} footer={loginFooter}>
      {approveUrl !== null && (
        <div>
          <QrCode value={approveUrl} label={COPY.dirBQrLabel} />
        </div>
      )}

      <section className="mt-6">
        <h2 className={authHeadingClass}>{PAIRING_COPY.codeLabel}</h2>
        <p className="mt-3 font-mono text-[1.5rem] leading-none tracking-[0.12em] text-paper">
          {code ?? '\u00a0'}
        </p>
        <p className={cn('mt-3', authProseClass)}>{COPY.dirBCodeNote}</p>
      </section>

      <div className="mt-6">
        <Button
          variant="secondary"
          className={authActionClass}
          onClick={() => void copyApproveLink()}
        >
          {isCopied ? PAIRING_COPY.copied : PAIRING_COPY.copyLink}
        </Button>
      </div>

      <div className="mt-6 space-y-1">
        <p className="font-mono text-2xs text-paper-faint">{PAIRING_COPY.worksOnce(remainingMs)}</p>
        <p className="text-2xs text-paper-faint">{PAIRING_COPY.reloadStartsNew}</p>
      </div>

      {pollError !== null && (
        <p role="alert" className="mt-4 text-base text-danger">
          {pollError.message}
          {pollError.isReportable && <ReportProblemLink isPrefixed />}
        </p>
      )}
    </AuthColumn>
  );
};
