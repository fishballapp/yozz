import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import { addressList, type ComposeDraft } from '@yozz.app/mail/compose/draft';
import { parseDraftId } from '@yozz.app/mail/compose/draft-record';
import type { DraftHandle } from '@yozz.app/mail/compose/draft-vault';
import type { SendEffects, SendProgress } from '@yozz.app/mail/compose/send-machine';
import type { SentRecord } from '@yozz.app/mail/compose/sent-record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { recipientStringsOf } from '@yozz.app/mail/diagnostics';
import type { VaultSentMessage } from '@yozz.app/mail/threads/summaries';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { SendReport } from '../compose/draft';
import type { RunOn } from '../relay/live';
import { type MailProblem, mailProblemOf, webMailDiagnostic } from '../relay/mail-problem';
import { isDemo } from '../ui/chrome';
import {
  type ComposerEditor,
  type ComposerInputs,
  type ComposerOpening,
  type SendClaim,
  useLatestRef,
  type VaultStores,
} from './composer-editor';
import {
  clearDeviceDraft,
  type DraftPersistence,
  expungeMirrorCopy,
  importDraftVault,
} from './composer-persistence';
import { withUploadsSettled } from './composer-uploads';

/**
 * This browser's half of the shared send machine: what each phase does on the network, the claim a
 * Send makes before it, and what the person is told after. Owns each opening's `sending`, the mail
 * this tab has sent and the failures about it. How an open draft follows a send running anywhere is
 * `composer-send-watch.ts`.
 */

/** A failure line about one draft's send. */
export type DraftProblem = MailProblem & { readonly draftKey: string };

export type SentCopyProblem = DraftProblem;

type SendInputs = Pick<
  ComposerInputs,
  'session' | 'identities' | 'bindRunOn' | 'currentMailbox' | 'sync' | 'baseByMailbox' | 'activity'
>;

/** One claimed send, and the session it began in, which may end before the network answers. */
type ClaimedSend = {
  readonly stores: VaultStores;
  readonly runOn: RunOn;
  readonly isCurrent: () => boolean;
  readonly identity: AddressRecord;
  readonly handle: DraftHandle;
  /** Files this tab holds already, so a send from it doesn't download what it just uploaded. */
  readonly heldFiles: ReadonlyMap<string, Uint8Array>;
};

const CHECK_SENT_HINT = 'check Sent before resending';

const CLAIM_REFUSALS = {
  sending: 'This draft is already being sent on another device.',
  conflict: 'This draft was edited on another device. Reopen it before sending.',
  offline: 'The draft could not be claimed for sending; check your connection.',
} as const;

const failSend = (detail: string): Result<never, MailConnectionFailure> => ({
  ok: false,
  error: { kind: 'error', detail },
});

/** A send whose session ended before its claim: nothing was claimed, so nothing went out. */
const LOCKED_BEFORE_SEND = failSend("You're logged out.");

const imapHostOf = ({ imap, address }: AddressRecord) => imap?.host ?? address;

