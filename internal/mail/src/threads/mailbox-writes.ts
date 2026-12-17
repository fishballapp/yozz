import { type CopyUid, copiedUid, type ImapMessageSummary, uidSets } from '@yozz.app/imap';
import { ensureFolderName, junkFolderName } from '../addresses/folder-names.ts';
import {
  bail,
  type MailClient,
  type MailConnectionFailure,
  type Result,
  type RunTask,
  runSafe,
  unwrap,
  unwrapRes,
} from '../connection.ts';
import type { MailCache } from './cache.ts';
import { RENUMBERED } from './folder-tasks.ts';
import type { Folder, Location } from './thread.ts';

/** One folder's worth of a flag write or a move, off its sync mark. */
export type FlagTarget = {
  readonly folder: Folder;
  readonly folderName: string;
  readonly uids: readonly number[];
  readonly uidValidity: number;
};
type MailboxLocation = Omit<Location, 'mailbox'>;
/** Where a `UID MOVE` put one message; `to` is null when the server did not say (no UIDPLUS). */
export type MovedCopy = { readonly from: MailboxLocation; readonly to: MailboxLocation | null };

const runWrite = <T>(
  run: RunTask,
  { retry }: { readonly retry: boolean },
  write: (client: MailClient) => Promise<T>,
) => runSafe(run, { priority: 'user', effect: 'write', retry }, write);

const selectTarget = async (client: MailClient, { folderName, uidValidity }: FlagTarget) => {
  const selected = unwrap(await client.ensureSelected(folderName));
  if (selected.uidValidity !== null && selected.uidValidity !== uidValidity) bail(RENUMBERED);
};

const withFlag = (flags: readonly string[], flag: string, isSet: boolean): readonly string[] => {
  const flagKey = flag.toLowerCase();
  const otherFlags = flags.filter(existing => existing.toLowerCase() !== flagKey);
  return isSet ? [...otherFlags, flag] : otherFlags;
};

/**
 * `UID STORE`, then the same flag into the device cache, so a reload shows it before any sync. In
 * the task, so it lands between the sync passes around it, never under one.
 */
export const setFlag = (
  run: RunTask,
  cache: MailCache,
  targets: readonly FlagTarget[],
  flag: '\\Seen' | '\\Flagged',
  isSet: boolean,
) =>
  runWrite(run, { retry: true }, async client => {
    for (const target of targets) {
      if (target.uids.length === 0) continue;
      await selectTarget(client, target);
      for (const uidSet of uidSets(target.uids)) {
        unwrap(await client.storeFlags(uidSet, isSet ? 'add' : 'remove', [flag]));
      }
      await cache.folder(target.folder).updateSummaries(target.uids, summary => ({
        ...summary,
        flags: withFlag(summary.flags, flag, isSet),
      }));
    }
  });

type MoveDestination = 'inbox' | 'archive' | 'trash' | 'junk';

const destinationNameOf = async (client: MailClient, destination: MoveDestination) => {
  if (destination === 'inbox') return 'INBOX';
  return unwrapRes(
    destination === 'junk'
      ? await junkFolderName(client)
      : await ensureFolderName(client, destination),
  );
};

/** Each answer names only the uids of its own set. */
const landedAt = (
  answers: readonly (CopyUid | null)[],
  uid: number,
  folder: MoveDestination,
): MailboxLocation | null => {
  for (const answer of answers) {
    const destinationUid = answer ? copiedUid(answer, uid) : null;
    if (answer && destinationUid !== null) {
      return { folder, uidValidity: answer.uidValidity, uid: destinationUid };
    }
  }
  return null;
};

/** `UID MOVE` every source folder's uids into `destination`, answering where each went. */
export const moveMessages = (
  run: RunTask,
  sources: readonly FlagTarget[],
  destination: MoveDestination,
): Promise<Result<readonly MovedCopy[], MailConnectionFailure>> =>
  // Not retried: a half-done MOVE must not re-run.
  runWrite(run, { retry: false }, async client => {
    const destinationName = await destinationNameOf(client, destination);
    const moved: MovedCopy[] = [];
    for (const source of sources) {
      const { folder, uidValidity, uids } = source;
      if (uids.length === 0) continue;
      await selectTarget(client, source);
      const answers: (CopyUid | null)[] = [];
      for (const uidSet of uidSets(uids)) {
        answers.push(unwrap(await client.move(uidSet, destinationName)));
      }
      for (const uid of uids) {
        moved.push({ from: { folder, uidValidity, uid }, to: landedAt(answers, uid, destination) });
      }
    }
    return moved;
  });

/**
 * What a move did, written into the cache at once. A copy is filed where the server said it went
 * only when that folder has synced under the same `UIDVALIDITY`; otherwise only that folder's next
 * sync can say where it is, and `isComplete` is false.
 */
export const recordMoves = async (
  cache: MailCache,
  moved: readonly MovedCopy[],
): Promise<{ readonly isComplete: boolean }> => {
  let isComplete = true;
  for (const [sourceFolder, copies] of Map.groupBy(moved, ({ from }) => from.folder)) {
    const sourceCache = cache.folder(sourceFolder);
    const destinationByUid = new Map(copies.map(({ from, to }) => [from.uid, to]));
    const movedSummaries = (await sourceCache.listSummaries()).filter(({ uid }) =>
      destinationByUid.has(uid),
    );
    await sourceCache.deleteSummaries([...destinationByUid.keys()]);
    const destinationFolders = new Set(copies.flatMap(({ to }) => (to ? [to.folder] : [])));
    const uidValidityByFolder = new Map<Folder, number | undefined>();
    for (const folder of destinationFolders) {
      uidValidityByFolder.set(folder, (await cache.folder(folder).getSync())?.uidValidity);
    }
    const landedByFolder = new Map<Folder, ImapMessageSummary[]>();
    for (const summary of movedSummaries) {
      const destination = destinationByUid.get(summary.uid);
      if (!destination || uidValidityByFolder.get(destination.folder) !== destination.uidValidity) {
        isComplete = false;
        continue;
      }
      const landed = landedByFolder.get(destination.folder) ?? [];
      landed.push({ ...summary, uid: destination.uid });
      landedByFolder.set(destination.folder, landed);
    }
    for (const [folder, landed] of landedByFolder) {
      await cache.folder(folder).putSummaries(landed);
    }
  }
  return { isComplete };
};
