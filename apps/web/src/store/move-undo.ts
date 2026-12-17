import type { MoveTarget } from '@yozz.app/mail/threads/reconcile';
import type { Folder } from '@yozz.app/mail/threads/thread';
import { reportDone, reportProblem } from '../ui/Toast';

const DONE: Record<MoveTarget, string> = {
  archive: 'Archived',
  trash: 'Moved to Trash',
  junk: 'Moved to Junk',
  inbox: 'Moved to Inbox',
};

export const moveDoneTitle = (to: MoveTarget, count: number) =>
  count === 1 ? DONE[to] : `${count} ${DONE[to].charAt(0).toLowerCase()}${DONE[to].slice(1)}`;

export const wayBack = (before: readonly Folder[], to: MoveTarget): readonly MoveTarget[] => {
  if (to === 'inbox') {
    if (before.includes('trash')) return ['trash'];
    return before.includes('archive') ? ['archive'] : ['junk'];
  }
  if (to === 'archive' || before.includes('inbox')) return ['inbox'];
  if (before.includes('archive')) return ['inbox', 'archive'];
  return to === 'trash' && before.includes('junk') ? ['inbox', 'junk'] : ['inbox'];
};

export const reportMoved = (
  moved: readonly {
    readonly id: string;
    readonly subject: string;
    readonly folders: readonly Folder[];
  }[],
  to: MoveTarget,
  move: (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused: (reason: string) => void,
  ) => unknown,
) => {
  const [only] = moved;
  if (only === undefined) return;
  const detail = moved.length === 1 && only.subject.trim() !== '' ? only.subject : undefined;
  reportDone(
    moveDoneTitle(to, moved.length),
    {
      label: 'Undo',
      onAction: () => {
        let isRefusalReported = false;
        const ways = moved.map(({ id, folders }) => ({ id, steps: wayBack(folders, to) }));
        for (const [, threads] of Map.groupBy(ways, ({ steps }) => steps.join())) {
          for (const step of threads[0]?.steps ?? []) {
            move(
              threads.map(({ id }) => id),
              step,
              reason => {
                if (isRefusalReported) return;
                isRefusalReported = true;
                reportProblem('Not undone', reason);
              },
            );
          }
        }
      },
    },
    detail,
  );
};
