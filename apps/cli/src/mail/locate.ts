import { type ImapMessageSummary, uidSets } from '@yozz.app/imap';
import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import { imapFail, type MailTask } from '@yozz.app/mail/connection';
import { withExtra } from '@yozz.app/mail/threads/hydrate';
import type { FolderSummaries, MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import {
  FOLDERS,
  type Folder,
  isServerCopy,
  resolveHandles,
  type ThreadState,
} from '@yozz.app/mail/threads/thread';
import * as Effect from 'effect/Effect';
import { usingCache } from '../cache/disk.ts';
import type { MailServerError, UsageError } from '../errors.ts';
import { Mailbox, perMailboxUnlessAllFail, USER_READ } from './mailbox.ts';

/** Every copy of the conversation's messages that a mail server holds. */
export const serverCopiesOf = (thread: ThreadState) =>
  thread.messages.flatMap(({ locations }) => (locations ?? []).filter(isServerCopy));

/**
 * What an id names in one folder: a Message-ID to search for, or a uid to fetch, which with a
 * `messageId` (a copy a search found before) counts only while it is still that message.
 */
type Wanted =
  | Readonly<{ kind: 'messageId'; messageId: string }>
  | Readonly<{ kind: 'uid'; uid: number; messageId?: string }>;

const messageIdOf = (id: string) => (id.startsWith('mid/') ? id.slice('mid/'.length) : null);

/** The mailbox, folder, UIDVALIDITY and uid a location id names; null for any other id. */
const locationOf = (id: string) => {
  const [mailbox, folder, uidValidityText, uidText] = id.split('/');
  const uidValidity = Number(uidValidityText);
  const uid = Number(uidText);
  const isLocation =
    mailbox !== undefined &&
    mailbox !== '' &&
    FOLDERS.some(known => known === folder) &&
    Number.isSafeInteger(uidValidity) &&
    Number.isSafeInteger(uid);
  return isLocation ? { mailbox, folder, uidValidity, uid } : null;
};

/** The messages `wanted` names in one folder, read for this answer and never stored. */
const lookUpTask = ({
  folderName,
  uidValidity,
  wanted,
}: Readonly<{
  folderName: string;
  uidValidity: number;
  wanted: readonly Wanted[];
}>): MailTask<readonly ImapMessageSummary[]> => ({
  ...USER_READ,
  run: async client => {
    const selected = await client.ensureSelected(folderName);
    if (!selected.ok) return imapFail(selected.reason);
    if (selected.value.uidValidity !== null && selected.value.uidValidity !== uidValidity) {
      return { ok: true, value: [] };
    }
    const uids = new Set<number>();
    const searchedFor = new Set<string>();
    for (const want of wanted) {
      if (want.kind === 'uid') {
        uids.add(want.uid);
        continue;
      }
      searchedFor.add(want.messageId);
      const matches = await client.uidSearch({
        key: 'HEADER',
        header: 'Message-ID',
        value: want.messageId,
      });
      if (!matches.ok) return imapFail(matches.reason);
      for (const uid of matches.value) uids.add(uid);
    }
    const summaries: ImapMessageSummary[] = [];
    for (const uidSet of uidSets([...uids])) {
      const fetched = await client.fetchSummaries(uidSet);
      if (!fetched.ok) return imapFail(fetched.reason);
      summaries.push(...fetched.value);
    }
    // A header search may match by substring, and a uid found before may hold other mail now.
    const isWanted = ({ uid, envelope }: ImapMessageSummary) => {
      const messageId = envelope?.messageId ?? '';
      return (
        searchedFor.has(messageId) ||
        wanted.some(
          want =>
            want.kind === 'uid' &&
            want.uid === uid &&
            (want.messageId === undefined || want.messageId === messageId),
        )
      );
    };
    return { ok: true, value: summaries.filter(isWanted) };
  },
});

/**
 * What `wantedOf` names in each folder of each mailbox, one task a folder, read for this answer
 * and never stored. Answered as summaries to thread in beside the cache, and the mailboxes whose
 * server failed.
 */
const readWanted = Effect.fnUntraced(function* (
  mailboxes: readonly InboundAddress[],
  wantedOf: (
    mailbox: InboundAddress,
  ) => Effect.Effect<(folder: Folder, uidValidity: number) => readonly Wanted[], UsageError>,
) {
  const mail = yield* Mailbox;
  const { answers, failed } = yield* perMailboxUnlessAllFail(
    mailboxes,
    Effect.fnUntraced(function* (mailbox) {
      const wantedIn = yield* wantedOf(mailbox);
      const read = yield* Effect.forEach(
        FOLDERS.filter(folder => folder !== 'drafts'),
        Effect.fnUntraced(function* (folder) {
          const mark = yield* usingCache(() => mail.cacheOf(mailbox).folder(folder).getSync());
          if (mark === null) return [];
          const { name: folderName, uidValidity } = mark;
          const wanted = wantedIn(folder, uidValidity);
          if (wanted.length === 0) return [];
          const summaries = yield* mail.use(mailbox, 'imap.fetch', run =>
            run(lookUpTask({ folderName, uidValidity, wanted })),
          );
          return [[folder, { uidValidity, summaries }] as const];
        }),
        // One connection a mailbox, so its folders take turns.
        { concurrency: 1 },
      );
      return Object.fromEntries(read.flat()) satisfies FolderSummaries;
    }),
  );
  return {
    extra: Object.fromEntries(
      answers.map(({ mailbox, answer }) => [mailbox.address, answer]),
    ) satisfies MailboxSummaries,
    failed,
  };
});

/** Ids the cache lacks that name a uid: a location id, or a Message-ID a search found before. */
const fetchKnown = Effect.fnUntraced(function* (
  mailboxes: readonly InboundAddress[],
  ids: readonly string[],
) {
  const mail = yield* Mailbox;
  const messageIds = new Set(ids.flatMap(id => messageIdOf(id) ?? []));
  const locations = ids.flatMap(id => locationOf(id) ?? []);
  return yield* readWanted(mailboxes, mailbox =>
    Effect.map(
      mail.foundCopiesOf(mailbox).of(messageIds),
      foundCopies =>
        (folder, uidValidity): readonly Wanted[] => [
          ...locations
            .filter(
              location =>
                location.mailbox === mailbox.address &&
                location.folder === folder &&
                location.uidValidity === uidValidity,
            )
            .map(({ uid }) => ({ kind: 'uid', uid }) as const),
          ...foundCopies
            .filter(copy => copy.folder === folder && copy.uidValidity === uidValidity)
            .map(({ uid, messageId }) => ({ kind: 'uid', uid, messageId }) as const),
        ],
    ),
  );
});

/** Message-IDs in every folder of every mailbox, one search each, remembered where they are found. */
const searchMessageIds = Effect.fnUntraced(function* (
  mailboxes: readonly InboundAddress[],
  messageIds: readonly string[],
) {
  const mail = yield* Mailbox;
  const wanted = messageIds.map(messageId => ({ kind: 'messageId', messageId }) as const);
  const read = yield* readWanted(mailboxes, () => Effect.succeed(() => wanted));
  yield* mail.rememberFound(read.extra);
  return read;
});

/** Both answers' summaries, folder by folder. */
const mergeExtra = (first: MailboxSummaries, second: MailboxSummaries): MailboxSummaries =>
  Object.fromEntries(
    [...new Set([...Object.keys(first), ...Object.keys(second)])].map(address => [
      address,
      withExtra(first[address] ?? {}, second[address] ?? {}),
    ]),
  );

/**
 * The conversations `ids` name, for `read`, `update` and `draft`. Named against the cache first;
 * then only the mailboxes holding a copy of them sync (`force`: however fresh), so a reply that
 * landed in a mailbox holding none shows once that one syncs. An id the cache lacks is fetched by
 * its uid where a search found it, or where a location id says, and its mailbox syncs as any other
 * holder does; only one nothing knows syncs every other mailbox, then is searched for by its
 * Message-ID.
 */
export const locate = Effect.fn('mail.locate')(function* ({
  ids,
  force,
}: Readonly<{ ids: readonly string[]; force: boolean }>) {
  const mail = yield* Mailbox;
  const resolve = Effect.fnUntraced(function* (extra: MailboxSummaries) {
    const threads = yield* mail.threads(extra);
    const entries = resolveHandles(threads, ids);
    const missing = entries.flatMap(({ id, thread }) => (thread === null ? [id] : []));
    return { threads, entries, missing, extra };
  });
  type Located = Effect.Success<ReturnType<typeof resolve>>;

  /** The mailboxes asked to sync so far, whether or not they could. */
  const asked = new Set<string>();
  const unsynced: MailServerError[] = [];
  const unanswered: MailServerError[] = [];
  const failed = () => [...unsynced, ...unanswered];
  /** A mailbox whose server already failed is not asked again: it answers from its cache. */
  const live = () =>
    mail.mailboxes.filter(({ address }) => !failed().some(error => error.address === address));
  const sync = Effect.fnUntraced(function* (mailboxes: readonly InboundAddress[]) {
    for (const { address } of mailboxes) asked.add(address);
    unsynced.push(...(yield* mail.sync(mailboxes, { force })).failed);
  });

  /**
   * Syncs every mailbox holding a copy of what `start` found that has not synced yet, wherever it
   * was found, then names the ids again: a sync can join another mailbox's copy to the
   * conversation, so this goes round until none is left.
   */
  const syncHolders = Effect.fnUntraced(function* (start: Located) {
    let located = start;
    for (;;) {
      const holders = new Set(
        located.entries.flatMap(({ thread }) =>
          thread === null ? [] : serverCopiesOf(thread).map(({ mailbox }) => mailbox),
        ),
      );
      const due = live().filter(({ address }) => holders.has(address) && !asked.has(address));
      if (due.length === 0) return located;
      yield* sync(due);
      located = yield* resolve(located.extra);
    }
  });

  const answer = (located: Located) => {
    const failures = failed();
    const [firstFailure = null] = failures;
    const isEveryFailed =
      new Set(failures.map(({ address }) => address)).size === mail.mailboxes.length;
    return {
      ...located,
      /** The mailboxes that could not sync, which answer from their cache. */
      unsynced: [...unsynced],
      /** Every mailbox whose server failed, to sync or to look an id up. */
      failed: failures,
      /** A failure when every mailbox's server failed, so an id found nowhere may still be on one. */
      everyFailed: isEveryFailed ? firstFailure : null,
    };
  };

  const cached = yield* syncHolders(yield* resolve({}));
  if (cached.missing.length === 0) return answer(cached);

  const known = yield* fetchKnown(live(), cached.missing);
  unanswered.push(...known.failed);
  const withKnown = yield* syncHolders(yield* resolve(known.extra));
  if (withKnown.missing.length === 0) return answer(withKnown);

  // A miss: the conversation may sit in a mailbox not synced yet, or outside every window.
  yield* sync(live().filter(({ address }) => !asked.has(address)));
  const everywhere = yield* resolve(known.extra);
  const missingMessageIds = everywhere.missing.flatMap(id => messageIdOf(id) ?? []);
  if (missingMessageIds.length === 0) return answer(everywhere);

  const searched = yield* searchMessageIds(live(), missingMessageIds);
  unanswered.push(...searched.failed);
  return answer(yield* resolve(mergeExtra(known.extra, searched.extra)));
});
