import type { AddressRecord, InboundAddress } from '@yozz.app/mail/addresses/record';
import {
  addressList,
  type ComposeDraft,
  contentOf,
  type DraftContent,
  draftFileOf,
  ownerMailboxFor,
  sameDraftContent,
} from '@yozz.app/mail/compose/draft';
import { parseDraftId } from '@yozz.app/mail/compose/draft-record';
import type { DeleteOutcome, DraftHandle, SaveOutcome } from '@yozz.app/mail/compose/draft-vault';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { clearDraft, saveDraft } from '../compose/draft-device';
import type { RunOn } from '../relay/live';
import { isDemo } from '../ui/chrome';
import type { SessionEnded } from '../vault/unlock';
import {
  type ComposerEditor,
  type ComposerInputs,
  type ComposerOpening,
  useLatestRef,
} from './composer-editor';
import { withUploadsSettled } from './composer-uploads';

/**
 * Where a draft is kept: this device's copy for a reload, its record in the vault, and the
 * mailbox's own copy of that record. Owns the list of drafts, both debounces, and each opening's
 * `vaultWrites`.
 */

/** Autosave debounce after the last keystroke. */
const DRAFT_AUTOSAVE_MS = 2_000;

/** How long a draft sits still before its IMAP copy is refreshed; longer than the autosave on purpose. */
const DRAFT_MIRROR_MS = 10_000;

/** What the composer says while the newest text has not reached the vault. */
const UNSAVED_MESSAGE = 'Not saved to your account yet — check your connection.';

export const importDraftVault = () => import('@yozz.app/mail/compose/draft-vault');
type DraftVault = Awaited<ReturnType<typeof importDraftVault>>;

type Session = NonNullable<ComposerInputs['session']>;

/** What one write holds from before its first await, so it never reaches the next session's vault. */
type VaultWrite = {
  readonly draftVault: DraftVault;
  readonly store: RecordStore;
  readonly isCurrent: () => boolean;
};

type PersistenceInputs = Pick<
  ComposerInputs,
  'session' | 'identities' | 'mailboxes' | 'bindRunOn' | 'currentMailbox' | 'getThreads' | 'demo'
>;

export const draftFieldsOf = ({
  from,
  to,
  cc,
  bcc,
  subject,
  body,
  attachments = [],
}: DraftHandle['record']) => ({
  identityId: from,
  to,
  cc,
  bcc,
  subject,
  body,
  attachments: attachments.map(draftFileOf),
});

const isBlank = ({ body, subject, to, cc, bcc, attachments }: ComposeDraft) =>
  [body, subject, to, cc, bcc].every(field => field === '') &&
  !attachments.some(({ upload }) => upload === 'uploaded');

export const clearDeviceDraft = (userId: string | undefined) => {
  if (userId !== undefined) clearDraft(userId);
};

/**
 * Erases a draft's IMAP copy wherever the mirror record says it is. Handed the store and the
 * runner, not reading the session: a send that outlives its session must not look in the next
 * one's vault, nor reach its connections.
 */
export const expungeMirrorCopy = async (
  {
    store,
    runOn,
    currentMailbox,
  }: {
    readonly store: RecordStore;
    readonly runOn: RunOn;
    readonly currentMailbox: ComposerInputs['currentMailbox'];
  },
  draftKey: string,
) => {
  if (draftKey === '' || isDemo()) return;
  const [{ readMirror }, { expungeMirror }] = await Promise.all([
    importDraftVault(),
    import('@yozz.app/mail/compose/draft-mirror'),
  ]);
  const address = (await readMirror(store, draftKey))?.mirror.locator?.account;
  const mailbox = address === undefined ? undefined : currentMailbox(address);
  if (mailbox === undefined) return;
  await expungeMirror(runOn(mailbox), store, draftKey);
};

