import {
  type ImapMessageSummary,
  type ImapResult,
  type UidSearchCriterion,
  uidSets,
} from '@yozz.app/imap';
import {
  errFail,
  fromImap,
  imapFail,
  type MailClient,
  type MailConnectionFailure,
  type MailTask,
  ok,
  type Result,
  type RunTask,
} from '../connection.ts';
import type { MailCache } from './cache.ts';
import type { FolderMatches } from './found.ts';
import { parseInternalDate } from './internal-date.ts';
import { includesText } from './match.ts';
import { hasCriteria, type SearchQuery, type TermField } from './query.ts';
import type { Folder } from './thread.ts';

/** How many matches a query reads in each folder, newest first: one sync window's worth. */
export const SEARCH_HITS = 200;

/** Each field is its own command and the client unions them: Forward Email's `OR` answers less than its parts. */
const CRITERIA_OF: Readonly<
  Record<TermField, (value: string, folder: Folder) => readonly UidSearchCriterion[]>
> = {
  any: (value, folder) => [
    { key: 'SUBJECT', value },
    { key: 'FROM', value },
    { key: 'TO', value },
    { key: 'CC', value },
    { key: 'HEADER', header: 'Reply-To', value },
    { key: 'TEXT', value },
    // Only your own copy of what you sent can hold a Bcc line.
    ...(folder === 'sent' ? [{ key: 'BCC', value } as const] : []),
  ],
  from: value => [{ key: 'FROM', value }],
  to: value => [
    { key: 'TO', value },
    { key: 'CC', value },
  ],
  subject: value => [{ key: 'SUBJECT', value }],
};

/** One thing a message must satisfy: any of these commands, or being one of `knownUids`. */
type Condition = {
  readonly commands: readonly (readonly UidSearchCriterion[])[];
  readonly knownUids: readonly number[];
};

// ponytail: an attachment name is on no server's index, so this is only what this device has synced.
const uidsWithAttachmentNamed = (cached: readonly ImapMessageSummary[], text: string) =>
  cached
    .filter(({ attachmentNames }) => attachmentNames.some(name => includesText(name, text)))
    .map(({ uid }) => uid);

/**
 * What a query asks of one folder. A command's keys are ANDed, so the flag and date keys ride on a
 * term's commands rather than cost their own; not on a term a cached attachment name widens, as that
 * name never met the server.
 */
const conditionsOf = (
  query: SearchQuery,
  folder: Folder,
  cached: readonly ImapMessageSummary[],
): readonly Condition[] => {
  const filters: readonly UidSearchCriterion[] = [
    ...(query.isUnread ? [{ key: 'UNSEEN' } as const] : []),
    ...(query.isStarred ? [{ key: 'FLAGGED' } as const] : []),
    ...query.before.map(date => ({ key: 'BEFORE', date }) as const),
    ...query.after.map(date => ({ key: 'SINCE', date }) as const),
  ];
  const termConditions = query.terms
    .map(({ field, text }) => ({
      commands: CRITERIA_OF[field](text, folder).map(criterion => [criterion]),
      knownUids: field === 'any' ? uidsWithAttachmentNamed(cached, text) : [],
    }))
    // Fewest commands first, then a term only the server answers: it can carry the filters, and it
    // is the one that can come back empty and end the search early.
    .toSorted(
      (left, right) =>
        left.commands.length - right.commands.length ||
        Number(left.knownUids.length > 0) - Number(right.knownUids.length > 0),
    );
  if (filters.length === 0) return termConditions;
  const carrierIndex = termConditions.findIndex(({ knownUids }) => knownUids.length === 0);
  if (carrierIndex === -1) return [{ commands: [filters], knownUids: [] }, ...termConditions];
  return termConditions.map((condition, index) =>
    index === carrierIndex
      ? { ...condition, commands: condition.commands.map(command => [...filters, ...command]) }
      : condition,
  );
};

const CANCELLED = { ok: false, error: { kind: 'cancelled' } } as const;
type FolderInScope = {
  readonly folder: Folder;
  readonly folderName: string;
  readonly uidValidity: number;
  readonly cached: readonly ImapMessageSummary[];
  readonly signal: AbortSignal | undefined;
};

/**
 * One command, as a task of its own, so other work someone asked for waits behind this command
 * rather than the rest of the search. What ran in between may have selected another folder, so each
 * selects its own and checks it has not been renumbered.
 */
const commandTask = <T>(
  { folderName, uidValidity, signal }: FolderInScope,
  command: (client: MailClient) => Promise<ImapResult<T>>,
): MailTask<T> => ({
  priority: 'user',
  effect: 'read',
  retry: true,
  ...(signal !== undefined && { signal }),
  run: async client => {
    const selected = await client.ensureSelected(folderName);
    if (!selected.ok) return imapFail(selected.reason);
    if (selected.value.uidValidity !== null && selected.value.uidValidity !== uidValidity) {
      return errFail('a folder was renumbered; sync and search again');
    }
    return fromImap(await command(client));
  },
});

