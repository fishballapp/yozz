import type { ImapAddress, ImapEnvelope, ImapMessageSummary } from '@yozz.app/imap';
import { z } from 'zod';
import { jsonParser } from '../json-parser.ts';
import { VaultApiError } from '../vault/api.ts';
import type { FileStore } from '../vault/file-store.ts';
import type { RecordStore } from '../vault/record-store.ts';
import type { FolderSync, MailCache } from './cache.ts';
import { FOLDERS, type Folder } from './thread.ts';

/**
 * A copy of one mailbox's list in the vault, so a device with no cache shows the list at once and
 * syncs on from there. Too big for a record, it is a vault file of JSON named by a small record per
 * mailbox; a file is never replaced, so each write is a new file and a compare-and-swap of the
 * record. All of it is derived: a snapshot lost, stale or unreadable costs only the speed-up.
 */

export const CACHE_SNAPSHOT_RECORD_TYPE = 'cache-snapshot';
/** How often a mailbox's snapshot is written at most, by this device or any other. */
export const SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000;
/** How long a device with a list of its own waits for the vault's snapshot before showing it. */
export const SNAPSHOT_WAIT_MS = 1000;
export type SaveOutcome = 'saved' | 'skipped' | 'failed';
/** Another host or login may be another mailbox, whose uids say nothing about this one's. */
type SnapshotMailbox = Readonly<{
  address: string;
  imap: Readonly<{ host: string; username: string }>;
}>;
type FolderSnapshot = Readonly<{
  folder: Folder;
  sync: FolderSync;
  summaries: readonly ImapMessageSummary[];
}>;
type Snapshot = Readonly<{ folders: readonly FolderSnapshot[] }>;

/**
 * A validator for every field of `T`, optional ones included, and for no other: `z.object` drops a
 * field it does not name, so one added to `T` alone would vanish from every restored snapshot.
 */
type ExhaustiveShape<T> = { readonly [Field in keyof T]-?: z.ZodType<T[Field]> };

const nonNegativeInteger = z.number().int().nonnegative();
const nullableString = z.string().nullable();
const stringArray = z.array(z.string());
const addressList = z.array(
  z.object({
    name: nullableString,
    mailbox: nullableString,
    host: nullableString,
  } satisfies ExhaustiveShape<ImapAddress>),
);
const snapshotRecordSchema = z.object({
  fileId: z.uuid(),
  host: z.string(),
  username: z.string(),
  writtenAt: nonNegativeInteger,
  /** SHA-256 of the snapshot's JSON, so an unchanged list is not written again. */
  digest: z.string(),
});
export type SnapshotRecord = z.infer<typeof snapshotRecordSchema>;
export type SnapshotRecords = ReadonlyMap<string, SnapshotRecord>;

export const parseSnapshotRecord = jsonParser(snapshotRecordSchema);

/** Every mailbox's record in one request. A list that fails names none, and the device shows what it has. */
export const listSnapshotRecords = async (store: RecordStore): Promise<SnapshotRecords> => {
  try {
    const recordsByAddress = new Map<string, SnapshotRecord>();
    for (const { naturalKey, plaintext } of await store.list(CACHE_SNAPSHOT_RECORD_TYPE)) {
      const record = parseSnapshotRecord(plaintext);
      if (record) recordsByAddress.set(naturalKey, record);
    }
    return recordsByAddress;
  } catch {
    return new Map();
  }
};

const isRecordOfMailbox = (record: SnapshotRecord, { imap }: SnapshotMailbox) =>
  record.host === imap.host && record.username === imap.username;

