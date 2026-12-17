import type { ImapMessageSummary } from '@yozz.app/imap';
import type { MailboxSummaries } from './collect-messages.ts';
import { parseInternalDate } from './internal-date.ts';
import { FOLDERS, type Folder } from './thread.ts';

/** How many windows of older mail one page may load before it answers short. */
export const OLDER_WINDOWS_PER_PAGE = 3;
/** What one mailbox's folder has cached, and whether that reaches the folder's start. */
export type FolderWindow = {
  readonly mailbox: string;
  readonly folder: Folder;
  readonly summaries: readonly ImapMessageSummary[];
  readonly isComplete: boolean;
};
/** Where a list across folders stops being whole. */
export type OlderFrontier = {
  readonly mailbox: string;
  readonly folder: Folder;
  /** At or below this, the folder has not been read, so a row there could hide mail above it. */
  readonly reachedAt: number;
};

/**
 * When a window's lowest uid with a readable date arrived. By uid, not the oldest date: a window is
 * counted in arrival order, and a message moved in keeps its old date.
 */
const reachOf = (summaries: readonly ImapMessageSummary[]): number | null => {
  // Nothing cached (all of it filed away) reaches nowhere: any row could hide that folder's mail.
  if (summaries.length === 0) return Number.POSITIVE_INFINITY;
  let reachedAt: number | null = null;
  let lowestUid = Number.POSITIVE_INFINITY;
  for (const { uid, internalDate } of summaries) {
    if (uid >= lowestUid) continue;
    const arrivedAt = parseInternalDate(internalDate);
    if (arrivedAt === null) continue;
    lowestUid = uid;
    reachedAt = arrivedAt;
  }
  return reachedAt;
};

/** The folder that stops short soonest of those holding older mail than the cache reaches, if any. */
export const olderFrontier = (windows: readonly FolderWindow[]): OlderFrontier | null => {
  let soonest: OlderFrontier | null = null;
  for (const { mailbox, folder, summaries, isComplete } of windows) {
    const reachedAt = isComplete ? null : reachOf(summaries);
    if (reachedAt === null) continue;
    if (!soonest || reachedAt > soonest.reachedAt) soonest = { mailbox, folder, reachedAt };
  }
  return soonest;
};

/**
 * What a client holds in memory, as windows. Not the server's Drafts: the drafts shown are the
 * vault's, so that window would clip a list to mail nobody sees.
 */
export const windowsOf = (
  byMailbox: MailboxSummaries,
  isComplete: (mailbox: string, folder: Folder) => boolean,
): readonly FolderWindow[] =>
  Object.entries(byMailbox).flatMap(([mailbox, byFolder]) =>
    FOLDERS.flatMap(folder => {
      const read = folder === 'drafts' ? undefined : byFolder[folder];
      return read
        ? [{ mailbox, folder, summaries: read.summaries, isComplete: isComplete(mailbox, folder) }]
        : [];
    }),
  );
