import { fail, type MailConnectionFailure, ok, type Result } from '../connection.ts';
import type { RecordStore } from '../vault/record-store.ts';
import type { DraftRecord, FrozenMessage } from './draft-record.ts';
import type { DraftHandle } from './draft-version.ts';
import {
  assembleMessage,
  isUnconfirmedSubmission,
  type ReadFile,
  type SentCopyFailure,
  withBccLine,
} from './send.ts';
import { advanceSend, completeSend, reclaimSend, releaseSend } from './send-claim.ts';
import { keepSendLease } from './send-lease.ts';

/**
 * Each phase is written before the step it names, so a crash repeats a step that finds its own
 * earlier attempt: (0) `submitting` claim, (1) SMTP submit, (2) Sent copy, (3) tombstone the draft,
 * (4) expunge the IMAP mirror. Only `submitting` is ambiguous, so it is never resumed automatically;
 * a submission whose answer was lost moves to `unconfirmed`, which only the person settles.
 */

type Send = NonNullable<DraftRecord['send']>;
export type SendTarget = NonNullable<Send['target']>;
/** Where the Sent copy landed. */
export type SentLocator = NonNullable<Send['locator']>;

export type SendEffects = {
  readonly store: RecordStore;
  /** A frozen message's file: bytes this device already holds first, R2 otherwise. */
  readonly readFile: ReadFile;
  /** A failure after the end of `DATA` must say so (`isUnconfirmedSubmission`). */
  readonly submit: (
    bytes: Uint8Array,
    handle: DraftHandle,
  ) => Promise<Result<void, MailConnectionFailure>>;
  /**
   * Phase (2). Idempotent by contract: it looks for its own earlier copy first. `null` means no
   * locator to report. `assembleCopy` reads the files, which a copy in the vault needs no bytes of.
   */
  readonly copyToSent: (
    target: SendTarget,
    frozen: {
      readonly message: FrozenMessage;
      readonly assembleCopy: () => Promise<Result<Uint8Array, MailConnectionFailure>>;
    },
    handle: DraftHandle,
  ) => Promise<Result<SentLocator | null, SentCopyFailure>>;
  /** Phase (4). Best effort: the mirror task retries whatever this leaves behind. */
  readonly expungeMirror: (handle: DraftHandle) => Promise<void>;
  readonly now: () => number;
};

export type SendProgress =
  /** With no Sent folder there is no copy, and no retry could make one. */
  | {
      readonly done: true;
      readonly sentCopy: Result<void, Extract<SentCopyFailure, { kind: 'no-sent-folder' }>>;
    }
  /** Refused before the end of `DATA`, or a file could not be read: the claim is lifted. */
  | {
      readonly done: false;
      readonly reason: 'refused';
      readonly error: MailConnectionFailure;
      /** The same draft may well send once the file can be read. */
      readonly isFileUnreadable: boolean;
    }
  /** It went out, the copy did not; the next unlock retries the copy. */
  | { readonly done: false; readonly reason: 'copy-pending'; readonly error: MailConnectionFailure }
  /** The record moved on without us, or carries no message to resume from. */
  | { readonly done: false; readonly reason: 'abandoned' }
  /** SMTP's answer to phase (1) was lost, or never recorded. */
  | { readonly done: false; readonly reason: 'unconfirmed' };

/** The phase a listed draft is stuck in, if any. */
export const sendPhaseOf = (record: DraftRecord): Send['state'] | null =>
  record.send?.state ?? null;

/** One phase's end: the record it left for the next phase, or why the send stops here. */
type PhaseOutcome = { readonly next: DraftHandle } | { readonly stop: SendProgress };
const stopWith = (stop: SendProgress): PhaseOutcome => ({ stop });

/** Phase (1). */
const submitMessage = async (
  { store, submit }: SendEffects,
  handle: DraftHandle,
  send: Send,
  assemble: () => ReturnType<typeof assembleMessage>,
): Promise<PhaseOutcome> => {
  const { draftId } = handle;
  const assembled = await assemble();
  if (!assembled.ok) {
    // Nothing was written to SMTP, so this is a refusal: the person gets their draft back.
    await releaseSend(store, draftId);
    const { error } = assembled;
    return stopWith({ done: false, reason: 'refused', error, isFileUnreadable: true });
  }
  const submitted = await submit(assembled.value, handle);
  if (!submitted.ok && isUnconfirmedSubmission(submitted.error)) {
    // The server may hold it: recorded as such at once, so every device offers to settle it.
    await advanceSend(store, draftId, { ...send, state: 'unconfirmed' });
    return stopWith({ done: false, reason: 'unconfirmed' });
  }
  if (!submitted.ok) {
    await releaseSend(store, draftId);
    const { error } = submitted;
    return stopWith({ done: false, reason: 'refused', error, isFileUnreadable: false });
  }
  const advanced = await advanceSend(store, draftId, { ...send, state: 'submitted' });
  // Out, but the record still says `submitting`, so the next unlock asks rather than guesses.
  return advanced ? { next: advanced } : stopWith({ done: false, reason: 'unconfirmed' });
};

