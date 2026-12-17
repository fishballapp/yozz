import { Link, Navigate, useLocation, useNavigate } from '@tanstack/react-router';
import { generatePairingKeyPair, type PairingKeyPair } from '@yozz.app/vault';
import { cn } from 'cn';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { useMail } from '../store/MailProvider';
import { Button } from '../ui/Button';
import { StatusText } from '../ui/PageSection';
import { QrCode } from '../ui/QrCode';
import { AuthColumn, authActionClass, authProseClass } from '../vault/AuthColumn';
import { pairingApi } from '../vault/api';
import {
  completeDevicePairing,
  PAIRING_POLL_INTERVAL_MS,
  pairApproveLinkUrl,
  parsePairFragment,
} from '../vault/pairing';
import type { PrfCapability } from '../vault/passkey-prf';
import { isPasskeyCancelled, type ScreenFailure, vaultFailureOf } from '../vault/screen-policy';
import { useVault } from '../vault/session';
import {
  addPasskeyToSession,
  needsFreshSession,
  PasskeyAlreadyRegisteredError,
  type UnlockedVaultSession,
} from '../vault/unlock';
import {
  AppReturnLink,
  AuthScreen,
  isNotFoundError,
  PAIRING_COPY,
  PairingCodeBlock,
  PairingCountdown,
  PairingError,
  useCopyText,
  usePairingCode,
  usePairingPoller,
  usePrfCapability,
  useScrubbedHash,
} from './pairing-ui';

/**
 * What the URL asks for. `claim` came from an unlocked device's QR code or link, so this browser
 * claims that device's slot; with no fragment, `offer` makes a slot for an unlocked device to approve.
 */
type PairingMode = { kind: 'claim'; pairingId: string } | { kind: 'offer' } | { kind: 'invalid' };

type PairingSlot = {
  pairingId: string;
  pollToken: string;
  keyPair: PairingKeyPair;
  /** By this device's clock, from how long the server gave it, so no skew between the two matters. */
  expiresAt: number;
};

type PairStage =
  | { kind: 'initializing' }
  | { kind: 'rejected' }
  | { kind: 'expired' }
  | { kind: 'waiting'; slot: PairingSlot }
  | { kind: 'redeeming'; slot: PairingSlot }
  | { kind: 'error'; failure: ScreenFailure }
  | { kind: 'final'; session: UnlockedVaultSession };

const pairingModeOf = (rawHash: string): PairingMode => {
  const fragment = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (fragment === '') return { kind: 'offer' };
  const pairingId = parsePairFragment(fragment);
  return pairingId ? { kind: 'claim', pairingId } : { kind: 'invalid' };
};

const failedStageOf = (cause: unknown): PairStage =>
  isNotFoundError(cause) ? { kind: 'expired' } : { kind: 'error', failure: vaultFailureOf(cause) };

const openSlot = async (mode: PairingMode): Promise<PairingSlot> => {
  const keyPair = await generatePairingKeyPair();
  if (mode.kind === 'claim') {
    const { pairingId } = mode;
    const { pollToken, expiresInMs } = await pairingApi.claimPairing({
      pairingId,
      devicePublicKey: keyPair.publicKey,
    });
    return { pairingId, pollToken, keyPair, expiresAt: Date.now() + expiresInMs };
  }
  const { pairingId, pollToken, expiresInMs } = await pairingApi.createAnonymousPairing(
    keyPair.publicKey,
  );
  return { pairingId, pollToken, keyPair, expiresAt: Date.now() + expiresInMs };
};

type KeyedPromise<Key, Value> = { key: Key; promise: Promise<Value> };

/** A slot is claimed and redeemed once, though StrictMode runs the effect that asks for it twice. */
const oncePerKey = <Key, Value>(
  ref: RefObject<KeyedPromise<Key, Value> | null>,
  key: Key,
  start: () => Promise<Value>,
): Promise<Value> => {
  if (ref.current?.key !== key) ref.current = { key, promise: start() };
  return ref.current.promise;
};

