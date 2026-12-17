import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import type { ComposeDraft, ComposeSeed, DraftContent } from '@yozz.app/mail/compose/draft';
import type { DeleteOutcome, DraftHandle, SaveOutcome } from '@yozz.app/mail/compose/draft-vault';
import type { Attachment } from '@yozz.app/mail/threads/thread';
import { useEffect, useMemo, useState } from 'react';
import { loadDraft } from '../compose/draft-device';
import { type ComposeIntent, draftKeyOfIntent, isUntouched } from '../compose/intent';
import type { SessionEnded } from '../vault/unlock';
import {
  type ComposerInputs,
  openingOf,
  type SendClaim,
  useComposerEditor,
  useLatestRef,
  type VaultStores,
} from './composer-editor';
import {
  clearDeviceDraft,
  draftFieldsOf,
  importDraftVault,
  useDraftPersistence,
} from './composer-persistence';
import { type DraftProblem, type SentCopyProblem, useSendAdapter } from './composer-send-adapter';
import { useOpenDraftSend, useUnconfirmedSendSettlement } from './composer-send-watch';
import { draftFileOfSeed, useAttachmentUploads } from './composer-uploads';
import { createSessionGeneration } from './mail-session';

/**
 * Split from the mailbox half, which hands it the mailboxes, the live connections and the threads;
 * it hands back the composer `useComposer` exposes, the drafts and actions `useMail` carries, and
 * the load and reset the session effect calls.
 *
 * What opens and closes the composer is here; the work each opening starts belongs to one module:
 * `composer-editor.ts` the draft on screen and the session watch, `composer-persistence.ts` where a
 * draft is kept, `composer-uploads.ts` its files, `composer-send-adapter.ts` sending it and
 * `composer-send-watch.ts` the sends running elsewhere.
 *
 * Teardown, by what ended:
 * - a close (`closeComposer`) lets go of the opening; a save, an upload or a claim under way
 *   finishes, and touches no later opening;
 * - a discard marks the opening first, so its close files nothing;
 * - the session (`reset`) ends every `watchSession`, so whatever was in flight writes no state after
 *   it, and starts no new vault write;
 * - an unmount clears the timers, each by the effect that set it.
 */

export type { DraftProblem, SentCopyProblem } from './composer-send-adapter';

/**
 * What the rest of the app reads of the composer's half, carried by `useMail`. Nothing here moves on
 * a keystroke, so no list or rail re-renders while somebody types.
 */
export type ComposerShared = {
  /** Every live draft in the vault, other devices' included. */
  drafts: readonly DraftHandle[];
  /**
   * A send whose Sent-folder copy did not store, and the draft it was; cleared by the next send
   * that does.
   */
  sentCopyError: SentCopyProblem | null;
  /** Writes a draft record from outside the composer (agent tools). Refused while the composer holds that draft. */
  writeDraft: (input: {
    readonly draftId?: string;
    readonly content: DraftContent;
  }) => Promise<SaveOutcome | { readonly ok: false; readonly reason: 'busy' | 'locked' | 'ended' }>;
  /** Tombstones a draft record from outside the composer, and expunges its IMAP copy. */
  removeDraft: (
    draftId: string,
  ) => Promise<DeleteOutcome | SessionEnded | { readonly outcome: 'busy' | 'locked' }>;
  /**
   * Taken before a caller's own await: whether the session it was taken in is still open. The
   * composer outlives the session, so an answer that lands after it ended is shown nowhere.
   */
  watchSession: () => () => boolean;
  /** A file kept in R2, when something on screen asks for it. */
  readStoredFile: (fileId: string) => Promise<Uint8Array<ArrayBuffer> | null>;
};

/** The open draft and what edits and sends it, carried by `useComposer` alone: it moves on every keystroke. */
export type Composer = {
  draft: ComposeDraft | null;
  /** Another device moved this draft on while it was open here; nothing is written until resolved. */
  draftConflict: DraftHandle | null;
  /** Set while the newest text has not reached the vault. */
  draftError: string | null;
  /** `'theirs'` replaces the editor's text with the winner; `'mine'` saves what is on screen over it. Never automatic. */
  resolveDraftConflict: (choice: 'theirs' | 'mine') => void;
  /** `'sending'`: a send is running, here or elsewhere. `'unconfirmed'`: nobody saw SMTP's answer. `'accepted'`: it went out, and only its copy in Sent is left. */
  openSendState: 'sending' | 'unconfirmed' | 'accepted' | null;
  /** The mail server's refusal of a send, kept for the draft it gave back until it is sent again. */
  sendRefusal: DraftProblem | null;
  /** No write may change the open draft: a send is running, or its lost answer waits on the person. */
  isOpenDraftFrozen: boolean;
  /** The send on the open draft has ended and its record is gone, so nothing may write or send it; it is closing. */
  isOpenSendOver: boolean;
  /**
   * Takes over a send nobody is running: an unconfirmed one goes out again with the same message, an
   * accepted one tries its copy. Answers as `send` does; `null` means it is running after all, which
   * the banner now says.
   */
  sendAgain: () => Promise<SendClaim | null>;
  /** Tombstones an accepted send whose copy can't land. */
  finishWithoutCopy: () => Promise<void>;
  /** Puts the unconfirmed send aside so the draft can be written again. Discard stays refused. */
  backToEditing: () => Promise<void>;
  /**
   * `?compose=` decides whether the composer is on screen; this follows it. A device-stored draft
   * for the same intent wins over the seed.
   */
  seedDraft: (intent: ComposeIntent | undefined, seed: ComposeSeed) => ComposeDraft | null;
  updateDraft: (changes: Partial<ComposeDraft>) => void;
  /**
   * Throws the open draft away before anything awaits, so the caller closes the composer straight
   * after; the promise is the vault's answer, which arrives with the composer gone.
   */
  discardDraft: () => Promise<DeleteOutcome | SessionEnded>;
  /**
   * Sends the draft over its identity's SMTP. Waits for uploads under way, and resolves at the
   * claim, where the message is frozen into the record; a refusal before then is an error the
   * composer shows, and everything after is reported through `settled`. A send claimed as its
   * session ends still goes out, and settles as `ended`.
   */
  send: () => Promise<SendClaim>;
  /** Each file uploads at once, under a fresh id. */
  attach: (attachments: readonly Attachment[]) => void;
  detach: (fileId: string) => void;
  /** A new upload under a new id: a retried attempt whose answer was lost may still land under the old one. */
  retryUpload: (fileId: string) => void;
};

