import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { isReportableMailFailure, type MailDiagnostic } from '@yozz.app/mail/diagnostics';
import { planOf } from '@yozz.app/mail/threads/server-search';
import {
  type Listing,
  queryOfView,
  type ViewId,
  viewOfQuery,
  viewShown,
} from '@yozz.app/mail/threads/views';
import { type ReactNode, useRef } from 'react';
import { webMailDiagnostic } from '../feedback/mail-problem';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { useMail } from '../store/MailProvider';
import { SearchBox } from './SearchBox';
import { nameOfView } from './view-name';

/**
 * The one line under the box, when there is something to say and only then: what went wrong, ahead
 * of what a search is doing. Nothing says fetching unless a search is under way, so it cannot hang.
 */
const ListLine = ({ query }: { query: string }) => {
  const { mailboxes, syncStates, mailError, sentCopyError, sync, serverSearch, search } = useMail();
  const hostOf = (address: string) =>
    mailboxes.find(mailbox => mailbox.address === address)?.imap.host ?? address;
  const running = serverSearch?.query === query ? serverSearch : null;
  const line = ((): {
    readonly text: string;
    readonly whole?: string;
    readonly retry?: () => void;
    /** Set only beside a failure worth reporting, which is what puts Report a problem there. */
    readonly diagnostic?: MailDiagnostic | undefined;
  } | null => {
    const failedMailbox = mailboxes.find(({ address }) => syncStates[address]?.status === 'failed');
    const failedSync = failedMailbox === undefined ? undefined : syncStates[failedMailbox.address];
    if (failedMailbox !== undefined && failedSync?.status === 'failed') {
      const text = describeMailFailure(failedSync.failure, failedMailbox.imap.host);
      return {
        text,
        whole: text,
        retry: () => void sync(failedMailbox.address),
        diagnostic: webMailDiagnostic({
          failure: failedSync.failure,
          record: failedMailbox,
          server: 'imap',
          operation: 'imap.sync',
        }),
      };
    }
    const problem = sentCopyError ?? mailError;
    if (problem !== null) {
      return { text: problem.message, whole: problem.message, diagnostic: problem.diagnostic };
    }
    if (running === null) return null;
    if (running.phase !== 'settled') return { text: 'Fetching more mail…' };
    if (running.failed.length === 0) return null;
    const asked = planOf(query, mailboxes)?.mailboxes.length ?? running.failed.length;
    const addresses = running.failed.map(({ address }) => address).join(', ');
    const reportable = running.failed.find(({ failure }) => isReportableMailFailure(failure));
    const reportableMailbox =
      reportable === undefined
        ? undefined
        : mailboxes.find(({ address }) => address === reportable.address);
    return {
      text: `${running.failed.length} of ${asked} ${asked === 1 ? 'address' : 'addresses'} couldn't be searched. ${addresses} may be missing results.`,
      whole: running.failed
        .map(({ address, failure }) => describeMailFailure(failure, hostOf(address)))
        .join('\n'),
      retry: () => search.retry(),
      diagnostic:
        reportable === undefined || reportableMailbox === undefined
          ? undefined
          : webMailDiagnostic({
              failure: reportable.failure,
              record: reportableMailbox,
              server: 'imap',
              operation: 'imap.search',
            }),
    };
  })();
  if (line === null) return null;

  return (
    <p
      title={line.whole}
      className="-mt-1 flex min-w-0 items-center gap-1 pr-2 pb-2.5 pl-14 text-2xs text-paper-faint lg:items-baseline lg:gap-3 lg:pl-8.5"
    >
      <span className="min-w-0">{line.text}</span>
      {(line.retry !== undefined || line.diagnostic !== undefined) && (
        // Each a 44px target on a phone, without making the line that tall.
        <span className="-my-1.5 ml-auto flex shrink-0 items-center gap-3 pl-3 lg:my-0 lg:pl-0">
          {line.diagnostic !== undefined && (
            <ReportProblemLink
              diagnostic={line.diagnostic}
              className="flex min-h-11 items-center underline-offset-3 lg:min-h-0"
            />
          )}
          {line.retry !== undefined && (
            <button
              type="button"
              onClick={line.retry}
              className="flex min-h-11 items-center text-paper-dim underline underline-offset-3 transition-colors hover:text-paper lg:min-h-0"
            >
              Retry
            </button>
          )}
        </span>
      )}
    </p>
  );
};

/**
 * The box over a list and the line under it. A view's own query stays out of the URL, and any other
 * sits on `/m/unified`: one link per query, wherever it was typed. The first keystroke adds a history
 * entry, so Back returns to the list, and the later ones replace it. Typing filters this device's
 * mail at once and asks the servers after a pause; Enter skips the pause. The ✕ over a search goes
 * back to the view it was typed over.
 */
export const SearchRow = ({
  listing: { query, view: listedView, isSearch },
  leading,
  trailing,
}: {
  listing: Listing;
  leading?: ReactNode;
  trailing?: ReactNode;
}) => {
  const { view, _splat: threadId } = useParams({ strict: false });
  const { q } = useSearch({ strict: false });
  const navigate = useNavigate();
  const { mailboxes, search } = useMail();
  const hasBackEntry = useRef(false);
  // The view a search began from, for the ✕; a `?q=` link opened cold began from none.
  const origin = useRef<ViewId>('unified');

  const stillShows = (text: string) => {
    const own = viewOfQuery(text, mailboxes);
    if (own !== null) return view !== undefined && viewShown(view, q, mailboxes) === own;
    return text.trim() === q?.trim();
  };

  const showQuery = (text: string, isUrlBehind = false) => {
    if (!isUrlBehind && stillShows(text)) return;
    const own = viewOfQuery(text, mailboxes);
    const shown = view === undefined ? null : viewShown(view, q, mailboxes);
    if (own === null && shown !== null) origin.current = shown;
    const target = {
      search: <T,>(previous: T) => ({ ...previous, q: own === null ? text.trim() : undefined }),
      replace: hasBackEntry.current,
    };
    hasBackEntry.current = true;
    const shownView = own ?? 'unified';
    // An open message stays open: typing in the box is no reason to close it.
    void navigate(
      threadId === undefined
        ? { to: '/m/$view', params: { view: shownView }, ...target }
        : { to: '/m/$view/t/$', params: { view: shownView, _splat: threadId }, ...target },
    );
  };

  return (
    // Below `lg` this is the shell's top bar, and takes a bar's ground.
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
            hasBackEntry.current = false;
          }}
          onClose={() => showQuery(queryOfView(origin.current))}
        />
        {trailing}
      </div>
      <ListLine query={query.trim()} />
    </div>
  );
};