/** `/pair`: the new device's side of linking a browser to one that is already logged in. */
export const Pair = ({ initialHash }: { readonly initialHash?: string }) => {
  const routerHash = useLocation({ select: location => location.hash });
  const { rawHash, revision } = useScrubbedHash(routerHash, initialHash);
  const mode = useMemo(() => pairingModeOf(rawHash), [rawHash]);
  const prfCapability = usePrfCapability();
  // Keyed, so a new link opened on this page starts over.
  return <PairFlow key={revision} mode={mode} prfCapability={prfCapability} />;
};

const PairFlow = ({
  mode,
  prfCapability,
}: {
  mode: PairingMode;
  prfCapability: PrfCapability | null;
}) => {
  const navigate = useNavigate();
  const { session, isResuming, setSession } = useVault();
  const [attempt, setAttempt] = useState(0);
  const [stage, setStage] = useState<PairStage>({ kind: 'initializing' });
  const [pollError, setPollError] = useState<ScreenFailure | null>(null);

  const openedSlotRef = useRef<KeyedPromise<number, PairingSlot> | null>(null);
  const redeemedRef = useRef<KeyedPromise<string, UnlockedVaultSession | null> | null>(null);
  /** What a redeem in flight asks before it writes keys to this device. */
  const liveRef = useRef({ isMounted: true, session, redeemingId: null as string | null });
  liveRef.current.session = session;
  useEffect(() => {
    liveRef.current.isMounted = true;
    return () => {
      liveRef.current.isMounted = false;
    };
  }, []);

  const waitingSlot = stage.kind === 'waiting' ? stage.slot : null;
  const approveUrl =
    waitingSlot !== null && mode.kind === 'offer'
      ? pairApproveLinkUrl(
          window.location.origin,
          waitingSlot.pairingId,
          waitingSlot.keyPair.publicKey,
        )
      : null;
  const { isCopied, copy, resetCopied } = useCopyText(approveUrl, () =>
    setPollError({ message: "Couldn't copy the link. Try again.", isReportable: false }),
  );
  const resetCopiedRef = useRef(resetCopied);
  resetCopiedRef.current = resetCopied;

  const needsSlot =
    !isResuming && session === null && mode.kind !== 'invalid' && stage.kind !== 'final';
  useEffect(() => {
    if (!needsSlot) return;
    let isCancelled = false;
    setStage({ kind: 'initializing' });
    setPollError(null);
    resetCopiedRef.current();
    void oncePerKey(openedSlotRef, attempt, () => openSlot(mode)).then(
      slot => {
        if (!isCancelled) setStage({ kind: 'waiting', slot });
      },
      cause => {
        if (!isCancelled) setStage(failedStageOf(cause));
      },
    );
    return () => {
      isCancelled = true;
    };
  }, [attempt, mode, needsSlot]);

  const { remainingMs } = usePairingPoller(
    waitingSlot?.pairingId ?? null,
    waitingSlot?.expiresAt ?? null,
    PAIRING_POLL_INTERVAL_MS,
    async (_isBoundary, isCurrent) => {
      if (waitingSlot === null) return 'stop';
      const { pairingId, pollToken } = waitingSlot;
      try {
        const { status } = await pairingApi.pollPairing({ pairingId, pollToken });
        if (!isCurrent()) return 'stop';
        setPollError(null);
        if (status === 'approved') {
          setStage({ kind: 'redeeming', slot: waitingSlot });
          return 'stop';
        }
        if (status === 'rejected') {
          setStage({ kind: 'rejected' });
          return 'stop';
        }
      } catch (cause) {
        if (!isCurrent()) return 'stop';
        if (isNotFoundError(cause)) {
          setStage({ kind: 'expired' });
          return 'stop';
        }
        setPollError(vaultFailureOf(cause));
      }
      return 'continue';
    },
  );

  const openInbox = () =>
    navigate({
      to: '/m/$view',
      params: { view: 'unified' },
      search: previous => previous,
      replace: true,
    });
  const openInboxRef = useRef(openInbox);
  openInboxRef.current = openInbox;

  const redeemingSlot = stage.kind === 'redeeming' ? stage.slot : null;
  useEffect(() => {
    if (redeemingSlot === null || liveRef.current.session !== null) return;
    let isCancelled = false;
    const { pairingId, pollToken, keyPair } = redeemingSlot;
    liveRef.current.redeemingId = pairingId;
    const redeemed = oncePerKey(redeemedRef, pairingId, () =>
      completeDevicePairing({
        pairingId,
        pollToken,
        keyPair,
        shouldPersist: () => {
          const { isMounted, session: currentSession, redeemingId } = liveRef.current;
          return isMounted && currentSession === null && redeemingId === pairingId;
        },
      }),
    );
    void redeemed.then(
      paired => {
        if (isCancelled || paired === null) return;
        setSession(paired, { hasPersistedKeys: true });
        if (paired.mode === 'password') {
          void openInboxRef.current();
        } else {
          setStage({ kind: 'final', session: paired });
        }
      },
      cause => {
        if (!isCancelled) setStage(failedStageOf(cause));
      },
    );
    return () => {
      isCancelled = true;
    };
  }, [redeemingSlot, setSession]);

  const code = usePairingCode(waitingSlot?.keyPair.publicKey ?? null);

  // Before the check for a session: a browser just paired by passkey has one, and one more step.
  if (stage.kind === 'final') {
    return (
      <PairFinalStep
        session={stage.session}
        prfCapability={prfCapability}
        onOpenInbox={openInbox}
      />
    );
  }
  if (mode.kind === 'invalid') {
    return (
      <AuthScreen
        title="This link isn't a YOZZ device pairing link"
        body="Part of it is missing or damaged. Start a new code on the device where you're already logged in."
        action={<AppReturnLink isSignedIn={session !== null} />}
      />
    );
  }
  if (isResuming) return null;
  if (session !== null) {
    if (mode.kind === 'offer') {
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
      <AuthScreen
        title="Already logged in"
        body={
          <>
            You're already logged in here as{' '}
            <span className="font-mono text-paper">{session.email}</span>. Log out first if you want
            to link a different account.
          </>
        }
        action={<AppReturnLink isSignedIn />}
      />
    );
  }

  const isClaiming = mode.kind === 'claim';
  const title = isClaiming ? 'Confirm on your other device' : 'Link with another device';
  const loginLink = (
    <Link
      to="/login"
      search={previous => previous}
      className="inline-block text-base text-paper-dim underline decoration-rule underline-offset-4 transition-colors hover:text-paper hover:decoration-current max-sm:-my-3 max-sm:py-3"
    >
      Back to logging in
    </Link>
  );
  // A claimed slot is the other device's to start again.
  const restartButton = !isClaiming && (
    <Button
      variant="secondary"
      className={cn('mt-6', authActionClass)}
      onClick={() => setAttempt(current => current + 1)}
    >
      Start a new code
    </Button>
  );

  if (stage.kind === 'initializing') {
    return <AuthScreen title={title} body="Connecting…" isStatus footer={loginLink} />;
  }
  if (stage.kind === 'redeeming') {
    return <AuthScreen title={title} body="Logging in…" isStatus />;
  }
  if (stage.kind === 'rejected') {
    return (
      <AuthScreen
        title="Approval was denied"
        body="The other device denied this pairing request."
        action={restartButton}
        footer={loginLink}
      />
    );
  }
  if (stage.kind === 'expired') {
    return (
      <AuthScreen
        title="This code expired"
        body={
          isClaiming
            ? 'Pairing links work once and expire after 3 minutes. Start a new one on your other device.'
            : 'Pairing codes expire after 3 minutes.'
        }
        action={restartButton}
        footer={loginLink}
      />
    );
  }
  if (stage.kind === 'error') {
    return (
      <AuthScreen
        title={title}
        action={
          <>
            <PairingError className="" {...stage.failure} />
            {restartButton}
          </>
        }
        footer={loginLink}
      />
    );
  }

  const description = isClaiming
    ? 'Check that your other device shows this code, then approve there.'
    : "Scan this code with a device where you're already logged in to YOZZ, or copy the link and open it there.";
  const codeNote = approveUrl
    ? 'Check that your other device shows this same code before approving.'
    : undefined;
  return (
    <AuthColumn title={title} description={description} footer={loginLink}>
      {approveUrl && (
        <div>
          <QrCode value={approveUrl} label="QR code to approve logging in on this browser" />
        </div>
      )}
      <PairingCodeBlock code={code} note={codeNote} className={approveUrl ? 'mt-6' : undefined} />
      {approveUrl && (
        <div className="mt-6">
          <Button variant="secondary" className={authActionClass} onClick={() => void copy()}>
            {isCopied ? PAIRING_COPY.copied : PAIRING_COPY.copyLink}
          </Button>
        </div>
      )}
      <PairingCountdown
        className="mt-6"
        remainingMs={remainingMs}
        note={isClaiming ? PAIRING_COPY.reloadCancels : PAIRING_COPY.reloadStartsNew}
      />
      {pollError && <PairingError {...pollError} />}
    </AuthColumn>
  );
};

