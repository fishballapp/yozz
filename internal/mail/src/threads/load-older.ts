import { type ImapMessageSummary, uidSets } from '@yozz.app/imap';
import { bail, type MailClient, type RunTask, unwrap } from '../connection.ts';
import type { FolderCache, FolderSync } from './cache.ts';
import { RENUMBERED, runRead, SUMMARY_WINDOW } from './folder-tasks.ts';

/** How many messages a page brought, and whether the cache now reaches the folder's oldest. */
type OlderPage = { readonly loaded: number; readonly complete: boolean };
/** What one page reads through: the client, the folder's cache and the mark it was read under. */
type PageContext = {
  readonly client: MailClient;
  readonly folderCache: FolderCache;
  readonly mark: FolderSync;
  readonly isStale: () => boolean;
};

const markComplete = async ({ folderCache, isStale }: PageContext): Promise<OlderPage> => {
  // Read again: a sync may have landed new mail meanwhile, whose `lastUid` this must not undo.
  const currentMark = isStale() ? null : await folderCache.getSync();
  if (currentMark) await folderCache.putSync({ ...currentMark, complete: true });
  return { loaded: 0, complete: true };
};

const storePage = async (
  context: PageContext,
  summaries: readonly ImapMessageSummary[],
  complete: boolean,
): Promise<OlderPage> => {
  // The mailbox may have been removed, or the vault locked, while IMAP was answering.
  if (context.isStale()) bail({ kind: 'error', detail: 'load superseded' });
  await context.folderCache.putSummaries(summaries);
  if (complete) await markComplete(context);
  return { loaded: summaries.length, complete };
};

/** With no cached message left to measure from, as when triage emptied the window, the folder's count does it. */
const loadNewest = async (context: PageContext): Promise<OlderPage> => {
  const { client, mark } = context;
  // Fresh, not `ensureSelected`'s: a stale EXISTS would start the page past the newest mail.
  const { uidValidity, exists } = unwrap(await client.select(mark.name));
  if ((uidValidity ?? 0) !== mark.uidValidity) bail(RENUMBERED);
  if (exists === 0) return markComplete(context);
  const firstSequence = Math.max(1, exists - SUMMARY_WINDOW + 1);
  const summaries = unwrap(await client.fetchSummariesBySeq(`${firstSequence}:*`));
  // Mail past `lastUid` is the next sync's to read; the cache stays one window up to it.
  return storePage(
    context,
    summaries.filter(({ uid }) => uid <= mark.lastUid),
    firstSequence === 1,
  );
};

const lowestLiveUid = async (client: MailClient, uids: readonly number[]) => {
  // Ascending sets, so the first to answer holds the lowest uid still here.
  for (const uidSet of uidSets(uids)) {
    const liveMessages = unwrap(await client.fetchFlags(uidSet));
    if (liveMessages.length > 0) return Math.min(...liveMessages.map(({ uid }) => uid));
  }
  return null;
};

/**
 * The window just below the oldest cached message that still answers, measured from its `seq`. A
 * cached row whose message has gone since the last sync stays until a sync drops it, so the lowest
 * one may name nothing.
 */
export const loadOlder = (
  run: RunTask,
  folderCache: FolderCache,
  /** Skips persisting when the mailbox was removed or the vault locked mid-load. */
  isStale: () => boolean = () => false,
) =>
  runRead(run, async (client): Promise<OlderPage> => {
    // Read here, not before queueing: a sync that ran first may have changed both.
    const mark = await folderCache.getSync();
    if (!mark) return { loaded: 0, complete: false };
    const context: PageContext = { client, folderCache, mark, isStale };
    const cachedUids = (await folderCache.listSummaries()).map(({ uid }) => uid);
    if (cachedUids.length === 0) return loadNewest(context);

    unwrap(await client.ensureSelected(mark.name));
    const fetchOne = async (uid: number) => unwrap(await client.fetchSummaries(String(uid)))[0];
    let anchor = await fetchOne(Math.min(...cachedUids));
    if (!anchor) {
      const liveUid = await lowestLiveUid(client, cachedUids);
      if (liveUid === null) return loadNewest(context);
      anchor = await fetchOne(liveUid);
    }
    if (!anchor) return { loaded: 0, complete: false };
    if (anchor.seq <= 1) return markComplete(context);
    const firstSequence = Math.max(1, anchor.seq - SUMMARY_WINDOW);
    const summaries = unwrap(
      await client.fetchSummariesBySeq(`${firstSequence}:${anchor.seq - 1}`),
    );
    return storePage(context, summaries, firstSequence === 1);
  });