const refreshMirrorCopy = async ({
  store,
  runOn,
  isCurrent,
  handle,
  identity,
  mailboxes,
}: {
  readonly store: RecordStore;
  readonly runOn: RunOn;
  readonly isCurrent: () => boolean;
  readonly handle: DraftHandle;
  readonly identity: AddressRecord;
  readonly mailboxes: readonly InboundAddress[];
}) => {
  const [{ draftMirrorMessageId, mirrorMailboxOf, mirrorDraft }, { buildOutgoing }] =
    await Promise.all([
      import('@yozz.app/mail/compose/draft-mirror'),
      import('@yozz.app/mail/compose/send'),
    ]);
  // The live connections are the next session's by now.
  if (!isCurrent()) return;
  const { record, draftKey } = handle;
  const mirrorAddress = mirrorMailboxOf(record, candidate =>
    mailboxes.some(({ address }) => address === candidate),
  );
  const mailbox = mailboxes.find(({ address }) => address === mirrorAddress);
  // A send-only address belongs to no mailbox, so it has no mirror.
  if (mailbox === undefined) return;
  const { to, cc, bcc, subject, body, inReplyTo, references } = record;
  // The mirror holds no files, so the head is the whole message.
  const built = buildOutgoing(identity, {
    to: addressList(to),
    cc: addressList(cc),
    bcc: addressList(bcc),
    subject,
    text: body,
    // Derived from the draft key: the handle a later mirror and a discard both search on.
    messageId: draftMirrorMessageId(draftKey, mailbox.address),
    ...(inReplyTo !== undefined && { inReplyTo }),
    ...(references !== undefined && { references }),
    attachments: [],
  });
  if (!built.ok) return;
  await mirrorDraft(runOn(mailbox), store, handle, built.value.head, mailbox.address);
};

