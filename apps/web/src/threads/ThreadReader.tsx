import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import {
  ArrowLeftIcon,
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  BellSlashIcon,
  CaretDownIcon,
  CodeIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  EnvelopeSimpleIcon,
  type Icon,
  NotePencilIcon,
  StarIcon,
  TextAlignLeftIcon,
  XIcon,
} from '@phosphor-icons/react';
import { Link, useSearch } from '@tanstack/react-router';
import { replyAllCc } from '@yozz.app/mail/compose/seed';
import { emlFilenameOf } from '@yozz.app/mail/threads/attachment-content';
import { movesOffered } from '@yozz.app/mail/threads/reconcile';
import * as mailThread from '@yozz.app/mail/threads/thread';
import { fullTime } from '@yozz.app/mail/time';
import { cn } from 'cn';
import * as React from 'react';
import { type ComposeIntent, withCompose } from '../compose/intent';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { useMail } from '../store/MailProvider';
import { IconBtn } from '../ui/ActionButtons';
import { buttonClass } from '../ui/Button';
import { useChromePref, useWide } from '../ui/chrome';
import { IconSwitch } from '../ui/IconSwitch';
import { reportProblem } from '../ui/Toast';
import { Tooltip } from '../ui/Tooltip';
import { AttachmentList } from './AttachmentList';
import { HtmlBody } from './HtmlBody';
import { linkify } from './linkify';
import { download, useIsMounted } from './save-attachment';
import * as triage from './triage';
import { unsubscribeActionOf } from './unsubscribe-action';
import { UNSUBSCRIBE_COPY } from './unsubscribe-copy';

type ReadingMode = 'html' | 'text';
type ReplyItem = readonly [ComposeIntent, string, string, Icon];

const PROSE_CLS = 'max-w-[60ch] text-[16px]/[1.55] text-paper lg:text-[15px]/[1.6]';
const MONO_WRAP = 'font-mono text-paper-dim [overflow-wrap:anywhere]';
const MENU_ITEM =
  'flex h-11 items-center gap-2 px-3 text-base text-paper outline-none data-[highlighted]:bg-ink-hover lg:h-8';
const DIM_TEXT = 'text-paper-dim';
const FAINT_MONO = 'font-mono text-2xs text-paper-faint';
const READING_MODES = [
  { id: 'html', Icon: CodeIcon, label: 'HTML' },
  { id: 'text', Icon: TextAlignLeftIcon, label: 'Plain text' },
] as const;

const isOwned = (owned: readonly string[], address: string) =>
  owned.some(addr => addr.toLowerCase() === address.toLowerCase());

const renderRecipients = (list: readonly mailThread.Recipient[], owned: readonly string[]) =>
  list.map((recipient, index) => {
    const isYou = isOwned(owned, recipient.address);
    return (
      <span key={`${index}-${recipient.address}`}>
        <span dir="auto" className="inline-block max-w-full align-top [overflow-wrap:anywhere]">
          {recipient.name !== undefined && (
            <span className={isYou ? 'text-paper' : DIM_TEXT}>{recipient.name} </span>
          )}
          <span
            className={cn(
              'font-mono',
              isYou ? 'text-paper' : recipient.name === undefined && DIM_TEXT,
            )}
          >
            {recipient.address}
          </span>
          {index < list.length - 1 ? ',' : ''}
        </span>{' '}
      </span>
    );
  });

const repliesTo = ({ id, fromName }: mailThread.Message, canReplyAll: boolean): ReplyItem[] => [
  [`reply:${id}`, 'Reply', `Reply, quoting ${fromName}`, ArrowUUpLeftIcon],
  ...(canReplyAll
    ? ([
        [`reply-all:${id}`, 'Reply all', `Reply to all, quoting ${fromName}`, ArrowUUpLeftIcon],
      ] as const)
    : []),
  [`forward:${id}`, 'Forward', `Forward the message from ${fromName}`, ArrowUUpRightIcon],
];

const addresseeNode = (
  entry: ReturnType<typeof mailThread.addresseesOf>[number],
  yourAddress: string | undefined,
) => {
  if (entry === 'me') {
    return <span className={cn(yourAddress && 'font-mono', DIM_TEXT)}>{yourAddress ?? 'me'}</span>;
  }
  return entry.name !== undefined ? (
    <bdi className={DIM_TEXT}>{entry.name}</bdi>
  ) : (
    <span className="font-mono text-paper-dim">{entry.address}</span>
  );
};

