import type { ImapMessageSummary } from '@yozz.app/imap';
import type { MovedCopy } from './mailbox-writes.ts';
import type { OlderFrontier } from './paging.ts';
import type { FolderSummaries, MailboxSummaries } from './summaries.ts';
import type { Folder, Location, ThreadState } from './thread.ts';

/**
 * What server searches found, apart from asking: this is in the entry bundle and `search.ts`, which
 * speaks IMAP, is not. Found mail is read and never stored, as the cache stays one contiguous window.
 */

export type FolderMatches = {
  readonly folder: Folder;
  readonly uidValidity: number;
  readonly hits: readonly number[];
  /** Of the hits the cache does not hold, read here and never written to it. */
  readonly summaries: readonly ImapMessageSummary[];
  /** What `SELECT` takes, for reading the rest. */
  readonly folderName: string;
  /** Older matches than `hits`, newest first: the server has named them, and they are not read yet. */
  readonly rest: readonly number[];
  /** When the lowest of `hits` arrived, while `rest` holds more. A list can't say what lies below it. */
  readonly reachedAt: number | null;
};
type MailboxAnswer = { readonly address: string; readonly matches: readonly FolderMatches[] };

/** Laid over what earlier searches found, by uid; a folder renumbered since starts again. */
export const withFound = (
  found: FolderSummaries,
  { folder, uidValidity, summaries }: FolderMatches,
): FolderSummaries => {
  const earlier = found[folder];
  const heldSummaries = earlier?.uidValidity === uidValidity ? earlier.summaries : [];
  const summaryByUid = new Map(
    [...heldSummaries, ...summaries].map(summary => [summary.uid, summary]),
  );
  return { ...found, [folder]: { uidValidity, summaries: [...summaryByUid.values()] } };
};

/** A found copy's flag, after a write that reached it. Found mail is no sync's to refresh. */
export const foundAfterFlag = (
  found: FolderSummaries,
  folder: Folder,
  uids: readonly number[],
  flag: string,
  isSet: boolean,
): FolderSummaries => {
  const read = found[folder];
  if (!read) return found;
  const writtenUids = new Set(uids);
  const summaries = read.summaries.map(summary => {
    if (!writtenUids.has(summary.uid)) return summary;
    const otherFlags = summary.flags.filter(existing => existing !== flag);
    return { ...summary, flags: isSet ? [...otherFlags, flag] : otherFlags };
  });
  return { ...found, [folder]: { ...read, summaries } };
};

const foundAfterMove = (found: FolderSummaries, { from, to }: MovedCopy): FolderSummaries => {
  const source = found[from.folder];
  const moved = source?.summaries.find(({ uid }) => uid === from.uid);
  if (!source || !moved) return found;
  const withoutMoved: FolderSummaries = {
    ...found,
    [from.folder]: {
      ...source,
      summaries: source.summaries.filter(({ uid }) => uid !== from.uid),
    },
  };
  if (!to) return withoutMoved;
  const { folder, uid, uidValidity } = to;
  const destination = withoutMoved[folder];
  const heldSummaries = destination?.uidValidity === uidValidity ? destination.summaries : [];
  return {
    ...withoutMoved,
    [folder]: { uidValidity, summaries: [...heldSummaries, { ...moved, uid }] },
  };
};

/** Found copies where a move left them; one the server did not place is gone until it is found again. */
export const foundAfterMoves = (
  found: FolderSummaries,
  moves: readonly MovedCopy[],
): FolderSummaries => moves.reduce(foundAfterMove, found);

/** A flag write's change, on every copy it reached that a search had found. */
export const flagAfterWrite = (
  found: FolderSummaries,
  targets: readonly { readonly folder: Folder; readonly uids: readonly number[] }[],
  { key, value }: { readonly key: 'isUnread' | 'isStarred'; readonly value: boolean },
): FolderSummaries => {
  const { flag, isSet } =
    key === 'isUnread' ? { flag: '\\Seen', isSet: !value } : { flag: '\\Flagged', isSet: value };
  return targets.reduce(
    (current, { folder, uids }) => foundAfterFlag(current, folder, uids, flag, isSet),
    found,
  );
};

/** Any folder matched more than it read. */
export const hasMoreMatches = (
  answers: readonly { readonly matches: readonly Pick<FolderMatches, 'rest'>[] }[],
) => answers.some(({ matches }) => matches.some(({ rest }) => rest.length > 0));

/** Each folder's newest answer: a page of older matches comes after the one before it. */
const newestAnswers = (answers: readonly MailboxAnswer[]) => {
  const answerByFolder = new Map<string, { mailbox: string; matches: FolderMatches }>();
  for (const { address, matches } of answers) {
    for (const folderMatches of matches) {
      const key = `${address}/${folderMatches.folder}`;
      answerByFolder.set(key, { mailbox: address, matches: folderMatches });
    }
  }
  return answerByFolder.values();
};

type MatchesFrontier = OlderFrontier & { readonly matches: FolderMatches };

/**
 * The folder whose read matches stop soonest, of those with more to read, or null when none has. As
 * with a list of what is synced, a row at or below where it stops could hide a match above it.
 */
export const matchesFrontier = (answers: readonly MailboxAnswer[]): MatchesFrontier | null => {
  let soonest: MatchesFrontier | null = null;
  for (const { mailbox, matches } of newestAnswers(answers)) {
    const { folder, rest, reachedAt } = matches;
    if (rest.length === 0 || reachedAt === null) continue;
    if (!soonest || reachedAt > soonest.reachedAt) {
      soonest = { mailbox, folder, reachedAt, matches };
    }
  }
  return soonest;
};

const hitKey = ({ mailbox, folder, uid }: Omit<Location, 'uidValidity'>) =>
  `${mailbox}/${folder}/${uid}`;

/**
 * What the mailboxes that answered add up to: the summaries to thread in beside the cache, whether a
 * conversation holds a match, and whether any folder had more than were read.
 */
export const assembleMatches = (answers: readonly MailboxAnswer[]) => {
  const hitKeys = new Set<string>();
  const extra: Record<string, FolderSummaries> = {};
  for (const { address, matches } of answers) {
    const byFolder: FolderSummaries = {};
    for (const { folder, uidValidity, summaries, hits } of matches) {
      byFolder[folder] = { uidValidity, summaries };
      for (const uid of hits) hitKeys.add(hitKey({ mailbox: address, folder, uid }));
    }
    extra[address] = byFolder;
  }
  return {
    extra: extra satisfies MailboxSummaries,
    hasMoreMatches: hasMoreMatches(answers),
    isHit: ({ messages }: ThreadState) =>
      messages.some(({ locations = [] }) =>
        locations.some(location => hitKeys.has(hitKey(location))),
      ),
  };
};
