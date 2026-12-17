import { z } from 'zod';
import type { MailConnectionFailure } from '../connection.ts';
import { threadMatches } from './match.ts';
import { type FolderWindow, type OlderFrontier, olderFrontier } from './paging.ts';
import {
  hasCriteria,
  isThreadInScope,
  parseQuery,
  resolveScope,
  type SearchQuery,
  viewOfFolders,
} from './query.ts';
import type { MailboxSyncState } from './sync-state.ts';
import {
  type Folder,
  isArchived,
  isJunk,
  isTrashed,
  type Thread,
  type ThreadState,
} from './thread.ts';

const NAMED_VIEWS = ['unified', 'starred', 'archive', 'sent', 'trash', 'junk', 'drafts'] as const;
type NamedView = (typeof NAMED_VIEWS)[number];
const NAMED_VIEW_SET: ReadonlySet<string> = new Set(NAMED_VIEWS);
type Mailbox = { readonly address: string };

export const isNamedView = (value: string): value is NamedView => NAMED_VIEW_SET.has(value);
/** A view id is a URL segment: a named view, or any address, connected or not. */
export const viewIdSchema = z.union([z.enum(NAMED_VIEWS), z.string().email()]);
export type ViewId = z.infer<typeof viewIdSchema>;

/** The most recent message decides a thread's position and its list timestamp. */
export const latestOf = ({ id, messages }: Thread) => {
  const latest = messages.at(-1);
  if (!latest) throw new Error(`Thread ${id} has no messages`);
  return latest;
};

const PREVIEW_LENGTH = 240;
export const previewOf = (thread: Thread) => {
  const body = latestOf(thread).body.join(' ');
  return body.length <= PREVIEW_LENGTH ? body : `${body.slice(0, PREVIEW_LENGTH).trimEnd()}…`;
};

/** One question per view; adding a view does not compile until it answers here and in the tables below. */
const VIEW_SHOWS: Readonly<Record<NamedView, (thread: ThreadState) => boolean>> = {
  unified: ({ folders }) => folders.includes('inbox'),
  starred: thread => thread.isStarred && !isTrashed(thread) && !isJunk(thread),
  archive: isArchived,
  // What you sent, wherever the conversation now sits.
  sent: thread => thread.folders.includes('sent') && !isTrashed(thread),
  trash: ({ folders }) => folders.includes('trash'),
  junk: isJunk,
  drafts: ({ folders }) => folders.includes('drafts'),
};
/** Starred is a filter of the inbox, so paging it pages the inbox. */
const VIEW_PAGES: Readonly<Record<NamedView, Folder>> = {
  unified: 'inbox',
  starred: 'inbox',
  archive: 'archive',
  sent: 'sent',
  trash: 'trash',
  junk: 'junk',
  drafts: 'drafts',
};
/** The search box's text over a view. */
const VIEW_QUERIES: Readonly<Record<NamedView, string>> = {
  unified: 'in:inbox',
  starred: 'is:starred',
  archive: 'in:archive',
  sent: 'in:sent',
  trash: 'in:trash',
  junk: 'in:junk',
  drafts: 'in:drafts',
};

/** An address's view asks of that mailbox's copies alone. */
const showsIn = (view: ViewId): ((thread: ThreadState) => boolean) =>
  isNamedView(view)
    ? VIEW_SHOWS[view]
    : ({ foldersByMailbox }) => foldersByMailbox[view]?.includes('inbox') === true;
export const folderPaged = (view: ViewId): Folder =>
  isNamedView(view) ? VIEW_PAGES[view] : 'inbox';
export const queryOfView = (view: ViewId): string =>
  isNamedView(view) ? VIEW_QUERIES[view] : `in:inbox mailbox:${view}`;

export const mailboxesShown = <T extends Mailbox>(
  mailboxes: readonly T[],
  view: ViewId,
): readonly T[] =>
  isNamedView(view) ? mailboxes : mailboxes.filter(({ address }) => address === view);

