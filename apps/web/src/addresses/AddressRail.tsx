import {
  ArchiveIcon,
  ChatTextIcon,
  GearIcon,
  type Icon,
  MailboxIcon,
  NotePencilIcon,
  PaperPlaneTiltIcon,
  PlusIcon,
  StarIcon,
  TrashIcon,
  WarningOctagonIcon,
} from '@phosphor-icons/react';
import { Link, useLocation, useParams, useSearch } from '@tanstack/react-router';
import { isNamedView, type ViewId, viewShown } from '@yozz.app/mail/threads/views';
import { cn } from 'cn';
import { type RefObject, useMemo } from 'react';
import { keepCompose, withCompose } from '../compose/intent';
import { useFeedback } from '../feedback/FeedbackProvider';
import { useMail } from '../store/MailProvider';
import { nameOfView } from '../threads/view-name';
import { buttonClass } from '../ui/Button';
import { Tooltip } from '../ui/Tooltip';
import { Wordmark } from '../ui/Wordmark';

const VIEWS: readonly (readonly [ViewId, Icon])[] = [
  ['starred', StarIcon],
  ['drafts', NotePencilIcon],
  ['sent', PaperPlaneTiltIcon],
  ['archive', ArchiveIcon],
  ['trash', TrashIcon],
];
const BAR = <span className="absolute inset-y-0 left-0 w-0.5 bg-signal" />;
const ICON_BOX = 'flex w-4 shrink-0 justify-center';
const ROW_BASE = 'relative flex items-center gap-2.5 transition-colors';
const ROW_OFF = 'text-paper-dim hover:bg-ink-hover/60';
const SEND_ONLY_CLS =
  'flex min-h-8 items-center pr-2.5 pl-3 font-mono text-2xs text-paper-faint underline decoration-rule underline-offset-3 transition-colors hover:text-paper hover:decoration-paper';
const FEEDBACK_CLS =
  'flex size-11 shrink-0 items-center justify-center text-paper-faint transition-colors hover:bg-ink-hover/60 hover:text-paper lg:size-9';
const CONNECT_CLS =
  'flex items-center gap-2.5 py-1.5 pr-2.5 pl-3 text-base text-paper-dim transition-colors hover:bg-ink-hover/60 hover:text-paper';
const SETTINGS_BASE =
  'relative flex h-9 items-center gap-2.5 pr-2.5 pl-3 text-base transition-colors';
const COMPOSE_CLS = cn(buttonClass({ variant: 'primary' }), 'w-full justify-start gap-2');

