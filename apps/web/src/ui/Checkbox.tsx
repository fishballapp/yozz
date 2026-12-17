import { CheckIcon, MinusIcon } from '@phosphor-icons/react';
import { cn } from 'cn';

const BOX = 'pointer-events-none flex size-3.25 items-center justify-center border text-signal-ink';
const INPUT = 'absolute inset-0 cursor-pointer appearance-none -outline-offset-2';

export const Checkbox = (p: {
  checked: boolean;
  indeterminate?: boolean;
  onCheckedChange: (checked: boolean, extend: boolean) => void;
  label: string;
  isOnSelect?: boolean;
  className?: string;
}) => {
  const { checked, indeterminate = false, isOnSelect = false } = p;
  const off = isOnSelect ? 'border-ink/50' : 'border-paper-faint';
  return (
    <span className={cn('relative z-10 flex items-center justify-center', p.className)}>
      <input
        type="checkbox"
        checked={checked}
        aria-label={p.label}
        ref={el => {
          if (el) el.indeterminate = indeterminate;
        }}
        onChange={e =>
          p.onCheckedChange(
            e.target.checked,
            e.nativeEvent instanceof MouseEvent && e.nativeEvent.shiftKey,
          )
        }
        className={cn(INPUT, isOnSelect && 'focus-visible:outline-ink')}
      />
      <span
        aria-hidden
        className={cn(BOX, checked || indeterminate ? 'border-signal bg-signal' : off)}
      >
        {indeterminate ? (
          <MinusIcon size={9} weight="bold" />
        ) : (
          checked && <CheckIcon size={9} weight="bold" />
        )}
      </span>
    </span>
  );
};
