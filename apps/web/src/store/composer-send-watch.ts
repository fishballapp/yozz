import { type ComposeDraft, sameDraftContent } from '@yozz.app/mail/compose/draft';
import {
  isFrozenBySend,
  openSendStateOf,
  SEND_LEASE_RENEW_MS,
  unconfirmedSendOf,
} from '@yozz.app/mail/compose/draft-record';
import type { DraftHandle } from '@yozz.app/mail/compose/draft-vault';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import { useEffect, useRef } from 'react';
import {
  type ComposerEditor,
  type ComposerInputs,
  type ComposerOpening,
  useLatestRef,
} from './composer-editor';
import { clearDeviceDraft, type DraftPersistence, importDraftVault } from './composer-persistence';

/** What the vault and the Sent folders say about sends, whichever tab or device is running them. */

type Session = ComposerInputs['session'];

/** The draft on screen while a send holds its record: frozen, then closed or given back. */
export const useOpenDraftSend = ({
  editor,
  persistence,
  draft,
  openHandle,
  session,
}: {
  readonly editor: ComposerEditor;
  readonly persistence: DraftPersistence;
  readonly draft: ComposeDraft | null;
  readonly openHandle: DraftHandle | null;
  readonly session: Session;
}) => {
  const sessionRef = useLatestRef(session);

  /** The open record as last listed, which says what its leaving the list means. */
  const lastOpenHandleRef = useRef<DraftHandle | null>(null);
  if (openHandle !== null) lastOpenHandleRef.current = openHandle;
  const lastOpenHandle = lastOpenHandleRef.current;
  /**
   * Only a record that carried a send: the message has gone or its fate is settled, so a Send here
   * would be a second one. An ordinary draft discarded elsewhere keeps what is being typed.
   */
  const isOpenSendOver =
    draft !== null &&
    openHandle === null &&
    lastOpenHandle !== null &&
    lastOpenHandle.draftKey === draft.draftKey &&
    (lastOpenHandle.record.send !== undefined ||
      lastOpenHandle.record.unconfirmedSend !== undefined);

  useEffect(() => {
    if (!isOpenSendOver) return;
    const opening = editor.currentOpening();
    // The close that follows must not file this over the tombstone.
    if (opening !== null) opening.isDiscarded = true;
    clearDeviceDraft(sessionRef.current?.userId);
    editor.hideDraft();
  }, [isOpenSendOver, editor]);

  /**
   * A send ending moves the record on without changing its text, whichever device ended it, so this
   * opening takes that version: otherwise its next write is a conflict with itself. Only if the text
   * is what the version it names held: other text is another device's edit, and adopting it would
   * let the next autosave overwrite that with no conflict, so the id stays and the conflict flow has it.
   */
  const openDraftId = draft?.draftId;
  const lastSeenRef = useRef<{
    readonly opening: ComposerOpening;
    /** What the version the draft names held. */
    readonly namedRecord: DraftHandle['record'] | null;
    readonly hadSend: boolean;
  } | null>(null);
  useEffect(() => {
    const opening = editor.currentOpening();
    if (opening === null || openHandle === null) return;
    const { draftId, record } = openHandle;
    const lastSeen = lastSeenRef.current?.opening === opening ? lastSeenRef.current : null;
    const isNamedVersion = draftId === openDraftId;
    const namedRecord = isNamedVersion ? record : (lastSeen?.namedRecord ?? null);
    const hasSend = record.send !== undefined;
    lastSeenRef.current = { opening, namedRecord, hadSend: hasSend };
    const hasSendEnded = lastSeen?.hadSend === true && !hasSend;
    if (!hasSendEnded || isNamedVersion) return;
    if (namedRecord === null || !sameDraftContent(record, namedRecord)) return;
    persistence.adoptVersion(opening, openHandle);
  }, [openHandle, openDraftId, editor, persistence]);

  /**
   * A frozen draft on screen follows the vault: its lease is what decides when another device's send
   * has ended, and nothing else re-renders it.
   */
  const frozenDraftKey = openHandle?.record.send === undefined ? null : openHandle.draftKey;
  useEffect(() => {
    const store = sessionRef.current?.store;
    if (frozenDraftKey === null || store === undefined) return;
    const isCurrent = editor.watchSession();
    const follow = async () => {
      const { readDraftHandle } = await importDraftVault();
      const fresh = await readDraftHandle(store, frozenDraftKey).catch(() => undefined);
      // Unreachable: the next beat asks again.
      if (fresh === undefined || !isCurrent()) return;
      if (fresh === null) {
        persistence.removeHandle(frozenDraftKey);
        return;
      }
      persistence.setDrafts(current =>
        current.map(candidate =>
          candidate.draftKey === frozenDraftKey &&
          // Otherwise read before a write of this tab's that landed first.
          candidate.record.contentVersion <= fresh.record.contentVersion
            ? fresh
            : candidate,
        ),
      );
    };
    void follow();
    const followTimer = setInterval(() => void follow(), SEND_LEASE_RENEW_MS);
    return () => clearInterval(followTimer);
  }, [frozenDraftKey, editor, persistence]);

  return {
    isOpenSendOver,
    isOpenDraftFrozen: isOpenSendOver || (openHandle !== null && isFrozenBySend(openHandle.record)),
    openSendState:
      openHandle === null
        ? null
        : openSendStateOf(openHandle.record, openHandle.renewedAt, Date.now()),
  };
};

