import type { FolderSync } from './cache.ts';
import type { FlagTarget } from './mailbox-writes.ts';
import {
  FOLDERS,
  type Folder,
  isArchived,
  isJunk,
  isTrashed,
  type Location,
  renumberedText,
} from './thread.ts';

/** Sent is not one: nothing moves mail into the Sent folder. */
export type MoveTarget = 'inbox' | 'archive' | 'trash' | 'junk';
/**
 * Whether each mailbox's server lists a Junk folder, by address; absent until its `LIST` has answered
 * this session. YOZZ never creates one.
 */
export type JunkFolders = Readonly<Record<string, boolean>>;
export type PendingChange =
  | { readonly kind: 'flag'; readonly key: 'isUnread' | 'isStarred'; readonly value: boolean }
  /** The target, not the folders at click time, so two stacked moves compose. */
  | { readonly kind: 'move'; readonly to: MoveTarget };
/**
 * A change shown before the server has it. It leaves the list when the server refused it, or when a
 * sync of that mailbox that started after the ack lands (`retireAtSyncSeq`): a mailbox's commands run
 * on one serial queue, so such a sync saw the server after the command. See DECISIONS.md, 2026-08-27.
 */
export type PendingOp = {
  readonly id: string;
  readonly mailbox: string;
  readonly threadId: string;
  readonly change: PendingChange;
  /** `null` until the server has done it; then the seq of the first sync that may retire it. */
  readonly retireAtSyncSeq: number | null;
};
/** Where a conversation's copies sit. */
type HeldFolders = {
  readonly folders: readonly Folder[];
  readonly foldersByMailbox: Readonly<Record<string, readonly Folder[]>>;
};

/**
 * The inbox takes back what any other move filed. Junk takes what arrived and is still kept: your own
 * Sent copies are not spam, and what is in Trash is restored first.
 */
export const MOVE_SOURCES: Readonly<Record<MoveTarget, readonly Folder[]>> = {
  archive: ['inbox'],
  trash: ['inbox', 'sent', 'archive', 'junk'],
  inbox: ['archive', 'trash', 'junk'],
  junk: ['inbox', 'archive'],
};

/** A move can only act when the conversation holds a copy in one of that target's source folders. */
export const canMoveTo = (folders: readonly Folder[], to: MoveTarget): boolean =>
  MOVE_SOURCES[to].some(source => folders.includes(source));

/**
 * `ready` when every mailbox holding a copy Junk would take has answered and one of them has a Junk
 * folder (the others' copies stay), `unknown` while one has not answered, so a move never leaves its
 * copy behind unseen, and `none` when no such mailbox has one.
 */
export const junkReadiness = (
  { foldersByMailbox }: Pick<HeldFolders, 'foldersByMailbox'>,
  junkFolders: JunkFolders,
): 'ready' | 'unknown' | 'none' => {
  const hasJunkFolder = Object.entries(foldersByMailbox)
    .filter(([, folders]) => canMoveTo(folders, 'junk'))
    .map(([mailbox]) => junkFolders[mailbox]);
  if (hasJunkFolder.includes(undefined)) return 'unknown';
  return hasJunkFolder.includes(true) ? 'ready' : 'none';
};

/**
 * The moves a conversation offers, by what it holds, not by where it is seen from. Any copy in Trash
 * offers Restore, which also brings Archive's and Junk's back, so it replaces both moves to the inbox;
 * out of Archive replaces out of Junk where both apply.
 */
export const movesOffered = (thread: HeldFolders, junkFolders: JunkFolders) => {
  const { folders } = thread;
  const canRestore = folders.includes('trash');
  const canMoveToInbox = folders.includes('archive') && !folders.includes('inbox') && !canRestore;
  return {
    canRestore,
    canArchive: folders.includes('inbox'),
    canMoveToInbox,
    canMoveToJunk: junkReadiness(thread, junkFolders) === 'ready',
    canMoveOutOfJunk: folders.includes('junk') && !canRestore && !canMoveToInbox,
    canDelete: canMoveTo(folders, 'trash'),
  };
};

export const UNMOVED_MESSAGES = {
  archive: 'nothing in the inbox to archive',
  junk: 'nothing in the inbox or Archive to move to Junk',
  noJunk: 'no mailbox holding it has a Junk folder, and YOZZ never creates one',
  junkUnknown:
    'a mailbox holding it has not said yet whether it has a Junk folder; try again once it has synced',
} as const;

