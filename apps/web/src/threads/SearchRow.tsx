import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { isReportableMailFailure, type MailDiagnostic } from '@yozz.app/mail/diagnostics';
import { planOf } from '@yozz.app/mail/threads/server-search';
import * as views from '@yozz.app/mail/threads/views';
import { type ReactNode, useRef } from 'react';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { webMailDiagnostic } from '../relay/mail-problem';
import { useMail } from '../store/MailProvider';
import { SearchBox } from './SearchBox';
import { nameOfView } from './view-name';

type Line = { text: string; whole?: string; retry?: () => void; diagnostic?: MailDiagnostic };
type SearchRowProps = { listing: views.Listing; leading?: ReactNode; trailing?: ReactNode };
const ACTION_CLS = 'flex min-h-11 items-center underline-offset-3 lg:min-h-0';

export const SearchRow = ({
  listing: { query, view: listedView, isSearch },
  leading,
  trailing,
}: SearchRowProps) => {
  const { view, _splat: threadId } = useParams({ strict: false });
  const { q } = useSearch({ strict: false });
  const navigate = useNavigate();
  const { mailboxes, syncStates, mailError, sentCopyError, sync, serverSearch, search } = useMail();
  const hasBackRef = useRef(false);
  const originRef = useRef<views.ViewId>('unified');

  const stillShows = (text: string) => {
    const own = views.viewOfQuery(text, mailboxes);
    return own !== null
      ? view !== undefined && views.viewShown(view, q, mailboxes) === own
      : text.trim() === q?.trim();
  };
  const showQuery = (text: string, isUrlBehind = false) => {
    if (!isUrlBehind && stillShows(text)) return;
    const own = views.viewOfQuery(text, mailboxes);
    const shown = view === undefined ? null : views.viewShown(view, q, mailboxes);
    if (own === null && shown !== null) originRef.current = shown;
    const target = {
      search: <T,>(prev: T) => ({ ...prev, q: own === null ? text.trim() : undefined }),
      replace: hasBackRef.current,
    };
    hasBackRef.current = true;
    const shownView = own ?? 'unified';
    void navigate(
      threadId === undefined
        ? { to: '/m/$view', params: { view: shownView }, ...target }
        : { to: '/m/$view/t/$', params: { view: shownView, _splat: threadId }, ...target },
    );
  };

  const trimmed = query.trim();
  const line = ((): Line | null => {
    const failedBox = mailboxes.find(({ address }) => syncStates[address]?.status === 'failed');
    const failedSync = failedBox && syncStates[failedBox.address];
    if (failedBox && failedSync?.status === 'failed') {
      const text = describeMailFailure(failedSync.failure, failedBox.imap.host);
      return {
        text,
        whole: text,
        retry: () => void sync(failedBox.address),
        diagnostic: webMailDiagnostic({
          failure: failedSync.failure,
          record: failedBox,
          server: 'imap',
          operation: 'imap.sync',
        }),
      };
    }
    const problem = sentCopyError ?? mailError;
    if (problem !== null) {
      return { text: problem.message, whole: problem.message, diagnostic: problem.diagnostic };
    }
    const running = serverSearch?.query === trimmed ? serverSearch : null;
    if (running === null) return null;
    if (running.phase !== 'settled') return { text: 'Fetching more mail…' };
    if (running.failed.length === 0) return null;
    const asked = planOf(trimmed, mailboxes)?.mailboxes.length ?? running.failed.length;
    const reportable = running.failed.find(({ failure }) => isReportableMailFailure(failure));
    const reportBox = reportable && mailboxes.find(({ address }) => address === reportable.address);
    const hostOf = (addr: string) => mailboxes.find(box => box.address === addr)?.imap.host ?? addr;
    const names = running.failed.map(({ address }) => address).join(', ');
    return {
      text: `${running.failed.length} of ${asked} ${asked === 1 ? 'address' : 'addresses'} couldn't be searched. ${names} may be missing results.`,
      whole: running.failed
        .map(({ address, failure }) => describeMailFailure(failure, hostOf(address)))
        .join('\n'),
      retry: () => search.retry(),
      ...(reportable &&
        reportBox && {
          diagnostic: webMailDiagnostic({
            failure: reportable.failure,
            record: reportBox,
            server: 'imap',
            operation: 'imap.search',
          }),
        }),
    };
  })();

  return (
    <div className="shrink-0 border-b border-rule-soft bg-ink-raised lg:bg-transparent">
      <div className="flex items-start">
        {leading}
        <SearchBox
          query={query}
          viewName={isSearch ? null : nameOfView(listedView)}
          stillShows={stillShows}
          onQueryChange={(text, isUrlBehind) => {
            search.type(text);
            showQuery(text, isUrlBehind);
          }}
          onSubmit={text => {
            search.now(text);
            showQuery(text);
          }}
          onLeave={() => {
            hasBackRef.current = false;
          }}
          onClose={() => showQuery(views.queryOfView(originRef.current))}
        />
        {trailing}
      </div>
      {line !== null && (
        <p
          title={line.whole}
          className="-mt-1 flex min-w-0 items-center gap-1 pr-2 pb-2.5 pl-14 text-2xs text-paper-faint lg:items-baseline lg:gap-3 lg:pl-8.5"
        >
          <span className="min-w-0">{line.text}</span>
          {(line.retry !== undefined || line.diagnostic !== undefined) && (
            <span className="-my-1.5 ml-auto flex shrink-0 items-center gap-3 pl-3 lg:my-0 lg:pl-0">
              {line.diagnostic && (
                <ReportProblemLink diagnostic={line.diagnostic} className={ACTION_CLS} />
              )}
              {line.retry && (
                <button
                  type="button"
                  onClick={line.retry}
                  className={`${ACTION_CLS} text-paper-dim underline transition-colors hover:text-paper`}
                >
                  Retry
                </button>
              )}
            </span>
          )}
        </p>
      )}
    </div>
  );
};