type DetailsProps = {
  message: mailThread.Message;
  owned: readonly string[];
  pane: HTMLElement | null;
  isWide: boolean;
};
const MessageDetails = ({ message, owned, pane, isWide }: DetailsProps) => {
  const [isOpen, setIsOpen] = React.useState(false);
  const regionId = React.useId();
  const inboxes = mailThread.inboxesOf(message);
  const from =
    message.fromName.toLowerCase() === message.fromAddress.toLowerCase()
      ? [{ address: message.fromAddress }]
      : [{ name: message.fromName, address: message.fromAddress }];
  const row = (term: string, body: React.ReactNode) => (
    <div key={term} className="contents">
      <dt className="label-rule">{term}</dt>
      <dd className="min-w-0 text-paper-faint">{body}</dd>
    </div>
  );
  const check = message.senderCheck;
  const signedNode =
    check &&
    (check.status === 'verified' ? (
      <span className={MONO_WRAP}>{check.signedBy}</span>
    ) : (
      { checking: 'checking…', unverified: "couldn't be verified" }[check.status]
    ));
  const details = (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 text-2xs">
      {inboxes.length > 0 && row('inbox', <span className={MONO_WRAP}>{inboxes.join(', ')}</span>)}
      {row('from', renderRecipients(from, owned))}
      {inboxes.length > 0 && signedNode && row('signed by', signedNode)}
      {message.replyTo && row('reply-to', renderRecipients(message.replyTo, owned))}
      {message.to?.length ? row('to', renderRecipients(message.to, owned)) : null}
      {message.cc?.length ? row('cc', renderRecipients(message.cc, owned)) : null}
    </dl>
  );

  const addressees = mailThread.addresseesOf(message, owned);
  const yourAddress =
    owned.length > 1
      ? [...(message.to ?? []), ...(message.cc ?? [])].find(({ address }) =>
          isOwned(owned, address),
        )?.address
      : undefined;
  const summary =
    addressees.length === 0
      ? 'undisclosed recipients'
      : addressees
          .map(e => (e === 'me' ? (yourAddress ?? 'me') : (e.name ?? e.address)))
          .join(', ');
  const label = `To ${summary}. Details`;
  const toLine = (
    <span className="truncate">
      to{' '}
      {addressees.length === 0
        ? summary
        : addressees.map((entry, index) => (
            <React.Fragment key={entry === 'me' ? 'me' : entry.address}>
              {index > 0 && ', '}
              {addresseeNode(entry, yourAddress)}
            </React.Fragment>
          ))}
    </span>
  );
  const triggerBody = (caretCls: string) => (
    <>
      {toLine}
      <CaretDownIcon size={11} aria-hidden className={cn('shrink-0', caretCls)} />
    </>
  );
  const triggerCls = 'group flex max-w-full items-center gap-1 text-left text-2xs text-paper-faint';
  if (!isWide) {
    return (
      <>
        <button
          type="button"
          className={cn(triggerCls, '-my-3.5 py-3.5')}
          aria-label={label}
          aria-expanded={isOpen}
          aria-controls={regionId}
          onClick={() => setIsOpen(was => !was)}
        >
          {triggerBody(
            'transition-transform group-aria-expanded:rotate-180 group-aria-expanded:text-paper',
          )}
        </button>
        <section
          id={regionId}
          aria-label="Message details"
          hidden={!isOpen}
          className="mt-4 border border-rule bg-ink-raised px-4 py-3"
        >
          {details}
        </section>
      </>
    );
  }
  return (
    <Popover.Root>
      <Popover.Trigger className={triggerCls} aria-label={label}>
        {triggerBody('transition-colors group-hover:text-paper group-data-[popup-open]:text-paper')}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={12}
          collisionBoundary={pane ?? 'clipping-ancestors'}
          collisionAvoidance={{ align: 'shift' }}
          className="z-30 data-[anchor-hidden]:invisible"
        >
          <Popover.Popup
            aria-label="Message details"
            className="max-h-[var(--available-height)] w-max max-w-[min(36rem,var(--available-width))] overflow-y-auto border border-rule bg-ink-raised px-4 py-3 outline-none"
          >
            {details}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};

type ReaderProps = {
  thread: mailThread.ThreadState;
  preferredMailbox?: string;
  onClose: () => void;
  onTriaged: () => void;
};
export const ThreadReader = ({ thread, preferredMailbox, onClose, onTriaged }: ReaderProps) => {
  const mail = useMail();
  const { ownedAddresses, junkFolders, canDownloadRaw } = mail;
  const isMounted = useIsMounted();
  const inFlightRef = React.useRef(new Set<string>());
  const [downloading, setDownloading] = React.useState<ReadonlySet<string>>(() => new Set());
  const keyOf = (messageId: string) => `${thread.id}\0${messageId}\0${preferredMailbox ?? ''}`;
  const downloadMessage = async (messageId: string) => {
    const key = keyOf(messageId);
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setDownloading(cur => new Set(cur).add(key));
    try {
      const outcome = await mail.fetchRawMessage(thread.id, messageId, preferredMailbox);
      if (!isMounted() || (!outcome.ok && outcome.reason === 'stale')) return;
      if (!outcome.ok) return reportProblem('Message not downloaded', outcome.message);
      download({
        name: emlFilenameOf(thread.subject),
        size: outcome.bytes.byteLength,
        kind: 'other',
        content: outcome.bytes,
      });
    } finally {
      inFlightRef.current.delete(key);
      if (isMounted()) setDownloading(cur => new Set([...cur].filter(item => item !== key)));
    }
  };

  const [mode, setMode] = useChromePref<ReadingMode>('yozz:reading-mode', 'html', raw =>
    raw === 'text' ? 'text' : 'html',
  );
  const newest = thread.messages.at(-1);
  if (newest === undefined) throw new Error(`Thread ${thread.id} has no messages`);
  const canReplyAll =
    replyAllCc(mailThread.newestInbound(thread, ownedAddresses) ?? newest, ownedAddresses).length >
    0;
  const moves = movesOffered(thread, junkFolders);
  const [pane, setPane] = React.useState<HTMLDivElement | null>(null);
  const canMark = mailThread.isOnServer(thread);
  const hasHtml = thread.messages.some(message => message.html !== undefined);
  const isWide = useWide();
  const { compose } = useSearch({ from: '__root__' });
  const canCompose = compose === undefined || !isWide;

  const modeSwitch = (
    <IconSwitch
      label="Reading mode"
      options={READING_MODES}
      value={mode}
      onChange={setMode}
      cellClassName="relative h-8 w-11 after:absolute after:inset-x-0 after:-inset-y-1.5 lg:size-7 lg:after:hidden"
    />
  );

  const renderMenu = (
    message: mailThread.Message,
    hasReplyItems: boolean,
    canDownload: boolean,
  ) => {
    const isRepliesOnly = hasReplyItems && !canDownload;
    const isDownloading = downloading.has(keyOf(message.id));
    return (
      <div className="absolute top-1 right-1.5 lg:static lg:-my-1 lg:-mr-1.5">
        <Menu.Root>
          <Tooltip label={isRepliesOnly ? 'Reply or forward' : 'Message actions'}>
            <Menu.Trigger
              aria-label={`${isRepliesOnly ? 'Reply to or forward' : 'Actions for'} the message from ${message.fromName}`}
              className={cn(
                buttonClass({ variant: 'ghost', size: 'icon' }),
                'size-11 data-[popup-open]:bg-ink-hover data-[popup-open]:text-paper lg:size-7',
              )}
            >
              <DotsThreeIcon size={15} weight="bold" />
            </Menu.Trigger>
          </Tooltip>
          <Menu.Portal>
            <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-30">
              <Menu.Popup className="min-w-40 border border-rule bg-ink-raised py-1 outline-none">
                {hasReplyItems &&
                  repliesTo(message, canReplyAll).map(([intent, label, ariaLabel, Mark]) => (
                    <Menu.LinkItem
                      key={intent}
                      closeOnClick
                      render={<Link to="." search={withCompose(intent)} aria-label={ariaLabel} />}
                      className={MENU_ITEM}
                    >
                      <Mark
                        size={13}
                        weight={intent.startsWith('reply-all:') ? 'bold' : 'regular'}
                      />
                      {label}
                    </Menu.LinkItem>
                  ))}
                {hasReplyItems && canDownload && (
                  <Menu.Separator className="my-1 border-t border-rule-soft" />
                )}
                {canDownload && (
                  <Menu.Item
                    disabled={isDownloading}
                    closeOnClick
                    onClick={() => void downloadMessage(message.id)}
                    className={cn(MENU_ITEM, 'cursor-default data-[disabled]:text-paper-faint')}
                  >
                    <DownloadSimpleIcon size={13} />
                    {isDownloading ? 'Downloading…' : 'Download .eml'}
                  </Menu.Item>
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    );
  };

  const renderBody = (message: mailThread.Message) => {
    if (message.bodyStatus === 'pending') return null;
    if (message.bodyStatus === 'loading') return <p className={DIM_TEXT}>Loading…</p>;
    if (message.bodyStatus === 'failed') {
      return (
        <p className={DIM_TEXT}>
          Could not load this message.{' '}
          <button
            type="button"
            onClick={() => mail.loadBody(thread.id, message.id)}
            className="text-paper-dim underline underline-offset-4 transition-colors hover:text-paper"
          >
            Try again
          </button>
          <ReportProblemLink isPrefixed diagnostic={mail.bodyFailureDiagnostic(message.id)} />
        </p>
      );
    }
    const fallback =
      message.body.length === 0 ? (
        <p className={DIM_TEXT}>(empty message)</p>
      ) : (
        message.body.map((paragraph, index) => (
          <p key={`${message.id}-${index}`} dir="auto" className="whitespace-pre-line">
            {linkify(paragraph)}
          </p>
        ))
      );
    if (mode === 'text') {
      return message.hasTextPart === false ? (
        <p className={DIM_TEXT}>
          This message has no plain-text version. Switch to HTML to read it.
        </p>
      ) : (
        fallback
      );
    }
    if (message.html === undefined) return fallback;
    return (
      <HtmlBody
        key={message.id}
        html={message.html}
        messageId={message.id}
        fromName={message.fromName}
        fromAddress={message.fromAddress}
        senderCheck={message.senderCheck}
        inlineImagesTruncated={message.inlineImagesTruncated ?? false}
        fallback={<div className={cn(PROSE_CLS, 'space-y-3')}>{fallback}</div>}
      />
    );
  };

  const renderActions = (message: mailThread.Message, isLast: boolean) => {
    const btnCls = (variant: 'secondary' | 'ghost') =>
      cn(buttonClass({ variant, size: 'sm' }), 'h-11 lg:h-7');
    if (message.isDraft === true) {
      return canCompose ? (
        <div className="mt-4 flex gap-2">
          <Link
            to="."
            search={withCompose(`draft:${message.draftKey ?? ''}`)}
            className={btnCls('secondary')}
          >
            <NotePencilIcon size={13} />
            Edit draft
          </Link>
        </div>
      ) : null;
    }
    const offered = unsubscribeActionOf(message, thread);
    const unsubscribe = offered?.kind === 'write-draft' && !canCompose ? null : offered;
    const hasReplies = isLast && canCompose;
    if (!hasReplies && unsubscribe === null) return null;
    const unsubBody = (
      <>
        <BellSlashIcon size={13} />
        {UNSUBSCRIBE_COPY.action}
      </>
    );
    const unsubProps = { className: btnCls('ghost'), 'aria-label': UNSUBSCRIBE_COPY.action };
    return (
      <div
        className={cn('mt-4 flex flex-wrap gap-2', message.bodyStatus !== undefined && 'invisible')}
      >
        {hasReplies &&
          repliesTo(message, canReplyAll).map(([intent, label, ariaLabel, Mark], index) => (
            <Link
              key={intent}
              to="."
              search={withCompose(intent)}
              className={btnCls(index === 0 ? 'secondary' : 'ghost')}
              aria-label={ariaLabel}
            >
              <Mark size={13} weight={intent.startsWith('reply-all:') ? 'bold' : 'regular'} />
              {label}
            </Link>
          ))}
        {unsubscribe?.kind === 'open-link' && (
          <a href={unsubscribe.href} target="_blank" rel="noopener noreferrer" {...unsubProps}>
            {unsubBody}
          </a>
        )}
        {unsubscribe?.kind === 'write-draft' && (
          <Link to="." search={withCompose(`unsubscribe:${message.id}`)} {...unsubProps}>
            {unsubBody}
          </Link>
        )}
      </div>
    );
  };

  return (
    <article className="flex h-full flex-col bg-ink-sunken">
      <header className="shrink-0 border-b border-rule-soft">
        <div className="flex h-11 items-center border-b border-rule-soft px-5">
          <IconBtn
            icon={ArrowLeftIcon}
            label="Back to the list"
            className="-ml-3.5 lg:hidden"
            onClick={onClose}
          />
          {canMark && (
            <>
              <span aria-hidden className="mx-1.5 h-5 w-px bg-rule lg:hidden" />
              <div className="flex items-center gap-0.5 lg:-ml-1.5">
                {triage.THREAD_MOVES.filter(move => moves[move.offerKey]).map(move => (
                  <IconBtn
                    key={move.offerKey}
                    icon={move.icon}
                    label={move.actionLabel}
                    onClick={() => {
                      const moved = triage.runSingleMove(move, mail, thread.id, reason =>
                        reportProblem(move.failureTitle, reason),
                      );
                      if (moved) onTriaged();
                    }}
                  />
                ))}
                <IconBtn
                  icon={EnvelopeSimpleIcon}
                  label="Mark as unread"
                  onClick={() => {
                    mail.markUnread(thread.id);
                    onClose();
                  }}
                />
              </div>
            </>
          )}
          <IconBtn
            icon={XIcon}
            label="Close message"
            className="-mr-1.5 ml-auto hidden lg:inline-flex"
            onClick={onClose}
          />
          <div className="-mr-5 ml-auto flex items-center lg:hidden">
            {hasHtml && !isWide && modeSwitch}
            {newest.isDraft !== true && (
              <Tooltip label="Reply">
                <Link
                  to="."
                  search={withCompose(`reply:${newest.id}`)}
                  aria-label="Reply"
                  className={cn(
                    buttonClass({ variant: 'primary', size: 'icon' }),
                    'm-2 shrink-0',
                    newest.bodyStatus !== undefined && 'invisible',
                  )}
                >
                  <ArrowUUpLeftIcon size={15} />
                </Link>
              </Tooltip>
            )}
          </div>
        </div>
        <div className="flex items-start px-5 pb-3 lg:gap-x-2 lg:pt-2">
          {canMark && (
            <IconBtn
              icon={StarIcon}
              weight={thread.isStarred ? 'fill' : 'regular'}
              label="Star thread"
              aria-pressed={thread.isStarred}
              onClick={() => mail.toggleStar(thread.id)}
              className={cn(
                '-mr-1 -ml-3.5 shrink-0 lg:mr-0 lg:-ml-1.5',
                thread.isStarred && 'text-signal hover:text-signal',
              )}
            />
          )}
          <div className="min-w-0 flex-1 pt-3 lg:pt-1">
            <h1
              dir="auto"
              className="text-[17px] leading-snug font-medium tracking-[-0.01em] text-paper"
            >
              {thread.subject}
            </h1>
            {thread.messages.length > 1 && (
              <p className={`mt-2 ${FAINT_MONO}`}>{thread.messages.length} messages</p>
            )}
          </div>
          {hasHtml && isWide && <div className="ml-3">{modeSwitch}</div>}
        </div>
      </header>
      <div ref={setPane} className="min-h-0 flex-1 overflow-y-auto">
        {thread.messages.map((message, index) => {
          const isEarlier = index < thread.messages.length - 1 && message.isDraft !== true;
          const hasReplyItems = isEarlier && canCompose && message.bodyStatus === undefined;
          const canDownload = message.isDraft !== true && canDownloadRaw(message);
          const showMenu = hasReplyItems || canDownload;
          return (
            <div
              key={message.id}
              className={cn('relative px-5 pt-4 pb-6', index > 0 && 'border-t border-rule-soft')}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <p
                  dir="auto"
                  className={cn('text-base font-medium text-paper', showMenu && 'pr-9 lg:pr-0')}
                >
                  {message.isDraft === true && message.fromAddress === '' ? (
                    <span className="font-normal text-paper-faint">(no From address)</span>
                  ) : (
                    <>
                      {message.fromName}
                      <span className={`ml-2 font-normal ${FAINT_MONO}`}>
                        {message.fromAddress}
                      </span>
                    </>
                  )}
                </p>
                <div className="flex items-center gap-2">
                  <p className={FAINT_MONO}>{fullTime(message.at)}</p>
                  {showMenu && renderMenu(message, hasReplyItems, canDownload)}
                </div>
              </div>
              {message.to !== undefined && (
                <MessageDetails
                  message={message}
                  owned={ownedAddresses}
                  pane={pane}
                  isWide={isWide}
                />
              )}
              <div
                className={cn(
                  'mt-3 space-y-3',
                  message.html !== undefined && mode === 'html' ? 'max-w-2xl' : PROSE_CLS,
                )}
              >
                {renderBody(message)}
              </div>
              {message.attachments !== undefined && message.attachments.length > 0 && (
                <AttachmentList attachments={message.attachments} loadFile={mail.readStoredFile} />
              )}
              {renderActions(message, index === thread.messages.length - 1)}
            </div>
          );
        })}
      </div>
    </article>
  );
};
