import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import { assembleMatches } from '@yozz.app/mail/threads/found';
import { messageMatches } from '@yozz.app/mail/threads/match';
import { OLDER_WINDOWS_PER_PAGE } from '@yozz.app/mail/threads/paging';
import {
  hasCriteria,
  isHeldInVault,
  isMessageInScope,
  isThreadInScope,
  parseQuery,
  resolveScope,
  type SearchQuery,
  viewOfFolders,
} from '@yozz.app/mail/threads/query';
import { searchMailbox } from '@yozz.app/mail/threads/search';
import type { Folder, ThreadState } from '@yozz.app/mail/threads/thread';
import { latestOf, withinReach } from '@yozz.app/mail/threads/views';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Base64Url from 'effect/encoding/Base64Url';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { reportFailure, usage } from '../errors.ts';
import { printJson } from '../output.ts';
import { reportsAs } from '../report-url.ts';
import { Settings } from '../settings.ts';
import { Mailbox, MailboxLayer, perMailboxUnlessAllFail } from './mailbox.ts';
import { failedOf, NOTICE, rowOf } from './rows.ts';
import { waitForMail } from './wait.ts';

/** Where the page before ended, in the list's order: newest first, then by id. */
const CursorSchema = Schema.fromJsonString(Schema.Struct({ at: Schema.Finite, id: Schema.String }));
type Cursor = typeof CursorSchema.Type;

/** Before every row, for a first page that came up empty with older mail still to read. */
const FROM_THE_TOP: Cursor = { at: Number.MAX_SAFE_INTEGER, id: '' };

const encodeCursor = (cursor: Cursor) => Base64Url.encode(Schema.encodeSync(CursorSchema)(cursor));

const decodeCursor = (text: string) =>
  Effect.fromResult(Base64Url.decodeString(text)).pipe(
    Effect.flatMap(Schema.decodeEffect(CursorSchema)),
    Effect.mapError(() => usage('--cursor is not a nextCursor yozz list printed')),
  );

/** The list's order, total: two conversations at the same instant still have one place each. */
const ordered = (threads: readonly ThreadState[]) =>
  threads.toSorted((a, b) => latestOf(b).at - latestOf(a).at || a.id.localeCompare(b.id));

const isAfter = (cursor: Cursor) => (thread: ThreadState) => {
  const { at } = latestOf(thread);
  return at < cursor.at || (at === cursor.at && thread.id.localeCompare(cursor.id) > 0);
};

/** What `list` shows with no `--query` at all. An explicit empty one is everything but Trash. */
const LANDING_QUERY = 'in:inbox';

/** `--mailbox <value>` as a query says it. */
const queryForMailbox = (mailbox: string) => {
  if (mailbox === 'starred') return 'is:starred';
  if (mailbox === 'unified') return 'in:inbox';
  return mailbox.includes('@') ? `in:inbox mailbox:${mailbox}` : `in:${mailbox}`;
};

/**
 * Searches `folders` on every mailbox on its server. Answers the summaries to thread in beside the
 * cache, whether a conversation holds a match, and the mailboxes whose server failed. What the
 * cache lacks is remembered where it was found, so following a hit up searches for nothing.
 */
const searchServers = Effect.fn('mail.searchServers')(function* ({
  mailboxes,
  folders,
  query,
}: Readonly<{
  mailboxes: readonly InboundAddress[];
  folders: readonly Folder[];
  query: SearchQuery;
}>) {
  const mail = yield* Mailbox;
  const { answers, failed } = yield* perMailboxUnlessAllFail(mailboxes, mailbox =>
    mail.use(mailbox, 'imap.search', run =>
      searchMailbox({ run, cache: mail.cacheOf(mailbox), folders, query }),
    ),
  );
  const matches = assembleMatches(
    answers.map(({ mailbox, answer }) => ({ address: mailbox.address, matches: answer })),
  );
  yield* mail.rememberFound(matches.extra);
  return { ...matches, failed };
});

type ListArgs = Readonly<{
  mailbox: Option.Option<string>;
  unread: boolean;
  query: Option.Option<string>;
  limit: number;
  cursor: Option.Option<string>;
  wait: Option.Option<number>;
  sync: boolean;
}>;

