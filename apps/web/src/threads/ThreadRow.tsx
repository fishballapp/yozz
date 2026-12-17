import { PaperclipIcon, StarIcon, TrashIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { type JunkFolders, movesOffered } from '@yozz.app/mail/threads/reconcile';
import { senderLabelOf } from '@yozz.app/mail/threads/sender-name';
import * as mailThread from '@yozz.app/mail/threads/thread';
import { isNamedView, latestOf, previewOf, type ViewId } from '@yozz.app/mail/threads/views';
import { cn } from 'cn';
import * as React from 'react';
import { DiscardConfirm } from '../compose/DiscardConfirm';
import { TipBtn } from '../ui/ActionButtons';
import { Checkbox } from '../ui/Checkbox';
import { listTime } from '../ui/time';
import * as triage from './triage';

const REVEALED_SHOWN =
  'pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-has-[[aria-expanded=true]]:pointer-events-auto group-has-[[aria-expanded=true]]:opacity-100';
const REVEALED_GONE =
  'lg:group-hover:opacity-0 lg:group-has-[:focus-visible]:opacity-0 lg:group-has-[[aria-expanded=true]]:opacity-0';
const ROW_GRID =
  'group relative grid grid-cols-[2.75rem_minmax(0,1fr)_auto_2.75rem] items-center gap-x-2 py-2 pr-2 pl-1 text-base lg:h-8.5 lg:grid-cols-[1.875rem_1.875rem_8.25rem_minmax(0,1fr)_auto_auto] lg:gap-x-0 lg:py-0';
const STAR_CLS =
  'relative z-10 col-start-1 row-span-2 row-start-1 flex size-11 items-center justify-center -outline-offset-2 lg:col-start-2 lg:row-span-1 lg:h-6 lg:w-full';
const ADDRESS_PARTS: readonly ((address: string) => string)[] = [
  addr => addr.slice(addr.lastIndexOf('@') + 1).split('.')[0] ?? addr,
  addr => addr.slice(0, addr.lastIndexOf('@')),
  addr => addr,
];

export type RowProps = { thread: mailThread.ThreadState; view: ViewId; isSelected: boolean };
export type RowEnv = {
  readonly ownedAddresses: readonly string[];
  readonly mailboxes: readonly { readonly address: string }[];
  readonly junkFolders: JunkFolders;
  readonly onToggleStar: (threadId: string) => void;
  readonly onFile: (move: triage.ThreadMove, threadId: string, isSelected: boolean) => void;
  readonly onDiscard: (draftIds: readonly string[]) => Promise<void>;
  readonly onCheck: (threadId: string, isChecked: boolean, extend: boolean) => void;
};

const inboundOf = (thread: mailThread.ThreadState, owned: readonly string[]) =>
  mailThread.newestInbound(thread, owned) ?? latestOf(thread);

const receivedAtOf = (
  thread: mailThread.ThreadState,
  view: ViewId,
  owned: readonly string[],
  mailboxes: readonly { readonly address: string }[],
) => {
  if (!isNamedView(view) || mailboxes.length <= 1) return null;
  const [first, ...rest] = [
    ...mailThread.inboxesOf(inboundOf(thread, owned)),
    ...thread.mailboxes,
  ].filter((addr, index, all) => all.indexOf(addr) === index);
  if (first === undefined) return null;
  const partOf =
    ADDRESS_PARTS.find(
      part => new Set(mailboxes.map(b => part(b.address))).size === mailboxes.length,
    ) ?? (w => w);
  return `${partOf(first)}${rest.length > 0 ? ` +${rest.length}` : ''}`;
};

export const addressCellWidth = (
  threads: readonly mailThread.ThreadState[],
  view: ViewId,
  owned: readonly string[],
  mailboxes: readonly { readonly address: string }[],
) => {
  let widest = 0;
  for (const thread of threads) {
    widest = Math.max(widest, receivedAtOf(thread, view, owned, mailboxes)?.length ?? 0);
    if (widest >= 10) return 10;
  }
  return widest;
};

const TailClipped = ({ text }: { text: string }) => {
  const boxRef = React.useRef<HTMLSpanElement>(null);
  const wholeRef = React.useRef<HTMLSpanElement>(null);
  const [isClipped, setIsClipped] = React.useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `text` is what is measured.
  React.useLayoutEffect(() => {
    const [measured, measuring] = [boxRef.current, wholeRef.current];
    if (measured === null || measuring === null) return;
    const measure = () => setIsClipped(measuring.offsetWidth > measured.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(measured);
    observer.observe(measuring);
    return () => observer.disconnect();
  }, [text]);
  return (
    <span ref={boxRef} dir="ltr" className="flex min-w-0">
      {isClipped && <span className="shrink-0">…</span>}
      <span
        className={cn(
          'flex min-w-0 flex-1 overflow-hidden',
          isClipped &&
            'justify-end [mask-image:linear-gradient(to_right,transparent,black_0.5rem)]',
        )}
      >
        <span ref={wholeRef} className="shrink-0 whitespace-nowrap">
          {text}
        </span>
      </span>
    </span>
  );
};

type ThreadRowProps = RowProps & {
  isChecked: boolean;
  hasSelection: boolean;
  addressWidth: number;
  isSelecting: boolean;
  env: RowEnv;
};
const ThreadRowInner = ({
  thread,
  view,
  isSelected,
  isChecked,
  addressWidth,
  hasSelection,
  isSelecting,
  env: { ownedAddresses, mailboxes, junkFolders, onToggleStar, onFile, onDiscard, onCheck },
}: ThreadRowProps) => {
  const isBarred = isSelected && !hasSelection;
  const { isUnread, isStarred, subject, id } = thread;
  const inbound = inboundOf(thread, ownedAddresses);
  const sender = senderLabelOf(inbound);
  let outbound: mailThread.Message | undefined;
  if (view === 'drafts' || thread.messages.every(m => m.isDraft === true)) {
    outbound = thread.messages.findLast(m => m.isDraft === true);
  } else if (view === 'sent') {
    outbound = thread.messages.findLast(
      m => m.isDraft !== true && ownedAddresses.includes(m.fromAddress),
    );
  }
  const recipients = outbound?.to?.length
    ? outbound.to.map(({ name, address }) => name ?? address).join(', ')
    : outbound?.toAddress.trim() || 'no one yet';
  const who = outbound === undefined ? sender : `To: ${recipients}`;
  const isWhoAddress = outbound === undefined && sender === inbound.fromAddress;
  const receivedAt = receivedAtOf(thread, view, ownedAddresses, mailboxes);
  const attachments = mailThread.attachmentsOf(thread);
  const preview = previewOf(thread);
  const timeText = listTime(latestOf(thread).at);
  const serverCopy = mailThread.isOnServer(thread);
  const draftIds = triage.discardableDraftIds([thread], view);
  const offeredMoves =
    draftIds.length > 0 || !serverCopy
      ? []
      : triage.THREAD_MOVES.filter(move => movesOffered(thread, junkFolders)[move.offerKey]);
  const actionCount = draftIds.length > 0 ? 1 : offeredMoves.length;

  const ground =
    (isBarred && 'bg-select') ||
    (isChecked && 'bg-signal-wash') ||
    (isUnread && 'bg-ink-raised') ||
    'bg-ink';
  const dimInk = isBarred ? 'text-ink/60' : 'text-paper-faint';
  const markCls = cn(
    'flex h-8.5 w-7 items-center justify-center -outline-offset-2',
    isBarred
      ? 'text-ink/60 hover:text-ink focus-visible:outline-ink'
      : 'text-paper-faint hover:text-paper',
  );
  const textTone = !isBarred && (isUnread ? 'font-semibold text-paper' : 'text-paper-dim');
  const timeTone =
    (isBarred && 'text-ink/60') || (isUnread && 'font-semibold text-paper') || 'text-paper-faint';
  const linkLabel = [
    isUnread && 'Unread.',
    `${who}: ${subject}.`,
    preview,
    `Delivered to ${inbound.toAddress}.`,
    timeText,
    attachments.length > 0 && `${attachments.length} attachments.`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={cn(ROW_GRID, isBarred && 'text-ink', ground)}>
      <Link
        to="/m/$view/t/$"
        params={{ view, _splat: id }}
        search={prev => prev}
        aria-current={isSelected ? true : undefined}
        title={isWhoAddress ? who : undefined}
        className={cn(
          'absolute inset-0 -outline-offset-2',
          isBarred && 'focus-visible:outline-ink',
        )}
        aria-label={linkLabel}
      />
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-y-0 left-0 w-0.5 opacity-0 group-hover:opacity-100',
          isBarred ? 'bg-ink' : 'bg-paper-faint',
        )}
      />
      {isUnread && (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute top-1/2 left-0 size-1.5 -translate-y-1/2',
            isBarred ? 'bg-signal-deep' : 'bg-signal',
          )}
        />
      )}
      {isSelecting && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={() => onCheck(id, !isChecked, false)}
          className="absolute inset-0 z-20 lg:hidden"
        />
      )}
      <Checkbox
        checked={isChecked}
        onCheckedChange={(checked, extend) => onCheck(id, checked, extend)}
        label={`Select ${subject}`}
        isOnSelect={isBarred}
        className={cn(
          'col-start-1 row-span-2 row-start-1 size-11 lg:row-span-1 lg:flex lg:h-8.5 lg:w-full',
          isSelecting ? 'z-30' : 'hidden',
        )}
      />
      {serverCopy && (
        <button
          type="button"
          onClick={() => onToggleStar(id)}
          className={cn(
            STAR_CLS,
            isSelecting && 'hidden lg:flex',
            isBarred && 'focus-visible:outline-ink',
            isStarred && (isBarred ? 'text-signal-deep' : 'text-signal'),
            !isStarred &&
              (isBarred ? 'text-ink/50 hover:text-ink' : 'text-paper-faint hover:text-paper'),
          )}
          aria-label={`Star ${subject}`}
          aria-pressed={isStarred}
        >
          <StarIcon size={13} weight={isStarred ? 'fill' : 'regular'} className="-translate-y-px" />
        </button>
      )}
      <span
        dir="auto"
        aria-hidden
        className={cn(
          'pointer-events-none col-start-2 row-start-1 truncate lg:col-start-3 lg:pr-3',
          textTone,
          isBarred && 'font-medium',
        )}
      >
        {isWhoAddress ? <TailClipped text={who} /> : who}
      </span>
      <span
        aria-hidden
        className="pointer-events-none col-start-2 col-end-5 row-start-2 min-w-0 truncate lg:col-start-4 lg:col-end-5 lg:row-start-1 lg:pr-3"
      >
        <span dir="auto" className={cn(textTone)}>
          {subject}
        </span>
        {thread.messages.length > 1 && (
          <span className={cn('ml-1.5 font-mono text-2xs', dimInk)}>{thread.messages.length}</span>
        )}
        <span dir="auto" className={cn('ml-2', dimInk)}>
          {preview}
        </span>
      </span>
      {(attachments.length > 0 || receivedAt !== null) && (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none col-start-3 row-start-1 flex items-center gap-1.5 lg:col-start-5 lg:mr-1.5',
            dimInk,
          )}
        >
          {attachments.length > 0 && (
            <span className="flex w-4 justify-center">
              <PaperclipIcon size={12} />
            </span>
          )}
          {receivedAt !== null && (
            <span style={{ width: `${addressWidth}ch` }} className="truncate font-mono text-2xs">
              {receivedAt}
            </span>
          )}
        </span>
      )}
      <span
        aria-hidden
        className={cn(
          'pointer-events-none col-start-4 row-start-1 text-right font-mono text-2xs lg:col-start-6',
          timeTone,
          actionCount > 0 && REVEALED_GONE,
          receivedAt !== null && 'lg:min-w-21 lg:pl-2',
        )}
      >
        {timeText}
      </span>
      {actionCount > 0 && (
        <span
          className={cn(
            'absolute inset-y-0 right-2 z-10 hidden items-center justify-end lg:flex',
            actionCount > 2 ? 'w-21' : 'w-14',
            ground,
            REVEALED_SHOWN,
          )}
        >
          {draftIds.length > 0 ? (
            <DiscardConfirm
              title={triage.discardTitle(draftIds.length)}
              onConfirm={() => onDiscard(draftIds)}
              trigger={
                <TipBtn
                  tip="Discard"
                  aria-label={`Discard ${subject}`}
                  icon={TrashIcon}
                  className={markCls}
                />
              }
            />
          ) : (
            offeredMoves.map(move => (
              <TipBtn
                key={move.offerKey}
                tip={move.label}
                aria-label={triage.rowMoveLabel(move, subject)}
                icon={move.icon}
                className={markCls}
                onClick={() => onFile(move, id, isSelected)}
              />
            ))
          )}
        </span>
      )}
    </div>
  );
};

export const ThreadRow = React.memo(ThreadRowInner);