const envelopeSchema = z.object({
  date: nullableString,
  subject: nullableString,
  subjectRaw: nullableString,
  from: addressList,
  sender: addressList,
  replyTo: addressList,
  to: addressList,
  cc: addressList,
  bcc: addressList,
  inReplyTo: nullableString,
  messageId: nullableString,
} satisfies ExhaustiveShape<ImapEnvelope>);
const summarySchema = z.object({
  seq: z.number().int(),
  uid: z.number().int().positive(),
  flags: stringArray,
  internalDate: nullableString,
  size: z.number().int().nullable(),
  envelope: envelopeSchema.nullable(),
  references: stringArray,
  gmailThreadId: nullableString,
  attachmentNames: stringArray,
} satisfies ExhaustiveShape<ImapMessageSummary>);
const folderSyncSchema = z.object({
  name: z.string(),
  uidValidity: nonNegativeInteger,
  lastUid: nonNegativeInteger,
  complete: z.boolean(),
  hasAttachmentNames: z.boolean().optional(),
} satisfies ExhaustiveShape<FolderSync>);

const FOLDER_SET: ReadonlySet<unknown> = new Set(FOLDERS);
const snapshotSchema = z.object({
  folders: z.array(
    z.object({
      folder: z.custom<Folder>(value => FOLDER_SET.has(value)),
      sync: folderSyncSchema,
      summaries: z.array(summarySchema),
    }),
  ),
});

const parseSnapshot = jsonParser(snapshotSchema);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
/** Seeding spam would only spend vault space. */
const SNAPSHOT_FOLDERS = FOLDERS.filter(folder => folder !== 'junk');
const sha256 = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(text))).toHex();
const isSameSync = (before: FolderSync | null, after: FolderSync) =>
  before !== null &&
  before.name === after.name &&
  before.uidValidity === after.uidValidity &&
  before.lastUid === after.lastUid &&
  before.complete === after.complete &&
  before.hasAttachmentNames === after.hasAttachmentNames;

/**
 * Each folder's mark is read before its summaries: a sync writes summaries first, so a summary newer
 * than the mark is read again by the next sync, while a mark newer than its summaries would hide the
 * mail between them for good. Null when a mark moved meanwhile: a clear or a start-over may have
 * deleted summaries the first mark still claims.
 */
const readSnapshot = async (cache: MailCache): Promise<Snapshot | null> => {
  const folderSnapshots = await Promise.all(
    SNAPSHOT_FOLDERS.map(async folder => {
      const folderCache = cache.folder(folder);
      const sync = await folderCache.getSync();
      if (!sync) return undefined;
      // In uid order, so the same list has the same digest whichever store held it.
      const summaries = (await folderCache.listSummaries()).toSorted(
        (left, right) => left.uid - right.uid,
      );
      return isSameSync(await folderCache.getSync(), sync) ? { folder, sync, summaries } : null;
    }),
  );
  return folderSnapshots.includes(null)
    ? null
    : { folders: folderSnapshots.filter(folderSnapshot => folderSnapshot != null) };
};

/** What `promise` answers within `timeoutMs`, or null once they pass; a later answer is dropped. */
const resolveWithin = async <T>(timeoutMs: number, promise: Promise<T>): Promise<T | null> => {
  const { promise: timedOut, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), timeoutMs);
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
};

type LocalFolder = {
  readonly sync: FolderSync | null;
  readonly summaries: readonly ImapMessageSummary[];
};

/**
 * The folder once the snapshot is laid over this device's copy, or null to leave it to the sync: the
 * snapshot is no newer, or names another UIDVALIDITY. Older pages this device read are kept only
 * when the snapshot's window reaches down to this device's mark; otherwise mail between the two is in
 * neither copy, and a mark over it would hide it for good.
 */
const overlaySnapshot = (
  local: LocalFolder,
  { sync, summaries }: FolderSnapshot,
): { readonly kept: readonly ImapMessageSummary[]; readonly sync: FolderSync } | null => {
  if (!local.sync) return { kept: [], sync };
  if (sync.uidValidity !== local.sync.uidValidity || sync.lastUid <= local.sync.lastUid) {
    return null;
  }
  // An empty window reaches no mark.
  const lowestSnapshotUid = Math.min(...summaries.map(({ uid }) => uid));
  const isWindowAtMark = !sync.complete && lowestSnapshotUid <= local.sync.lastUid;
  const kept = [
    ...(isWindowAtMark ? local.summaries.filter(({ uid }) => uid < lowestSnapshotUid) : []),
    // Filed here by this device (`recordMoves`); the next sync reads it again with the new mail.
    ...local.summaries.filter(({ uid }) => uid > sync.lastUid),
  ];
  return {
    kept,
    sync: {
      ...sync,
      complete: sync.complete || (isWindowAtMark && local.sync.complete),
      // Kept pages read before summaries carried names still want their one backfill.
      hasAttachmentNames:
        sync.hasAttachmentNames === true &&
        (kept.length === 0 || local.sync.hasAttachmentNames === true),
    },
  };
};