/** No for a mailbox that never synced or failed: nothing may imply more mail. */
export const hasOlderMail = (state: MailboxSyncState | undefined, folder: Folder) =>
  state?.status === 'synced' && !state.complete.includes(folder);
export const olderAvailable = (
  syncStates: Readonly<Record<string, MailboxSyncState>>,
  mailboxes: readonly Mailbox[],
  view: ViewId,
): boolean => {
  const folder = folderPaged(view);
  return mailboxesShown(mailboxes, view).some(({ address }) =>
    hasOlderMail(syncStates[address], folder),
  );
};

type SyncProgress<T> = {
  readonly pending: readonly T[];
  readonly failed: readonly { readonly mailbox: T; readonly failure: MailConnectionFailure }[];
};
/** Of every mailbox on screen: the ones still to answer, and the ones that could not. */
export const syncProgressIn = <T extends Mailbox>(
  syncStates: Readonly<Record<string, MailboxSyncState>>,
  mailboxes: readonly T[],
  view: ViewId,
): SyncProgress<T> => {
  const shown = mailboxesShown(mailboxes, view);
  return {
    // No state yet reads the same as mid-fetch to someone waiting.
    pending: shown.filter(({ address }) => {
      const status = syncStates[address]?.status ?? 'idle';
      return status === 'idle' || status === 'syncing';
    }),
    failed: shown.flatMap(mailbox => {
      const state = syncStates[mailbox.address];
      return state?.status === 'failed' ? [{ mailbox, failure: state.failure }] : [];
    }),
  };
};

/**
 * Newest first. Grouping already leaves threads so, and only a draft or a pending write breaks it,
 * so the scan spares nearly every list its sort. `threads` is the caller's own array.
 */
const sortNewestFirst = (threads: ThreadState[]): ThreadState[] => {
  let previousAt = Number.POSITIVE_INFINITY;
  for (const thread of threads) {
    const { at } = latestOf(thread);
    if (at > previousAt) {
      return threads.sort((left, right) => latestOf(right).at - latestOf(left).at);
    }
    previousAt = at;
  }
  return threads;
};

/** Which threads a view shows, newest first. */
export const threadsIn = (threads: readonly ThreadState[], view: ViewId): ThreadState[] => {
  const shows = showsIn(view);
  return sortNewestFirst(threads.filter(thread => thread.isFoundOnly !== true && shows(thread)));
};
export const unreadCount = (threads: readonly ThreadState[], view: ViewId): number => {
  const shows = showsIn(view);
  let count = 0;
  for (const thread of threads) {
    if (thread.isUnread && thread.isFoundOnly !== true && shows(thread)) count += 1;
  }
  return count;
};

/** The rows of a view a query's criteria hold for. A view is its own scope, so `in:` says nothing. */
export const visibleThreads = (threads: readonly ThreadState[], view: ViewId, query = '') => {
  const parsed = parseQuery(query);
  const shown = threadsIn(threads, view);
  return hasCriteria(parsed) ? shown.filter(threadMatches(parsed)) : shown;
};

/** The one value a list repeats, or null when it is empty or they differ. */
const onlyDistinct = <T>(values: readonly T[]): T | null => {
  const [first, ...others] = new Set(values);
  return first !== undefined && others.length === 0 ? first : null;
};

/** The view a query is exactly the query of. Order, repeats and an address's case say nothing. */
const viewOfParsedQuery = (query: SearchQuery, mailboxes: readonly Mailbox[]): ViewId | null => {
  if (hasCriteria({ ...query, isStarred: false })) return null;
  if (query.isStarred) {
    return query.in.length === 0 && query.mailboxes.length === 0 ? 'starred' : null;
  }
  const folder = onlyDistinct(query.in);
  if (folder === null || folder === 'anywhere') return null;
  if (query.mailboxes.length === 0) return viewOfFolders([folder]);
  if (folder !== 'inbox') return null;
  const mailboxKey = onlyDistinct(query.mailboxes.map(address => address.toLowerCase()));
  return mailboxes.find(({ address }) => address.toLowerCase() === mailboxKey)?.address ?? null;
};
export const viewOfQuery = (text: string, mailboxes: readonly Mailbox[]): ViewId | null =>
  viewOfParsedQuery(parseQuery(text), mailboxes);