export const AddressRail = ({
  onNavigate,
  feedbackReturnFocus,
}: {
  onNavigate?: () => void;
  feedbackReturnFocus?: RefObject<HTMLElement | null>;
}) => {
  const { isEnabled: isFeedbackEnabled, openFeedback } = useFeedback();
  const { mailboxes, identities, areAddressesLoaded, threads, isDemo, junkFolders, sync } =
    useMail();
  const { view: paramView } = useParams({ strict: false });
  const { q } = useSearch({ strict: false });
  const isSettings = useLocation({ select: l => l.pathname.startsWith('/settings') });
  const activeView = paramView !== undefined ? viewShown(paramView, q, mailboxes) : null;

  const unread = useMemo(() => {
    let unified = 0;
    const byMailbox = new Map<string, number>();
    for (const t of threads) {
      if (!t.isUnread || t.isFoundOnly === true) continue;
      if (t.folders.includes('inbox')) unified += 1;
      for (const [addr, folders] of Object.entries(t.foldersByMailbox)) {
        if (folders.includes('inbox')) byMailbox.set(addr, (byMailbox.get(addr) ?? 0) + 1);
      }
    }
    return { unified, byMailbox };
  }, [threads]);

  const sendOnlyCount = identities.length - mailboxes.length;
  const hasNoAddress = areAddressesLoaded && identities.length === 0;
  const composeLink = hasNoAddress
    ? { to: '/settings/new' as const, search: keepCompose }
    : { to: '.' as const, search: withCompose('new') };
  const toneOf = (on: boolean) => (on ? 'text-paper' : 'text-paper-faint');

  const row = (view: ViewId, label: string, RowIcon?: Icon, count = 0, isUnified = false) => {
    const isActive = activeView === view;
    const cls = cn(
      ROW_BASE,
      isUnified ? 'mx-2 mb-1 h-11 px-2.5' : 'py-1.5 pr-2.5 pl-3 text-base',
      isActive ? 'bg-ink-hover text-paper' : ROW_OFF,
    );
    const badgeCls = cn(
      'shrink-0 font-mono text-2xs',
      isUnified ? 'bg-signal px-1.5 py-px font-medium text-signal-ink' : 'text-signal',
    );
    const onClick = () => {
      if (isActive) void sync(isNamedView(view) ? undefined : view);
      onNavigate?.();
    };
    return (
      <Link
        key={view}
        to="/m/$view"
        params={{ view }}
        search={keepCompose}
        onClick={onClick}
        activeOptions={{ exact: true }}
        aria-current={isActive ? 'page' : undefined}
        className={cls}
      >
        {isActive && BAR}
        {RowIcon &&
          (isUnified ? (
            <RowIcon size={16} className={toneOf(isActive)} />
          ) : (
            <span aria-hidden className={cn(ICON_BOX, toneOf(isActive))}>
              <RowIcon size={13} />
            </span>
          ))}
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            isUnified && 'text-[14px] font-medium tracking-[-0.01em]',
          )}
        >
          {label}
        </span>
        {count > 0 && (
          <span className={badgeCls}>
            {count}
            <span className="sr-only"> unread</span>
          </span>
        )}
      </Link>
    );
  };

  const settingsCls = cn(
    SETTINGS_BASE,
    isFeedbackEnabled && 'h-11 min-w-0 flex-1 whitespace-nowrap lg:h-9',
    isSettings ? 'bg-ink-hover text-paper' : `${ROW_OFF} hover:text-paper`,
  );
  const sendOnlyLabel = `${sendOnlyCount} send-only ${sendOnlyCount === 1 ? 'address' : 'addresses'}, manage in Settings`;

  return (
    <nav className="flex h-full flex-col bg-ink-raised" aria-label="Navigation">
      <div className="px-3 pt-4 pb-3">
        <Link
          to="/m/$view"
          params={{ view: 'unified' }}
          search={keepCompose}
          onClick={onNavigate}
          activeOptions={{ exact: true }}
          className="inline-flex text-paper"
        >
          <Wordmark className="h-3.5 w-auto" />
        </Link>
      </div>
      <div className="px-3 pb-3">
        <Link {...composeLink} onClick={onNavigate} className={COMPOSE_CLS}>
          <PlusIcon size={14} weight="bold" />
          Compose
        </Link>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {row('unified', nameOfView('unified'), MailboxIcon, unread.unified, true)}
        <p className="label-rule px-3 pt-4 pb-1.5">Addresses</p>
        {mailboxes.map(({ address }) =>
          row(address, address, undefined, unread.byMailbox.get(address) ?? 0),
        )}
        {hasNoAddress && (
          <Link
            to="/settings/new"
            search={keepCompose}
            onClick={onNavigate}
            className={CONNECT_CLS}
          >
            <span aria-hidden className={cn(ICON_BOX, 'text-paper-faint')}>
              <PlusIcon size={13} />
            </span>
            Connect an address
          </Link>
        )}
        {sendOnlyCount > 0 && (
          <Link
            to="/settings"
            search={keepCompose}
            onClick={onNavigate}
            aria-label={sendOnlyLabel}
            className={SEND_ONLY_CLS}
          >
            +{sendOnlyCount} send-only
          </Link>
        )}
        <p className="label-rule px-3 pt-4 pb-1.5">Views</p>
        {VIEWS.map(([view, Icon]) => row(view, nameOfView(view), Icon))}
        {Object.values(junkFolders).includes(true) &&
          row('junk', nameOfView('junk'), WarningOctagonIcon)}
      </div>
      {isDemo && <p className="label-rule px-3 pb-2">Demo data · dev only</p>}
      <div className={cn('border-t border-rule-soft', isFeedbackEnabled && 'flex')}>
        <Link
          to="/settings"
          search={keepCompose}
          onClick={onNavigate}
          aria-current={isSettings ? 'page' : undefined}
          className={settingsCls}
        >
          {isSettings && BAR}
          <span className={cn(ICON_BOX, toneOf(isSettings))}>
            <GearIcon size={13} />
          </span>
          <span className={cn(isFeedbackEnabled && 'truncate')}>Settings</span>
        </Link>
        {isFeedbackEnabled && (
          <>
            <span aria-hidden className="w-px shrink-0 bg-rule-soft" />
            <Tooltip label="Send feedback" side="top">
              <button
                type="button"
                aria-label="Send feedback"
                aria-haspopup="dialog"
                className={FEEDBACK_CLS}
                onClick={() => {
                  onNavigate?.();
                  openFeedback({ returnFocusTo: feedbackReturnFocus });
                }}
              >
                <ChatTextIcon size={13} aria-hidden />
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </nav>
  );
};