/** When the lowest match that still says so arrived: the lowest of all may have been expunged since. */
const arrivalOfLowest = (
  hitsNewestFirst: readonly number[],
  summaries: readonly ImapMessageSummary[],
): number | null => {
  const internalDateByUid = new Map(summaries.map(({ uid, internalDate }) => [uid, internalDate]));
  for (const uid of hitsNewestFirst.toReversed()) {
    const arrivedAt = parseInternalDate(internalDateByUid.get(uid));
    if (arrivedAt !== null) return arrivedAt;
  }
  return null;
};

/**
 * The newest `SEARCH_HITS` of `matches`, with the summaries the cache lacks: read here and never
 * stored, as the sync and the older-mail paging rely on the cache being one contiguous window.
 */
const readHits = async (
  run: RunTask,
  inScope: FolderInScope,
  matches: readonly number[],
): Promise<Result<FolderMatches, MailConnectionFailure>> => {
  const { folder, folderName, uidValidity, cached, signal } = inScope;
  const hits = matches.slice(0, SEARCH_HITS);
  const rest = matches.slice(SEARCH_HITS);
  const cachedUids = new Set(cached.map(({ uid }) => uid));
  const summaries: ImapMessageSummary[] = [];
  for (const uidSet of uidSets(hits.filter(uid => !cachedUids.has(uid)))) {
    if (signal?.aborted) return CANCELLED;
    const fetched = await run(commandTask(inScope, client => client.fetchSummaries(uidSet)));
    if (!fetched.ok) return fetched;
    summaries.push(...fetched.value);
  }
  const reachedAt = rest.length === 0 ? null : arrivalOfLowest(hits, [...summaries, ...cached]);
  return ok({ folder, folderName, uidValidity, hits, summaries, rest, reachedAt });
};

/** One folder: every message meeting every condition, and the newest of them read. */
const searchFolder = async (run: RunTask, query: SearchQuery, inScope: FolderInScope) => {
  let matchedUids: ReadonlySet<number> | null = null;
  for (const { commands, knownUids } of conditionsOf(query, inScope.folder, inScope.cached)) {
    const meetingUids = new Set(knownUids);
    for (const command of commands) {
      if (inScope.signal?.aborted) return CANCELLED;
      const found = await run(commandTask(inScope, client => client.uidSearch(command)));
      if (!found.ok) return found;
      for (const uid of found.value) meetingUids.add(uid);
    }
    matchedUids = matchedUids === null ? meetingUids : matchedUids.intersection(meetingUids);
    // Nothing can come back from here on, so a throttling server is asked no more.
    if (matchedUids.size === 0) break;
  }
  return readHits(
    run,
    inScope,
    [...(matchedUids ?? [])].toSorted((left, right) => right - left),
  );
};

/** The next page of a folder's matches: the server has already named them, so nothing is searched again. */
export const readMoreMatches = async ({
  run,
  cache,
  previous: { folder, folderName, uidValidity, rest },
  signal,
}: {
  readonly run: RunTask;
  readonly cache: MailCache;
  readonly previous: FolderMatches;
  readonly signal?: AbortSignal;
}): Promise<Result<FolderMatches, MailConnectionFailure>> =>
  readHits(
    run,
    { folder, folderName, uidValidity, cached: await cache.folder(folder).listSummaries(), signal },
    rest,
  );

/**
 * `folders` of one mailbox, in turn, over its one connection. A folder with no mark holds nothing to
 * find, and the vault's drafts are no server's to search. `signal` stops it between commands and
 * drops what it has queued; a command on the wire finishes, unheard.
 */
export const searchMailbox = async ({
  run,
  cache,
  folders,
  query,
  signal,
  onMatches,
}: {
  readonly run: RunTask;
  readonly cache: MailCache;
  readonly folders: readonly Folder[];
  readonly query: SearchQuery;
  readonly signal?: AbortSignal;
  /** Hears each folder as it answers, so a slow one holds nothing back. */
  readonly onMatches?: (matches: FolderMatches) => void;
}): Promise<Result<readonly FolderMatches[], MailConnectionFailure>> => {
  if (!hasCriteria(query)) return ok([]);
  const inScope = (
    await Promise.all(
      folders
        .filter(folder => folder !== 'drafts')
        .map(async folder => {
          const folderCache = cache.folder(folder);
          const [mark, cached] = await Promise.all([
            folderCache.getSync(),
            folderCache.listSummaries(),
          ]);
          return mark
            ? [{ folder, folderName: mark.name, uidValidity: mark.uidValidity, cached, signal }]
            : [];
        }),
    )
  ).flat();
  const matches: FolderMatches[] = [];
  for (const folderInScope of inScope) {
    if (signal?.aborted) return CANCELLED;
    const answered = await searchFolder(run, query, folderInScope);
    if (!answered.ok) return answered;
    matches.push(answered.value);
    onMatches?.(answered.value);
  }
  return signal?.aborted ? CANCELLED : ok(matches);
};