/** The view a URL shows, or null when its `?q=` is a search. */
export const viewShown = (view: ViewId, q: string | undefined, mailboxes: readonly Mailbox[]) =>
  q === undefined ? view : viewOfQuery(q, mailboxes);

/** Nothing at or below where the soonest-stopping folder has reached: a row there could hide one above. */
export const withinReach = (
  threads: readonly ThreadState[],
  frontier: Pick<OlderFrontier, 'reachedAt'> | null,
) => (frontier ? threads.filter(thread => latestOf(thread).at > frontier.reachedAt) : threads);

export type Listing = {
  /** What the search box says the list holds. */
  readonly query: string;
  readonly threads: readonly ThreadState[];
  /** What the rows open under and which triage they offer. */
  readonly view: ViewId;
  readonly isSearch: boolean;
  /** Why the query has no answer at all, which an empty list would misreport as no such mail. */
  readonly error: string | null;
  /** The folder to read further back in for more rows: what is synced, or what a search has named. */
  readonly older: OlderFrontier | null;
};

/**
 * What the list holds for a URL. A query equal to a view's own is that view. Any other looks where
 * `resolveScope` says: through what this device holds and, by `isHit`, what the servers answered.
 */
export const listingOf = <T extends Mailbox>({
  threads,
  view,
  q,
  mailboxes,
  windows = [],
  isHit = () => false,
  matchFrontier = null,
  isAnswering = false,
}: {
  readonly threads: readonly ThreadState[];
  readonly view: ViewId;
  readonly q: string | undefined;
  readonly mailboxes: readonly T[];
  readonly windows?: readonly FolderWindow[];
  readonly isHit?: (thread: ThreadState) => boolean;
  /** Where the matches the servers named stop being read. */
  readonly matchFrontier?: OlderFrontier | null;
  /** The servers have not all answered, so a page of older matches would race them. */
  readonly isAnswering?: boolean;
}): Listing => {
  const query = q ?? '';
  const parsed = parseQuery(query);
  const shownView = q === undefined ? view : viewOfParsedQuery(parsed, mailboxes);
  if (shownView !== null) {
    return {
      query: queryOfView(shownView),
      threads: threadsIn(threads, shownView),
      view: shownView,
      isSearch: false,
      error: null,
      older: null,
    };
  }
  const scope = resolveScope(parsed, mailboxes);
  if (!scope.ok) {
    return {
      query,
      threads: [],
      view: 'unified',
      isSearch: true,
      error: scope.error.message,
      older: null,
    };
  }
  const { folders, mailboxes: scopedMailboxes } = scope.value;
  const isSeeking = hasCriteria(parsed);
  const frontier = isSeeking
    ? matchFrontier
    : olderFrontier(
        windows.filter(
          ({ mailbox, folder }) =>
            folders.includes(folder) && scopedMailboxes.some(({ address }) => address === mailbox),
        ),
      );
  const isInScope = isThreadInScope(scope.value);
  const matches = threadMatches(parsed);
  // A query that only says where lists the synced windows, which found-only threads are not in.
  const isListed = (thread: ThreadState) =>
    isSeeking ? matches(thread) || isHit(thread) : thread.isFoundOnly !== true;
  const listed = threads.filter(thread => isInScope(thread) && isListed(thread));
  return {
    query,
    threads: sortNewestFirst([...withinReach(listed, frontier)]),
    view: viewOfFolders(folders),
    isSearch: true,
    error: null,
    older: isSeeking && isAnswering ? null : frontier,
  };
};

/** Where the reader goes when a thread is filed out of `threads`: the row below, else the row above. */
export const neighbourOf = (threads: readonly ThreadState[], threadId: string) => {
  const index = threads.findIndex(({ id }) => id === threadId);
  return index === -1 ? undefined : (threads[index + 1] ?? threads[index - 1]);
};