const createDraftPersistence = ({
  editor,
  inputsRef,
  draftsRef,
  openHandleRef,
  draftConflictRef,
  setDrafts,
  setDraftConflict,
  setDraftError,
}: {
  readonly editor: ComposerEditor;
  readonly inputsRef: Readonly<RefObject<PersistenceInputs>>;
  readonly draftsRef: Readonly<RefObject<readonly DraftHandle[]>>;
  readonly openHandleRef: Readonly<RefObject<DraftHandle | null>>;
  readonly draftConflictRef: Readonly<RefObject<DraftHandle | null>>;
  readonly setDrafts: Dispatch<SetStateAction<readonly DraftHandle[]>>;
  readonly setDraftConflict: Dispatch<SetStateAction<DraftHandle | null>>;
  readonly setDraftError: Dispatch<SetStateAction<string | null>>;
}) => {
  const currentMailbox = (address: string) => inputsRef.current.currentMailbox(address);

  // The list of drafts.

  const refreshDrafts = async (store: RecordStore, isCurrent: () => boolean) => {
    const { listDrafts } = await importDraftVault();
    const live = await listDrafts(store);
    if (isCurrent()) setDrafts(live);
    return live;
  };

  const replaceHandle = (handle: DraftHandle) =>
    setDrafts(current =>
      current.map(candidate => (candidate.draftKey === handle.draftKey ? handle : candidate)),
    );

  const removeHandle = (draftKey: string | undefined) =>
    setDrafts(current => current.filter(candidate => candidate.draftKey !== draftKey));

  // What a write says.

  /**
   * Preserves an existing vault draft's `ownerAccount` (including absent, e.g. CLI `--in-reply-to`
   * drafts), and infers one only for a reply that has not been saved yet.
   */
  const ownerAccountOf = ({ ownerAccount, draftKey, inReplyTo, identityId }: ComposeDraft) => {
    if (ownerAccount !== undefined) return ownerAccount;
    if (draftKey !== undefined) {
      const existing = draftsRef.current.find(candidate => candidate.draftKey === draftKey);
      if (existing !== undefined) return existing.record.ownerAccount;
    }
    return ownerMailboxFor(inputsRef.current.getThreads(), inReplyTo, identityId);
  };

  const draftContentOf = (draft: ComposeDraft): DraftContent =>
    contentOf(draft, ownerAccountOf(draft));

  const isInVault = ({ draftId }: ComposeDraft, content: DraftContent) => {
    const openHandle = openHandleRef.current;
    return (
      openHandle !== null &&
      openHandle.draftId === draftId &&
      sameDraftContent(openHandle.record, content)
    );
  };

  // Writes of one opening.

  /** The next write of this opening names this version; any other is a conflict with itself. */
  const adoptVersion = (
    opening: ComposerOpening,
    { draftKey, draftId }: Pick<DraftHandle, 'draftKey' | 'draftId'>,
  ) => {
    opening.vaultWrites.latestDraftId = draftId;
    editor.editDraft(current =>
      current.draftKey === draftKey ? { ...current, draftId } : current,
    );
  };

  /**
   * The opening's record: minted here unless another of its writes already has, or is, since a
   * record each would send the message from one and leave the other in Drafts. Once minted it is
   * listed, and named in the draft while that opening is still on screen.
   */
  const mintRecord = (
    opening: ComposerOpening,
    { draftVault, store, isCurrent }: VaultWrite,
    content: DraftContent,
  ): Promise<SaveOutcome> => {
    const { vaultWrites } = opening;
    if (vaultWrites.minting !== null) return vaultWrites.minting;
    const minting = (async () => {
      const created = await draftVault.createDraft(store, content, Date.now());
      if (!created.ok) {
        vaultWrites.minting = null;
        return created;
      }
      if (!isCurrent()) return created;
      const { draftKey, draftId } = created.handle;
      vaultWrites.latestDraftId = draftId;
      setDrafts(current => [...current, created.handle]);
      if (editor.isOpen(opening)) {
        editor.editDraft(current => ({ ...current, draftKey, draftId }));
      }
      return created;
    })();
    vaultWrites.minting = minting;
    return minting;
  };

  /**
   * Writes `content` into the opening's record: over the version named, or into the one minted for
   * it, which another write may have minted from older text.
   */
  const writeContent = async (
    opening: ComposerOpening,
    write: VaultWrite,
    draftId: string | undefined,
    content: DraftContent,
  ): Promise<SaveOutcome> => {
    const { draftVault, store, isCurrent } = write;
    if (draftId !== undefined) return draftVault.replaceDraft(store, draftId, content, Date.now());
    const minted = await mintRecord(opening, write, content);
    if (!minted.ok || !isCurrent() || sameDraftContent(minted.handle.record, content)) {
      return minted;
    }
    return draftVault.replaceDraft(store, minted.handle.draftId, content, Date.now());
  };

  // Autosave: debounced, one save in flight, always the newest snapshot. A refusal is surfaced,
  // not resolved.

  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelAutosave = () => clearTimeout(autosaveTimer);

  const saveSnapshot = async (
    opening: ComposerOpening,
    { store }: Session,
    snapshot: ComposeDraft,
  ) => {
    const isCurrent = editor.watchSession();
    const content = draftContentOf(snapshot);
    // Opening a draft schedules a save too.
    if (isInVault(snapshot, content)) return;
    const draftVault = await importDraftVault();
    if (!isCurrent()) return;
    const outcome = await writeContent(
      opening,
      { draftVault, store, isCurrent },
      snapshot.draftId,
      content,
    );
    if (!isCurrent()) return;
    if (outcome.ok) {
      if (editor.isOpen(opening)) setDraftError(null);
      adoptVersion(opening, outcome.handle);
      replaceHandle(outcome.handle);
      return;
    }
    // A refusal is said in the opening it belongs to, never in the next one.
    if (!editor.isOpen(opening)) return;
    if (outcome.reason !== 'conflict') {
      setDraftError(UNSAVED_MESSAGE);
      return;
    }
    const { currentDraftId } = outcome;
    if (currentDraftId === null) return;
    const live = await refreshDrafts(store, isCurrent);
    if (!isCurrent() || !editor.isOpen(opening)) return;
    setDraftConflict(live.find(({ draftId }) => draftId === currentDraftId) ?? null);
  };

  const autosave = async (opening: ComposerOpening, session: Session, snapshot: ComposeDraft) => {
    const { vaultWrites } = opening;
    // One save at a time; a draft closed under the timer is its closing flush's to file.
    if (vaultWrites.saving !== null || !editor.isOpen(opening)) return;
    // Its own promise: a save that finds nothing to do ends before an `async` call could return one.
    const saved = Promise.withResolvers<void>();
    vaultWrites.saving = saved.promise;
    try {
      await saveSnapshot(opening, session, snapshot);
    } finally {
      vaultWrites.saving = null;
      saved.resolve();
    }
  };

  const scheduleAutosave = (draft: ComposeDraft | null) => {
    const { session } = inputsRef.current;
    const opening = editor.currentOpening();
    if (draft === null || opening === null || session === null || isDemo()) return;
    // A send in flight freezes the content on every device.
    if (openHandleRef.current?.record.send !== undefined) return;
    // Its claim writes the newest text itself; an upload settling meanwhile would re-arm this.
    if (opening.sending.isPending) return;
    if (isBlank(draft)) return;
    autosaveTimer = setTimeout(() => void autosave(opening, session, draft), DRAFT_AUTOSAVE_MS);
    return cancelAutosave;
  };

  // The end of one opening.

  /**
   * Closing keeps the draft (DECISIONS.md, 2026-08-31). The close cancelled the pending autosave, so
   * a record existing is not evidence it holds this text, and the device copy stays until the vault
   * has it.
   */
  const fileClosedDraft = async (
    opening: ComposerOpening,
    { store, userId }: Session,
    closed: ComposeDraft,
  ) => {
    const isUploading = closed.attachments.some(({ upload }) => upload === 'uploading');
    if (!isUploading && isInVault(closed, draftContentOf(closed))) {
      clearDeviceDraft(userId);
      return;
    }
    const isCurrent = editor.watchSession();
    // A Send's claim writes the newest text itself; only a refused one leaves it to file.
    const claimed = await opening.sending.claim;
    if (!isCurrent()) return;
    if (claimed?.ok === true) {
      // ponytail: the device copy is per user, so this also clears one an opening since wrote
      // (DECISIONS.md, 2026-10-09).
      clearDeviceDraft(userId);
      return;
    }
    // An autosave is replacing the record with possibly older text; the device copy stays.
    // One still minting it is shared, and this writes over what it mints.
    if (opening.vaultWrites.saving !== null && closed.draftId !== undefined) return;
    // A file still uploading is one the person attached, so it is worth the wait.
    const attachments = await withUploadsSettled(opening, closed.attachments);
    const draftVault = await importDraftVault();
    if (!isCurrent()) return;
    const outcome = await writeContent(
      opening,
      { draftVault, store, isCurrent },
      closed.draftId,
      draftContentOf({ ...closed, attachments }),
    );
    if (!isCurrent()) return;
    if (!outcome.ok) {
      // The device copy is the only one left, so it stays.
      setDraftError(UNSAVED_MESSAGE);
      return;
    }
    await refreshDrafts(store, isCurrent);
    if (isCurrent()) clearDeviceDraft(userId);
  };

  /** Nothing was written into it, so a record it autosaved is mail nobody meant to keep. */
  const abandonDraft = async (
    { store, userId }: Session,
    { draftId, draftKey = '' }: ComposeDraft,
  ) => {
    clearDeviceDraft(userId);
    if (draftId === undefined) return;
    const isCurrent = editor.watchSession();
    const runOn = inputsRef.current.bindRunOn();
    const { deleteDraft } = await importDraftVault();
    if (!isCurrent()) return;
    const { outcome } = await deleteDraft(store, draftId, Date.now());
    // Refused means another device wrote since.
    if (outcome !== 'deleted' || !isCurrent()) return;
    void expungeMirrorCopy({ store, runOn, currentMailbox }, draftKey);
    removeHandle(draftKey);
  };

  // Deletion.

  /**
   * Takes a draft off the list before the vault answers. A refusal puts back the version the list
   * showed, unless a re-list has brought the row back meanwhile. No re-list on success: a tombstone
   * moves only its own record, so every other handle still names its newest version.
   */
  const dropDraft = async (
    store: RecordStore,
    draftKey: string,
    /** Handed `isCurrent`, so a tombstone that writes twice starts no second write after a lock. */
    tombstone: (draftVault: DraftVault, isCurrent: () => boolean) => Promise<DeleteOutcome>,
  ): Promise<DeleteOutcome | SessionEnded> => {
    const shown = draftsRef.current.find(candidate => candidate.draftKey === draftKey);
    const isCurrent = editor.watchSession();
    const runOn = inputsRef.current.bindRunOn();
    removeHandle(draftKey);
    const result = await (async (): Promise<DeleteOutcome | SessionEnded> => {
      try {
        const draftVault = await importDraftVault();
        // An ended session tombstones nothing; the draft stays in that vault's Drafts.
        if (!isCurrent()) return { outcome: 'ended' };
        return await tombstone(draftVault, isCurrent);
      } catch {
        return { outcome: 'offline' };
      }
    })();
    if (!isCurrent()) return { outcome: 'ended' };
    if (result.outcome === 'deleted') {
      void expungeMirrorCopy({ store, runOn, currentMailbox }, draftKey);
    }
    if (result.outcome === 'deleted' || result.outcome === 'absent') {
      // Again: a re-list that read before the tombstone landed has put the row back.
      removeHandle(draftKey);
      return result;
    }
    if (shown !== undefined) {
      setDrafts(current =>
        current.some(candidate => candidate.draftKey === draftKey) ? current : [...current, shown],
      );
    }
    return result;
  };

  return {
    setDrafts,
    refreshDrafts,
    replaceHandle,
    removeHandle,
    findDraft: (draftKey: string) =>
      draftsRef.current.find(candidate => candidate.draftKey === draftKey),
    /** The vault record behind whatever the composer has open, as last rendered. */
    currentOpenHandle: () => openHandleRef.current,
    draftContentOf,
    adoptVersion,
    mintRecord,
    cancelAutosave,
    scheduleAutosave,
    fileClosedDraft,
    abandonDraft,

    /** The mailbox's own copy of the open draft, refreshed once typing stops. */
    scheduleMirror: (
      handle: DraftHandle | null,
      identities: readonly AddressRecord[],
      mailboxes: readonly InboundAddress[],
    ) => {
      const { session } = inputsRef.current;
      if (handle === null || session === null || isDemo()) return;
      // Frozen by a send: a mirror of newer text would contradict the bytes SMTP holds.
      if (handle.record.send !== undefined) return;
      const identity = identities.find(({ address }) => address === handle.record.from);
      if (identity === undefined) return;
      const mirrorTimer = setTimeout(
        () =>
          void refreshMirrorCopy({
            store: session.store,
            runOn: inputsRef.current.bindRunOn(),
            isCurrent: editor.watchSession(),
            handle,
            identity,
            mailboxes,
          }),
        DRAFT_MIRROR_MS,
      );
      return () => clearTimeout(mirrorTimer);
    },

    resolveDraftConflict: (choice: 'theirs' | 'mine') => {
      const theirs = draftConflictRef.current;
      if (theirs === null) return;
      setDraftConflict(null);
      const opening = editor.currentOpening();
      // The conflict outlives a close, and a later opening must never write over another's record.
      if (opening === null || editor.currentDraft()?.draftKey !== theirs.draftKey) return;
      // Either way the editor now names the version that won.
      adoptVersion(opening, theirs);
      if (choice === 'theirs') {
        editor.editDraft(current => ({ ...current, ...draftFieldsOf(theirs.record) }));
      }
    },

    discardOpenDraft: async (): Promise<DeleteOutcome | SessionEnded> => {
      // Read before anything awaits: closing follows immediately and clears both.
      const discarded = editor.currentDraft();
      const opening = editor.currentOpening();
      const { session, demo } = inputsRef.current;
      cancelAutosave();
      // The close that follows must not file what this just threw away.
      if (opening !== null) opening.isDiscarded = true;
      clearDeviceDraft(session?.userId);
      const { draftKey, draftId } = discarded ?? {};
      // ponytail: discarded inside its first autosave's round trip, a draft keeps the record that
      // save mints; it lists in Drafts and discards from there.
      if (discarded === null || draftKey === undefined || draftId === undefined) {
        return { outcome: 'absent' };
      }
      if (session === null || demo) return { outcome: 'absent' };
      const { store } = session;
      const contentOnScreen = draftContentOf(discarded);
      return dropDraft(store, draftKey, async ({ deleteDraft, listDrafts }, isCurrent) => {
        const firstAnswer = await deleteDraft(store, draftId, Date.now());
        if (firstAnswer.outcome !== 'conflict') return firstAnswer;
        // This tab's own autosave can land first. A newer version holding exactly the text on
        // screen is still what the person discarded; any other is another device's writing.
        const newer = (await listDrafts(store)).find(
          candidate => candidate.draftId === firstAnswer.currentDraftId,
        );
        return newer !== undefined && isCurrent() && sameDraftContent(newer.record, contentOnScreen)
          ? deleteDraft(store, newer.draftId, Date.now())
          : firstAnswer;
      });
    },

    /** Writes a draft record from outside the composer. Refused while the composer holds that draft. */
    writeDraft: async ({
      draftId,
      content,
    }: {
      readonly draftId?: string;
      readonly content: DraftContent;
    }): Promise<
      SaveOutcome | { readonly ok: false; readonly reason: 'busy' | 'locked' | 'ended' }
    > => {
      const { session } = inputsRef.current;
      if (session === null || isDemo()) return { ok: false, reason: 'locked' };
      const { store } = session;
      const onScreen = editor.currentDraft();
      if (draftId !== undefined && onScreen?.draftId !== undefined) {
        const draftKey = parseDraftId(draftId)?.key;
        if (draftKey !== undefined && draftKey === onScreen.draftKey) {
          return { ok: false, reason: 'busy' };
        }
      }
      const isCurrent = editor.watchSession();
      const { createDraft, replaceDraft } = await importDraftVault();
      if (!isCurrent()) return { ok: false, reason: 'ended' };
      const outcome =
        draftId === undefined
          ? await createDraft(store, content, Date.now())
          : await replaceDraft(store, draftId, content, Date.now());
      if (!isCurrent()) return { ok: false, reason: 'ended' };
      if (!outcome.ok) return outcome;
      await refreshDrafts(store, isCurrent);
      return isCurrent() ? outcome : { ok: false, reason: 'ended' };
    },

    /** Tombstones a draft record from outside the composer, and expunges its IMAP copy. */
    removeDraft: async (
      draftId: string,
    ): Promise<DeleteOutcome | SessionEnded | { readonly outcome: 'busy' | 'locked' }> => {
      const { session } = inputsRef.current;
      if (session === null || isDemo()) return { outcome: 'locked' };
      const draftKey = parseDraftId(draftId)?.key;
      if (draftKey === undefined) return { outcome: 'absent' };
      if (draftKey === editor.currentDraft()?.draftKey) return { outcome: 'busy' };
      return dropDraft(session.store, draftKey, ({ deleteDraft }) =>
        deleteDraft(session.store, draftId, Date.now()),
      );
    },

    /** The session's plaintext, on screen and on this device. Writes under way end at `watchSession`. */
    reset: (userId: string) => {
      cancelAutosave();
      setDrafts([]);
      setDraftConflict(null);
      setDraftError(null);
      clearDeviceDraft(userId);
    },
  };
};

