import { pairingCode } from '@yozz.app/vault';
import { cn } from 'cn';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { proseClass } from '../ui/PageSection';
import { formatCountdown, scrubLocationHash } from '../vault/pairing';

/** Shared copy for cross-device pairing commit points and status lines. */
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
  worksOnce: (remainingMs: number) => `Works once · expires in ${formatCountdown(remainingMs)}`,
  reloadCancels: 'Keep this tab open. Reloading cancels this code.',
  reloadStartsNew: 'Keep this tab open. Reloading starts a new code.',
} as const;

/** Computes the 40-bit Crockford base32 pairing code (`XXXX-XXXX`) from an X25519 public key. */
export const usePairingCode = (publicKey: string | null): string | null => {
  const [computed, setComputed] = useState<{ publicKey: string; code: string } | null>(null);
  useEffect(() => {
    if (publicKey === null) return;
    let isCancelled = false;
    void (async () => {
      const code = await pairingCode(publicKey);
      if (!isCancelled) setComputed({ publicKey, code });
    })();
    return () => {
      isCancelled = true;
    };
  }, [publicKey]);
  return publicKey !== null && computed?.publicKey === publicKey ? computed.code : null;
};

/** Remaining milliseconds until `expiresAt`, updated once per second while active. */
export const useCountdown = (expiresAt: number | null): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);
  if (expiresAt === null) return 0;
  return Math.max(0, expiresAt - now);
};

const stripHashPrefix = (value: string): string => (value.startsWith('#') ? value.slice(1) : value);

const resolveInitialHash = (routerHash: string, initialHash?: string): string => {
  if (initialHash !== undefined) return stripHashPrefix(initialHash);
  if (routerHash !== '') return stripHashPrefix(routerHash);
  if (typeof window !== 'undefined') return stripHashPrefix(window.location.hash);
  return '';
};

/**
 * Captures a pairing URL fragment on mount and whenever hash-only navigation delivers a new
 * non-empty fragment while the route is already mounted, scrubbing the URL bar immediately so
 * the secret fragment never sits in address-bar history.
 */
export const useScrubbedHash = (
  routerHash: string,
  initialHash?: string,
): { readonly rawHash: string; readonly revision: number } => {
  const [captured, setCaptured] = useState<{ readonly rawHash: string; readonly revision: number }>(
    () => ({
      rawHash: resolveInitialHash(routerHash, initialHash),
      revision: 0,
    }),
  );
  const lastExternalHashRef = useRef(captured.rawHash);

  useEffect(() => {
    scrubLocationHash();
  }, []);

  useEffect(() => {
    const normalized = stripHashPrefix(routerHash);
    if (normalized === '') {
      lastExternalHashRef.current = '';
      return;
    }
    if (normalized === lastExternalHashRef.current) return;
    lastExternalHashRef.current = normalized;
    scrubLocationHash();
    setCaptured(previous => ({ rawHash: normalized, revision: previous.revision + 1 }));
  }, [routerHash]);

  useEffect(() => {
    const onHashChange = () => {
      const normalized = stripHashPrefix(window.location.hash);
      if (normalized === '') return;
      lastExternalHashRef.current = normalized;
      scrubLocationHash();
      setCaptured(previous => ({ rawHash: normalized, revision: previous.revision + 1 }));
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return captured;
};

/** Key/value row matching `CliApprove`'s checked account display (never truncated). */
export const PairingCheckedValue = ({ term, children }: { term: string; children: ReactNode }) => (
  <div className="flex flex-col gap-1 border-b border-rule-soft py-2.5 sm:flex-row sm:items-baseline sm:gap-4">
    <dt className="label-rule shrink-0 sm:w-24">{term}</dt>
    <dd className="min-w-0 flex-1 font-mono text-2xs text-paper [overflow-wrap:anywhere]">
      {children}
    </dd>
  </div>
);

/** Framed commit-point summary explaining what approving another browser grants. */
export const PairingGrantBox = ({ className }: { className?: string }) => (
  <div className={cn('border-y border-rule bg-ink-raised px-4 py-3.5', className)}>
    <p className="label-rule">{PAIRING_COPY.grantsLabel}</p>
    <p className={cn('mt-2 text-paper-dim', proseClass)}>
      <span className="text-paper">{PAIRING_COPY.grantsLead}</span>
      {PAIRING_COPY.grantsTail} {PAIRING_COPY.grantsCaveat}
    </p>
  </div>
);
