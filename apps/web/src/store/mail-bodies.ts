import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import type { SentRecord } from '@yozz.app/mail/compose/sent-record';
import type { MailConnectionFailure, Result } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import type { FetchedBody } from '@yozz.app/mail/threads/bodies';
import {
  type BodyEntry,
  type BodyOutcome,
  MAX_CACHED_BODY_BYTES,
  type Previews,
  previewKey,
  withoutMailboxPreviews,
} from '@yozz.app/mail/threads/body-state';
import type { TxtLookup } from '@yozz.app/mail/threads/dkim';
import {
  isServerCopy,
  type Location,
  type SenderCheck,
  selectRawCopy,
  senderCheckOf,
  type ThreadState,
} from '@yozz.app/mail/threads/thread';
import type { Dispatch, SetStateAction } from 'react';
import { type MailProblem, mailProblemOf, webMailDiagnostic } from '../relay/mail-problem';
import { clearCachedFrames } from '../threads/frame-cache';
import { isDemo } from '../ui/chrome';
import {
  failureFromError,
  loadCacheMod,
  type MailSessionRuntime,
  MOVE_PENDING,
  omitKey,
  type SyncCompletedEvent,
} from './mail-session';

const PREFETCH_BODY_LIMIT = 30;

/** A message's untouched RFC 5322 bytes, for the `.eml` download. */
export type RawMessageOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: 'stale' }
  | { readonly ok: false; readonly reason: 'failed'; readonly message: string };

export type MailBodiesStateReader = {
  readonly getUserId: () => string | null;
  readonly getThreads: () => readonly ThreadState[];
  readonly getVaultSentRecord: (messageId: string) => SentRecord | undefined;
};

export type MailBodiesDeps = {
  readonly sessionRuntime: MailSessionRuntime;
  readonly lookupTxt: TxtLookup;
  readonly state: MailBodiesStateReader;
  readonly readStoredFile: (fileId: string) => Promise<Uint8Array<ArrayBuffer> | null>;
  readonly resolveLocation: (original: Location) => Location | null;
  readonly requestMailboxSync: (mailbox: InboundAddress) => Promise<void>;
  readonly setBodiesById: Dispatch<SetStateAction<Readonly<Record<string, BodyEntry>>>>;
  readonly setPreviews: Dispatch<SetStateAction<Previews>>;
  readonly setMailError: Dispatch<SetStateAction<MailProblem | null>>;
};

export type MailBodiesController = {
  readonly loadBody: (threadId: string, messageId: string) => Promise<BodyOutcome>;
  readonly fetchRawMessage: (
    threadId: string,
    messageId: string,
    preferredMailbox?: string,
  ) => Promise<RawMessageOutcome>;
  readonly prefetchMailboxBodies: (completed: SyncCompletedEvent) => void;
  readonly mergePreviews: (incoming: Previews) => void;
  readonly clearMailboxPreviews: (address: string) => void;
  readonly dropMailbox: (address: string) => void;
  readonly reset: () => void;
};

const loadedBodyFrom = (
  body: Omit<FetchedBody, 'dkim'>,
  senderCheck: SenderCheck,
): BodyOutcome => ({
  status: 'loaded',
  body: body.paragraphs,
  html: body.html,
  hasTextPart: body.hasTextPart,
  htmlSaysMore: body.htmlSaysMore,
  inlineImagesTruncated: body.inlineImagesTruncated,
  attachments: body.attachments,
  unsubscribe: body.unsubscribe,
  senderCheck,
});

