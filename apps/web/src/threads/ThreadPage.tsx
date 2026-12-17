import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { threadByHandle } from '@yozz.app/mail/threads/thread';
import { useEffect, useRef } from 'react';
import { keepCompose } from '../compose/intent';
import { useMail } from '../store/MailProvider';
import { ThreadReader } from './ThreadReader';
import { useAdvancePast } from './use-listing';

export const ThreadPage = () => {
  const { view, _splat: threadId } = useParams({ from: '/_app/m/$view/t/$' });
  const navigate = useNavigate({ from: '/m/$view/t/$' });
  const { mailboxes, threads, markRead, loadBody } = useMail();
  const preferredMailbox = (
    mailboxes.find(b => b.address === view) ??
    mailboxes.find(b => b.address.toLowerCase() === view.toLowerCase())
  )?.address;
  const advancePast = useAdvancePast();
  const thread = threadByHandle(threads, threadId ?? '');

  const shownRef = useRef<string | null>(null);
  useEffect(() => {
    const shown = thread === null ? null : `${thread.id}/${thread.messages.at(-1)?.id}`;
    if (shownRef.current === shown) return;
    shownRef.current = shown;
    if (thread?.isUnread) markRead(thread.id);
  }, [thread, markRead]);

  useEffect(() => {
    if (thread === null) return;
    for (const message of thread.messages) {
      if (message.bodyStatus === 'pending') loadBody(thread.id, message.id);
    }
  }, [thread, loadBody]);

  if (thread === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-ink-sunken px-8 text-center">
        <p className="label-rule">No such message</p>
        <p className="max-w-xs text-base leading-relaxed text-paper-dim">
          This link points at a message that is not in your mail. It may have been archived or
          removed.
        </p>
        <Link
          to="/m/$view"
          params={{ view: 'unified' }}
          search={keepCompose}
          className="text-base text-signal underline-offset-2 hover:underline"
        >
          Back to the inbox
        </Link>
      </div>
    );
  }

  return (
    <ThreadReader
      thread={thread}
      preferredMailbox={preferredMailbox}
      onTriaged={() => advancePast(thread.id)}
      onClose={() => navigate({ to: '/m/$view', params: { view }, search: prev => prev })}
    />
  );
};
