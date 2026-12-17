import {
  ADDRESS_RECORD_TYPE,
  type AddressRecord,
  isInbound,
  parseAddressRecord,
} from '@yozz.app/mail/addresses/record';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import type { Dispatch, SetStateAction } from 'react';
import { isDemo } from '../ui/chrome';
import {
  loadCacheMod,
  type MailSessionRuntime,
  mayBeAnotherMailbox,
  type SessionGuard,
  sameImap,
  upsertAddressRecord,
} from './mail-session';

export type MailAddressesStateReader = {
  readonly getSession: () => { readonly userId: string; readonly store: RecordStore } | null;
  readonly getRecords: () => readonly AddressRecord[];
};

export type MailAddressesDeps = {
  readonly sessionRuntime: MailSessionRuntime;
  readonly state: MailAddressesStateReader;
  readonly runningSyncOf: (address: string) => Promise<void> | undefined;
  /** The next sync request starts a run of its own instead of joining the one under way. */
  readonly detachRunningSync: (address: string) => void;
  readonly clearMailboxSyncState: (address: string) => void;
  /** Takes everything read from a mailbox off the screen: its mail, pending writes and bodies. */
  readonly dropMailboxMail: (address: string) => void;
  readonly setRecords: Dispatch<SetStateAction<readonly AddressRecord[]>>;
};

export type MailAddressesController = {
  readonly listAddresses: (store: RecordStore) => Promise<readonly AddressRecord[]>;
  readonly showAddresses: (records: readonly AddressRecord[]) => void;
  readonly putAddress: (record: AddressRecord) => Promise<void>;
  readonly replaceAddress: (record: AddressRecord) => Promise<void>;
  readonly removeAddress: (address: string) => Promise<void>;
  readonly setSenderName: (address: string, senderName: string) => Promise<void>;
  readonly reset: () => void;
};

