import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { assembleMatches, matchesFrontier } from '@yozz.app/mail/threads/found';
import { listingOf, neighbourOf } from '@yozz.app/mail/threads/views';
import { useEffect } from 'react';
import { useMail } from '../store/MailProvider';

export const useListing = () => {
  const { view } = useParams({ strict: false });
  const { q } = useSearch({ strict: false });
  const { threads, mailboxes, windows, serverSearch } = useMail();
  if (view === undefined) return undefined;
  return listingOf({
    threads,
    view,
    q,
    mailboxes,
    windows,
    ...(serverSearch !== null &&
      serverSearch.query === q?.trim() && {
        isHit: assembleMatches(serverSearch.answers).isHit,
        matchFrontier: matchesFrontier(serverSearch.answers),
        isAnswering: serverSearch.phase !== 'settled',
      }),
  });
};

export const useSearchFollowsUrl = () => {
  const { q } = useSearch({ strict: false });
  const { mailboxes, followSearch } = useMail();
  const hasMailboxes = mailboxes.length > 0;
  useEffect(() => {
    if (hasMailboxes || q === undefined) followSearch(q);
  }, [followSearch, hasMailboxes, q]);
};

export const useAdvancePast = () => {
  const { view } = useParams({ from: '/_app/m/$view' });
  const navigate = useNavigate();
  const listing = useListing();
  return (threadId: string, alsoFiled: ReadonlySet<string> = new Set()) => {
    const staying = (listing?.threads ?? []).filter(
      thread => thread.id === threadId || !alsoFiled.has(thread.id),
    );
    const next = neighbourOf(staying, threadId);
    const search = <T>(previous: T) => previous;
    void navigate(
      next === undefined
        ? { to: '/m/$view', params: { view }, search }
        : { to: '/m/$view/t/$', params: { view, _splat: next.id }, search, replace: true },
    );
  };
};
