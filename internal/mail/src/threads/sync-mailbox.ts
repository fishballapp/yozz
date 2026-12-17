import type { ImapClient, ImapMessageSummary } from '@yozz.app/imap';
import { resolveFolders } from '../addresses/folder-names.ts';
import { bail, type MailConnectionFailure, type RunTask, unwrap } from '../connection.ts';
import type { FolderSync, MailCache } from './cache.ts';
import type { FolderRead, FolderSummaries } from './collect-messages.ts';
import { runRead, SUMMARY_WINDOW } from './folder-tasks.ts';
import type { MailboxSyncState, SyncScope } from './sync-state.ts';
import { FOLDERS, type Folder } from './thread.ts';

const SUPERSEDED: MailConnectionFailure = { kind: 'error', detail: 'sync superseded' };

type NewMail = {
  readonly fetched: readonly ImapMessageSummary[];
  /**
   * The window does not reach back to the mark, so mail nobody read lies between it and the cache:
   * the folder is read as a first sync reads it.
   */
  readonly startsOver: boolean;
};

/** The newest window, as a first sync reads it or when the gap above the mark may be wider than one. */
const readNewestWindow = async (
  client: ImapClient,
  mark: FolderSync | null,
  exists: number,
): Promise<NewMail> => {
  if (exists === 0) return { fetched: [], startsOver: false };
  const firstSequence = Math.max(1, exists - SUMMARY_WINDOW + 1);
  const fetched = unwrap(await client.fetchSummariesBySeq(`${firstSequence}:*`));
  if (!mark) return { fetched, startsOver: false };
  // Every uid above the window's oldest is in it, so one at or below the mark means no gap is left.
  const reachesMark = firstSequence === 1 || fetched.some(({ uid }) => uid <= mark.lastUid);
  return reachesMark
    ? { fetched: fetched.filter(({ uid }) => uid > mark.lastUid), startsOver: false }
    : { fetched, startsOver: true };
};

/** The mail above the mark. */
const readNewMail = async (
  client: ImapClient,
  mark: FolderSync | null,
  { exists, uidNext }: { readonly exists: number; readonly uidNext: number | null },
): Promise<NewMail> => {
  if (!mark) return readNewestWindow(client, mark, exists);
  const { lastUid } = mark;
  if (uidNext !== null && uidNext - 1 - lastUid > SUMMARY_WINDOW) {
    return readNewestWindow(client, mark, exists);
  }
  if (uidNext !== null && uidNext <= lastUid + 1) return { fetched: [], startsOver: false };
  const summaries = unwrap(await client.fetchSummaries(`${lastUid + 1}:*`));
  // `n:*` with n past the newest uid returns the newest message again.
  return { fetched: summaries.filter(({ uid }) => uid > lastUid), startsOver: false };
};

/** The cached summaries the server still has, with its flags; the rest were expunged or moved away. */
const refreshCached = async (
  client: ImapClient,
  cached: readonly ImapMessageSummary[],
  mark: FolderSync,
): Promise<readonly ImapMessageSummary[]> => {
  const uidRange = `${Math.min(...cached.map(({ uid }) => uid))}:${mark.lastUid}`;
  const flagsByUid = new Map(
    unwrap(await client.fetchFlags(uidRange)).map(({ uid, flags }) => [uid, flags]),
  );
  // Once, for what was cached before summaries carried names; a new uid arrives with its own.
  const namedMessages = mark.hasAttachmentNames
    ? []
    : unwrap(await client.fetchAttachmentNames(uidRange));
  const attachmentNamesByUid = new Map(
    namedMessages.map(({ uid, attachmentNames }) => [uid, attachmentNames]),
  );
  return cached.flatMap(summary => {
    const flags = flagsByUid.get(summary.uid);
    if (!flags) return [];
    const attachmentNames = attachmentNamesByUid.get(summary.uid) ?? summary.attachmentNames;
    return [{ ...summary, flags, attachmentNames }];
  });
};

type SyncedFolder = {
  readonly read: FolderRead;
  /** The cache reaches the folder's oldest message. */
  readonly isComplete: boolean;
  /** Cached mail the server no longer has here: moved or deleted, perhaps by another client. */
  readonly hasLostMail: boolean;
};

/**
 * SELECT, then the new mail, then the flags of what was cached. `onRead` hears the folder once its
 * new mail is in, when flags are still to come, and again once it is written.
 */
