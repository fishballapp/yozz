import type { PutPrecondition } from '@yozz.app/vault-contract/records';
import type { RecordStore } from '../vault/record-store.ts';
import {
  DRAFT_MIRROR_RECORD_TYPE,
  type DraftMirrorRecord,
  parseDraftMirrorRecord,
} from './draft-record.ts';
import { readRecord, writeRecord } from './vault-record.ts';

export const readMirror = async (store: RecordStore, draftKey: string) => {
  const current = await readRecord(
    store,
    DRAFT_MIRROR_RECORD_TYPE,
    draftKey,
    parseDraftMirrorRecord,
  );
  return current ? { mirror: current.value, revision: current.revision } : null;
};

/**
 * Its own record, so a late mirror task never makes the next save a conflict. `false` says another
 * device got there first, or the vault was out of reach: the caller re-reads.
 */
export const writeMirror = async (
  store: RecordStore,
  draftKey: string,
  mirror: DraftMirrorRecord,
  precondition: PutPrecondition,
): Promise<boolean> =>
  (await writeRecord(store, {
    type: DRAFT_MIRROR_RECORD_TYPE,
    naturalKey: draftKey,
    value: mirror,
    precondition,
  })) === 'ok';
