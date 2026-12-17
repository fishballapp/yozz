import { Link, useParams } from '@tanstack/react-router';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { parseQuery } from '@yozz.app/mail/threads/query';
import { type ThreadState, threadByHandle } from '@yozz.app/mail/threads/thread';
import * as views from '@yozz.app/mail/threads/views';
import { cn } from 'cn';
import * as React from 'react';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { useMail } from '../store/MailProvider';
import { buttonClass, linkClass } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { useWide } from '../ui/chrome';
import { reportProblem } from '../ui/Toast';
import { BulkActions } from './BulkActions';
import { SearchRow } from './SearchRow';
import { useSelection } from './selection';
import { addressCellWidth, type RowEnv, ThreadRow } from './ThreadRow';
import * as triage from './triage';
import { useAdvancePast } from './use-listing';

const EMPTY_VIEW: Record<string, string> = {
  unified: 'Inbox zero',
  starred: 'Nothing starred',
  drafts: 'No drafts',
  sent: 'Nothing sent yet',
  archive: 'Nothing archived',
  trash: 'Trash is empty',
  junk: 'No junk',
};
const EMPTY_BODY = 'max-w-xs text-center text-base leading-relaxed text-paper-dim';

const OlderMail = ({ isLoading, onLoad }: { isLoading: boolean; onLoad: () => void }) => (
  <button
    type="button"
    onClick={onLoad}
    disabled={isLoading}
    className="label-rule h-9 shrink-0 border-t border-rule-soft text-center -outline-offset-2 hover:bg-ink-hover disabled:hover:bg-transparent"
  >
    {isLoading ? 'Loading…' : 'Older mail'}
  </button>
);

