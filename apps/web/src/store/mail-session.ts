import {
  type AddressRecord,
  type InboundAddress,
  isInbound,
} from '@yozz.app/mail/addresses/record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import type { Previews } from '@yozz.app/mail/threads/body-state';
import type { MailCache } from '@yozz.app/mail/threads/cache';
import type { FolderSummaries } from '@yozz.app/mail/threads/summaries';
import type { SyncScope } from '@yozz.app/mail/threads/sync';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import type { LiveManager, RunOn } from '../relay/live';

/** Hears why a move was refused: once, however many mailboxes refused it. */
export type OnRefused = (reason: string) => void;

export type SessionGeneration = {
  readonly current: () => number;
  readonly advance: () => number;
  readonly watch: () => () => boolean;
};

export type SessionGuard = {
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly isMailboxStale: (mailbox: InboundAddress) => boolean;
};

export type MailSessionRuntime = {
  readonly generation: () => number;
  readonly advanceGeneration: () => number;
  readonly watchSession: () => () => boolean;
  readonly captureGuard: () => SessionGuard;
  readonly mailboxes: () => readonly InboundAddress[];
  readonly setMailboxes: (next: readonly InboundAddress[]) => void;
  readonly upsertMailbox: (record: AddressRecord) => void;
  readonly removeMailbox: (address: string) => void;
  readonly isCurrentMailbox: (mailbox: InboundAddress) => boolean;
  readonly currentMailbox: (address: string) => InboundAddress | undefined;
  readonly bindRunOn: () => RunOn;
  readonly liveManager: () => LiveManager | null;
  readonly attachLiveManager: (manager: LiveManager) => void;
  readonly detachLiveManager: () => LiveManager | null;
  readonly markStoreTornDown: (store: RecordStore) => void;
  readonly hasStoreTornDown: (store: RecordStore | null) => boolean;
  readonly waitForReplacement: (address: string) => Promise<void>;
  readonly waitForRemoval: (address: string) => Promise<void>;
  readonly waitForEdit: (address: string) => Promise<void>;
  readonly isRemovalInFlight: (address: string) => boolean;
  readonly lockRemoval: (address: string) => () => void;
  readonly lockReplacement: (address: string) => () => void;
  readonly lockEdit: (address: string) => () => void;
};

export type SyncCompletedEvent = {
  readonly mailbox: InboundAddress;
  readonly scope: SyncScope;
  readonly syncSeq: number;
  readonly byFolder: FolderSummaries;
  readonly cache: MailCache;
  readonly runOn: RunOn;
  readonly isStale: () => boolean;
  readonly prefetchBodies: typeof import('@yozz.app/mail/threads/sync').prefetchBodies;
};

export type MailSyncEventEmitter = {
  readonly emitHydratedPreviews: (previews: Previews) => void;
  readonly emitMailboxInvalidated: (address: string) => void;
  readonly emitSyncCompleted: (event: SyncCompletedEvent) => void;
};

export type MailSyncEvents = MailSyncEventEmitter & {
  readonly onHydratedPreviews: (listener: (previews: Previews) => void) => () => void;
  readonly onMailboxInvalidated: (listener: (address: string) => void) => () => void;
  readonly onSyncCompleted: (listener: (event: SyncCompletedEvent) => void) => () => void;
};

/** What a runner answers once its session has ended, or before the session's manager exists. */
const VAULT_LOCKED: Result<never, MailConnectionFailure> = {
  ok: false,
  error: { kind: 'error', detail: "You're logged out" },
};

/** What a task answers when the record it was made for has been edited or removed since. */
const ADDRESS_CHANGED: Result<never, MailConnectionFailure> = {
  ok: false,
  error: { kind: 'error', detail: 'This address was edited or removed while that was running' },
};

/** What a read or a write says when a move before it left a copy somewhere it cannot address yet. */
export const MOVE_PENDING =
  'Still confirming the last move of that conversation; try again in a moment.';

// Dynamic, so the cache and the TLS stack behind the sync stay out of the entry chunk.
export const loadCacheMod = () => import('../threads/cache');
export const loadSyncMod = () => import('@yozz.app/mail/threads/sync');

export const failureFromError = (error: unknown): MailConnectionFailure => ({
  kind: 'error',
  detail: error instanceof Error ? error.message : String(error),
});

export const omitKey = <T extends Record<string, unknown>>(record: T, key: string): T => {
  const { [key]: _, ...rest } = record;
  return rest as T;
};

export const upsertAddressRecord = (
  current: readonly AddressRecord[],
  record: AddressRecord,
): AddressRecord[] => [...current.filter(entry => entry.address !== record.address), record];

export const sameImap = (a: AddressRecord['imap'], b: AddressRecord['imap']): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.host === b.host &&
    a.port === b.port &&
    a.username === b.username &&
    a.password === b.password);

/**
 * A new password or port reaches the same mailbox; a new host or login may not, and its mail must not
 * be shown under this address.
 */
export const mayBeAnotherMailbox = (before: AddressRecord, after: AddressRecord): boolean =>
  before.imap !== undefined &&
  (after.imap === undefined ||
    after.imap.host !== before.imap.host ||
    after.imap.username !== before.imap.username);

