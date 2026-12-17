import type { ListedDraft } from '../message/listed-draft.ts';
import { type BodyEntry, type Previews, previewKey, withBodies } from './body-state.ts';
import type { MailCache } from './cache.ts';
import {
  type FolderRead,
  type FolderSummaries,
  type MailboxSummaries,
  threadsFromMailboxes,
  type VaultSentMessage,
  withDrafts,
} from './summaries.ts';
import { FOLDERS, type Folder, type ThreadState } from './thread.ts';

const readMarksAndSummaries = async (cache: MailCache) => {
  if (cache.readMailbox) {
    const { syncs, summaries } = await cache.readMailbox();
    return FOLDERS.map(folder => ({
      folder,
      mark: syncs[folder],
      summaries: summaries[folder] ?? [],
    }));
  }
  return Promise.all(
    FOLDERS.map(async folder => {
      const folderCache = cache.folder(folder);
      const [mark, summaries] = await Promise.all([
        folderCache.getSync(),
        folderCache.listSummaries(),
      ]);
      return { folder, mark, summaries };
    }),
  );
};

/** The list before the first sync of this unlock lands. */
export const cachedSummaries = async (cache: MailCache): Promise<FolderSummaries> =>
  Object.fromEntries(
    (await readMarksAndSummaries(cache)).map(({ folder, mark, summaries }) => [
      folder,
      // No sync mark means nothing read yet; UIDVALIDITY stands in as 0.
      { uidValidity: mark?.uidValidity ?? 0, summaries },
    ]),
  );

const readMarksAndPreviews = async (cache: MailCache) => {
  if (cache.readMailbox) {
    const { syncs, previews } = await cache.readMailbox();
    return FOLDERS.map(folder => ({
      folder,
      mark: syncs[folder],
      previews: previews[folder] ?? [],
    }));
  }
  return Promise.all(
    FOLDERS.map(async folder => {
      const folderCache = cache.folder(folder);
      const mark = await folderCache.getSync();
      return { folder, mark, previews: mark ? await folderCache.listPreviews() : [] };
    }),
  );
};

/** Every cached body's text, keyed for `withBodies`, so rows show excerpts before the first open. */
export const cachedPreviews = async (cache: MailCache, mailbox: string): Promise<Previews> => {
  const paragraphsByKey: Record<string, readonly string[]> = {};
  for (const { folder, mark, previews } of await readMarksAndPreviews(cache)) {
    if (!mark) continue;
    const { uidValidity } = mark;
    for (const { uid, paragraphs } of previews) {
      paragraphsByKey[previewKey({ mailbox, folder, uidValidity, uid })] = paragraphs;
    }
  }
  return paragraphsByKey;
};

const withExtraRead = (
  cached: FolderRead | undefined,
  extra: FolderRead | undefined,
): FolderRead | undefined => {
  if (!extra || !cached) return extra ?? cached;
  // A folder never read (`cachedSummaries`' stand-in) has no uid the added ones could be confused
  // with; an empty folder read under another UIDVALIDITY does.
  if (cached.uidValidity === 0 && cached.summaries.length === 0) return extra;
  if (extra.uidValidity !== cached.uidValidity) return cached;
  const summaryByUid = new Map(
    [...cached.summaries, ...extra.summaries].map(summary => [summary.uid, summary]),
  );
  return { ...cached, summaries: [...summaryByUid.values()] };
};

/** The cached summaries with `extra`'s laid over them by uid, in folders read under the same UIDVALIDITY. */
export const withExtra = (cached: FolderSummaries, extra: FolderSummaries): FolderSummaries => {
  const merged: FolderSummaries = {};
  for (const folder of FOLDERS) {
    const read = withExtraRead(cached[folder], extra[folder]);
    if (read) merged[folder] = read;
  }
  return merged;
};

const copyKey = (mailbox: string, folder: Folder, uid: number) => `${mailbox}/${folder}/${uid}`;

/** Marks a conversation no copy of which is in the windows the syncs keep: only a search knows it. */
const markFoundOnly = (
  threads: readonly ThreadState[],
  byMailbox: MailboxSummaries,
  found: MailboxSummaries,
): readonly ThreadState[] => {
  const foundOnlyKeys = new Set<string>();
  for (const [mailbox, byFolder] of Object.entries(found)) {
    for (const folder of FOLDERS) {
      const foundSummaries = byFolder[folder]?.summaries;
      if (!foundSummaries?.length) continue;
      const cachedUids = new Set(byMailbox[mailbox]?.[folder]?.summaries.map(({ uid }) => uid));
      for (const { uid } of foundSummaries) {
        if (!cachedUids.has(uid)) foundOnlyKeys.add(copyKey(mailbox, folder, uid));
      }
    }
  }
  if (foundOnlyKeys.size === 0) return threads;
  const isFoundOnly = ({ messages }: ThreadState) =>
    messages.every(
      ({ locations = [] }) =>
        locations.length > 0 &&
        locations.every(({ mailbox, folder, uid }) =>
          foundOnlyKeys.has(copyKey(mailbox, folder, uid)),
        ),
    );
  return threads.map(thread => (isFoundOnly(thread) ? { ...thread, isFoundOnly: true } : thread));
};

/**
 * The one grouping pass over every mailbox, or a conversation two addresses are copied on splits in
 * two. `found` is what searches read beyond those windows, threaded in and marked, never stored. It
 * reads only what a sync, a page or a search changes, so a client keeps it while bodies, writes and
 * drafts change over it (`layThreads`).
 */
export const groupThreads = ({
  byMailbox,
  found = {},
  vaultSent = [],
}: {
  readonly byMailbox: MailboxSummaries;
  readonly found?: MailboxSummaries;
  readonly vaultSent?: readonly VaultSentMessage[];
}): readonly ThreadState[] => {
  const foundMailboxes = Object.keys(found);
  if (foundMailboxes.length === 0) return threadsFromMailboxes(byMailbox, vaultSent);
  const mailboxes = new Set([...Object.keys(byMailbox), ...foundMailboxes]);
  const merged = Object.fromEntries(
    [...mailboxes].map(mailbox => [
      mailbox,
      withExtra(byMailbox[mailbox] ?? {}, found[mailbox] ?? {}),
    ]),
  );
  return markFoundOnly(threadsFromMailboxes(merged, vaultSent), byMailbox, found);
};

/** The bodies on hand, the client's own overlay (the web app's pending writes) and the vault's drafts. */
export const layThreads = (
  grouped: readonly ThreadState[],
  {
    bodies = {},
    previews = {},
    overlay = threads => threads,
    drafts = [],
  }: {
    readonly bodies?: Readonly<Record<string, BodyEntry>>;
    readonly previews?: Previews;
    readonly overlay?: (threads: readonly ThreadState[]) => readonly ThreadState[];
    readonly drafts?: readonly ListedDraft[];
  },
): readonly ThreadState[] => withDrafts(overlay(withBodies(grouped, bodies, previews)), drafts);

/** The conversations a client shows: `groupThreads` with `layThreads` over it. */
export const threadList = ({
  byMailbox,
  found,
  vaultSent,
  ...layers
}: Parameters<typeof groupThreads>[0] & Parameters<typeof layThreads>[1]): readonly ThreadState[] =>
  layThreads(groupThreads({ byMailbox, found, vaultSent }), layers);