/**
 * Explains why moving `thread` to `target` would move nothing, or returns `null` when a move is
 * valid. When `junkFolders` is provided, also verifies that a holding mailbox knows about a Junk
 * folder.
 */
export const unmovedReason = (
  thread: HeldFolders,
  target: MoveTarget,
  junkFolders?: JunkFolders,
): string | null => {
  if (target === 'archive') {
    if (isArchived(thread)) return 'already archived';
    return thread.folders.includes('inbox') ? null : UNMOVED_MESSAGES.archive;
  }
  if (target === 'trash') {
    if (isTrashed(thread)) return 'already in the trash';
    return canMoveTo(thread.folders, 'trash') ? null : 'nothing to move to trash';
  }
  if (target === 'inbox') {
    return canMoveTo(thread.folders, 'inbox') ? null : 'already in the inbox';
  }
  if (!canMoveTo(thread.folders, 'junk')) {
    return isJunk(thread) ? 'already in Junk' : UNMOVED_MESSAGES.junk;
  }
  if (junkFolders === undefined) return null;
  const readiness = junkReadiness(thread, junkFolders);
  if (readiness === 'unknown') return UNMOVED_MESSAGES.junkUnknown;
  return readiness === 'none' ? UNMOVED_MESSAGES.noJunk : null;
};

/** The destination in, the sources out, the rest as they were. */
export const foldersAfterMove = (folders: readonly Folder[], to: MoveTarget): readonly Folder[] =>
  FOLDERS.filter(
    folder => folder === to || (folders.includes(folder) && !MOVE_SOURCES[to].includes(folder)),
  );

type Reconcilable = HeldFolders & {
  readonly id: string;
  readonly isUnread: boolean;
  readonly isStarred: boolean;
};

const applyChange = <T extends Reconcilable>(thread: T, { mailbox, change }: PendingOp): T => {
  if (change.kind === 'flag') return { ...thread, [change.key]: change.value };
  const heldFolders = thread.foldersByMailbox[mailbox];
  // A sync can leave the mailbox holding no copy any more; moving nothing must not invent one.
  if (!heldFolders) return thread;
  const foldersByMailbox = {
    ...thread.foldersByMailbox,
    [mailbox]: foldersAfterMove(heldFolders, change.to),
  };
  // A move reaches only its own mailbox's copies; the thread is wherever any mailbox holds one.
  const folders = FOLDERS.filter(folder =>
    Object.values(foldersByMailbox).some(mailboxFolders => mailboxFolders.includes(folder)),
  );
  return { ...thread, folders, foldersByMailbox };
};

/** Each thread's ops in the order they were made. */
export const applyOps = <T extends Reconcilable>(
  threads: readonly T[],
  ops: readonly PendingOp[],
): readonly T[] => {
  if (ops.length === 0) return threads;
  const opsByThread = Map.groupBy(ops, ({ threadId }) => threadId);
  return threads.map(thread => opsByThread.get(thread.id)?.reduce(applyChange, thread) ?? thread);
};

/** What is left after a sync of `mailbox` that started as sync number `completedSeq` has landed. */
export const retireOps = (ops: readonly PendingOp[], mailbox: string, completedSeq: number) =>
  ops.filter(
    op =>
      op.mailbox !== mailbox || op.retireAtSyncSeq === null || op.retireAtSyncSeq > completedSeq,
  );

/**
 * After a UIDVALIDITY change the server may hand the same uid to different mail, and the threads still
 * on screen predate the sync that cleared the cache. The op is dropped and its error surfaces.
 */
export const assertSameUidValidity = (
  folder: Folder,
  current: number,
  locations: readonly { readonly uidValidity: number }[],
) => {
  if (locations.some(({ uidValidity }) => uidValidity !== current)) {
    throw new Error(renumberedText(folder));
  }
};

/** One mailbox's copies as the writes address them. Throws for a folder not synced, or renumbered since. */
export const flagTargets = (
  locations: readonly Omit<Location, 'mailbox'>[],
  marks: ReadonlyMap<Folder, FolderSync | null>,
): readonly FlagTarget[] =>
  [...Map.groupBy(locations, ({ folder }) => folder)].map(([folder, copies]) => {
    const mark = marks.get(folder);
    if (!mark) throw new Error(`${folder} has not synced`);
    assertSameUidValidity(folder, mark.uidValidity, copies);
    return {
      folder,
      folderName: mark.name,
      uidValidity: mark.uidValidity,
      uids: copies.map(({ uid }) => uid),
    };
  });
