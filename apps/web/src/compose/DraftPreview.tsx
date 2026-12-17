import { Popover } from '@base-ui/react/popover';
import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import type { ComposeDraft } from '@yozz.app/mail/compose/draft';
import type { ReactNode, Ref } from 'react';
import { SendOnlyTag } from '../ui/SendOnlyTag';
import { MarkdownView } from './MarkdownView';

const MARKS = [
  ['**bold**', 'bold'],
  ['- item', 'a bulleted list'],
  ['> quote', 'an indented quote'],
  ['[text](url)', 'a link'],
] as const;
const FAINT = 'text-base text-paper-faint';
const ADDR = 'font-mono text-2xs text-paper-dim [overflow-wrap:anywhere]';
const SHEET_BTN =
  'self-stretch px-2 text-2xs text-paper-faint underline underline-offset-4 outline-none transition-colors hover:text-paper focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-signal data-[popup-open]:text-paper';

export const IdentitySummary = ({
  identity,
  addressNode,
}: {
  identity: AddressRecord;
  addressNode?: ReactNode;
}) => (
  <>
    <span className="flex items-center gap-2">
      {addressNode ?? <span className="truncate text-base text-paper">{identity.address}</span>}
      {!isInbound(identity) && <SendOnlyTag />}
    </span>
    <span className="mt-0.5 block truncate font-mono text-2xs text-paper-faint">
      {identity.senderName !== undefined && `${identity.senderName} · `}via {identity.smtp.host}
    </span>
  </>
);

export const MarkdownCheatSheet = () => (
  <Popover.Root>
    <Popover.Trigger className={SHEET_BTN}>Markdown supported</Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner
        side="bottom"
        align="end"
        sideOffset={4}
        collisionPadding={12}
        className="z-[60]"
      >
        <Popover.Popup
          aria-label="Markdown cheat sheet"
          className="border border-rule bg-ink-raised px-4 py-3 outline-none"
        >
          <dl className="grid grid-cols-[auto_auto] items-baseline gap-x-6 gap-y-1.5 text-base">
            {MARKS.map(([mark, result]) => (
              <div key={mark} className="contents">
                <dt className="font-mono text-paper">{mark}</dt>
                <dd className="text-paper-dim">{result}</dd>
              </div>
            ))}
          </dl>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
);

export const DraftPreview = ({
  draft,
  from,
  ref,
}: {
  draft: ComposeDraft;
  from: AddressRecord | undefined;
  ref?: Ref<HTMLDivElement>;
}) => {
  const recipients = (
    [
      ['To', draft.to],
      ['Cc', draft.cc],
      ['Bcc', draft.bcc],
    ] as const
  ).filter(([, list]) => list.trim() !== '');
  const row = (term: string, body: ReactNode) => (
    <div key={term} className="flex items-baseline">
      <dt className="label-rule w-20 shrink-0 pl-4">{term}</dt>
      <dd className="relative min-w-0 flex-1 py-1 pr-4 pl-3">{body}</dd>
    </div>
  );
  return (
    <div ref={ref} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto outline-none">
      <dl className="border-b border-rule-soft py-2">
        {row(
          'From',
          from ? (
            <>
              <span className="absolute inset-y-0 left-0 w-0.5 bg-signal" />
              <IdentitySummary identity={from} />
            </>
          ) : (
            <span className={FAINT}>(no address selected)</span>
          ),
        )}
        {recipients.length === 0
          ? row('To', <span className={FAINT}>(no recipient)</span>)
          : recipients.map(([k, v]) => row(k, <span className={ADDR}>{v}</span>))}
        {row(
          'Subject',
          draft.subject.trim() ? (
            <span dir="auto" className="text-base font-medium text-paper">
              {draft.subject}
            </span>
          ) : (
            <span className={FAINT}>(no subject)</span>
          ),
        )}
      </dl>
      <div className="px-4 py-4">
        {draft.body.trim() ? (
          <MarkdownView source={draft.body} />
        ) : (
          <p className={FAINT}>(no message)</p>
        )}
      </div>
    </div>
  );
};