/** Phase (2). */
const copySentMessage = async (
  { store, copyToSent, expungeMirror, now }: SendEffects,
  handle: DraftHandle,
  send: Send,
  target: SendTarget,
  frozen: Parameters<SendEffects['copyToSent']>[1],
): Promise<PhaseOutcome> => {
  const { draftId } = handle;
  const copied = await copyToSent(target, frozen, handle);
  if (copied.ok) {
    const advanced = await advanceSend(store, draftId, {
      ...send,
      state: 'copied',
      ...(copied.value !== null && { locator: copied.value }),
    });
    return advanced ? { next: advanced } : stopWith({ done: false, reason: 'abandoned' });
  }
  const { error } = copied;
  if (error.kind === 'no-sent-folder') {
    // Not `copied`: there is no copy, and a crash here only asks the same question again.
    await completeSend(store, draftId, send.messageId, now(), { isSentWithoutCopy: true });
    await expungeMirror(handle);
    return stopWith({ done: true, sentCopy: fail(error) });
  }
  // Nobody is running it now, so the claim is dated back: the next run need not wait it out.
  await advanceSend(store, draftId, { ...send, claimedAt: 0 }).catch(() => null);
  return stopWith({ done: false, reason: 'copy-pending', error });
};

const runSend = async (effects: SendEffects, claimed: DraftHandle): Promise<SendProgress> => {
  const { store, readFile, expungeMirror, now } = effects;
  const { send, attachments } = claimed.record;
  if (!send) return { done: false, reason: 'abandoned' };
  const { message, target } = send;
  if (!message || !target) {
    // A claim with nothing to resume from: another build's, or a device that died before storing it.
    await releaseSend(store, claimed.draftId);
    return { done: false, reason: 'abandoned' };
  }
  // Only the person, or the message turning up in Sent, settles a lost answer.
  if (send.state === 'unconfirmed') return { done: false, reason: 'unconfirmed' };

  // Files are read once, and only by a step that needs them: `copied` has nothing left to send.
  let assembling: ReturnType<typeof assembleMessage> | undefined;
  const assemble = () => {
    assembling ??= assembleMessage(
      message,
      readFile,
      fileId => attachments?.find(({ id }) => id === fileId)?.name ?? 'an attached file',
    );
    return assembling;
  };
  const assembleCopy = async () => {
    const assembled = await assemble();
    return assembled.ok ? ok(withBccLine(assembled.value, message.bcc)) : assembled;
  };

  let handle = claimed;
  if (send.state === 'submitting') {
    const submission = await submitMessage(effects, handle, send, assemble);
    if ('stop' in submission) return submission.stop;
    handle = submission.next;
  }
  const submittedSend = handle.record.send;
  if (submittedSend?.state === 'submitted') {
    const frozen = { message, assembleCopy };
    const copy = await copySentMessage(effects, handle, submittedSend, target, frozen);
    if ('stop' in copy) return copy.stop;
    handle = copy.next;
  }
  await completeSend(store, handle.draftId, send.messageId, now());
  await expungeMirror(handle);
  return { done: true, sentCopy: ok(undefined) };
};

/**
 * Everything after a claim, for a fresh send and a resumed one alike. Its lease is renewed for as
 * long as this runs, however it ends.
 */
export const driveSend = async (
  effects: SendEffects,
  claimed: DraftHandle,
): Promise<SendProgress> => {
  const { send } = claimed.record;
  if (!send) return { done: false, reason: 'abandoned' };
  const stopRenewing = keepSendLease(effects.store, send.opId, effects.now);
  try {
    return await runSend(effects, claimed);
  } finally {
    await stopRenewing();
  }
};

/**
 * Finishes every send SMTP accepted and nobody is running any more. `submitting` and `unconfirmed`
 * are skipped: a duplicate is not a background task's decision.
 */
export const resumeSends = async (
  drafts: readonly DraftHandle[],
  effectsFor: (handle: DraftHandle) => SendEffects | null,
): Promise<void> => {
  for (const handle of drafts) {
    const state = handle.record.send?.state;
    if (state !== 'submitted' && state !== 'copied') continue;
    const effects = effectsFor(handle);
    if (!effects) continue;
    const reclaimed = await reclaimSend(effects.store, handle.draftId, effects.now());
    if (reclaimed) await driveSend(effects, reclaimed);
  }
};
