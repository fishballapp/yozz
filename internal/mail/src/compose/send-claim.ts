import type { RecordStore } from '../vault/record-store.ts';
import {
  type DraftRecord,
  type EditableDraft,
  heldSend,
  openSendStateOf,
  unconfirmedSendOf,
} from './draft-record.ts';
import { type DraftHandle, saveNextVersion, updateCurrentVersion } from './draft-version.ts';
import { readSendLease } from './send-lease.ts';

type DraftSend = NonNullable<DraftRecord['send']>;
type CompletionOptions = { readonly isSentWithoutCopy?: true };

/** A tombstone that remembers what the draft became. It stops naming its files, which frees them. */
const sentTombstoneOf = (
  {
    send: _send,
    unconfirmedSend: _unconfirmedSend,
    attachments: _attachments,
    ...rest
  }: DraftRecord,
  sentMessageId: string,
  deletedAt: number,
  options?: CompletionOptions,
) => ({ ...rest, deletedAt, sentMessageId, ...options });

/**
 * Phase (0): the record states under compare-and-swap that a send is in flight, written before SMTP
 * so a second device cannot deliver a duplicate. `content` is the editor's newest text, in the same
 * write as the claim, so sending does not wait for the autosave.
 */
export const claimSend = (
  store: RecordStore,
  draftId: string,
  send: DraftSend,
  content?: EditableDraft,
) =>
  saveNextVersion(store, draftId, (current, contentVersion) => {
    // Which conversation it belongs to is not text in the editor, as in `replaceDraft`.
    const threadId = content?.threadId ?? current.threadId;
    return {
      ...(content ?? current),
      ...(threadId !== undefined && { threadId }),
      contentVersion,
      send,
    };
  });

/** Phases (1) and (2), written before the next irreversible step, so a crash resumes rather than repeats. */
export const advanceSend = (store: RecordStore, draftId: string, send: DraftSend) =>
  updateCurrentVersion(store, draftId, record => ({ ...record, send }));

/** Ends a send that never reached SMTP's acceptance: the claim is lifted. */
export const releaseSend = async (store: RecordStore, draftId: string): Promise<void> => {
  await updateCurrentVersion(store, draftId, ({ send: _, ...rest }) => rest);
};

/**
 * "Back to editing" for an unconfirmed send. Not a release, which would say the message never went
 * out: discarding stays refused until it turns up in Sent or the person sends again.
 */
export const unconfirmSend = (store: RecordStore, draftId: string, now: number) =>
  updateCurrentVersion(store, draftId, async record => {
    const { send, ...rest } = record;
    // The lease is read here: what was on screen may be minutes old.
    const unconfirmedSend = unconfirmedSendOf(record, await readSendLease(store, record), now);
    return send && unconfirmedSend ? { ...rest, unconfirmedSend: send } : null;
  });

/**
 * Takes over a send nobody is running, under a fresh claim. Unconfirmed, the frozen bytes go out
 * again, which is the person's call. Accepted by SMTP, it stays at its phase, so only the copy can
 * follow.
 */
export const reclaimSend = (
  store: RecordStore,
  draftId: string,
  now: number,
): Promise<DraftHandle | null> =>
  updateCurrentVersion(store, draftId, async record => {
    const renewedAt = await readSendLease(store, record);
    if (heldSend(record, renewedAt, now)) return null;
    const sendToReclaim = unconfirmedSendOf(record, renewedAt, now) ?? record.send;
    if (!sendToReclaim) return null;
    const { unconfirmedSend: _, ...rest } = record;
    return {
      ...rest,
      send: {
        ...sendToReclaim,
        opId: crypto.randomUUID(),
        state: sendToReclaim.state === 'unconfirmed' ? 'submitting' : sendToReclaim.state,
        claimedAt: now,
      },
    };
  });

/** Phase (3): allowed on a record carrying a `send`, unlike `deleteDraft`, as the Sent copy is safe. */
export const completeSend = async (
  store: RecordStore,
  draftId: string,
  sentMessageId: string,
  now: number,
  options?: CompletionOptions,
): Promise<void> => {
  await updateCurrentVersion(store, draftId, record =>
    sentTombstoneOf(record, sentMessageId, now, options),
  );
};

/** The way out when a copy can never land: the message went out, so the person may let the copy go. */
export const finishWithoutCopy = (store: RecordStore, draftId: string, now: number) =>
  updateCurrentVersion(store, draftId, async record => {
    const state = openSendStateOf(record, await readSendLease(store, record), now);
    return record.send && state === 'accepted'
      ? sentTombstoneOf(record, record.send.messageId, now, { isSentWithoutCopy: true })
      : null;
  });