/**
 * A message by its id and its author. Both halves: ids collide, and a message arriving with a
 * colliding id must not tombstone a draft nobody sent.
 */
const sentMessageKey = (messageId: string, author: string) =>
  `${messageId}\0${author}`.toLowerCase();

const sentMessageKeysIn = (baseByMailbox: MailboxSummaries) =>
  new Set(
    Object.values(baseByMailbox).flatMap(folders =>
      (folders.sent?.summaries ?? []).flatMap(({ envelope }) => {
        const messageId = envelope?.messageId;
        const author = envelope?.from?.[0];
        if (messageId == null || author?.mailbox == null || author.host == null) return [];
        return [sentMessageKey(messageId, `${author.mailbox}@${author.host}`)];
      }),
    ),
  );

/** An unconfirmed send is settled by the message turning up in a Sent folder, read off the summaries. */
export const useUnconfirmedSendSettlement = ({
  editor,
  persistence,
  drafts,
  baseByMailbox,
  session,
}: {
  readonly editor: ComposerEditor;
  readonly persistence: DraftPersistence;
  readonly drafts: readonly DraftHandle[];
  readonly baseByMailbox: MailboxSummaries;
  readonly session: Session;
}) => {
  const sessionRef = useLatestRef(session);
  useEffect(() => {
    const store = sessionRef.current?.store;
    const now = Date.now();
    const unconfirmed = drafts.flatMap(({ record, renewedAt, draftId }) => {
      const pending = unconfirmedSendOf(record, renewedAt, now);
      return pending === undefined
        ? []
        : [{ draftId, from: record.from, messageId: pending.messageId }];
    });
    if (store === undefined || unconfirmed.length === 0) return;
    const sentMessageKeys = sentMessageKeysIn(baseByMailbox);
    const settled = unconfirmed.filter(({ messageId, from }) =>
      sentMessageKeys.has(sentMessageKey(messageId, from)),
    );
    if (settled.length === 0) return;
    const isCurrent = editor.watchSession();
    void (async () => {
      const { completeSend } = await importDraftVault();
      for (const { draftId, messageId } of settled) {
        // Each one, since the last completion's round trip may have spanned a lock.
        if (!isCurrent()) return;
        await completeSend(store, draftId, messageId, Date.now());
      }
      await persistence.refreshDrafts(store, isCurrent);
    })();
  }, [drafts, baseByMailbox, editor, persistence]);
};