/** One implementation of each phase for a live send and a resumed one, in the session it began in. */
const createSendEffects = ({
  stores: { store, files },
  runOn,
  identity,
  heldFiles,
  currentMailbox,
}: Pick<ClaimedSend, 'stores' | 'runOn' | 'heldFiles'> & {
  /** None when the address was removed after the send was claimed. */
  readonly identity: AddressRecord | undefined;
  readonly currentMailbox: ComposerInputs['currentMailbox'];
}): SendEffects => ({
  store,
  readFile: async fileId => heldFiles.get(fileId) ?? files.get(fileId),
  submit: async (bytes, { record }) => {
    // Only a resumed send can lack it, and resume never submits.
    if (identity === undefined) return failSend('That address was removed');
    const [{ envelopeRecipients }, { submitBytes }] = await Promise.all([
      import('@yozz.app/mail/compose/send'),
      import('../compose/submit'),
    ]);
    return submitBytes(
      identity,
      bytes,
      envelopeRecipients({
        to: addressList(record.to),
        cc: addressList(record.cc),
        bcc: addressList(record.bcc),
      }),
    );
  },
  copyToSent: async (target, { message, assembleCopy }, { record }) => {
    const messageId = record.send?.messageId ?? '';
    if (target === 'vault' || (identity !== undefined && !isInbound(identity))) {
      const { sentRecordFrom, storeSentRecord } = await import('@yozz.app/mail/compose/sent-vault');
      await storeSentRecord(store, sentRecordFrom(record, messageId, message, Date.now()));
      return { ok: true, value: null };
    }
    // The record the address has now: an edit since the claim may have changed its login, and
    // a removal means the person dropped that mailbox, so the send finishes without a copy in it.
    const mailbox = currentMailbox(record.from);
    if (mailbox === undefined) return { ok: true, value: null };
    const { storeSentCopy } = await import('@yozz.app/mail/compose/send');
    const assembled = await assembleCopy();
    if (!assembled.ok) return assembled;
    const copied = await storeSentCopy(runOn(mailbox), assembled.value, messageId);
    if (!copied.ok) return copied;
    // The locator says which mailbox and folder, so a later expunge or open needs no guessing.
    return { ok: true, value: copied.value === null ? null : { ...target, ...copied.value } };
  },
  // Sent, so no client should still offer it for editing.
  expungeMirror: ({ draftKey }) => expungeMirrorCopy({ store, runOn, currentMailbox }, draftKey),
  now: Date.now,
});

