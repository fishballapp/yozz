import type { RecordStore } from '../vault/record-store.ts';
import {
  type DraftRecord,
  parseSendLease,
  SEND_LEASE_CEILING_MS,
  SEND_LEASE_CLEANUP_MS,
  SEND_LEASE_MS,
  SEND_LEASE_RECORD_TYPE,
  SEND_LEASE_RENEW_MS,
} from './draft-record.ts';
import { readRecord, writeRecord } from './vault-record.ts';

/** When the record's send last renewed its lease, if it has. */
export const readSendLease = async (
  store: RecordStore,
  { send }: DraftRecord,
): Promise<number | undefined> => {
  if (!send) return undefined;
  const lease = await readRecord(store, SEND_LEASE_RECORD_TYPE, send.opId, parseSendLease);
  return lease?.value.renewedAt;
};

/** Every lease's last renewal, by the `opId` of the claim that holds it. */
export const listSendLeases = async (
  store: RecordStore,
): Promise<ReadonlyMap<string, number | undefined>> =>
  new Map(
    (await store.list(SEND_LEASE_RECORD_TYPE)).map(({ naturalKey, plaintext }) => [
      naturalKey,
      parseSendLease(plaintext)?.renewedAt,
    ]),
  );

/** Rows a dead tab left behind: past its window a lease says nothing the claim doesn't. */
export const purgeSendLeases = async (store: RecordStore, now: number): Promise<void> => {
  for (const [opId, renewedAt = 0] of await listSendLeases(store)) {
    if (now - renewedAt < SEND_LEASE_MS) continue;
    await store.remove(SEND_LEASE_RECORD_TYPE, opId).catch(() => undefined);
  }
};

/**
 * Renews the lease of the claim `opId` until the returned stop is called. One write at a time, as an
 * older one must not land over a newer. A failed write is a missed beat and never touches the send.
 */
export const keepSendLease = (store: RecordStore, opId: string, now: () => number) => {
  const startedAt = now();
  let pendingRenewal: Promise<void> | null = null;
  // Most sends end before the first beat, and have no row to remove.
  let hasRenewed = false;
  const renew = async () => {
    await writeRecord(store, {
      type: SEND_LEASE_RECORD_TYPE,
      naturalKey: opId,
      value: { renewedAt: now() },
    });
    pendingRenewal = null;
  };
  const timer = setInterval(() => {
    if (now() - startedAt >= SEND_LEASE_CEILING_MS) return clearInterval(timer);
    if (pendingRenewal) return;
    hasRenewed = true;
    pendingRenewal = renew();
  }, SEND_LEASE_RENEW_MS);
  const removeLease = async () => {
    // A renewal still on the wire would write the row back after its removal.
    await pendingRenewal;
    if (hasRenewed) await store.remove(SEND_LEASE_RECORD_TYPE, opId).catch(() => undefined);
  };
  return async (): Promise<void> => {
    clearInterval(timer);
    // The vault API has no timeout, and a write that hangs must not hold a send that has ended.
    const cleanupLimit = Promise.withResolvers<void>();
    const cleanupTimer = setTimeout(cleanupLimit.resolve, SEND_LEASE_CLEANUP_MS);
    await Promise.race([removeLease(), cleanupLimit.promise]);
    clearTimeout(cleanupTimer);
  };
};