export const createMailBodiesController = ({
  sessionRuntime,
  lookupTxt,
  state,
  readStoredFile,
  resolveLocation,
  requestMailboxSync,
  setBodiesById,
  setPreviews,
  setMailError,
}: MailBodiesDeps): MailBodiesController => {
  const inFlightBodies = new Map<
    string,
    { readonly mailbox: string; readonly promise: Promise<BodyOutcome> }
  >();

  const loadBody = (threadId: string, messageId: string): Promise<BodyOutcome> => {
    const failedOutcome = { status: 'failed' } as const;
    const message = state
      .getThreads()
      .find(thread => thread.id === threadId)
      ?.messages.find(candidate => candidate.id === messageId);
    if (message === undefined) return Promise.resolve(failedOutcome);

    // Joined even when the body is on screen: the fetch resolves with its sender check settled, and a
    // caller that reads once (the agent tools) must never see one still pending.
    const existing = inFlightBodies.get(messageId);
    if (existing !== undefined) return existing.promise;

    if (message.bodyStatus === undefined) {
      return Promise.resolve({
        status: 'loaded',
        body: message.body,
        html: message.html,
        hasTextPart: message.hasTextPart,
        htmlSaysMore: message.htmlSaysMore,
        inlineImagesTruncated: message.inlineImagesTruncated,
        attachments: message.attachments,
        unsubscribe: message.unsubscribe,
        senderCheck: message.senderCheck,
      });
    }

    const userId = state.getUserId();
    // Any copy will do for a body, where this session's moves have put it.
    // ponytail: a move still on its way is not followed, so a fetch queued behind it fails with Retry.
    // Un-park when seen.
    const placedLocation = (message.locations ?? [])
      .map(original => resolveLocation(original))
      .find(location => location !== null);
    // Moved, and the server did not say where: only a body cached before the move can be shown.
    const selectedCopy = placedLocation ?? message.locations?.[0];
    const mailbox =
      selectedCopy === undefined
        ? undefined
        : sessionRuntime.mailboxes().find(candidate => candidate.address === selectedCopy.mailbox);
    if (selectedCopy === undefined || userId === null || mailbox === undefined) {
      return Promise.resolve(failedOutcome);
    }

    const { folder, uid: copyUid, mailbox: mailboxAddress } = selectedCopy;
    const setEntry = (entry: BodyEntry) =>
      setBodiesById(current => ({ ...current, [messageId]: entry }));
    /** Over this fetch's own entry, or one another mailbox's edit cleared; never over a newer fetch's. */
    const setEntryIfCurrent = (expected: BodyEntry, next: BodyEntry) =>
      setBodiesById(current =>
        current[messageId] === expected || current[messageId] === undefined
          ? { ...current, [messageId]: next }
          : current,
      );

    const loadingEntry: BodyEntry = { status: 'loading' };
    const guard = sessionRuntime.captureGuard();
    const isStale = () => guard.isMailboxStale(mailbox);
    /**
     * Retires this fetch if its record has moved on. Its entry goes, back to `pending`, the one status
     * that loads again with the current credentials; left `loading` or `checking` it would stay so.
     */
    const isRetired = (ownEntry: BodyEntry = loadingEntry) => {
      if (!isStale()) return false;
      if (guard.isCurrent()) {
        setBodiesById(current =>
          current[messageId] === ownEntry ? omitKey(current, messageId) : current,
        );
      }
      return true;
    };

    const runOn = sessionRuntime.bindRunOn();
    const promise = (async (): Promise<BodyOutcome> => {
      try {
        const [{ fetchOpenBodyAt }, { createMailCache }] = await Promise.all([
          import('@yozz.app/mail/threads/bodies'),
          loadCacheMod(),
        ]);
        const folderCache = createMailCache(userId, mailboxAddress).folder(folder);
        const cachedBody = await folderCache.getBody(copyUid);
        if (isRetired()) return failedOutcome;

        if (cachedBody === null && placedLocation === undefined) {
          setEntry(failedOutcome);
          setMailError({ message: `message not loaded · ${MOVE_PENDING}` });
          // The sync says where it went, so the Retry this offers can find it.
          void requestMailboxSync(mailbox);
          return failedOutcome;
        }
        if (cachedBody !== null) {
          const loaded = loadedBodyFrom(
            cachedBody,
            senderCheckOf(cachedBody.dkim, message.fromAddress),
          );
          setEntry(loaded);
          setMailError(null);
          return loaded;
        }

        // Only the network says "Loading…": a body on the device replaces `pending` directly.
        setEntry(loadingEntry);
        const result = await fetchOpenBodyAt(
          runOn(mailbox),
          folderCache,
          selectedCopy,
          selectedCopy.rawSize ?? message.rawSize,
          lookupTxt,
          isStale,
        );
        if (isRetired()) return failedOutcome;

        if (!result.ok) {
          const diagnostic = webMailDiagnostic({
            failure: result.error,
            record: mailbox,
            server: 'imap',
            operation: 'imap.fetch',
            folderRole: folder,
          });
          const failedFetch: BodyOutcome = {
            status: 'failed',
            ...(diagnostic !== undefined && { diagnostic }),
          };
          setEntry(failedFetch);
          setMailError(
            mailProblemOf(
              `message not loaded · ${describeMailFailure(result.error, mailbox.imap.host)}`,
              diagnostic,
            ),
          );
          return failedFetch;
        }

        // Readable now; its sender check reads as pending until the DNS answer lands.
        const checkingEntry = loadedBodyFrom(result.value.body, { status: 'checking' });
        setEntryIfCurrent(loadingEntry, checkingEntry);
        setMailError(null);

        const { dkim } = await result.value.check;
        if (isRetired(checkingEntry)) return failedOutcome;
        const loaded = loadedBodyFrom(result.value.body, senderCheckOf(dkim, message.fromAddress));
        setEntryIfCurrent(checkingEntry, loaded);
        return loaded;
      } catch (error) {
        if (isRetired()) return failedOutcome;
        setEntry(failedOutcome);
        // This client's own failure: its text is never reported, so it carries no diagnostic.
        setMailError({
          message: `message not loaded · ${describeMailFailure(failureFromError(error), mailbox.imap.host)}`,
        });
        return failedOutcome;
      }
    })();

    inFlightBodies.set(messageId, { mailbox: mailboxAddress, promise });
    // By identity: an edit may have cleared this fetch's slot for a newer one.
    void promise.finally(() => {
      if (inFlightBodies.get(messageId)?.promise === promise) {
        inFlightBodies.delete(messageId);
      }
    });
    return promise;
  };

  const fetchRawMessage = async (
    threadId: string,
    messageId: string,
    preferredMailbox?: string,
  ): Promise<RawMessageOutcome> => {
    const failedMessage = (message: string): RawMessageOutcome => ({
      ok: false,
      reason: 'failed',
      message,
    });
    if (isDemo()) return failedMessage('Unavailable in demo mode.');

    const message = state
      .getThreads()
      .find(thread => thread.id === threadId)
      ?.messages.find(candidate => candidate.id === messageId);
    if (message === undefined || message.isDraft === true) {
      return failedMessage('Message not found.');
    }

    const userId = state.getUserId();
    const guard = sessionRuntime.captureGuard();
    const runRaw = async (
      isStale: () => boolean,
      host: string,
      task: () => Promise<Result<Uint8Array, MailConnectionFailure>>,
      shouldCopyBytes = false,
    ): Promise<RawMessageOutcome> => {
      try {
        const result = await task();
        if (isStale()) return { ok: false, reason: 'stale' };
        return result.ok
          ? {
              ok: true,
              bytes: shouldCopyBytes
                ? result.value.slice()
                : (result.value as Uint8Array<ArrayBuffer>),
            }
          : failedMessage(describeMailFailure(result.error, host));
      } catch (error) {
        return isStale()
          ? { ok: false, reason: 'stale' }
          : failedMessage(describeMailFailure(failureFromError(error), host));
      }
    };

    const serverLocations = (message.locations ?? []).filter(isServerCopy);
    if (serverLocations.length > 0) {
      const trackedCopies = serverLocations.map(original => ({
        original,
        resolved: resolveLocation(original),
      }));
      const exactMatches =
        preferredMailbox === undefined
          ? []
          : trackedCopies.filter(({ original }) => original.mailbox === preferredMailbox);
      const preferredMatches =
        exactMatches.length > 0 || preferredMailbox === undefined
          ? exactMatches
          : trackedCopies.filter(
              ({ original }) => original.mailbox.toLowerCase() === preferredMailbox.toLowerCase(),
            );
      const scopedCopies = preferredMatches.length > 0 ? preferredMatches : trackedCopies;
      const resolvedCopies = scopedCopies.flatMap(({ resolved }) =>
        resolved === null ? [] : [resolved],
      );
      if (resolvedCopies.length === 0) {
        const pendingMailbox = sessionRuntime
          .mailboxes()
          .find(candidate => candidate.address === scopedCopies[0]?.original.mailbox);
        if (pendingMailbox !== undefined) void requestMailboxSync(pendingMailbox);
        return failedMessage(MOVE_PENDING);
      }

      const selectedCopy = selectRawCopy(resolvedCopies, preferredMailbox);
      const mailbox =
        selectedCopy === undefined
          ? undefined
          : sessionRuntime
              .mailboxes()
              .find(candidate => candidate.address === selectedCopy.mailbox);
      if (selectedCopy === undefined || userId === null || mailbox === undefined) {
        return failedMessage('That mailbox is not connected.');
      }

      const isStale = () => guard.isMailboxStale(mailbox);
      const runOn = sessionRuntime.bindRunOn();
      return runRaw(isStale, mailbox.imap.host, async () => {
        const [{ fetchRawAt }, { createMailCache }] = await Promise.all([
          import('@yozz.app/mail/threads/bodies'),
          loadCacheMod(),
        ]);
        return fetchRawAt(
          runOn(mailbox),
          createMailCache(userId, selectedCopy.mailbox).folder(selectedCopy.folder),
          selectedCopy,
          selectedCopy.rawSize,
          { isFreshSelect: true },
        );
      });
    }

    const sentRecord =
      message.messageId === undefined ? undefined : state.getVaultSentRecord(message.messageId);
    if (sentRecord?.message === undefined || userId === null) {
      return failedMessage('No .eml copy is stored for this message.');
    }

    const frozenMessage = sentRecord.message;
    return runRaw(
      () => !guard.isCurrent(),
      sentRecord.from,
      async () => {
        const { assembleMessage } = await import('@yozz.app/mail/compose/send');
        return assembleMessage(
          frozenMessage,
          readStoredFile,
          fileId =>
            sentRecord.attachments?.find(({ id }) => id === fileId)?.name ?? 'an attached file',
        );
      },
      true,
    );
  };

  return {
    loadBody,
    fetchRawMessage,
    prefetchMailboxBodies: ({ prefetchBodies, mailbox, cache, byFolder, runOn, isStale }) => {
      void prefetchBodies({
        run: runOn(mailbox),
        cache,
        byFolder,
        ceilingBytes: MAX_CACHED_BODY_BYTES,
        perFolder: PREFETCH_BODY_LIMIT,
        lookupTxt,
        isStale,
        onBodies: landed => {
          if (isStale()) return;
          setPreviews(current => ({
            ...current,
            ...Object.fromEntries(
              landed.map(({ at, body }) => [
                previewKey({ mailbox: mailbox.address, ...at }),
                body.paragraphs,
              ]),
            ),
          }));
        },
      });
    },
    mergePreviews: incoming => {
      setPreviews(current => ({ ...current, ...incoming }));
    },
    clearMailboxPreviews: address => {
      setPreviews(current => withoutMailboxPreviews(current, address));
    },
    dropMailbox: address => {
      for (const [messageId, entry] of inFlightBodies) {
        if (entry.mailbox === address) inFlightBodies.delete(messageId);
      }
      // All of them: an id carries no mailbox, so one kept could later show under another message.
      setBodiesById({});
      setPreviews(current => withoutMailboxPreviews(current, address));
    },
    reset: () => {
      inFlightBodies.clear();
      clearCachedFrames();
      setBodiesById({});
      setPreviews({});
    },
  };
};
