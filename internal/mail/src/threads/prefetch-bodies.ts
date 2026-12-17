import { type ImapMessageSummary, type ImapRawMessage, uidSets } from '@yozz.app/imap';
import { type MailClient, type RunTask, unwrap } from '../connection.ts';
import { type FetchedBody, parseBody } from './bodies.ts';
import type { FolderCache, MailCache } from './cache.ts';
import type { FolderSummaries } from './collect-messages.ts';
import type { TxtLookup } from './dkim.ts';
import { runRead } from './folder-tasks.ts';
import type { Folder, Location } from './thread.ts';

/** The inbox first: Trash and Junk are seldom read, and Drafts are not threaded. */
const PREFETCH_FOLDERS: readonly Folder[] = ['inbox', 'sent', 'archive'];
/**
 * A command costs seconds on a slow server whatever it carries, and a click waits behind at most one
 * of these.
 */
const PREFETCH_BATCH_BYTES = 1024 * 1024;

/** A body a prefetch read, where it sits. */
export type PrefetchedBody = { readonly at: Omit<Location, 'mailbox'>; readonly body: FetchedBody };
export type PrefetchBodiesOptions = {
  readonly run: RunTask;
  readonly cache: MailCache;
  readonly byFolder: FolderSummaries;
  /** A larger message is left for its first open. */
  readonly ceilingBytes: number;
  readonly perFolder: number;
  readonly lookupTxt: TxtLookup;
  readonly isStale?: () => boolean;
  /** Hears each batch as it lands, so the list shows its excerpts with one update. */
  readonly onBodies?: (bodies: readonly PrefetchedBody[]) => void;
};

/** `items` in order, cut wherever the next would take a chunk past `maxWeight`; one heavier alone is a chunk. */
const chunkByWeight = <T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  maxWeight: number,
): readonly (readonly T[])[] => {
  const chunks: T[][] = [];
  let lastChunkWeight = 0;
  for (const item of items) {
    const weight = weightOf(item);
    const lastChunk = chunks.at(-1);
    if (lastChunk && lastChunkWeight + weight <= maxWeight) {
      lastChunk.push(item);
      lastChunkWeight += weight;
    } else {
      chunks.push([item]);
      lastChunkWeight = weight;
    }
  }
  return chunks;
};

/** One `UID FETCH` worth of one folder's messages, under the numbering the sync read them by. */
type Batch = {
  readonly folder: Folder;
  readonly folderName: string;
  readonly folderCache: FolderCache;
  readonly uidValidity: number;
  readonly uids: readonly number[];
};

const fetchBatch = async (
  client: MailClient,
  { folderName, folderCache, uidValidity, uids }: Batch,
): Promise<readonly ImapRawMessage[]> => {
  // Asked again when its turn comes: another sync's prefetch may have stored some meanwhile.
  const storedUids = await folderCache.listBodyUids();
  const missingUids = uids.filter(uid => !storedUids.has(uid));
  if (missingUids.length === 0) return [];
  const selected = unwrap(await client.ensureSelected(folderName));
  // Renumbered since the sync: these uids may name other mail now.
  if ((selected.uidValidity ?? 0) !== uidValidity) return [];
  const messages: ImapRawMessage[] = [];
  for (const uidSet of uidSets(missingUids)) {
    messages.push(...unwrap(await client.fetchRawMessages(uidSet)));
  }
  return messages;
};

const batchesIn = async (
  folder: Folder,
  { cache, byFolder, ceilingBytes, perFolder }: PrefetchBodiesOptions,
): Promise<readonly Batch[]> => {
  const read = byFolder[folder];
  if (!read) return [];
  const { summaries, uidValidity } = read;
  const folderCache = cache.folder(folder);
  const mark = await folderCache.getSync();
  if (mark?.uidValidity !== uidValidity) return [];
  const cachedUids = await folderCache.listBodyUids();
  const isWanted = ({ uid, size }: ImapMessageSummary) =>
    size !== null && size <= ceilingBytes && !cachedUids.has(uid);
  const newestWanted = summaries
    .filter(isWanted)
    .toSorted((left, right) => right.uid - left.uid)
    .slice(0, perFolder);
  return chunkByWeight(newestWanted, ({ size }) => size ?? 0, PREFETCH_BATCH_BYTES).map(batch => ({
    folder,
    folderName: mark.name,
    folderCache,
    uidValidity,
    uids: batch.map(({ uid }) => uid),
  }));
};

/** After a sync, the newest small bodies not yet cached, at background priority. Failures are swallowed. */
export const prefetchBodies = async (options: PrefetchBodiesOptions): Promise<void> => {
  const { run, lookupTxt, isStale = () => false, onBodies = () => {} } = options;
  const prefetchBatch = async (batch: Batch) => {
    const fetched = await runRead(
      run,
      async client => (isStale() ? [] : fetchBatch(client, batch)),
      'background',
    );
    // Parsed after the task: the connection is not held while DNS answers.
    if (!fetched.ok || isStale()) return;
    const { folder, folderCache, uidValidity } = batch;
    const landed: PrefetchedBody[] = [];
    for (const { uid, bytes } of fetched.value) {
      try {
        const { body, isFinal } = await parseBody(bytes, lookupTxt);
        // The check can wait seconds on DNS: a lock or sign-out in that time has emptied the cache,
        // and a write now would refill it with plaintext.
        if (isStale()) return;
        // A check whose lookup got no answer is shown for now and never kept.
        if (isFinal) await folderCache.putBody(uid, body);
        landed.push({ at: { folder, uidValidity, uid }, body });
      } catch {
        // Best effort.
      }
    }
    if (landed.length > 0 && !isStale()) onBodies(landed);
  };

  const prefetches: Promise<void>[] = [];
  for (const folder of PREFETCH_FOLDERS) {
    if (isStale()) break;
    // Awaited folder by folder, so every inbox batch is queued before the next folder's.
    prefetches.push(...(await batchesIn(folder, options)).map(prefetchBatch));
  }
  await Promise.all(prefetches);
};