export const runList = Effect.fn('mail.list')(
  function* ({ mailbox, unread, query, limit, cursor, wait, sync }: ListArgs) {
    if (Option.isSome(mailbox) || unread) {
      const replacement = [
        ...Option.toArray(Option.map(mailbox, queryForMailbox)),
        ...(unread ? ['is:unread'] : []),
        ...Option.toArray(Option.filter(query, text => text !== '')),
      ].join(' ');
      return yield* usage(
        `--mailbox and --unread are now part of the query: use --query '${replacement}'`,
      );
    }
    const startedAt = yield* Clock.currentTimeMillis;
    const mail = yield* Mailbox;
    const { webUrl } = yield* Settings;
    const parsedQuery = parseQuery(Option.getOrElse(query, () => LANDING_QUERY));
    const scope = resolveScope(parsedQuery, mail.mailboxes);
    if (!scope.ok) return yield* usage(scope.error.message);
    const { folders, mailboxes: shown } = scope.value;
    const view = viewOfFolders(folders);
    const after = yield* Effect.transposeOption(Option.map(cursor, decodeCursor));

    if (Option.isSome(wait)) {
      if (Option.isSome(after)) {
        return yield* usage('--wait answers new mail, so it takes no --cursor');
      }
      if (!folders.includes('inbox')) {
        return yield* usage(
          '--wait watches the inbox, so the query must cover it: add in:inbox, or drop --wait',
        );
      }
      const { arrived, failed, syncedAt } = yield* waitForMail({
        mailboxes: shown,
        deadline: startedAt + wait.value * 1000,
        query: parsedQuery,
      });
      return yield* printJson({
        notice: NOTICE,
        threads: arrived.slice(0, limit).map(thread => rowOf(thread, { webUrl, view })),
        nextCursor: null,
        syncedAt,
        ...failedOf(failed),
      });
    }

    const { failed: unsynced } = yield* mail.syncUnlessAllFail(shown, { force: sync });
    // An address whose sync failed answers from its cache; it is not asked for more.
    const live = shown.filter(({ address }) => !unsynced.some(error => error.address === address));
    const isSearch = hasCriteria(parsedQuery);
    const isInScope = isThreadInScope(scope.value);
    const isMessageShown = isMessageInScope(scope.value);
    const pageOf = (threads: readonly ThreadState[]) =>
      Option.match(after, {
        onNone: () => ordered(threads),
        onSome: start => ordered(threads).filter(isAfter(start)),
      });

    /**
     * The rows in scope from what the cache holds or, with something to look for, the matches from
     * the servers, what the vault holds that no server can search, and the cached matches of an
     * address that could not answer. Also whether any folder had more matches than were read, and
     * the addresses whose server failed to search.
     */
    const findCandidates = Effect.fnUntraced(function* () {
      if (!isSearch) {
        const threads = yield* mail.threads();
        return { found: pageOf(threads.filter(isInScope)), hasMoreMatches: false, failed: [] };
      }
      const { extra, isHit, hasMoreMatches, failed } = yield* searchServers({
        mailboxes: live,
        folders,
        query: parsedQuery,
      });
      const answered = new Set(
        live
          .filter(({ address }) => !failed.some(error => error.address === address))
          .map(({ address }) => address),
      );
      const isUnanswered = isMessageInScope({
        folders,
        mailboxes: shown.filter(({ address }) => !answered.has(address)),
        isEveryMailbox: false,
      });
      const isCachedHit = (thread: ThreadState) =>
        thread.messages.some(
          message =>
            ((isHeldInVault(message) && isMessageShown(message)) || isUnanswered(message)) &&
            messageMatches(parsedQuery, message, thread.subject),
        );
      const threads = yield* mail.threads(extra);
      return {
        found: pageOf(
          threads.filter(thread => isInScope(thread) && (isHit(thread) || isCachedHit(thread))),
        ),
        hasMoreMatches,
        failed,
      };
    });

    /** A short page reaches back as Older mail does, a few windows at most per call. */
    const readPage = Effect.fnUntraced(function* () {
      const pagedFolders = isSearch ? [] : folders.filter(folder => folder !== 'drafts');
      for (let windowsLeft = OLDER_WINDOWS_PER_PAGE; ; windowsLeft -= 1) {
        const { found, hasMoreMatches, failed } = yield* findCandidates();
        const frontier = yield* mail.olderFrontier(live, pagedFolders);
        // At or below the frontier a folder has not been read yet: a row there could hide mail above
        // it for good, as the next page would start past it. Dates tie to the second.
        const reached = withinReach(found, frontier);
        if (frontier === null || reached.length >= limit || windowsLeft === 0) {
          return { found: reached, hasOlder: frontier !== null, hasMoreMatches, failed };
        }
        yield* mail.loadOlder(frontier.mailbox, frontier.folder);
      }
    });

    const { found, hasOlder, hasMoreMatches, failed: unsearched } = yield* readPage();
    // Every field of a row is capped, so --limit alone bounds the page.
    const rows = found.slice(0, limit);
    const last = rows.at(-1);
    const isMore = rows.length < found.length || hasOlder;
    // A page can reach its windows and find nothing yet: the next one carries on from the same place.
    const resumeAt =
      last === undefined
        ? Option.getOrElse(after, () => FROM_THE_TOP)
        : { at: latestOf(last).at, id: last.id };
    yield* printJson({
      ...(rows.length > 0 && { notice: NOTICE }),
      threads: rows.map(thread => rowOf(thread, { webUrl, view })),
      nextCursor: isMore ? encodeCursor(resumeAt) : null,
      ...(hasMoreMatches && { moreMatches: true }),
      syncedAt: yield* mail.syncedAt(shown),
      ...failedOf([...unsynced, ...unsearched]),
    });
  },
  Effect.provide(MailboxLayer),
  reportFailure,
  reportsAs('list'),
);