/**
 * The empty cache filled from the snapshot. Answers whether any folder was written. Here and in
 * `mergeIntoCache`, `isStale` is asked before every write: a lock meanwhile has cleared the cache,
 * and a write now would refill it, or leave a mark over mail it lacks.
 */
const seedCache = async (
  cache: MailCache,
  { folders }: Snapshot,
  isStale: () => boolean,
): Promise<boolean> => {
  // Summaries left with no mark (a seed cut short) would never be dropped by a sync.
  await cache.clear();
  for (const { folder, sync, summaries } of folders) {
    if (isStale()) return false;
    const folderCache = cache.folder(folder);
    await folderCache.putSummaries(summaries);
    if (isStale()) return false;
    await folderCache.putSync(sync);
  }
  return folders.length > 0;
};

/** Each folder of the snapshot newer than this device's copy, laid over it. Answers whether any was written. */
const mergeIntoCache = async (
  cache: MailCache,
  { folders }: Snapshot,
  isStale: () => boolean,
): Promise<boolean> => {
  let hasWritten = false;
  for (const folderSnapshot of folders) {
    const folderCache = cache.folder(folderSnapshot.folder);
    const local: LocalFolder = {
      sync: await folderCache.getSync(),
      summaries: await folderCache.listSummaries(),
    };
    const overlaid = overlaySnapshot(local, folderSnapshot);
    if (!overlaid) continue;
    const retainedUids = new Set(
      [...overlaid.kept, ...folderSnapshot.summaries].map(({ uid }) => uid),
    );
    if (isStale()) return false;
    // The mark claims nothing while the summaries change under it, so a merge cut short leaves a
    // folder the next sync reads afresh, never a mark over mail the cache lacks.
    if (local.sync) await folderCache.putSync({ ...local.sync, lastUid: 0, complete: false });
    if (isStale()) return false;
    await folderCache.deleteSummaries(
      local.summaries.map(({ uid }) => uid).filter(uid => !retainedUids.has(uid)),
    );
    if (isStale()) return false;
    await folderCache.putSummaries(folderSnapshot.summaries);
    if (isStale()) return false;
    await folderCache.putSync(overlaid.sync);
    hasWritten = true;
  }
  return hasWritten;
};

/**
 * Brings the device's cache of the mailbox up to the vault's snapshot. A device with no cache is
 * filled from it; one with a cache has a list to show, so it waits at most `waitMs` and takes each
 * folder the snapshot is newer in. Never throws. Answers whether it wrote anything.
 */
export const restoreSnapshot = async ({
  records,
  files,
  cache,
  mailbox,
  isStale = () => false,
  waitMs = SNAPSHOT_WAIT_MS,
}: {
  /** `listSnapshotRecords`, usually already in flight, so a restore adds no round trip of its own. */
  readonly records: Promise<SnapshotRecords>;
  readonly files: FileStore;
  readonly cache: MailCache;
  readonly mailbox: SnapshotMailbox;
  readonly isStale?: () => boolean;
  readonly waitMs?: number;
}): Promise<boolean> => {
  try {
    const hasCache = (
      await Promise.all(FOLDERS.map(folder => cache.folder(folder).getSync()))
    ).some(Boolean);
    const download = (async () => {
      const record = (await records).get(mailbox.address) ?? null;
      if (!record || !isRecordOfMailbox(record, mailbox)) return null;
      if (hasCache && (await cache.getSnapshotDigest()) === record.digest) return null;
      const bytes = await files.get(record.fileId);
      return bytes ? { digest: record.digest, bytes } : null;
    })();
    const downloaded = hasCache ? await resolveWithin(waitMs, download) : await download;
    const snapshot = downloaded ? parseSnapshot(UTF8_DECODER.decode(downloaded.bytes)) : null;
    if (!downloaded || !snapshot || isStale()) return false;
    const hasWritten = await (hasCache ? mergeIntoCache : seedCache)(cache, snapshot, isStale);
    if (isStale()) return false;
    await cache.putSnapshotDigest(downloaded.digest);
    return hasWritten;
  } catch {
    // Unreachable, refused, or a file that does not open: the sync reads on from what is here.
    return false;
  }
};