export type DraftPersistence = ReturnType<typeof createDraftPersistence>;

export const useDraftPersistence = (
  editor: ComposerEditor,
  draft: ComposeDraft | null,
  inputs: PersistenceInputs,
) => {
  const { identities, mailboxes } = inputs;
  const inputsRef = useLatestRef(inputs);
  /** Every live draft in the vault. */
  const [drafts, setDrafts] = useState<readonly DraftHandle[]>([]);
  const draftsRef = useLatestRef(drafts);
  /** Set when a save was refused because another device moved the draft on. */
  const [draftConflict, setDraftConflict] = useState<DraftHandle | null>(null);
  const draftConflictRef = useLatestRef(draftConflict);
  /** Set while the newest text is not in the vault. */
  const [draftError, setDraftError] = useState<string | null>(null);

  const openHandle = useMemo(
    () => drafts.find(({ draftKey }) => draftKey === draft?.draftKey) ?? null,
    [drafts, draft],
  );
  const openHandleRef = useLatestRef(openHandle);

  const [persistence] = useState(() =>
    createDraftPersistence({
      editor,
      inputsRef,
      draftsRef,
      openHandleRef,
      draftConflictRef,
      setDrafts,
      setDraftConflict,
      setDraftError,
    }),
  );

  // Clears are explicit (send, discard, lock), so an empty first render cannot wipe the copy a
  // reload is about to restore.
  useEffect(() => {
    const userId = inputsRef.current.session?.userId;
    const opening = editor.currentOpening();
    if (draft === null || userId === undefined || opening === null) return;
    saveDraft(userId, opening.intent, draft);
  }, [draft, editor]);

  useEffect(
    () => persistence.scheduleMirror(openHandle, identities, mailboxes),
    [openHandle, identities, mailboxes, persistence],
  );

  // Not on `drafts`, which every save changes.
  useEffect(() => persistence.scheduleAutosave(draft), [draft, persistence]);

  return { drafts, openHandle, draftConflict, draftError, persistence };
};
