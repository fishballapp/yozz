import type { RecordStore } from '../vault/record-store.ts';
import {
  DRAFT_RECORD_TYPE,
  type DraftRecord,
  draftIdOf,
  isFrozenBySend,
  parseDraftId,
  parseDraftRecord,
} from './draft-record.ts';
import { readRecord, writeRecord } from './vault-record.ts';

export type DraftHandle = Readonly<{
  draftKey: string;
  draftId: string;
  record: DraftRecord;
  /** The send's lease as last read, for what renders. A write that decides something reads it again. */
  renewedAt?: number;
}>;
export type SaveOutcome =
  | { readonly ok: true; readonly handle: DraftHandle }
  /** Someone else's version is current; `currentDraftId` is what a retry must name. */
  | { readonly ok: false; readonly reason: 'conflict'; readonly currentDraftId: string | null }
  /** A send is in flight for this draft on some device. */
  | { readonly ok: false; readonly reason: 'sending' }
  | { readonly ok: false; readonly reason: 'offline' };

export const handleOf = (
  draftKey: string,
  record: DraftRecord,
  renewedAt?: number,
): DraftHandle => ({
  draftKey,
  draftId: draftIdOf(draftKey, record.contentVersion),
  record,
  ...(renewedAt !== undefined && { renewedAt }),
});

export const readDraft = (store: RecordStore, draftKey: string) =>
  readRecord(store, DRAFT_RECORD_TYPE, draftKey, parseDraftRecord);

/** The record a versioned id names; `isCurrent` says the id names its newest version. */
export const readDraftVersion = async (store: RecordStore, draftId: string) => {
  const parsedId = parseDraftId(draftId);
  const current = parsedId ? await readDraft(store, parsedId.key) : null;
  if (!parsedId || !current) return null;
  const { key: draftKey, version } = parsedId;
  const { value: record, revision } = current;
  return {
    draftKey,
    version,
    record,
    revision,
    isCurrent: record.contentVersion === version,
    currentDraftId: draftIdOf(draftKey, record.contentVersion),
  };
};
type DraftVersion = NonNullable<Awaited<ReturnType<typeof readDraftVersion>>>;

/** The compare-and-swap every version bump shares: it lands only on the revision just read. */
export const writeNextVersion = (
  store: RecordStore,
  { draftKey, revision }: Pick<DraftVersion, 'draftKey' | 'revision'>,
  record: DraftRecord,
) =>
  writeRecord(store, {
    type: DRAFT_RECORD_TYPE,
    naturalKey: draftKey,
    value: record,
    precondition: { expect: 'revision', revision },
  });

/** Read after a refusal, to name the version that won: the id from before the race is the caller's own. */
export const readWinningDraftId = async (store: RecordStore, draftKey: string) => {
  const current = await readDraft(store, draftKey);
  return current ? draftIdOf(draftKey, current.value.contentVersion) : null;
};

/** A save a person is waiting on: refused, it says why, and which version to retry against. */
export const saveNextVersion = async (
  store: RecordStore,
  draftId: string,
  build: (current: DraftRecord, nextVersion: number) => DraftRecord,
): Promise<SaveOutcome> => {
  const current = await readDraftVersion(store, draftId);
  if (!current) return { ok: false, reason: 'conflict', currentDraftId: null };
  // Before the version check: a send freezes the content on every device, however current its copy.
  if (isFrozenBySend(current.record)) return { ok: false, reason: 'sending' };
  if (!current.isCurrent) {
    return { ok: false, reason: 'conflict', currentDraftId: current.currentDraftId };
  }
  const record = build(current.record, current.version + 1);
  const outcome = await writeNextVersion(store, current, record);
  if (outcome === 'ok') return { ok: true, handle: handleOf(current.draftKey, record) };
  if (outcome === 'offline') return { ok: false, reason: 'offline' };
  return {
    ok: false,
    reason: 'conflict',
    currentDraftId: await readWinningDraftId(store, current.draftKey),
  };
};

type NextRecord = Omit<DraftRecord, 'contentVersion'> | null;

/**
 * The version bump the send's phases share. `null` means nothing was written: the record moved on
 * without us, or `next` declined.
 */
export const updateCurrentVersion = async (
  store: RecordStore,
  draftId: string,
  next: (record: DraftRecord) => NextRecord | Promise<NextRecord>,
): Promise<DraftHandle | null> => {
  const current = await readDraftVersion(store, draftId);
  if (!current?.isCurrent) return null;
  const fields = await next(current.record);
  if (!fields) return null;
  const record: DraftRecord = { ...fields, contentVersion: current.version + 1 };
  const outcome = await writeNextVersion(store, current, record);
  return outcome === 'ok' ? handleOf(current.draftKey, record) : null;
};