/**
 * Writes a mailbox's snapshot after a sync of it landed, at most every `SNAPSHOT_INTERVAL_MS` and
 * only when the list changed. Best effort: it never throws, and a write that loses the
 * compare-and-swap gives up, since either device's copy serves.
 */
export const createSnapshotWriter = ({
  store,
  files,
  now = Date.now,
}: Readonly<{ store: RecordStore; files: FileStore; now?: () => number }>) => {
  const lastAttemptAtByAddress = new Map<string, number>();
  const save = async (
    mailbox: SnapshotMailbox,
    cache: MailCache,
    isStale = () => false,
  ): Promise<SaveOutcome> => {
    const startedAt = now();
    const previousAttemptAt = lastAttemptAtByAddress.get(mailbox.address);
    if (previousAttemptAt !== undefined && startedAt - previousAttemptAt < SNAPSHOT_INTERVAL_MS) {
      return 'skipped';
    }
    lastAttemptAtByAddress.set(mailbox.address, startedAt);
    try {
      const snapshot = await readSnapshot(cache);
      if (!snapshot?.folders.length) return 'skipped';
      const json = JSON.stringify(snapshot);
      const digest = await sha256(json);
      const row = await store.get(CACHE_SNAPSHOT_RECORD_TYPE, mailbox.address);
      const currentRecord = row ? parseSnapshotRecord(row.plaintext) : null;
      // A newer build's record is not this one's to overwrite.
      if (row && !currentRecord) return 'skipped';
      if (
        currentRecord &&
        isRecordOfMailbox(currentRecord, mailbox) &&
        (startedAt - currentRecord.writtenAt < SNAPSHOT_INTERVAL_MS ||
          currentRecord.digest === digest)
      ) {
        return 'skipped';
      }
      const fileId = crypto.randomUUID();
      await files.put(fileId, UTF8_ENCODER.encode(json));
      const record: SnapshotRecord = {
        fileId,
        host: mailbox.imap.host,
        username: mailbox.imap.username,
        writtenAt: startedAt,
        digest,
      };
      try {
        await store.put({
          type: CACHE_SNAPSHOT_RECORD_TYPE,
          naturalKey: mailbox.address,
          plaintext: JSON.stringify(record),
          precondition: row ? { expect: 'revision', revision: row.revision } : { expect: 'absent' },
        });
      } catch (error) {
        // Lost the race: nothing names the file, so it goes now. Any other failure may have written
        // the record, so the file stays for `collectFiles` to judge.
        if (error instanceof VaultApiError && error.code === 'CONFLICT') {
          await files.remove(fileId).catch(() => undefined);
        }
        return 'failed';
      }
      // Now rather than after `collectFiles`' grace, or a day of writes would pile up against the cap.
      if (currentRecord) await files.remove(currentRecord.fileId).catch(() => undefined);
      // The next open has nothing to download, but only if the cache still holds what was written: a
      // clear and part of a rebuild since would be marked as holding all of it.
      const snapshotAfterSave = await readSnapshot(cache);
      if (
        snapshotAfterSave &&
        (await sha256(JSON.stringify(snapshotAfterSave))) === digest &&
        !isStale()
      ) {
        await cache.putSnapshotDigest(digest);
      }
      return 'saved';
    } catch {
      return 'failed';
    }
  };
  return { save };
};

export type SnapshotWriter = ReturnType<typeof createSnapshotWriter>;
