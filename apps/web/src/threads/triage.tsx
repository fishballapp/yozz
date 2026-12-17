import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  type Icon,
  MailboxIcon,
  TrashIcon,
  WarningOctagonIcon,
} from '@phosphor-icons/react';
import type { MoveTarget, movesOffered } from '@yozz.app/mail/threads/reconcile';
import { isOnServer, type ThreadState } from '@yozz.app/mail/threads/thread';
import type { ViewId } from '@yozz.app/mail/threads/views';
import type { useMail } from '../store/MailProvider';
import { reportProblem } from '../ui/Toast';

type Mail = ReturnType<typeof useMail>;
export type MoveOfferKey = keyof ReturnType<typeof movesOffered>;
type DiscardErrorOutcome = Exclude<
  Awaited<ReturnType<Mail['removeDraft']>>['outcome'],
  'deleted' | 'absent' | 'ended'
>;

export type ThreadMove = {
  readonly offerKey: MoveOfferKey;
  readonly icon: Icon;
  readonly target: MoveTarget;
  readonly label: string;
  readonly actionLabel: string;
  readonly failureTitle: string;
};

const MOVE_TO_INBOX_LABEL = 'Move to inbox';
const MOVE_TO_INBOX_FAILURE = 'Thread not moved to inbox';
const MOVE_TO_JUNK_LABEL = 'Move to Junk';

export const THREAD_MOVES: readonly ThreadMove[] = [
  {
    offerKey: 'canRestore',
    icon: ArrowCounterClockwiseIcon,
    target: 'inbox',
    label: 'Restore',
    actionLabel: 'Restore thread',
    failureTitle: 'Thread not restored',
  },
  {
    offerKey: 'canArchive',
    icon: ArchiveIcon,
    target: 'archive',
    label: 'Archive',
    actionLabel: 'Archive thread',
    failureTitle: 'Thread not archived',
  },
  {
    offerKey: 'canMoveToInbox',
    icon: MailboxIcon,
    target: 'inbox',
    label: MOVE_TO_INBOX_LABEL,
    actionLabel: MOVE_TO_INBOX_LABEL,
    failureTitle: MOVE_TO_INBOX_FAILURE,
  },
  {
    offerKey: 'canMoveToJunk',
    icon: WarningOctagonIcon,
    target: 'junk',
    label: MOVE_TO_JUNK_LABEL,
    actionLabel: MOVE_TO_JUNK_LABEL,
    failureTitle: 'Thread not moved to Junk',
  },
  {
    offerKey: 'canMoveOutOfJunk',
    icon: MailboxIcon,
    target: 'inbox',
    label: MOVE_TO_INBOX_LABEL,
    actionLabel: MOVE_TO_INBOX_LABEL,
    failureTitle: MOVE_TO_INBOX_FAILURE,
  },
  {
    offerKey: 'canDelete',
    icon: TrashIcon,
    target: 'trash',
    label: 'Delete',
    actionLabel: 'Delete thread',
    failureTitle: 'Thread not deleted',
  },
];

export const rowMoveLabel = ({ offerKey, label }: ThreadMove, subject: string) => {
  if (offerKey === 'canMoveToInbox' || offerKey === 'canMoveOutOfJunk') {
    return `Move ${subject} to inbox`;
  }
  return offerKey === 'canMoveToJunk' ? `${label}: ${subject}` : `${label} ${subject}`;
};

export const bulkMoveError = ({ failureTitle }: ThreadMove) =>
  failureTitle.replace('Thread ', 'Not every thread ');

export const runSingleMove = (
  { offerKey }: ThreadMove,
  mail: Mail,
  threadId: string,
  onRefused: (reason: string) => void,
) => {
  if (offerKey === 'canRestore' || offerKey === 'canMoveOutOfJunk') {
    return mail.restoreThread(threadId, onRefused);
  }
  if (offerKey === 'canArchive' || offerKey === 'canMoveToInbox') {
    return mail.toggleArchive(threadId, onRefused);
  }
  return offerKey === 'canDelete'
    ? mail.trashThread(threadId, onRefused)
    : mail.moveThreadsWithUndo([threadId], 'junk', onRefused).has(threadId);
};

const DISCARD_REFUSALS: Record<DiscardErrorOutcome, string> = {
  busy: 'It is open in the composer — close that first.',
  sending: 'It is being sent right now.',
  conflict: 'Another device changed it since this list was built. Reload and try again.',
  locked: "You're signed out.",
  offline: 'YOZZ could not be reached. Check your connection and try again.',
};

export const discardableDraftIds = (threads: readonly ThreadState[], view: ViewId) =>
  (view === 'drafts' ? threads : threads.filter(thread => !isOnServer(thread))).flatMap(thread =>
    thread.messages.flatMap(({ isDraft, draftId }) => (isDraft && draftId ? [draftId] : [])),
  );

export const discardTitle = (count: number) =>
  count === 1 ? 'Discard this draft?' : `Discard ${count} drafts?`;

export const discardDrafts = async (removeDraft: Mail['removeDraft'], ids: readonly string[]) => {
  for (const { outcome } of await Promise.all(ids.map(id => removeDraft(id)))) {
    if (outcome !== 'deleted' && outcome !== 'absent' && outcome !== 'ended') {
      return reportProblem(
        ids.length === 1 ? 'Draft not discarded' : 'Not every draft discarded',
        DISCARD_REFUSALS[outcome],
      );
    }
  }
};