const createSendAdapter = ({
  editor,
  persistence,
  inputsRef,
  setStoredSent,
  setJustSent,
  setSentCopyError,
  setSendRefusal,
}: {
  readonly editor: ComposerEditor;
  readonly persistence: DraftPersistence;
  readonly inputsRef: Readonly<RefObject<SendInputs>>;
  readonly setStoredSent: Dispatch<SetStateAction<readonly SentRecord[]>>;
  readonly setJustSent: Dispatch<SetStateAction<readonly VaultSentMessage[]>>;
  readonly setSentCopyError: Dispatch<SetStateAction<SentCopyProblem | null>>;
  readonly setSendRefusal: Dispatch<SetStateAction<DraftProblem | null>>;
}) => {
  const currentMailbox = (address: string) => inputsRef.current.currentMailbox(address);
  const findIdentity = (address: string) =>
    inputsRef.current.identities.find(candidate => candidate.address === address);

  // What a settled send shows. Each is reached with the session still open.

  /** Moves the message out of Drafts, shown from this tab's own copy while no mailbox has one. */
  const moveToSent = (
    { identity, handle: { record, draftKey } }: ClaimedSend,
    { sentRecordFrom }: typeof import('@yozz.app/mail/compose/sent-vault'),
  ) => {
    if (isInbound(identity) && record.send?.message !== undefined) {
      const { messageId, message } = record.send;
      // Text and headers only: the mailbox's own copy holds the files.
      const {
        message: _message,
        attachments: _attachments,
        ...justSent
      } = sentRecordFrom(record, messageId, message, Date.now());
      setJustSent(current => [...current, justSent]);
    }
    // After it is shown in Sent, so no render has the message in neither.
    persistence.removeHandle(draftKey);
  };

  const reportSent = async (
    claimed: ClaimedSend,
    sentVault: typeof import('@yozz.app/mail/compose/sent-vault'),
  ): Promise<SendReport> => {
    const { identity, stores, isCurrent } = claimed;
    setSentCopyError(null);
    if (isInbound(identity)) {
      moveToSent(claimed, sentVault);
      void inputsRef.current.sync(identity.address);
      return { state: 'sent' };
    }
    // No mailbox to sync: the vault's own copy is the message.
    const storedSent = await sentVault.listSentRecords(stores.store);
    if (!isCurrent()) return { state: 'ended' };
    setStoredSent(storedSent);
    moveToSent(claimed, sentVault);
    return { state: 'sent' };
  };

  const reportRefused = async (
    { identity, stores, handle: { record, draftKey }, isCurrent }: ClaimedSend,
    { error, isFileUnreadable }: Extract<SendProgress, { reason: 'refused' }>,
  ): Promise<SendReport> => {
    // Re-listed first: the claim and its release moved the record on twice, so the handle this
    // device holds is two versions behind and reopening would be refused as a conflict.
    await persistence.refreshDrafts(stores.store, isCurrent);
    if (!isCurrent()) return { state: 'ended' };
    const description = describeMailFailure(error, identity.smtp.host);
    // Reopened, the draft says what the server said, with Report a problem when it is worth one.
    const diagnostic = isFileUnreadable
      ? undefined
      : webMailDiagnostic({
          failure: error,
          record: identity,
          server: 'smtp',
          operation: 'smtp.submit',
          redact: recipientStringsOf(record),
        });
    setSendRefusal({ ...mailProblemOf(description, diagnostic), draftKey });
    return {
      state: 'refused',
      // Only here: the draft is back, so its Reopen is there to press. The copy path has neither.
      detail: isFileUnreadable ? `${description}. Reopen the draft and try again.` : description,
      draftKey,
    };
  };

  /** The only outcome short of done that knows the message went out. */
  const reportCopyPending = (
    { identity, handle: { record, draftKey } }: ClaimedSend,
    error: MailConnectionFailure,
  ): SendReport => {
    const imapHost = imapHostOf(identity);
    // The server went quiet or the connection dropped: it may well go on to store what it has.
    const isCopyUnknown =
      error.kind === 'stalled' || (error.kind === 'imap' && error.reason.kind === 'closed');
    const detail = isCopyUnknown
      ? `${imapHost} did not confirm the copy was stored · it may still appear in Sent`
      : `the copy was not stored · ${describeMailFailure(error, imapHost)}`;
    const diagnostic = webMailDiagnostic({
      failure: error,
      record: identity,
      redact: recipientStringsOf(record),
      // A send-only address keeps its copy in the vault, which no mail server holds.
      ...(isInbound(identity)
        ? { server: 'imap', operation: 'imap.append', folderRole: 'sent' }
        : { operation: 'vault.sent-copy' }),
    });
    // The line under the box has no title above it; the toast is already headed "Sent".
    setSentCopyError({ ...mailProblemOf(`sent, but ${detail}`, diagnostic), draftKey });
    return { state: 'sent-with-caveat', detail };
  };

  const reportUnconfirmed = async ({
    stores,
    handle: { draftKey },
    isCurrent,
  }: ClaimedSend): Promise<SendReport> => {
    // Nobody saw SMTP's answer, so "Sent" would be invented. Re-listed, as on a refusal, so this
    // tab holds the version that says so and reopening offers to settle it.
    await persistence.refreshDrafts(stores.store, isCurrent);
    if (!isCurrent()) return { state: 'ended' };
    const detail = `nobody saw the server's answer · ${CHECK_SENT_HINT}`;
    setSentCopyError({ message: detail, draftKey });
    return { state: 'unsettled', detail };
  };

  const driveClaimed = async (claimed: ClaimedSend): Promise<SendReport> => {
    const { handle, identity, isCurrent } = claimed;
    const { draftKey } = handle;
    const [{ driveSend }, sentVault] = await Promise.all([
      import('@yozz.app/mail/compose/send-machine'),
      import('@yozz.app/mail/compose/sent-vault'),
    ]);
    setSendRefusal(current => (current?.draftKey === draftKey ? null : current));
    const progress = await driveSend(createSendEffects({ ...claimed, currentMailbox }), handle);
    if (!isCurrent()) return { state: 'ended' };
    if (progress.done && progress.sentCopy.ok) return reportSent(claimed, sentVault);
    if (progress.done) {
      const detail = `${imapHostOf(identity)} has no Sent folder to keep a copy in`;
      setSentCopyError({ message: `sent, but ${detail}`, draftKey });
      // No sync will ever find a copy, so this tab's stays until lock, and is the only one.
      moveToSent(claimed, sentVault);
      return { state: 'sent-with-caveat', detail };
    }
    if (progress.reason === 'refused') return reportRefused(claimed, progress);
    if (progress.reason === 'copy-pending') {
      const report = reportCopyPending(claimed, progress.error);
      // Until the next unlock retries the copy, this tab's is the only one.
      moveToSent(claimed, sentVault);
      return report;
    }
    return reportUnconfirmed(claimed);
  };

  /**
   * The half of a send only the network can settle. Runs with the composer already closed, and
   * answers to the session the send began in, which may have ended by the claim.
   */
  const settleSend = async (claimed: ClaimedSend): Promise<SendReport> => {
    // Counted across a lock too: the send is on the network either way, and a reload asks first.
    const endActivity = inputsRef.current.activity.begin({ effect: 'write', priority: 'user' });
    try {
      return await driveClaimed(claimed);
    } catch (error) {
      // Nothing may throw past here: the composer has closed and the "Sending…" toast has no timeout.
      if (!claimed.isCurrent()) return { state: 'ended' };
      const detail = `${error instanceof Error ? error.message : String(error)} · ${CHECK_SENT_HINT}`;
      setSentCopyError({
        message: `the send did not finish · ${detail}`,
        draftKey: claimed.handle.draftKey,
      });
      return { state: 'unsettled', detail };
    } finally {
      endActivity();
    }
  };

  /**
   * Lets go of a draft its Send claimed, before the network settles, while its opening is still the
   * one on screen; the close that follows finds the claim and files nothing.
   */
  const releaseClaimedDraft = (opening: ComposerOpening) => {
    if (!editor.isOpen(opening)) return;
    editor.hideDraft();
    clearDeviceDraft(inputsRef.current.session?.userId);
  };

  /**
   * A claim that landed. The composer returns here and a toast reports the rest (DECISIONS.md,
   * 2026-08-30).
   */
  const startSettling = (opening: ComposerOpening, claimed: ClaimedSend): SendClaim => {
    // Frozen on this tab's list too, or reopening it mid-send would look editable.
    if (claimed.isCurrent()) persistence.replaceHandle(claimed.handle);
    releaseClaimedDraft(opening);
    // Claimed, so it goes out even if the session ended under the claim; never a second time.
    return { ok: true, value: { settled: settleSend(claimed) } };
  };

  const claimAndSend = async (
    opening: ComposerOpening,
    pressed: ComposeDraft,
  ): Promise<SendClaim> => {
    if (isDemo()) {
      releaseClaimedDraft(opening);
      return { ok: true, value: { settled: Promise.resolve<SendReport>({ state: 'sent' }) } };
    }
    const { session, bindRunOn } = inputsRef.current;
    if (session === null) return LOCKED_BEFORE_SEND;
    const { store } = session;
    // Taken before the first await and carried into the settling, which may outlive the session.
    const isCurrent = editor.watchSession();
    const runOn = bindRunOn();
    persistence.cancelAutosave();
    const attachments = await withUploadsSettled(opening, pressed.attachments);
    // A save already under way moves the version the claim has to name.
    await opening.vaultWrites.saving;
    if (!isCurrent()) return LOCKED_BEFORE_SEND;
    const notUploaded = attachments.find(({ upload }) => upload !== 'uploaded');
    if (notUploaded !== undefined) {
      return failSend(`${notUploaded.name} failed to upload. Retry or remove it before sending.`);
    }
    // Waiting for an upload left the composer open, so the newest text is what goes.
    const newest = editor.isOpen(opening) ? (editor.currentDraft() ?? pressed) : pressed;
    const identity = findIdentity(newest.identityId);
    if (identity === undefined) return failSend('Pick an address to send as.');
    const content = persistence.draftContentOf({ ...newest, attachments });
    const [draftVault, { claimOf }] = await Promise.all([
      importDraftVault(),
      import('@yozz.app/mail/compose/send'),
    ]);
    // An ended session mints and claims nothing, so nothing goes out on its behalf.
    if (!isCurrent()) return LOCKED_BEFORE_SEND;
    // Every send owns a record. A draft sent inside the debounce has none yet; minting it here
    // makes a crash resumable and stops a second device sending its own copy.
    const draftId = await (async () => {
      const writtenDraftId = opening.vaultWrites.latestDraftId ?? newest.draftId;
      if (writtenDraftId !== undefined) return writtenDraftId;
      const write = { draftVault, store, isCurrent };
      const minted = await persistence.mintRecord(opening, write, content);
      return minted.ok ? minted.handle.draftId : null;
    })();
    if (!isCurrent()) return LOCKED_BEFORE_SEND;
    if (draftId === null) return failSend('The draft could not be stored, so it was not sent.');

    const claim = claimOf(identity, parseDraftId(draftId)?.key ?? '', content, Date.now());
    if (!claim.ok) return claim;
    // The message goes into the record before SMTP sees it, so a resend is the same one.
    const claimed = await draftVault.claimSend(store, draftId, claim.value, content);
    if (!claimed.ok) return failSend(CLAIM_REFUSALS[claimed.reason]);
    return startSettling(opening, {
      stores: session,
      runOn,
      isCurrent,
      identity,
      handle: claimed.handle,
      heldFiles: new Map(
        attachments.flatMap(({ id, content: bytes }) => (bytes === undefined ? [] : [[id, bytes]])),
      ),
    });
  };

  /** A settling write on the draft on screen, then the list as it now stands. */
  const settleOpenDraft = async (
    write: (
      draftVault: Awaited<ReturnType<typeof importDraftVault>>,
      store: RecordStore,
      draftId: string,
    ) => Promise<unknown>,
  ) => {
    const { session } = inputsRef.current;
    const openHandle = persistence.currentOpenHandle();
    if (openHandle === null || session === null) return;
    const isCurrent = editor.watchSession();
    const draftVault = await importDraftVault();
    if (!isCurrent()) return;
    await write(draftVault, session.store, openHandle.draftId);
    await persistence.refreshDrafts(session.store, isCurrent);
  };

  return {
    send: async (): Promise<SendClaim> => {
      const opening = editor.currentOpening();
      const pressed = editor.currentDraft();
      // Unreachable from the composer, which only renders Send with a draft under it.
      if (pressed === null || opening === null) return failSend('There is nothing to send.');
      const { sending } = opening;
      sending.isPending = true;
      // Held before anything awaits, so a close under way waits for the claim.
      sending.claim = (async () => {
        let claim: SendClaim | undefined;
        try {
          claim = await claimAndSend(opening, pressed);
          return claim;
        } finally {
          if (claim?.ok !== true) {
            sending.isPending = false;
            // Whatever was typed during the wait is unsaved, and only a change to the draft re-arms
            // the autosave.
            if (editor.isOpen(opening)) editor.editDraft(current => ({ ...current }));
          }
        }
      })();
      return sending.claim;
    },

    sendAgain: async (): Promise<SendClaim | null> => {
      const { session, bindRunOn } = inputsRef.current;
      const opening = editor.currentOpening();
      const openHandle = persistence.currentOpenHandle();
      if (openHandle === null || session === null || opening === null) return null;
      const identity = findIdentity(openHandle.record.from);
      if (identity === undefined) return failSend('That address was removed');
      const isCurrent = editor.watchSession();
      const runOn = bindRunOn();
      const { reclaimSend } = await importDraftVault();
      // As `send`: an ended session claims nothing.
      if (!isCurrent()) return null;
      const handle = await reclaimSend(session.store, openHandle.draftId, Date.now());
      if (handle === null) {
        // Running after all, or another click or device got there: the list then says so.
        await persistence.refreshDrafts(session.store, isCurrent);
        return null;
      }
      return startSettling(opening, {
        stores: session,
        runOn,
        isCurrent,
        identity,
        handle,
        heldFiles: new Map(),
      });
    },

    backToEditing: () =>
      settleOpenDraft(({ unconfirmSend }, store, draftId) =>
        unconfirmSend(store, draftId, Date.now()),
      ),

    finishWithoutCopy: () =>
      settleOpenDraft(({ finishWithoutCopy }, store, draftId) =>
        finishWithoutCopy(store, draftId, Date.now()),
      ),

    /**
     * Finishes the sends this vault left in flight. One that ran on finishes, but none starts after
     * a lock; an address removed since the claim still gets its send finished, without a copy.
     */
    resumeInterrupted: async ({
      stores,
      runOn,
      drafts,
      identities,
      isCancelled,
    }: {
      readonly stores: VaultStores;
      readonly runOn: RunOn;
      readonly drafts: readonly DraftHandle[];
      readonly identities: readonly AddressRecord[];
      readonly isCancelled: () => boolean;
    }) => {
      const { resumeSends } = await import('@yozz.app/mail/compose/send-machine');
      // It leaves out a send nobody saw the answer to: sending that one again is the person's call.
      // Asked before each of the others, so none starts after a lock.
      await resumeSends(drafts, ({ record }) =>
        isCancelled()
          ? null
          : createSendEffects({
              stores,
              runOn,
              identity: identities.find(({ address }) => address === record.from),
              heldFiles: new Map(),
              currentMailbox,
            }),
      );
    },

    setStoredSent,

    /** The session's plaintext. A send already claimed runs on, and settles as `ended`. */
    reset: () => {
      setStoredSent([]);
      setJustSent([]);
      setSentCopyError(null);
      setSendRefusal(null);
    },
  };
};