const syncFolder = async (
  client: ImapClient,
  {
    folder,
    folderName,
    cache,
    isStale,
    onInvalidated,
    onRead,
  }: {
    readonly folder: Folder;
    readonly folderName: string;
    readonly cache: MailCache;
    readonly isStale: () => boolean;
    readonly onInvalidated: () => void;
    readonly onRead: (read: FolderRead) => void;
  },
): Promise<SyncedFolder> => {
  const folderCache = cache.folder(folder);
  const selected = unwrap(await client.select(folderName));
  const { uidNext, exists } = selected;
  // A server that omits UIDVALIDITY gives nothing to detect a renumbering with; 0 stands in.
  const uidValidity = selected.uidValidity ?? 0;
  const cachedMark = await folderCache.getSync();
  const isRenumbered = cachedMark !== null && cachedMark.uidValidity !== uidValidity;
  if (isRenumbered) {
    onInvalidated();
    await cache.clear();
  }
  const mark = isRenumbered ? null : cachedMark;
  // Read with no mark too: summaries a restore cut short left without one are dropped below.
  const known = await folderCache.listSummaries();

  const { fetched, startsOver } = await readNewMail(client, mark, { exists, uidNext });
  // A copy `recordMoves` filed above the mark is new mail here, and is read again with the rest.
  const cached = !mark || startsOver ? [] : known.filter(({ uid }) => uid <= mark.lastUid);
  // New mail is what a stale device is waiting for; the flags of what it already shows can follow.
  if (cached.length > 0 && fetched.length > 0 && !isStale()) {
    onRead({ uidValidity, summaries: [...cached, ...fetched] });
  }
  const kept = mark && cached.length > 0 ? await refreshCached(client, cached, mark) : [];

  // Writing now would repopulate a cache another path just cleared.
  if (isStale()) bail(SUPERSEDED);
  const keptUids = new Set(kept.map(({ uid }) => uid));
  const droppedUids = known.map(({ uid }) => uid).filter(uid => !keptUids.has(uid));
  const summaries = [...kept, ...fetched];
  // Deletes before puts: a copy `recordMoves` filed above the mark is dropped and read again by uid.
  if (droppedUids.length > 0) await folderCache.deleteSummaries(droppedUids);
  await folderCache.putSummaries(summaries);
  // A mark at uid 0 claims nothing (a snapshot merge cut short leaves one), so it is as no mark.
  // Any other keeps what `loadOlder` earned.
  const isComplete =
    !mark || mark.lastUid === 0 || startsOver
      ? exists <= SUMMARY_WINDOW
      : mark.complete || exists === 0;
  await folderCache.putSync({
    name: folderName,
    uidValidity,
    // Everything below UIDNEXT has been seen, whether or not it is still here: an inbox whose newest
    // message moved away is caught up, not behind.
    lastUid: Math.max(
      mark?.lastUid ?? 0,
      uidNext === null ? 0 : uidNext - 1,
      ...summaries.map(({ uid }) => uid),
    ),
    complete: isComplete,
    hasAttachmentNames: true,
  });
  const read = { uidValidity, summaries };
  onRead(read);
  return { read, isComplete, hasLostMail: cached.some(({ uid }) => !keptUids.has(uid)) };
};

export type SyncMailboxOptions = {
  readonly run: RunTask;
  readonly cache: MailCache;
  /** Skips persisting when the mailbox was removed or the vault locked mid-sync. */
  readonly isStale?: () => boolean;
  /** Hears a folder as soon as its new mail is read, and again once it is written. */
  readonly onFolder?: (folder: Folder, read: FolderRead) => void;
  readonly scope?: SyncScope;
};

/**
 * The inbox, then LIST, then each other folder in turn. Each folder is its own task, so a click
 * queued meanwhile runs before the next folder rather than after the mailbox. An `inbox` sync reads
 * the rest too when INBOX was renumbered, which cleared every folder's cache, or when mail it held
 * has gone, most likely to another folder. The answer's `scope` says which it was.
 */
export const syncMailbox = async ({
  run,
  cache,
  isStale = () => false,
  onFolder = () => {},
  scope = 'all',
}: SyncMailboxOptions): Promise<{
  readonly state: MailboxSyncState;
  readonly byFolder: FolderSummaries;
  readonly scope: SyncScope;
}> => {
  let invalidated = false;
  const byFolder: FolderSummaries = {};
  const complete: Folder[] = [];
  const failed = (failure: MailConnectionFailure) => ({
    byFolder: {},
    state: { status: 'failed', failure, at: Date.now(), invalidated } as const,
    scope,
  });
  const synced = (syncedScope: SyncScope) => ({
    byFolder,
    state: { status: 'synced', at: Date.now(), complete } as const,
    scope: syncedScope,
  });
  const syncOne = async (folder: Folder, folderName: string) => {
    const outcome = await runRead(run, client =>
      syncFolder(client, {
        folder,
        folderName,
        cache,
        isStale,
        // Told at once, not in the outcome: the cache stays dropped however this folder's read ends.
        onInvalidated: () => {
          invalidated = true;
        },
        onRead: read => onFolder(folder, read),
      }),
    );
    if (!outcome.ok) return outcome;
    byFolder[folder] = outcome.value.read;
    if (outcome.value.isComplete) complete.push(folder);
    return outcome;
  };

  if (isStale()) return failed(SUPERSEDED);
  // The inbox is always `INBOX`, so it needs no LIST and is the first folder on screen.
  const inbox = await syncOne('inbox', 'INBOX');
  if (!inbox.ok) return failed(inbox.error);
  if (scope === 'inbox' && !invalidated && !inbox.value.hasLostMail) return synced('inbox');

  const folderNames = await run({
    priority: 'user',
    effect: 'read',
    retry: true,
    run: resolveFolders,
  });
  if (!folderNames.ok) return failed(folderNames.error);
  for (const folder of FOLDERS.filter(candidate => candidate !== 'inbox')) {
    if (isStale()) return failed(SUPERSEDED);
    const folderName = folderNames.value[folder];
    if (folderName === undefined) {
      // A folder the server does not have holds nothing older either.
      complete.push(folder);
      continue;
    }
    const outcome = await syncOne(folder, folderName);
    if (!outcome.ok) return failed(outcome.error);
  }
  return synced('all');
};
