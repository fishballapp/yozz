import { Link } from '@tanstack/react-router';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { pairingCode } from '@yozz.app/vault';
import { cn } from 'cn';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { Button, buttonClass } from '../ui/Button';
import { Alert, Callout, proseClass, StatusText } from '../ui/PageSection';
import { AuthColumn, authActionClass, authHeadingClass, authProseClass } from '../vault/AuthColumn';
import { formatCountdown, scrubLocationHash } from '../vault/pairing';
import { checkPasskeyPrfCapability, type PrfCapability } from '../vault/passkey-prf';

export const PAIRING_COPY = {
  codeLabel: 'Pairing code',
  account: 'Account',
  grantsLabel: 'What approving allows',
  grantsLead: 'That browser can read, triage, draft and send your mail through YOZZ',
  grantsTail:
    ' while it is used, up to 7 days of inactivity, or until you log out on that browser or change how you log in.',
  grantsCaveat:
    'Logging out there, or changing your password, switching login modes, or removing a passkey, stops it from then on. It cannot take back what it has already read.',
  approve: 'Approve',
  approving: 'Approving…',
  deny: 'Deny',
  denying: 'Denying…',
  cancel: 'Cancel',
  copyLink: 'Copy link',
  copied: 'Copied',
  approved: 'Approved. The other browser takes it from here.',
  denied: 'Denied. The other browser was not logged in.',
  worksOnce: (ms: number) => `Works once · expires in ${formatCountdown(ms)}`,
  reloadCancels: 'Keep this tab open. Reloading cancels this code.',
  reloadStartsNew: 'Keep this tab open. Reloading starts a new code.',
} as const;

const withoutHash = (fragment: string) => (fragment.startsWith('#') ? fragment.slice(1) : fragment);

export const isNotFoundError = (cause: unknown) =>
  cause instanceof VaultApiError && cause.code === 'NOT_FOUND';

/** What `load` answers for `key`; `null` until it does, and again as soon as the key changes. */
const useLoadedValue = <Key, Value>(
  key: Key | null,
  load: (key: Key) => Promise<Value>,
): Value | null => {
  const [loaded, setLoaded] = useState<{ key: Key; value: Value } | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (key === null) return;
    let isCancelled = false;
    void loadRef.current(key).then(value => {
      if (!isCancelled) setLoaded({ key, value });
    });
    return () => {
      isCancelled = true;
    };
  }, [key]);
  return key !== null && loaded?.key === key ? loaded.value : null;
};

/**
 * Whether this browser can offer a passkey for the vault, from a probe. `null` until it answers, and
 * `unknown` still offers one.
 */
export const usePrfCapability = (isEnabled = true): PrfCapability | null =>
  useLoadedValue(isEnabled ? true : null, () =>
    checkPasskeyPrfCapability().catch(() => 'unknown' as const),
  );

/** The 40-bit code (`XXXX-XXXX`) both devices derive from the new one's X25519 public key. */
export const usePairingCode = (publicKey: string | null) => useLoadedValue(publicKey, pairingCode);

export const useCountdown = (expiresAt: number | null): number => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expiresAt === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return expiresAt === null ? 0 : Math.max(0, expiresAt - now);
};

/**
 * Polls for `key` every `intervalMs`, one request at a time. Local time alone never declares a
 * pairing expired: reaching 0 asks the server once more (`isBoundary`), so an approval right before
 * the cutoff still counts.
 *
 * `poll` checks `isCurrent` after its request and writes nothing once it is false: the key changed,
 * the screen closed, or `stopPolling` was called. A caller that settles the pairing itself calls
 * `stopPolling` before it says so, as an answer can land before React renders the key away.
 */
export const usePairingPoller = (
  key: string | null,
  expiresAt: number | null,
  intervalMs: number | undefined,
  poll: (isBoundary: boolean, isCurrent: () => boolean) => Promise<'continue' | 'retry' | 'stop'>,
): { readonly remainingMs: number; readonly stopPolling: () => void } => {
  const remainingMs = useCountdown(expiresAt);
  const pollRef = useRef(poll);
  pollRef.current = poll;
  const pollAtBoundaryRef = useRef<(() => void) | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  /** The key whose boundary poll has been asked for. */
  const boundaryKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (key === null) return;
    let isStopped = false;
    let isInFlight = false;
    let isBoundaryQueued = false;
    let retryTimer: number | null = null;
    const clearTimers = () => {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
    const stop = () => {
      isStopped = true;
      clearTimers();
    };
    const isCurrent = () => !isStopped;
    const run = async (isBoundary: boolean) => {
      if (isStopped) return;
      if (isInFlight) {
        if (isBoundary) isBoundaryQueued = true;
        return;
      }
      isInFlight = true;
      try {
        const outcome = await pollRef.current(isBoundary, isCurrent);
        if (isStopped) return;
        if (outcome === 'stop') return stop();
        if (outcome === 'retry') retryTimer = window.setTimeout(() => void run(true), 1000);
      } finally {
        isInFlight = false;
        if (isBoundaryQueued && !isStopped) {
          isBoundaryQueued = false;
          void run(true);
        }
      }
    };
    pollAtBoundaryRef.current = () => void run(true);
    stopRef.current = stop;
    const pollTimer =
      intervalMs === undefined ? null : window.setInterval(() => void run(false), intervalMs);
    return () => {
      pollAtBoundaryRef.current = null;
      stopRef.current = null;
      stop();
    };
  }, [key, intervalMs]);

  useEffect(() => {
    if (key === null || remainingMs > 0) {
      boundaryKeyRef.current = null;
      return;
    }
    if (boundaryKeyRef.current !== key) {
      boundaryKeyRef.current = key;
      pollAtBoundaryRef.current?.();
    }
  }, [key, remainingMs]);

  return { remainingMs, stopPolling: () => stopRef.current?.() };
};