type RowsProps = {
  threads: readonly ThreadState[];
  view: views.ViewId;
  openId: string | undefined;
  selection: ReturnType<typeof useSelection>;
};
const ThreadRows = ({ threads, view, openId, selection }: RowsProps) => {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = React.useState<string | null>(null);
  const focusedIndex = threads.findIndex(thread => thread.id === focusedId);
  const mail = useMail();
  const { ownedAddresses, mailboxes, junkFolders, toggleStar, removeDraft } = mail;
  const advancePast = useAdvancePast();
  const refs = React.useRef({ mail, advancePast });
  refs.current = { mail, advancePast };

  const onFile = React.useCallback(
    (move: triage.ThreadMove, threadId: string, isSelected: boolean) => {
      const moved = triage.runSingleMove(move, refs.current.mail, threadId, reason =>
        reportProblem(move.failureTitle, reason),
      );
      if (moved && isSelected) refs.current.advancePast(threadId);
    },
    [],
  );
  const onDiscard = React.useCallback(
    (ids: readonly string[]) => triage.discardDrafts(removeDraft, ids),
    [removeDraft],
  );
  const rowEnv = React.useMemo<RowEnv>(
    () => ({
      ownedAddresses,
      mailboxes,
      junkFolders,
      onToggleStar: toggleStar,
      onFile,
      onDiscard,
      onCheck: selection.check,
    }),
    [ownedAddresses, mailboxes, junkFolders, toggleStar, onFile, onDiscard, selection.check],
  );
  const addressWidth = React.useMemo(
    () => addressCellWidth(threads, view, ownedAddresses, mailboxes),
    [threads, view, ownedAddresses, mailboxes],
  );
  const virtualizer = useVirtualizer({
    count: threads.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 34,
    getItemKey: index => threads[index]?.id ?? index,
    overscan: 5,
    rangeExtractor: range => {
      const indexes = defaultRangeExtractor(range);
      return focusedIndex === -1 || indexes.includes(focusedIndex)
        ? indexes
        : [...indexes, focusedIndex].toSorted((a, b) => a - b);
    },
  });
  const showOpen = React.useEffectEvent((id: string | undefined) => {
    const index = threads.findIndex(thread => thread.id === id);
    if (index !== -1) virtualizer.scrollToIndex(index);
  });
  React.useEffect(() => showOpen(openId), [openId]);

  const hasSelection = selection.checkedIds.length > 0;
  return (
    <div
      ref={scrollRef}
      id="mail"
      tabIndex={-1}
      className="min-h-0 flex-1 overflow-y-auto outline-none"
    >
      <ul
        className="relative"
        style={{ height: virtualizer.getTotalSize() }}
        onBlur={e => !e.currentTarget.contains(e.relatedTarget) && setFocusedId(null)}
      >
        {virtualizer.getVirtualItems().map(({ index, key, start }) => {
          const thread = threads[index];
          if (thread === undefined) throw new Error(`No thread at row ${index}`);
          return (
            <li
              key={key}
              ref={virtualizer.measureElement}
              data-index={index}
              aria-setsize={threads.length}
              aria-posinset={index + 1}
              onFocus={() => setFocusedId(thread.id)}
              className={cn(
                'absolute inset-x-0 top-0',
                index > 0 && 'border-t border-rule-soft lg:border-t-0',
              )}
              style={{ transform: `translateY(${start}px)` }}
            >
              <ThreadRow
                thread={thread}
                view={view}
                isSelected={thread.id === openId}
                isChecked={selection.isChecked(thread.id)}
                addressWidth={addressWidth}
                hasSelection={hasSelection}
                isSelecting={selection.isSelecting}
                env={rowEnv}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
};

export const ThreadList = ({
  listing,
  listing: { threads, view, query, isSearch, error, older },
}: {
  listing: views.Listing;
}) => {
  const { _splat: handle } = useParams({ strict: false });
  const openId = handle === undefined ? undefined : threadByHandle(threads, handle)?.id;
  const mail = useMail();
  const { mailboxes, syncStates, serverSearch } = mail;
  const threadIds = React.useMemo(() => threads.map(({ id }) => id), [threads]);
  const selection = useSelection(threadIds, `${view}\n${query}\n${handle ?? ''}`);
  const checked = threads.filter(({ id }) => selection.isChecked(id));
  const isWide = useWide();
  const asked = parseQuery(query);
  const isAllMail = isSearch && asked.in.length === 0 && asked.mailboxes.length === 0;
  const isFetching = serverSearch?.query === query.trim() && serverSearch.phase !== 'settled';
  const unread = threads.filter(thread => thread.isUnread).length;

  const empty = (() => {
    if (error !== null || (isSearch && query !== '')) {
      const noMatch = isAllMail
        ? `Nothing matches "${query}" in all mail. Trash and Junk aren't searched.`
        : `Nothing matches "${query}".`;
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6">
          <p role="status" className={EMPTY_BODY}>
            {error ?? (isFetching ? 'Fetching…' : noMatch)}
          </p>
          {error === null && isAllMail && query.trim() !== '' && !isFetching && (
            <Link
              to="/m/$view"
              params={{ view }}
              search={prev => ({ ...prev, q: `${query.trim()} in:trash in:junk` })}
              className={cn(linkClass, 'py-2')}
            >
              Search Trash and Junk
            </Link>
          )}
        </div>
      );
    }
    if (mail.recordsError !== null) {
      return (
        <div className="flex flex-1 items-center justify-center px-6">
          <p role="alert" className="max-w-xs text-center text-base leading-relaxed text-danger">
            {mail.recordsError}
            <ReportProblemLink isPrefixed />
          </p>
        </div>
      );
    }
    const connect = (variant: 'primary' | 'secondary') => (
      <Link to="/settings/new" search={prev => prev} className={buttonClass({ variant })}>
        Connect an address
      </Link>
    );
    const [title, body, action] = ((): readonly [string, string?, React.ReactNode?] => {
      if (!views.isNamedView(view) && !mailboxes.some(box => box.address === view)) {
        return [
          'Not one of your addresses',
          `Nothing is connected at ${view}.`,
          connect('secondary'),
        ];
      }
      if (mailboxes.length === 0) {
        return [
          'No address connected',
          'YOZZ reads mail you already own. Connect an address and it appears here.',
          connect('primary'),
        ];
      }
      if (!mail.isDemo) {
        const { pending, failed } = views.syncProgressIn(syncStates, mailboxes, view);
        if (pending[0]) {
          const from = pending.length === 1 ? pending[0].imap.host : `${pending.length} addresses`;
          return ['Syncing', `Fetching the newest mail from ${from}.`];
        }
        if (failed[0]) {
          return [
            'Sync failed',
            describeMailFailure(failed[0].failure, failed[0].mailbox.imap.host),
            <button
              key="retry"
              type="button"
              onClick={() => void mail.sync(views.isNamedView(view) ? undefined : view)}
              className={buttonClass({ variant: 'secondary' })}
            >
              Retry
            </button>,
          ];
        }
      }
      if (isSearch) return ['No mail yet'];
      return views.isNamedView(view)
        ? [EMPTY_VIEW[view] ?? 'No mail yet']
        : ['No mail yet', `Nothing has arrived at ${view}.`];
    })();
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
        <p className="label-rule">{title}</p>
        {body && <p className={EMPTY_BODY}>{body}</p>}
        {action}
      </div>
    );
  })();

  return (
    <div className="flex h-full flex-col">
      {isWide && <SearchRow listing={listing} />}
      {(threads.length > 0 || selection.isSelecting) && (
        <div className="flex h-11 shrink-0 items-center border-b border-rule-soft pl-1 lg:h-8.5">
          <Checkbox
            checked={selection.isAllChecked}
            indeterminate={checked.length > 0 && !selection.isAllChecked}
            onCheckedChange={selection.toggleAll}
            label={checked.length > 0 ? 'Clear the selection' : 'Select every message'}
            className={cn('h-full w-11 lg:flex lg:w-7.5', !selection.isSelecting && 'hidden')}
          />
          {checked.length > 0 ? (
            <div className="flex min-w-0 flex-1 items-center lg:pl-px">
              <BulkActions threads={checked} view={view} openId={openId} onDone={selection.clear} />
            </div>
          ) : (
            <p
              className={cn(
                'min-w-0 flex-1 truncate font-mono text-2xs text-paper-faint lg:pr-2 lg:pl-0 lg:text-right',
                selection.isSelecting ? 'pl-2' : 'pl-13',
              )}
            >
              {unread > 0 && <span className="text-signal">{unread} unread · </span>}
              {`${threads.length} ${threads.length === 1 ? 'conversation' : 'conversations'}${isAllMail ? ' in all mail' : ''}`}
            </p>
          )}
          <button
            type="button"
            onClick={() => selection.setSelecting(!selection.isSelecting)}
            className="ml-auto h-full w-20 shrink-0 border-l border-rule-soft px-4 text-right text-base text-paper-dim -outline-offset-2 hover:bg-ink-hover hover:text-paper lg:hidden"
          >
            {selection.isSelecting ? 'Cancel' : 'Select'}
          </button>
        </div>
      )}
      {threads.length === 0 ? (
        <div id="mail" tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
          {empty}
        </div>
      ) : (
        <ThreadRows threads={threads} view={view} openId={openId} selection={selection} />
      )}
      {!isSearch && views.olderAvailable(syncStates, mailboxes, view) && (
        <OlderMail isLoading={mail.isLoadingOlder(view)} onLoad={() => void mail.loadOlder(view)} />
      )}
      {older !== null && (
        <OlderMail
          isLoading={mail.isLoadingOlderInList}
          onLoad={() => void mail.loadOlderInList(query)}
        />
      )}
    </div>
  );
};