const draftOfHandle = ({ record, draftKey, draftId }: DraftHandle): ComposeDraft => {
  const { inReplyTo, references, ownerAccount } = record;
  return {
    startedAsReply: inReplyTo !== undefined,
    ...draftFieldsOf(record),
    ...(inReplyTo !== undefined && { inReplyTo }),
    ...(references !== undefined && { references }),
    draftKey,
    draftId,
    ...(ownerAccount !== undefined && { ownerAccount }),
  };
};

const draftOfSeed = (
  { attachments = [], ...seed }: ComposeSeed,
  { isDemoSend }: { readonly isDemoSend: boolean },
): ComposeDraft => ({
  // The intent's seed says whether a quoted original opened with it, not the agent's text.
  startedAsReply: seed.body !== undefined && seed.body !== '',
  to: '',
  cc: '',
  bcc: '',
  subject: '',
  body: '',
  attachments: attachments.map(file => draftFileOfSeed(file, { isDemoSend })),
  ...seed,
  // Resolved last: an identity can be deleted, and a seed may pass `undefined`.
  identityId: seed.identityId ?? '',
});

export const useComposerStore = (inputs: ComposerInputs) => {
  const { session, identities, baseByMailbox } = inputs;
  const inputsRef = useLatestRef(inputs);
  const [sessionWatch] = useState(() => {
    if (inputs.watchSession !== undefined) {
      return { watch: inputs.watchSession, endIfOwned: () => {} };
    }
    const localGeneration = createSessionGeneration();
    return {
      watch: localGeneration.watch,
      endIfOwned: () => {
        localGeneration.advance();
      },
    };
  });

  const { draft, editor } = useComposerEditor(sessionWatch.watch);
  // Before the hooks that watch sends: its effect writes the device copy theirs may then clear.
  const { drafts, openHandle, draftConflict, draftError, persistence } = useDraftPersistence(
    editor,
    draft,
    inputs,
  );
  const uploads = useAttachmentUploads(editor, inputs);
  const { storedSent, vaultSent, sentCopyError, sendRefusal, sending } = useSendAdapter(
    editor,
    persistence,
    inputs,
  );
  const { isOpenSendOver, isOpenDraftFrozen, openSendState } = useOpenDraftSend({
    editor,
    persistence,
    draft,
    openHandle,
    session,
  });
  useUnconfirmedSendSettlement({ editor, persistence, drafts, baseByMailbox, session });

  // An address removed while the draft is open leaves From blank, never another address. Waits for
  // identities to exist: a draft restored on boot names its sender before the vault has answered.
  useEffect(() => {
    if (identities.length === 0) return;
    editor.editDraft(current =>
      current.identityId === '' || identities.some(({ address }) => address === current.identityId)
        ? current
        : { ...current, identityId: '' },
    );
  }, [identities, editor]);

  const [actions] = useState(() => {
    const closeComposer = () => {
      // Read before the close lets go of both.
      const closed = editor.currentDraft();
      const opening = editor.currentOpening();
      const { session: openSession, demo } = inputsRef.current;
      editor.close();
      if (
        closed === null ||
        opening === null ||
        openSession === null ||
        demo ||
        opening.isDiscarded
      ) {
        clearDeviceDraft(openSession?.userId);
        return;
      }
      const isUnwritten =
        // Pressing Send is meaning to keep it.
        opening.sending.claim === null &&
        opening.isFresh &&
        draftKeyOfIntent(opening.intent) === null &&
        isUntouched(closed, opening.opened);
      void (isUnwritten
        ? persistence.abandonDraft(openSession, closed)
        : persistence.fileClosedDraft(opening, openSession, closed));
    };

    /** A `draft:` intent opens a record, never creates one. */
    const openVaultDraft = (intent: ComposeIntent, draftKey: string) => {
      const handle = persistence.findDraft(draftKey);
      if (handle === undefined) {
        editor.close();
        return null;
      }
      const opened = draftOfHandle(handle);
      editor.open(openingOf(intent, opened, { isFresh: false }));
      return opened;
    };

    /** This device's copy of a draft, naming the version the vault has now when it lists one. */
    const restoreDeviceDraft = (intent: ComposeIntent) => {
      const userId = inputsRef.current.session?.userId;
      // ponytail: one restored while its Send is still minting becomes a second record
      // (DECISIONS.md, 2026-10-09).
      const restored = userId === undefined ? null : loadDraft(userId, intent);
      if (restored?.draftKey === undefined) return restored;
      const handle = persistence.findDraft(restored.draftKey);
      return handle === undefined ? restored : { ...restored, draftId: handle.draftId };
    };

    const seedDraft: Composer['seedDraft'] = (intent, seed) => {
      if (intent === undefined) {
        closeComposer();
        return null;
      }
      const draftKey = draftKeyOfIntent(intent);
      if (draftKey !== null) return openVaultDraft(intent, draftKey);
      const restored = restoreDeviceDraft(intent);
      const opened = restored ?? draftOfSeed(seed, { isDemoSend: inputsRef.current.demo });
      const opening = openingOf(intent, opened, { isFresh: restored === null });
      editor.open(opening);
      uploads.startUploads(opening, opened.attachments);
      return opened;
    };

    /** The vault's drafts and sent records, then the sends this vault left in flight. */
    const load = async (
      stores: VaultStores,
      records: readonly AddressRecord[],
      isCancelled: () => boolean,
    ) => {
      const { store, files } = stores;
      // Before the first await: a send resumed below copies into this session's mailboxes or nowhere.
      const runOn = inputsRef.current.bindRunOn();
      const [
        { listDrafts, purgeExpiredDrafts, purgeSendLeases },
        { listSentRecords },
        { collectFiles },
      ] = await Promise.all([
        importDraftVault(),
        import('@yozz.app/mail/compose/sent-vault'),
        import('@yozz.app/mail/collect-files'),
      ]);
      /** What the vault holds now, shown unless the session ended under the read. */
      const showVault = async () => {
        const [listedDrafts, listedSent] = await Promise.all([
          listDrafts(store),
          listSentRecords(store),
        ]);
        if (isCancelled()) return null;
        persistence.setDrafts(listedDrafts);
        sending.setStoredSent(listedSent);
        return listedDrafts;
      };
      // Before listing, so an expired tombstone stops costing storage.
      await purgeExpiredDrafts(store, Date.now());
      await purgeSendLeases(store, Date.now());
      const interrupted = await showVault();
      // An ended session resumes nothing; the next unlock of this vault finds the same phases.
      if (interrupted === null) return;
      await sending.resumeInterrupted({
        stores,
        runOn,
        drafts: interrupted,
        identities: records,
        isCancelled,
      });
      // Again: a resume may have moved a send-only message out of Drafts and into Sent.
      if ((await showVault()) === null) return;
      // Last, and in the background: nothing on screen waits for it, and the next unlock tries again.
      void collectFiles(store, files, Date.now()).catch(() => undefined);
    };

    return {
      seedDraft,
      load,
      updateDraft: (changes: Partial<ComposeDraft>) =>
        editor.editDraft(current => ({ ...current, ...changes })),
      readStoredFile: async (fileId: string) =>
        (await inputsRef.current.session?.files.get(fileId)) ?? null,
      /** Everything here is this user's plaintext; the provider outlives the session. */
      reset: (userId: string) => {
        sessionWatch.endIfOwned();
        editor.close();
        persistence.reset(userId);
        sending.reset();
      },
    };
  });

  const shared = useMemo<ComposerShared>(
    () => ({
      drafts,
      sentCopyError,
      writeDraft: persistence.writeDraft,
      removeDraft: persistence.removeDraft,
      watchSession: editor.watchSession,
      readStoredFile: actions.readStoredFile,
    }),
    [drafts, sentCopyError, persistence, editor, actions],
  );

  const composer = useMemo<Composer>(
    () => ({
      draft,
      draftConflict,
      draftError,
      resolveDraftConflict: persistence.resolveDraftConflict,
      openSendState,
      sendRefusal,
      isOpenDraftFrozen,
      isOpenSendOver,
      sendAgain: sending.sendAgain,
      finishWithoutCopy: sending.finishWithoutCopy,
      backToEditing: sending.backToEditing,
      seedDraft: actions.seedDraft,
      updateDraft: actions.updateDraft,
      discardDraft: persistence.discardOpenDraft,
      send: sending.send,
      attach: uploads.attach,
      detach: uploads.detach,
      retryUpload: uploads.retryUpload,
    }),
    [
      draft,
      draftConflict,
      draftError,
      openSendState,
      sendRefusal,
      isOpenDraftFrozen,
      isOpenSendOver,
      persistence,
      uploads,
      sending,
      actions,
    ],
  );

  return { composer, shared, load: actions.load, reset: actions.reset, vaultSent, storedSent };
};