export const useCopyText = (text: string | null, onError: () => void) => {
  const [isCopied, setIsCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    },
    [],
  );
  const copy = async () => {
    if (text === null) return;
    try {
      await navigator.clipboard.writeText(text);
      setIsCopied(true);
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => setIsCopied(false), 2000);
    } catch {
      onError();
    }
  };
  return { isCopied, copy, resetCopied: () => setIsCopied(false) };
};

/**
 * The fragment of a pairing link, taken on mount and whenever a hash-only navigation brings another,
 * and scrubbed from the URL at once so the secret in it never sits in the address bar or history.
 */
export const useScrubbedHash = (routerHash: string, initialHash?: string) => {
  const [captured, setCaptured] = useState(() => ({
    rawHash: withoutHash(
      initialHash ?? (routerHash || (typeof window === 'undefined' ? '' : window.location.hash)),
    ),
    revision: 0,
  }));
  const lastHashRef = useRef(captured.rawHash);
  const captureRef = useRef((rawHash: string) => {
    lastHashRef.current = rawHash;
    scrubLocationHash();
    setCaptured(current => ({ rawHash, revision: current.revision + 1 }));
  });
  useEffect(() => {
    scrubLocationHash();
    const onHashChange = () => {
      const rawHash = withoutHash(window.location.hash);
      if (rawHash !== '') captureRef.current(rawHash);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  useEffect(() => {
    const rawHash = withoutHash(routerHash);
    if (rawHash === '') {
      // The router has seen the scrub, so the same link opened again counts as a new one.
      lastHashRef.current = '';
      return;
    }
    if (rawHash !== lastHashRef.current) captureRef.current(rawHash);
  }, [routerHash]);
  return captured;
};

/** A value the person checks before approving, so it wraps and is never truncated. */
export const PairingCheckedValue = ({ term, children }: { term: string; children: ReactNode }) => (
  <div className="flex flex-col gap-1 border-b border-rule-soft py-2.5 sm:flex-row sm:items-baseline sm:gap-4">
    <dt className="label-rule shrink-0 sm:w-24">{term}</dt>
    <dd className="min-w-0 flex-1 font-mono text-2xs text-paper [overflow-wrap:anywhere]">
      {children}
    </dd>
  </div>
);

/** What approving another browser lets it do, said before the buttons. */
export const PairingGrantBox = ({
  lead = PAIRING_COPY.grantsLead,
  tail = PAIRING_COPY.grantsTail,
  caveat = PAIRING_COPY.grantsCaveat,
  className,
}: {
  lead?: string;
  tail?: string;
  caveat?: string;
  className?: string;
}) => (
  <Callout label={PAIRING_COPY.grantsLabel} className={className}>
    <p className={cn('mt-2 text-paper-dim', proseClass)}>
      <span className="text-paper">{lead}</span>
      {tail} {caveat}
    </p>
  </Callout>
);

export const PairingError = ({
  message,
  isReportable = false,
  className = 'mt-4',
}: {
  message: string;
  isReportable?: boolean;
  className?: string;
}) => (
  <Alert className={className}>
    {message}
    {isReportable && <ReportProblemLink isPrefixed />}
  </Alert>
);

export const PairingCountdown = ({
  remainingMs,
  note,
  className,
}: {
  remainingMs: number;
  note?: string;
  className?: string;
}) => (
  <div className={cn('space-y-1', className)}>
    <p className="font-mono text-2xs text-paper-faint">{PAIRING_COPY.worksOnce(remainingMs)}</p>
    {note && <p className="text-2xs text-paper-faint">{note}</p>}
  </div>
);

export const PairingCodeBlock = ({
  code,
  heading,
  note,
  className,
}: {
  /** `null` while it is worked out: the line keeps its height. */
  code: string | null;
  heading?: string;
  note?: string;
  className?: string;
}) => (
  <section className={className}>
    {heading ? (
      <>
        <h4 className="text-[15px] leading-snug font-medium text-paper">{heading}</h4>
        <p className="label-rule mt-4">{PAIRING_COPY.codeLabel}</p>
      </>
    ) : (
      <h2 className={authHeadingClass}>{PAIRING_COPY.codeLabel}</h2>
    )}
    <p
      className={cn(
        heading ? 'mt-2' : 'mt-3',
        'font-mono text-[1.5rem] leading-none tracking-[0.12em] text-paper',
      )}
    >
      {code ?? '\u00a0'}
    </p>
    {note && <p className={cn('mt-3', authProseClass)}>{note}</p>}
  </section>
);

export const AppReturnLink = ({
  isSignedIn,
  clearSearch = false,
  className = 'mt-6',
}: {
  isSignedIn: boolean;
  clearSearch?: boolean;
  className?: string;
}) => (
  <Link
    to={isSignedIn ? '/m/$view' : '/login'}
    params={isSignedIn ? { view: 'unified' } : undefined}
    search={clearSearch ? {} : previous => previous}
    className={cn(buttonClass({ variant: 'secondary' }), className, authActionClass)}
  >
    {isSignedIn ? 'Open YOZZ' : 'Back to logging in'}
  </Link>
);

/** A whole page with one thing to say, and at most one thing to do about it. */
export const AuthScreen = ({
  title,
  description,
  footer,
  body,
  isStatus = false,
  action,
}: {
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  body?: ReactNode;
  isStatus?: boolean;
  action?: ReactNode;
}) => (
  <AuthColumn title={title} description={description} footer={footer}>
    {body !== undefined && (
      <p
        role={isStatus ? 'status' : undefined}
        aria-live={isStatus ? 'polite' : undefined}
        className={authProseClass}
      >
        {body}
      </p>
    )}
    {action}
  </AuthColumn>
);

/**
 * The commit point of a pairing: the code to compare, what approving allows, Approve and Deny. With a
 * `heading` it sits inside a settings section; without one it is the page.
 */
export const PairingCommitView = ({
  heading,
  publicKey,
  codeNote,
  email,
  extraRow,
  grants,
  remainingMs,
  isDisabled,
  isApproving,
  isDenying = false,
  onApprove,
  onDeny,
  answer,
  error,
}: {
  heading?: string;
  publicKey: string;
  codeNote: string;
  email: string;
  extraRow?: readonly [term: string, value: string];
  grants?: { lead: string; tail: string; caveat: string };
  remainingMs?: number;
  isDisabled: boolean;
  isApproving: boolean;
  isDenying?: boolean;
  onApprove: () => void;
  onDeny: () => void;
  answer?: { text: string; showOpenApp?: boolean } | null;
  error?: { message: string; isReportable?: boolean } | null;
}) => {
  const code = usePairingCode(publicKey);
  const isInSection = heading !== undefined;
  const spacing = isInSection ? '' : 'mt-6';
  const buttonClassName = isInSection ? undefined : authActionClass;
  const checkedRows = [...(extraRow ? [extraRow] : []), [PAIRING_COPY.account, email] as const];
  return (
    <div className={isInSection ? 'space-y-5' : undefined}>
      <PairingCodeBlock code={code} heading={heading} note={codeNote} />
      <dl className={spacing}>
        {checkedRows.map(([term, value]) => (
          <PairingCheckedValue key={term} term={term}>
            {value}
          </PairingCheckedValue>
        ))}
      </dl>
      <PairingGrantBox className={spacing} {...grants} />
      {remainingMs !== undefined && (
        <PairingCountdown remainingMs={remainingMs} className={isInSection ? undefined : 'mt-4'} />
      )}
      <div className={cn(spacing, 'flex flex-wrap items-center gap-2')}>
        <Button
          variant="primary"
          className={buttonClassName}
          // Not before the code is on screen: comparing it is what approving rests on.
          disabled={isDisabled || code === null}
          onClick={onApprove}
        >
          {isApproving ? PAIRING_COPY.approving : PAIRING_COPY.approve}
        </Button>
        <Button
          variant="secondary"
          className={buttonClassName}
          disabled={isDisabled}
          onClick={onDeny}
        >
          {isDenying ? PAIRING_COPY.denying : PAIRING_COPY.deny}
        </Button>
      </div>
      {answer && (
        <div className={cn('mt-4', answer.showOpenApp && 'space-y-4')}>
          <StatusText>{answer.text}</StatusText>
          {answer.showOpenApp && <AppReturnLink isSignedIn className="" />}
        </div>
      )}
      {error && <PairingError {...error} />}
    </div>
  );
};
