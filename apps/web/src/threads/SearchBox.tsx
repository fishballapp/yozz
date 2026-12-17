import { MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { cn } from 'cn';
import * as React from 'react';
import { TipBtn } from '../ui/ActionButtons';
import { useWide } from '../ui/chrome';

const BOX_LINE = 'leading-5 py-3 lg:leading-4.5 lg:py-3.25';
const QUERY_TYPE = `font-mono text-[16px] lg:text-base ${BOX_LINE}`;
const BTN_CLS =
  'flex size-11 shrink-0 items-center justify-center text-paper-faint -outline-offset-2 hover:text-paper';
const ONE_LINE_CLS =
  'overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';
const FIELD_CLS =
  'w-full resize-none bg-transparent text-paper outline-none placeholder:font-sans placeholder:text-paper-faint';

type SearchBoxProps = {
  query: string;
  viewName: string | null;
  stillShows: (text: string) => boolean;
  onQueryChange: (text: string, isUrlBehind: boolean) => void;
  onSubmit: (text: string) => void;
  onLeave: () => void;
  onClose: () => void;
};
export const SearchBox = ({
  query,
  viewName,
  stillShows,
  onQueryChange,
  onSubmit,
  onLeave,
  onClose,
}: SearchBoxProps) => {
  const isWide = useWide();
  const [editing, setEditing] = React.useState<{ typed: string; asked: readonly string[] } | null>(
    null,
  );
  const [isFocused, setIsFocused] = React.useState(false);
  const fieldRef = React.useRef<HTMLTextAreaElement>(null);

  const reached = editing?.asked.findIndex(stillShows) ?? -1;
  if (editing !== null && reached !== 0) {
    setEditing(reached === -1 ? null : { ...editing, asked: editing.asked.slice(reached) });
  }
  const text = editing !== null && reached !== -1 ? editing.typed : query;
  const isOneLine = viewName !== null;
  const isResting = isOneLine && !isFocused;
  const enter = () => {
    fieldRef.current?.focus();
    fieldRef.current?.setSelectionRange(0, fieldRef.current.value.length);
  };
  const onEnterDown = (event: React.MouseEvent) => {
    event.preventDefault();
    enter();
  };

  return (
    <search className="min-w-0 flex-1">
      <form
        className="flex items-start"
        onSubmit={event => {
          event.preventDefault();
          onSubmit(text);
          if (!isWide) fieldRef.current?.blur();
        }}
      >
        <span className="ml-1 hidden h-11 w-7.5 shrink-0 items-center justify-center lg:flex">
          <MagnifyingGlassIcon size={14} className="text-paper-faint" />
        </span>
        <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] *:col-start-1 *:row-start-1">
          <span
            aria-hidden
            className={cn(
              'invisible',
              isOneLine ? 'truncate' : 'break-words whitespace-pre-wrap',
              QUERY_TYPE,
            )}
          >
            {isResting ? '' : text}{' '}
          </span>
          {/* biome-ignore lint/a11y/useSemanticElements: a search input cannot wrap, and this does. */}
          <textarea
            ref={fieldRef}
            role="searchbox"
            aria-label="Search mail"
            aria-multiline={false}
            name="search"
            rows={1}
            wrap={isOneLine ? 'off' : 'soft'}
            enterKeyHint="search"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={text}
            placeholder="Search all mail"
            onChange={event => {
              const next = event.target.value.replace(/\s*[\r\n]+\s*/gu, ' ');
              const asked =
                reached === -1 || editing === null ? [text] : editing.asked.slice(reached);
              setEditing({ typed: next, asked: [...asked, next] });
              onQueryChange(next, asked.length > 1);
            }}
            onFocus={event => {
              setIsFocused(true);
              if (isOneLine) event.currentTarget.setSelectionRange(0, text.length);
            }}
            onBlur={() => {
              setIsFocused(false);
              setEditing(null);
              onLeave();
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') event.currentTarget.blur();
              if (event.key !== 'Enter') return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
            className={cn(
              FIELD_CLS,
              isOneLine ? ONE_LINE_CLS : 'overflow-hidden break-words',
              QUERY_TYPE,
              isResting && 'opacity-0',
            )}
          />
          {isResting && (
            <span
              aria-hidden
              onMouseDown={onEnterDown}
              className={`z-10 cursor-text truncate text-base font-medium text-paper ${BOX_LINE}`}
            >
              {viewName}
            </span>
          )}
        </div>
        {isResting && (
          <span
            aria-hidden
            onMouseDown={onEnterDown}
            className="hidden h-11 shrink-0 cursor-text items-center gap-2 pr-2 text-2xs text-paper-faint lg:flex"
          >
            Search all mail
          </span>
        )}
        {viewName === null ? (
          <TipBtn
            tip="Close search"
            icon={XIcon}
            onClick={() => {
              fieldRef.current?.blur();
              onClose();
            }}
            className={cn(BTN_CLS, 'lg:w-8 lg:justify-end lg:pr-1.5')}
          />
        ) : (
          <button
            type="button"
            aria-label="Search"
            onMouseDown={e => e.preventDefault()}
            onClick={enter}
            className={cn(BTN_CLS, 'lg:hidden')}
          >
            <MagnifyingGlassIcon size={16} />
          </button>
        )}
      </form>
    </search>
  );
};