/** The address records: in the vault, on screen, and as the running connections use them. */
export const createAddressController = ({
  sessionRuntime,
  state,
  runningSyncOf,
  detachRunningSync,
  clearMailboxSyncState,
  dropMailboxMail,
  setRecords,
}: MailAddressesDeps): MailAddressesController => {
  const storeRecord = async (record: AddressRecord) => {
    if (isDemo()) return;
    const session = state.getSession();
    // Unreachable while locked; refuse rather than hold an address that looks stored and is not.
    if (session === null) throw new Error("You're logged out; nothing can be stored.");
    await session.store.put({
      type: ADDRESS_RECORD_TYPE,
      naturalKey: record.address,
      plaintext: JSON.stringify(record),
    });
  };

  /**
   * The slow half of a removal or an edit, run off the button. In this order: the connection closes,
   * a sync still running ends without writing (`isStale`), and only then is the cache cleared.
   */
  const teardownMailbox = async ({
    address,
    userId,
    shouldClearCache,
    guard,
  }: {
    readonly address: string;
    readonly userId: string | null;
    readonly shouldClearCache: boolean;
    readonly guard: SessionGuard;
  }) => {
    // Read before anything awaits, while they still belong to this session.
    const liveManager = sessionRuntime.liveManager();
    const runningSync = runningSyncOf(address);
    await liveManager?.close(address);
    await runningSync;
    if (!shouldClearCache) return;
    if (userId !== null) {
      const { createMailCache } = await loadCacheMod();
      // A clear that fails is finished by the lock's, which empties every mailbox of this user.
      await createMailCache(userId, address)
        .clear()
        .catch(() => {});
    }
    // The next session's state for an address of the same name is not this teardown's to drop.
    if (guard.isCurrent()) clearMailboxSyncState(address);
  };

  const putAddress = async (record: AddressRecord) => {
    const guard = sessionRuntime.captureGuard();
    // A put that overtook the address's own removal would be erased by it.
    await sessionRuntime.waitForRemoval(record.address);
    if (!guard.isCurrent()) throw new Error('You were logged out; nothing was stored.');
    await storeRecord(record);
    // Stored in the vault the call began in, whose next unlock lists it; shown in the session after,
    // it would sync that person's mailbox over this one's connections.
    if (!guard.isCurrent()) return;
    sessionRuntime.upsertMailbox(record);
    setRecords(current => upsertAddressRecord(current, record));
  };

  /** The vault delete is the commit point: nothing changes before it, so a refusal changes nothing. */
  const removeAddress = async (address: string) => {
    if (!isDemo()) {
      const session = state.getSession();
      if (session === null) throw new Error("You're logged out; nothing can be removed.");
      const guard = sessionRuntime.captureGuard();
      const releaseRemoval = sessionRuntime.lockRemoval(address);
      try {
        // An edit's write already on its way lands first, or it would bring the record back.
        await sessionRuntime.waitForEdit(address);
        await session.store.remove(ADDRESS_RECORD_TYPE, address);
      } catch (error) {
        releaseRemoval();
        throw error;
      }
      // A session that ended meanwhile tore its own mail down and cleared this user's whole cache.
      if (!guard.isCurrent()) {
        releaseRemoval();
        return;
      }
      void teardownMailbox({
        address,
        userId: session.userId,
        shouldClearCache: true,
        guard,
      }).finally(releaseRemoval);
    }
    // `isStale` reads the runtime, so a sync of this address stops writing now, not at the next render.
    sessionRuntime.removeMailbox(address);
    setRecords(current => current.filter(record => record.address !== address));
    dropMailboxMail(address);
  };

  /** The vault write is the commit point; after it the running app uses the new record at once. */
  const replaceAddress = async (record: AddressRecord) => {
    const guard = sessionRuntime.captureGuard();
    const { address } = record;
    const findStored = () => state.getRecords().find(candidate => candidate.address === address);
    // A removal that has begun or finished owns the address: writing now would bring it back.
    if (sessionRuntime.isRemovalInFlight(address) || findStored() === undefined) {
      throw new Error('That address has been removed; nothing was stored.');
    }
    const releaseEdit = sessionRuntime.lockEdit(address);
    try {
      await storeRecord(record);
    } finally {
      releaseEdit();
    }
    if (!guard.isCurrent()) return;
    const previous = findStored();
    // Removed while the vault wrote; the removal's teardown stands.
    if (previous === undefined) return;
    const showEdit = () =>
      setRecords(current =>
        current.map(candidate => (candidate.address === address ? record : candidate)),
      );
    sessionRuntime.upsertMailbox(record);
    if (sameImap(previous.imap, record.imap)) {
      showEdit();
      return;
    }
    const isAnotherMailbox = mayBeAnotherMailbox(previous, record);
    // Held until the old connection and cache are gone, or the first sync of the new record would
    // write into a cache the teardown is about to clear.
    const releaseReplacement = sessionRuntime.lockReplacement(address);
    const teardown = teardownMailbox({
      address,
      userId: state.getSession()?.userId ?? null,
      shouldClearCache: isAnotherMailbox,
      guard,
    });
    detachRunningSync(address);
    if (isAnotherMailbox) dropMailboxMail(address);
    showEdit();
    void teardown.finally(releaseReplacement);
  };

  /** A name touches no connection, so it shows before the vault has it. */
  const setSenderName = async (address: string, senderName: string) => {
    const previous = state.getRecords().find(record => record.address === address);
    if (previous === undefined) return;
    const { senderName: _, ...unnamed } = previous;
    const trimmedName = senderName.trim();
    const renamed = trimmedName === '' ? unnamed : { ...unnamed, senderName: trimmedName };
    sessionRuntime.upsertMailbox(renamed);
    setRecords(current => current.map(record => (record === previous ? renamed : record)));
    try {
      await storeRecord(renamed);
    } catch (error) {
      // By identity, so a refusal never undoes a later rename, nor brings back an address removed since.
      if (sessionRuntime.currentMailbox(address) === renamed) {
        sessionRuntime.upsertMailbox(previous);
      }
      setRecords(current => current.map(record => (record === renamed ? previous : record)));
      throw error;
    }
  };

  return {
    listAddresses: async store =>
      (await store.list(ADDRESS_RECORD_TYPE)).flatMap(({ naturalKey, plaintext }) => {
        const record = parseAddressRecord(plaintext);
        if (record !== null) return [record];
        // biome-ignore lint/suspicious/noConsole: unreadable vault rows must surface without aborting the list
        console.warn(`address record ${naturalKey} unreadable`);
        return [];
      }),
    showAddresses: records => {
      // The runner reads the runtime's list and refuses an address it does not have, so it goes first.
      sessionRuntime.setMailboxes(records.filter(isInbound));
      setRecords(records);
    },
    putAddress,
    replaceAddress,
    removeAddress,
    setSenderName,
    reset: () => {
      sessionRuntime.setMailboxes([]);
      setRecords([]);
    },
  };
};
