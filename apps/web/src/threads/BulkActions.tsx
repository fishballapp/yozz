import {
  EnvelopeOpenIcon,
  EnvelopeSimpleIcon,
  type Icon,
  StarIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { type MoveTarget, movesOffered } from '@yozz.app/mail/threads/reconcile';
import { isOnServer, isTrashed, type ThreadState } from '@yozz.app/mail/threads/thread';
import type { ViewId } from '@yozz.app/mail/threads/views';
import { Fragment } from 'react';
import { DiscardConfirm } from '../compose/DiscardConfirm';
import { useMail } from '../store/MailProvider';
import { IconBtn } from '../ui/ActionButtons';
import { reportProblem } from '../ui/Toast';
import * as triage from './triage';
import { useAdvancePast } from './use-listing';

type BulkAction = {
  readonly icon: Icon;
  readonly label: string;
  readonly run: () => unknown;
  readonly isFilled?: boolean;
  readonly confirmTitle?: string;
};
type BulkActionGroup = {
  readonly key: string;
  readonly actions: readonly BulkAction[];
};
type BulkProps = {
  threads: readonly ThreadState[];
  view: ViewId;
  openId: string | undefined;
  onDone: () => void;
};

export const BulkActions = ({ threads, view, openId, onDone }: BulkProps) => {
  const { moveThreadsWithUndo, flagThreads, junkFolders, removeDraft } = useMail();
  const advancePast = useAdvancePast();
  const navigate = useNavigate();

  const file = (items: readonly ThreadState[], target: MoveTarget, failureTitle: string) => () => {
    const filed = moveThreadsWithUndo(
      items.map(({ id }) => id),
      target,
      reason => reportProblem(failureTitle, reason),
    );
    if (openId !== undefined && filed.has(openId)) advancePast(openId, filed);
    onDone();
  };
  const flag =
    (items: readonly ThreadState[], key: 'isUnread' | 'isStarred', value: boolean) => () => {
      flagThreads(
        items.map(({ id }) => id),
        key,
        value,
      );
      onDone();
    };

  const draftIds = triage.discardableDraftIds(threads, view);
  const discardAction = async () => {
    await triage.discardDrafts(removeDraft, draftIds);
    onDone();
  };
  const discardGroups: readonly BulkActionGroup[] =
    draftIds.length > 0
      ? [
          {
            key: 'discard',
            actions: [
              {
                icon: TrashIcon,
                label: 'Discard drafts',
                run: discardAction,
                isFilled: false,
                confirmTitle: triage.discardTitle(draftIds.length),
              },
            ],
          },
        ]
      : [];

  const groups = ((): readonly BulkActionGroup[] => {
    if (view === 'drafts') return discardGroups;
    const onServer = threads.filter(isOnServer);
    const offering = (offerKey: triage.MoveOfferKey) =>
      onServer.filter(thread => movesOffered(thread, junkFolders)[offerKey]);
    const moveAction = (
      offerKey: triage.MoveOfferKey,
      items: readonly ThreadState[],
    ): BulkAction[] => {
      const move = triage.THREAD_MOVES.find(candidate => candidate.offerKey === offerKey);
      return move && items.length > 0
        ? [
            {
              icon: move.icon,
              label: move.label,
              run: file(items, move.target, triage.bulkMoveError(move)),
            },
          ]
        : [];
    };
    const restore = moveAction('canRestore', offering('canRestore'));
    if (onServer.length > 0 && onServer.every(isTrashed)) {
      return [{ key: 'restore', actions: restore }, ...discardGroups];
    }

    const unread = onServer.filter(thread => thread.isUnread);
    const unstarred = onServer.filter(thread => !thread.isStarred);
    const markUnread = () => {
      if (openId !== undefined && onServer.some(({ id }) => id === openId)) {
        void navigate({ to: '/m/$view', params: { view }, search: prev => prev });
      }
      flag(onServer, 'isUnread', true)();
    };
    const moves: BulkAction[] = [
      ...restore,
      ...moveAction('canArchive', offering('canArchive')),
      ...moveAction('canMoveToInbox', [
        ...offering('canMoveToInbox'),
        ...offering('canMoveOutOfJunk'),
      ]),
      ...moveAction('canMoveToJunk', offering('canMoveToJunk')),
      ...moveAction('canDelete', offering('canDelete')),
    ];
    const marks: BulkAction[] =
      onServer.length === 0
        ? []
        : [
            unread.length > 0
              ? {
                  icon: EnvelopeOpenIcon,
                  label: 'Mark as read',
                  run: flag(unread, 'isUnread', false),
                }
              : { icon: EnvelopeSimpleIcon, label: 'Mark as unread', run: markUnread },
            unstarred.length > 0
              ? { icon: StarIcon, label: 'Star', run: flag(unstarred, 'isStarred', true) }
              : {
                  icon: StarIcon,
                  label: 'Unstar',
                  run: flag(onServer, 'isStarred', false),
                  isFilled: true,
                },
          ];
    return [
      { key: 'moves', actions: moves },
      { key: 'marks', actions: marks },
      ...discardGroups,
    ].filter(({ actions }) => actions.length > 0);
  })();

  return groups.map(({ key, actions }, index) => (
    <Fragment key={key}>
      {index > 0 && <span aria-hidden className="mx-1.5 h-5 w-px bg-rule" />}
      {actions.map(({ icon, label, run, isFilled = false, confirmTitle }) => {
        const button = (
          <IconBtn
            icon={icon}
            label={label}
            weight={isFilled ? 'fill' : 'regular'}
            {...(confirmTitle === undefined && { onClick: () => void run() })}
          />
        );
        return confirmTitle === undefined ? (
          <Fragment key={label}>{button}</Fragment>
        ) : (
          <DiscardConfirm
            key={label}
            trigger={button}
            title={confirmTitle}
            onConfirm={async () => void (await run())}
          />
        );
      })}
    </Fragment>
  ));
};
