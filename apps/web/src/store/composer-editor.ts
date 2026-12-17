import type { AddressRecord, InboundAddress } from '@yozz.app/mail/addresses/record';
import type { ComposeDraft, DraftFile } from '@yozz.app/mail/compose/draft';
import type { SaveOutcome } from '@yozz.app/mail/compose/draft-vault';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import type { ThreadState } from '@yozz.app/mail/threads/thread';
import type { FileStore } from '@yozz.app/mail/vault/file-store';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { type RefObject, useRef, useState } from 'react';
import type { SendReport } from '../compose/draft';
import type { ComposeIntent } from '../compose/intent';
import type { ActivityTracker } from '../relay/activity';
import type { RunOn } from '../relay/live';
import type { useVault } from '../vault/session';

/**
 * The draft on screen, the opening of the composer it belongs to, and whether the session either
 * was read in is still open. Persistence, uploads and sending all build on this and own nothing here.
 */

/** What the mailbox half of the store hands the composer half. */
export type ComposerInputs = {
  session: ReturnType<typeof useVault>['session'];
  identities: readonly AddressRecord[];
  mailboxes: readonly InboundAddress[];
  /**
   * The IMAP runner of the session open now, refusing every task once that session has ended.
   * Taken with `watchSession`, before the first await, and carried through the work it starts.
   */
  bindRunOn: () => RunOn;
  /**
   * The inbound record an address has right now, or none once it was removed. A send already
   * claimed files its Sent copy through this, not the record it was composed from, which an edit
   * may have replaced.
   */
  currentMailbox: (address: string) => InboundAddress | undefined;
  sync: (address?: string) => Promise<void>;
  /** The threads as rendered; read by the draft writes, which run outside a render. */
  getThreads: () => readonly ThreadState[];
  /**
   * Authoritative session liveness watcher owned by `MailSessionRuntime`. When omitted (isolated
   * composer tests), `useComposerStore` creates a local session generation advanced on `reset`.
   */
  watchSession?: () => () => boolean;
  baseByMailbox: MailboxSummaries;
  demo: boolean;
  /** Where an upload and a send report themselves while they are on the network. */
  activity: ActivityTracker;
};

export type VaultStores = { readonly store: RecordStore; readonly files: FileStore };

export type SendClaim = Result<{ readonly settled: Promise<SendReport> }, MailConnectionFailure>;

/**
 * One opening of the composer, from its seed to its close. Its autosave, its Send and the flush its
 * close runs all write one record, so they share what this holds, and an answer that lands after
 * it closed is applied to no other opening. Each group below is written by the one module it names;
 * all of it goes when the last of that work lets go of the opening.
 */
export type ComposerOpening = {
  readonly intent: ComposeIntent;
  /** The draft as it opened: a reply opens already holding text, so "did anybody write anything" is measured against this. */
  readonly opened: ComposeDraft;
  /** Not a restored draft, which is text somebody already wrote. */
  readonly isFresh: boolean;
  /** Set once the draft was thrown away or its send is over, so the close that follows does not file it. */
  isDiscarded: boolean;
  /** `composer-persistence.ts`. */
  readonly vaultWrites: {
    /** The record a new compose is minted as, by whichever write needs one first. Cleared by a refusal, which minted nothing. */
    minting: Promise<SaveOutcome> | null;
    /** The autosave writing now; one at a time, since each names the version it read. */
    saving: Promise<void> | null;
    /** The version this opening last wrote, ahead of the render that puts it in the draft. */
    latestDraftId: string | undefined;
  };
  /** `composer-uploads.ts`: how each upload this opening started went, by file id. */
  readonly uploads: Map<string, Promise<DraftFile['upload']>>;
  /** `composer-send-adapter.ts`. */
  readonly sending: {
    /** A Send is waiting or claiming: nothing else writes the record, or the claim names a stale version. */
    isPending: boolean;
    /** The latest Send, from its press: its claim writes the newest text itself, so the closing flush waits for it. */
    claim: Promise<SendClaim> | null;
  };
};

export const openingOf = (
  intent: ComposeIntent,
  opened: ComposeDraft,
  { isFresh }: { readonly isFresh: boolean },
): ComposerOpening => ({
  intent,
  opened,
  isFresh,
  isDiscarded: false,
  vaultWrites: { minting: null, saving: null, latestDraftId: undefined },
  uploads: new Map(),
  sending: { isPending: false, claim: null },
});

/** The value of the latest render, for work that outlives the render it started in. */
export const useLatestRef = <T>(value: T): Readonly<RefObject<T>> => {
  const latestRef = useRef(value);
  latestRef.current = value;
  return latestRef;
};

const createComposerEditor = (
  draftRef: Readonly<RefObject<ComposeDraft | null>>,
  setDraft: (next: (current: ComposeDraft | null) => ComposeDraft | null) => void,
  watchSession: () => () => boolean,
) => {
  let currentOpening: ComposerOpening | null = null;

  const hideDraft = () => setDraft(() => null);
  const close = () => {
    currentOpening = null;
    hideDraft();
  };

  return {
    /** The draft as last rendered. */
    currentDraft: () => draftRef.current,
    /** The opening on screen; `null` once it closes, or the session ends. */
    currentOpening: () => currentOpening,
    isOpen: (opening: ComposerOpening) => currentOpening === opening,
    open: (opening: ComposerOpening) => {
      currentOpening = opening;
      setDraft(() => opening.opened);
    },
    close,
    /** Takes the draft off screen ahead of the close that follows, which still finds the opening. */
    hideDraft,
    /** Changes the draft on screen, if there is one by then. */
    editDraft: (edit: (current: ComposeDraft) => ComposeDraft) =>
      setDraft(current => (current === null ? current : edit(current))),
    /**
     * Taken before an await: whether the session it was taken in is still the open one. Whatever
     * awaited across its end holds that session's plaintext, so it checks before writing any state.
     */
    watchSession,
  };
};

export type ComposerEditor = ReturnType<typeof createComposerEditor>;

export const useComposerEditor = (watchSession: () => () => boolean) => {
  const [draft, setDraft] = useState<ComposeDraft | null>(null);
  const draftRef = useLatestRef(draft);
  const [editor] = useState(() => createComposerEditor(draftRef, setDraft, watchSession));
  return { draft, editor };
};
