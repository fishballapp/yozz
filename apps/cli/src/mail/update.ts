import { NO_JUNK_FOLDER } from '@yozz.app/mail/addresses/folder-names';
import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import {
  errFail,
  type MailConnectionFailure,
  type Result,
  type RunTask,
} from '@yozz.app/mail/connection';
import type { FolderSync, MailCache } from '@yozz.app/mail/threads/cache';
import {
  applyOps,
  flagTargets,
  MOVE_SOURCES,
  type MoveTarget,
  type PendingChange,
  type PendingOp,
  unmovedReason,
} from '@yozz.app/mail/threads/reconcile';
import { type MovedCopy, moveMessages, recordMoves, setFlag } from '@yozz.app/mail/threads/sync';
import {
  type Folder,
  type Location,
  renumberedText,
  type ThreadState,
} from '@yozz.app/mail/threads/thread';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { usingCache } from '../cache/disk.ts';
import { PartialFailure, reportFailure, usage } from '../errors.ts';
import { printJson } from '../output.ts';
import { reportsAs } from '../report-url.ts';
import { locate, serverCopiesOf } from './locate.ts';
import { Mailbox, MailboxLayer, mailServerError } from './mailbox.ts';
import { NOTICE } from './rows.ts';

const NOT_ON_SERVER =
  'No copy of this conversation is on a mail server to change; a message just sent has one once its Sent copy syncs.';

/** One field's write: what it changes, which copies it addresses, and whether a thread needs it. */
type Write = Readonly<{
  change: PendingChange;
  isSource: (folder: Folder) => boolean;
  isNeeded: (thread: ThreadState) => boolean;
  /** Why a conversation needs no move; null when it does. */
  whyUnmoved?: (thread: ThreadState) => string | null;
}>;

const flagWrite = (key: 'isUnread' | 'isStarred', value: boolean): Write => ({
  change: { kind: 'flag', key, value },
  // A flag applies to every copy of the conversation.
  isSource: () => true,
  isNeeded: thread => thread[key] !== value,
});

const moveWrite = (to: MoveTarget): Write => ({
  change: { kind: 'move', to },
  isSource: folder => MOVE_SOURCES[to].includes(folder),
  // Whether a mailbox has a Junk folder is learnt by moving: one without refuses (`NO_JUNK_FOLDER`).
  isNeeded: thread => unmovedReason(thread, to) === null,
  whyUnmoved: thread => unmovedReason(thread, to),
});

/** The write itself, written into the cache as it lands, so the next list shows it. */
const applyChange = async ({
  run,
  cache,
  change,
  copies,
}: Readonly<{
  run: RunTask;
  cache: MailCache;
  change: PendingChange;
  copies: readonly Location[];
}>): Promise<
  Result<
    Readonly<{
      /** Whether the cache now holds where every copy went. */
      isRecorded: boolean;
      moved: readonly MovedCopy[];
    }>,
    MailConnectionFailure
  >
> => {
  const folders = [...new Set(copies.map(({ folder }) => folder))];
  const marks = new Map<Folder, FolderSync | null>(
    await Promise.all(
      folders.map(async folder => [folder, await cache.folder(folder).getSync()] as const),
    ),
  );
  // `flagTargets` refuses these too, by throwing; said here as the failure they are.
  for (const { folder, uidValidity } of copies) {
    const mark = marks.get(folder) ?? null;
    if (mark === null) return errFail(`${folder} has not synced`);
    if (mark.uidValidity !== uidValidity) return errFail(renumberedText(folder));
  }
  const targets = flagTargets(copies, marks);

  if (change.kind === 'flag') {
    const isUnreadChange = change.key === 'isUnread';
    const flagged = await setFlag(
      run,
      cache,
      targets,
      isUnreadChange ? '\\Seen' : '\\Flagged',
      isUnreadChange ? !change.value : change.value,
    );
    return flagged.ok ? { ok: true, value: { isRecorded: true, moved: [] } } : flagged;
  }

  const moved = await moveMessages(run, targets, change.to);
  if (!moved.ok) return moved;
  // Read before `recordMoves` takes the moved copies out of it.
  const cachedUids = new Map(
    await Promise.all(
      folders.map(async folder => {
        const summaries = await cache.folder(folder).listSummaries();
        return [folder, new Set(summaries.map(({ uid }) => uid))] as const;
      }),
    ),
  );
  const wasEveryCopyCached = moved.value.every(({ from }) =>
    cachedUids.get(from.folder)?.has(from.uid),
  );
  const { isComplete } = await recordMoves(cache, moved.value);
  return { ok: true, value: { isRecorded: isComplete && wasEveryCopyCached, moved: moved.value } };
};

type Refusal = Readonly<{ code: string; message: string }>;

type UpdateArgs = Readonly<{
  ids: readonly string[];
  read: boolean;
  unread: boolean;
  star: boolean;
  unstar: boolean;
  move: Option.Option<MoveTarget>;
}>;

