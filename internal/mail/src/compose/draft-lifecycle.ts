import type { RecordStore } from '../vault/record-store.ts';
import {
  DRAFT_MIRROR_RECORD_TYPE,
  DRAFT_RECORD_TYPE,
  DRAFT_TOMBSTONE_MS,
  type DraftRecord,
  draftIdOf,
  type EditableDraft,
  heldSend,
  newDraftKey,
  parseDraftRecord,
} from './draft-record.ts';
import {
  type DraftHandle,
  handleOf,
  readDraft,
  readDraftVersion,
  readWinningDraftId,
  type SaveOutcome,
  saveNextVersion,
  writeNextVersion,
} from './draft-version.ts';
import { listSendLeases, readSendLease } from './send-lease.ts';
import { writeRecord } from './vault-record.ts';

export type DeleteOutcome =
  | { readonly outcome: 'deleted'; readonly draftId: string }
  | { readonly outcome: 'conflict'; readonly currentDraftId: string }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'sending' }
  | { readonly outcome: 'offline' };

export const createDraft = async (
  store: RecordStore,
  content: Omit<DraftRecord, 'contentVersion'>,
  now: number,
): Promise<SaveOutcome> => {
  const draftKey = newDraftKey();
  const record: DraftRecord = { ...content, contentVersion: 1, updatedAt: now };
  const outcome = await writeRecord(store, {
    type: DRAFT_RECORD_TYPE,
    naturalKey: draftKey,
    value: record,
    // A key collision would silently take somebody else's draft.
    precondition: { expect: 'absent' },
  });
  if (outcome === 'ok') return { ok: true, handle: handleOf(draftKey, record) };
  return outcome === 'conflict'
    ? { ok: false, reason: 'conflict', currentDraftId: null }
    : { ok: false, reason: 'offline' };
};

/** A full snapshot of the text, never a patch. `draftId` names the version this replaces. */
export const replaceDraft = (
  store: RecordStore,
  draftId: string,
  content: EditableDraft,
  now: number,
) =>
  saveNextVersion(store, draftId, (current, contentVersion) => {
    // Neither is text in an editor, so a save that does not state one keeps what the record has.
    const threadId = content.threadId ?? current.threadId;
    const attachments = content.attachments ?? current.attachments;
    return {
      ...content,
      ...(threadId !== undefined && { threadId }),
      ...(attachments !== undefined && { attachments }),
      contentVersion,
      updatedAt: now,
      // Editing does not settle an unconfirmed send: the bytes and the refusal to discard survive.
      ...(current.unconfirmedSend && { unconfirmedSend: current.unconfirmedSend }),
    };
  });

/** A claim nobody ran past `submitting` may never have reached SMTP, and is the person's to drop. */
const isDiscardable = async (store: RecordStore, record: DraftRecord, now: number) => {
  const { send, unconfirmedSend } = record;
  if (!send) return unconfirmedSend === undefined;
  return send.state === 'submitting' && !heldSend(record, await readSendLease(store, record), now);
};

/** Soft delete, revivable by exact id until `purgeExpiredDrafts` erases it. */
export const deleteDraft = async (
  store: RecordStore,
  draftId: string,
  now: number,
): Promise<DeleteOutcome> => {
  const current = await readDraftVersion(store, draftId);
  if (!current || current.record.deletedAt !== undefined) return { outcome: 'absent' };
  if (!(await isDiscardable(store, current.record, now))) return { outcome: 'sending' };
  const { draftKey, currentDraftId, version } = current;
  if (!current.isCurrent) return { outcome: 'conflict', currentDraftId };
  const record: DraftRecord = { ...current.record, contentVersion: version + 1, deletedAt: now };
  const outcome = await writeNextVersion(store, current, record);
  if (outcome === 'ok') {
    return { outcome: 'deleted', draftId: draftIdOf(draftKey, record.contentVersion) };
  }
  if (outcome === 'offline') return { outcome: 'offline' };
  const winningDraftId = await readWinningDraftId(store, draftKey);
  return winningDraftId
    ? { outcome: 'conflict', currentDraftId: winningDraftId }
    : { outcome: 'absent' };
};

/** Undoes a soft delete. */
export const reviveDraft = async (
  store: RecordStore,
  draftId: string,
  now: number,
): Promise<SaveOutcome> => {
  const current = await readDraftVersion(store, draftId);
  if (!current) return { ok: false, reason: 'conflict', currentDraftId: null };
  const { deletedAt: _, ...rest } = current.record;
  return replaceDraft(store, current.currentDraftId, rest, now);
};

/** Run by a client at unlock: the server cannot read a tombstone to collect it. */
export const purgeExpiredDrafts = async (store: RecordStore, now: number): Promise<number> => {
  let purgedCount = 0;
  for (const { naturalKey, plaintext, revision } of await store.list(DRAFT_RECORD_TYPE)) {
    const deletedAt = parseDraftRecord(plaintext)?.deletedAt;
    if (deletedAt === undefined || now - deletedAt < DRAFT_TOMBSTONE_MS) continue;
    try {
      await store.remove(DRAFT_RECORD_TYPE, naturalKey, revision);
      await store.remove(DRAFT_MIRROR_RECORD_TYPE, naturalKey).catch(() => undefined);
      purgedCount += 1;
    } catch {
      // Moved on since the list.
    }
  }
  return purgedCount;
};

/** Every live draft, with the lease of each one a send holds. */
export const listDrafts = async (store: RecordStore): Promise<readonly DraftHandle[]> => {
  const drafts = (await store.list(DRAFT_RECORD_TYPE)).flatMap(({ naturalKey, plaintext }) => {
    const record = parseDraftRecord(plaintext);
    return record && record.deletedAt === undefined ? [{ draftKey: naturalKey, record }] : [];
  });
  const renewedAtByOpId = drafts.some(({ record }) => record.send)
    ? await listSendLeases(store)
    : null;
  return drafts.map(({ draftKey, record }) =>
    handleOf(draftKey, record, renewedAtByOpId?.get(record.send?.opId ?? '')),
  );
};

/** One draft as it stands now, or `null` once it is gone. */
export const readDraftHandle = async (
  store: RecordStore,
  draftKey: string,
): Promise<DraftHandle | null> => {
  const current = await readDraft(store, draftKey);
  return !current || current.value.deletedAt !== undefined
    ? null
    : handleOf(draftKey, current.value, await readSendLease(store, current.value));
};