/** Why a passkey can no longer be saved here; being logged in is done either way. */
const SETTLED_MESSAGES = {
  'already-registered':
    "A passkey for this account is already in this device's password manager, so a second one was not saved. You're logged in here now.",
  'stale-session':
    "You're logged in, but the window to add a passkey here has passed. You can add one later in Settings → Account.",
};
const UNSUPPORTED_MESSAGE =
  'This browser cannot save a passkey for YOZZ. You will stay logged in while you use it (up to 7 days of inactivity, or until you log out, remove a passkey, or switch to a password), and you can link again from another device when needed.';

/** Logged in: the one thing left is a passkey, which makes the next login possible on this device alone. */
const PairFinalStep = ({
  session,
  prfCapability,
  onOpenInbox,
}: {
  session: UnlockedVaultSession;
  prfCapability: PrfCapability | null;
  onOpenInbox: () => Promise<void>;
}) => {
  const { watchSession } = useMail();
  const [outcome, setOutcome] = useState<'ready' | 'already-registered' | 'stale-session'>('ready');
  const [isSaving, setIsSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [failure, setFailure] = useState<ScreenFailure | null>(null);
  const settledMessage =
    (prfCapability === 'unsupported' && UNSUPPORTED_MESSAGE) ||
    (outcome !== 'ready' && SETTLED_MESSAGES[outcome]) ||
    null;

  const save = async () => {
    const isCurrent = watchSession();
    setIsSaving(true);
    setStatus(null);
    setFailure(null);
    try {
      const added = await addPasskeyToSession({ currentSession: session, isCurrent });
      if (added.outcome === 'added' && isCurrent()) void onOpenInbox();
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof PasskeyAlreadyRegisteredError) {
        setOutcome('already-registered');
      } else if (needsFreshSession(error)) {
        setOutcome('stale-session');
      } else if (isPasskeyCancelled(error)) {
        setStatus('Passkey prompt was cancelled. Try again, or skip to open your inbox.');
      } else {
        setFailure(vaultFailureOf(error));
      }
    } finally {
      setIsSaving(false);
    }
  };

  const title = (
    <>
      Logged in as <span className="font-mono">{session.email}</span>
    </>
  );
  if (settledMessage !== null) {
    return (
      <AuthScreen
        title={title}
        body={settledMessage}
        isStatus={prfCapability !== 'unsupported'}
        action={
          <Button
            variant="primary"
            className={cn('mt-6', authActionClass)}
            onClick={() => void onOpenInbox()}
          >
            Continue to inbox
          </Button>
        }
      />
    );
  }
  return (
    <AuthColumn title={title}>
      <div className="space-y-6">
        <p className={authProseClass}>
          Save a passkey on this device so you can log in directly next time.
        </p>
        {prfCapability === 'unknown' && (
          <p className="text-2xs leading-relaxed text-paper-faint">
            This browser does not report whether a passkey can unlock your saved addresses. You can
            still try, or skip and open your inbox.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            className={authActionClass}
            disabled={isSaving || prfCapability === null}
            onClick={() => void save()}
          >
            {isSaving ? 'Waiting for your authenticator…' : 'Save passkey'}
          </Button>
          <Button
            variant="secondary"
            className={authActionClass}
            disabled={isSaving}
            onClick={() => void onOpenInbox()}
          >
            Skip
          </Button>
        </div>
        <StatusText>{status}</StatusText>
        {failure && <PairingError className="" {...failure} />}
      </div>
    </AuthColumn>
  );
};