export const runUpdate = Effect.fn('mail.update')(
  function* ({ ids, read, unread, star, unstar, move }: UpdateArgs) {
    if ((read && unread) || (star && unstar)) {
      return yield* usage('Give --read or --unread, and --star or --unstar, not both');
    }
    const writes = [
      ...(read || unread ? [flagWrite('isUnread', unread)] : []),
      ...(star || unstar ? [flagWrite('isStarred', star)] : []),
      ...(Option.isSome(move) ? [moveWrite(move.value)] : []),
    ];
    if (writes.length === 0) {
      return yield* usage('Nothing to change: give --read, --unread, --star, --unstar or --move');
    }
    const mail = yield* Mailbox;

    // Every mailbox holding them syncs first, however fresh, so no write acts on a location
    // mail.yozz.app changed a minute ago; the rest only when an id is cached nowhere. A search hit
    // outside the cached window is read from where the search found it.
    const { entries, unsynced } = yield* locate({ ids, force: true });
    // A mailbox that cannot sync is not written: its rows carry the failure.
    const syncFailures = new Map(unsynced.map(error => [error.address, error] as const));
    const found = entries.flatMap(({ thread }) => (thread === null ? [] : [thread]));

    const pendingOps: PendingOp[] = [];
    /** A conversation a write refused, with why; the writes after it leave it out. */
    const refused = new Map<string, Refusal>();
    const offServer = new Set<string>();
    /** A conversation a mailbox with no Junk folder held, with why: refused if nothing else moved. */
    const keptOutOfJunk = new Map<string, Refusal>();
    /** The answer's one feedback link, from the first failure worth a report. */
    let reportUrl = unsynced.find(error => error.reportUrl)?.reportUrl;

    /** One command per mailbox and folder over every conversation `write` changes. */
    const applyWrite = Effect.fnUntraced(function* ({ change, isSource, isNeeded }: Write) {
      const changing = found.filter(thread => !refused.has(thread.id) && isNeeded(thread));
      for (const thread of changing) {
        if (serverCopiesOf(thread).length === 0) offServer.add(thread.id);
      }
      yield* Effect.forEach(
        mail.mailboxes,
        Effect.fnUntraced(function* (mailbox: InboundAddress) {
          const work = changing.flatMap(thread => {
            const copies = serverCopiesOf(thread).filter(
              copy => copy.mailbox === mailbox.address && isSource(copy.folder),
            );
            return copies.length === 0 ? [] : [{ thread, copies }];
          });
          if (work.length === 0) return;
          const syncFailure = syncFailures.get(mailbox.address);
          if (syncFailure !== undefined) {
            for (const { thread } of work) {
              refused.set(thread.id, { code: syncFailure._tag, message: syncFailure.message });
            }
            return;
          }
          const applied = yield* usingCache(() =>
            applyChange({
              run: mail.runOn(mailbox),
              cache: mail.cacheOf(mailbox),
              change,
              copies: work.flatMap(({ copies }) => copies),
            }),
          );
          if (!applied.ok) {
            const error = yield* mailServerError(mailbox, applied.error, {
              operation: change.kind === 'move' ? 'imap.move' : 'imap.flag',
            });
            // A mailbox with no Junk folder keeps its copies, as mail.yozz.app's move leaves them; the
            // conversation fails only when no mailbox could move any.
            const isNoJunk =
              applied.error.kind === 'error' && applied.error.detail === NO_JUNK_FOLDER;
            // A mailbox with no Junk folder is its setup, not a fault to report.
            if (!isNoJunk) reportUrl ??= error.reportUrl;
            for (const { thread } of work) {
              (isNoJunk ? keptOutOfJunk : refused).set(thread.id, {
                code: error._tag,
                message: error.message,
              });
            }
            return;
          }
          // A copy a search found moves with it, or the next read would look where it was.
          yield* mail.foundCopiesOf(mailbox).refile(applied.value.moved);
          // No COPYUID, a destination no sync has read (just created), or a copy the cache never
          // held (a search hit): the next read syncs first, so a list shows where it went.
          if (!applied.value.isRecorded) yield* mail.markStale(mailbox);
          for (const { thread } of work) {
            pendingOps.push({
              id: `${mailbox.address}\n${thread.id}\n${pendingOps.length}`,
              mailbox: mailbox.address,
              threadId: thread.id,
              change,
              retireAtSyncSeq: null,
            });
          }
        }),
        { concurrency: 'unbounded', discard: true },
      );
      // Refused only when no mailbox moved a copy, and never over another mailbox's own refusal.
      for (const [threadId, refusal] of keptOutOfJunk) {
        const isMoved = pendingOps.some(
          pending => pending.threadId === threadId && pending.change.kind === 'move',
        );
        if (!isMoved && !refused.has(threadId)) refused.set(threadId, refusal);
      }
    });
    yield* Effect.forEach(writes, applyWrite, { concurrency: 1, discard: true });

    const whyUnmoved = writes.find(write => write.whyUnmoved !== undefined)?.whyUnmoved;
    const rows = entries.map(({ id, thread }) => {
      if (thread === null) {
        return {
          id,
          error: {
            code: 'NotFound',
            message: `Nothing cached is ${id}; search with yozz list --query`,
          },
        };
      }
      const [updated = thread] = applyOps([thread], pendingOps);
      const note = offServer.has(thread.id) ? NOT_ON_SERVER : whyUnmoved?.(thread);
      const error = refused.get(thread.id);
      return {
        id,
        isUnread: updated.isUnread,
        isStarred: updated.isStarred,
        folders: updated.folders,
        ...(note && { note }),
        ...(error && { error }),
      };
    });
    const holders = new Set(found.flatMap(serverCopiesOf).map(({ mailbox }) => mailbox));
    const output = {
      notice: NOTICE,
      threads: rows,
      syncedAt: yield* mail.syncedAt(mail.mailboxes.filter(({ address }) => holders.has(address))),
      ...(reportUrl && { reportUrl }),
    };
    const failedCount = rows.filter(row => 'error' in row).length;
    if (failedCount > 0) {
      return yield* new PartialFailure({
        message: `${failedCount} of ${rows.length} conversation(s) were not updated; each says why`,
        output,
      });
    }
    yield* printJson(output);
  },
  Effect.provide(MailboxLayer),
  reportFailure,
  reportsAs('update'),
);