const trackLock = (locks: Map<string, Promise<void>>, key: string) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  locks.set(key, promise);
  return () => {
    if (locks.get(key) === promise) locks.delete(key);
    resolve();
  };
};

const subscribe = <T>(listeners: Set<(payload: T) => void>, listener: (payload: T) => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const createSessionGeneration = (): SessionGeneration => {
  let generation = 0;
  return {
    current: () => generation,
    advance: () => {
      generation += 1;
      return generation;
    },
    watch: () => {
      const captured = generation;
      return () => generation === captured;
    },
  };
};

export const createMailSyncEvents = (): MailSyncEvents => {
  const hydratedListeners = new Set<(previews: Previews) => void>();
  const invalidatedListeners = new Set<(address: string) => void>();
  const completedListeners = new Set<(event: SyncCompletedEvent) => void>();

  return {
    onHydratedPreviews: listener => subscribe(hydratedListeners, listener),
    onMailboxInvalidated: listener => subscribe(invalidatedListeners, listener),
    onSyncCompleted: listener => subscribe(completedListeners, listener),
    emitHydratedPreviews: previews => {
      for (const listener of hydratedListeners) listener(previews);
    },
    emitMailboxInvalidated: address => {
      for (const listener of invalidatedListeners) listener(address);
    },
    emitSyncCompleted: event => {
      for (const listener of completedListeners) listener(event);
    },
  };
};

export const createMailSessionRuntime = (): MailSessionRuntime => {
  const sessionGeneration = createSessionGeneration();
  let activeMailboxes: readonly InboundAddress[] = [];
  let activeLiveManager: LiveManager | null = null;
  const tornDownStores = new WeakSet<RecordStore>();
  /** From the vault delete until its teardown ends; adding the address back waits for it. */
  const removals = new Map<string, Promise<void>>();
  /** From the edited record's store until its old connection and cache are gone; a sync waits for it. */
  const replacements = new Map<string, Promise<void>>();
  /** An edit's vault write; a removal of that address waits for it, so the delete lands last. */
  const edits = new Map<string, Promise<void>>();

  const isCurrentMailbox = (mailbox: InboundAddress): boolean =>
    activeMailboxes.some(
      candidate => candidate.address === mailbox.address && sameImap(candidate.imap, mailbox.imap),
    );

  const currentMailbox = (address: string): InboundAddress | undefined =>
    activeMailboxes.find(mailbox => mailbox.address === address);

  const captureGuard = (): SessionGuard => {
    const capturedGeneration = sessionGeneration.current();
    const isCurrent = sessionGeneration.watch();
    return {
      generation: capturedGeneration,
      isCurrent,
      isMailboxStale: mailbox => !isCurrent() || !isCurrentMailbox(mailbox),
    };
  };

  /**
   * Taken where the work starts, before its first await, so one person's mail never travels over the
   * next session's connections. A task is made for one record: run after an edit or a removal it would
   * log in with the old credentials, so it is refused. One already running finishes on its own socket.
   */
  const bindRunOn = (): RunOn => {
    const guard = captureGuard();
    return mailbox => async task => {
      if (!guard.isCurrent() || activeLiveManager === null) return VAULT_LOCKED;
      if (!isCurrentMailbox(mailbox)) return ADDRESS_CHANGED;
      const pendingReplacement = replacements.get(mailbox.address);
      if (pendingReplacement !== undefined) {
        await pendingReplacement;
        if (!guard.isCurrent()) return VAULT_LOCKED;
        if (!isCurrentMailbox(mailbox)) return ADDRESS_CHANGED;
      }
      return activeLiveManager?.run(mailbox, task) ?? VAULT_LOCKED;
    };
  };

  return {
    generation: sessionGeneration.current,
    advanceGeneration: sessionGeneration.advance,
    watchSession: sessionGeneration.watch,
    captureGuard,
    mailboxes: () => activeMailboxes,
    setMailboxes: next => {
      activeMailboxes = next;
    },
    upsertMailbox: record => {
      const remaining = activeMailboxes.filter(mailbox => mailbox.address !== record.address);
      activeMailboxes = isInbound(record) ? [...remaining, record] : remaining;
    },
    removeMailbox: address => {
      activeMailboxes = activeMailboxes.filter(mailbox => mailbox.address !== address);
    },
    isCurrentMailbox,
    currentMailbox,
    bindRunOn,
    liveManager: () => activeLiveManager,
    attachLiveManager: manager => {
      activeLiveManager = manager;
    },
    detachLiveManager: () => {
      const previous = activeLiveManager;
      activeLiveManager = null;
      return previous;
    },
    markStoreTornDown: store => {
      tornDownStores.add(store);
    },
    hasStoreTornDown: store => store !== null && tornDownStores.has(store),
    waitForReplacement: async address => {
      await replacements.get(address);
    },
    waitForRemoval: async address => {
      await removals.get(address);
    },
    waitForEdit: async address => {
      await edits.get(address);
    },
    isRemovalInFlight: address => removals.has(address),
    lockRemoval: address => trackLock(removals, address),
    lockReplacement: address => trackLock(replacements, address),
    lockEdit: address => trackLock(edits, address),
  };
};