export const useSendAdapter = (
  editor: ComposerEditor,
  persistence: DraftPersistence,
  inputs: SendInputs,
) => {
  const { baseByMailbox } = inputs;
  const inputsRef = useLatestRef(inputs);
  /** Mail sent from an address with no mailbox behind it; loaded once per unlock. */
  const [storedSent, setStoredSent] = useState<readonly SentRecord[]>([]);
  /**
   * Mail this tab sent from an address with a mailbox, shown until a sync finds the mailbox's own
   * copy. Never stored: the next unlock retries a failed Sent copy, and the sync after it shows it.
   */
  const [justSent, setJustSent] = useState<readonly VaultSentMessage[]>([]);
  const [sentCopyError, setSentCopyError] = useState<SentCopyProblem | null>(null);
  const [sendRefusal, setSendRefusal] = useState<DraftProblem | null>(null);

  const [sending] = useState(() =>
    createSendAdapter({
      editor,
      persistence,
      inputsRef,
      setStoredSent,
      setJustSent,
      setSentCopyError,
      setSendRefusal,
    }),
  );

  // Retired once its mailbox holds a copy anywhere: in Sent, or wherever it has been moved since.
  useEffect(() => {
    const isSynced = ({ from, messageId }: VaultSentMessage) =>
      Object.values(baseByMailbox[from] ?? {}).some(({ summaries }) =>
        summaries.some(({ envelope }) => envelope?.messageId === messageId),
      );
    if (justSent.some(isSynced)) setJustSent(current => current.filter(sent => !isSynced(sent)));
  }, [baseByMailbox, justSent]);

  // One list for the thread graph: either kind collapses into a server copy by fingerprint.
  const vaultSent = useMemo(() => [...storedSent, ...justSent], [storedSent, justSent]);

  return { storedSent, vaultSent, sentCopyError, sendRefusal, sending };
};
