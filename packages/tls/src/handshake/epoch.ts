import type { TrafficKeys } from '../key-schedule.ts';
import {
  type AeadObserver,
  type AeadOptions,
  hasSyncAesGcm,
  importAesGcmKey,
  NONCE_LENGTH,
  type OpenRecordResult,
} from '../record.ts';
import type { ContentType } from '../wire.ts';

/** One direction's keys and the sequence number they count records with. */
export type Epoch = {
  readonly key: Uint8Array;
  readonly iv: Uint8Array;
  /** The raw key where `node:crypto` takes it, else the key imported once. */
  readonly resolveKey: () => Uint8Array | Promise<CryptoKey>;
  readonly onAeadRecord: AeadObserver | undefined;
  /** Reused by each record of the synchronous path, whose calls never overlap. */
  readonly nonceBuffer: Uint8Array<ArrayBuffer>;
  sequence: bigint;
};

export const createEpoch = (
  { key, iv }: TrafficKeys,
  usage: 'encrypt' | 'decrypt',
  onAeadRecord?: AeadObserver,
): Epoch => {
  let imported: Promise<CryptoKey> | undefined;
  return {
    key,
    iv,
    resolveKey: () => {
      if (hasSyncAesGcm) return key;
      imported ??= importAesGcmKey(key, usage);
      return imported;
    },
    onAeadRecord,
    nonceBuffer: new Uint8Array(NONCE_LENGTH),
    sequence: 0n,
  };
};

type Seal = (
  key: Uint8Array | CryptoKey,
  iv: Uint8Array,
  sequence: bigint,
  type: ContentType,
  payload: Uint8Array,
  options: AeadOptions,
) => Promise<Uint8Array>;
type Open = (
  key: Uint8Array | CryptoKey,
  iv: Uint8Array,
  sequence: bigint,
  record: Uint8Array,
  options: AeadOptions,
) => Promise<OpenRecordResult>;

// Both take the sequence number before their first await, so calls made together are numbered in
// call order and no number is used twice. Neither passes `nonceBuffer` on, as those calls overlap.

export const sealInEpoch = async (
  seal: Seal,
  epoch: Epoch,
  type: ContentType,
  payload: Uint8Array,
): Promise<Uint8Array> => {
  const { iv, onAeadRecord } = epoch;
  const sequence = epoch.sequence++;
  return seal(await epoch.resolveKey(), iv, sequence, type, payload, { onAeadRecord });
};

export const openInEpoch = async (
  open: Open,
  epoch: Epoch,
  record: Uint8Array,
): Promise<OpenRecordResult> => {
  const { iv, onAeadRecord } = epoch;
  const sequence = epoch.sequence++;
  return open(await epoch.resolveKey(), iv, sequence, record, { onAeadRecord });
};
