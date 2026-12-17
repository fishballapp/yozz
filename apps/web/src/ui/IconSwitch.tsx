import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import type { Icon } from '@phosphor-icons/react';
import { cn } from 'cn';

const CELL =
  'flex items-center justify-center -outline-offset-2 text-paper-faint transition-colors hover:bg-ink-hover/60 hover:text-paper data-[pressed]:bg-ink-hover data-[pressed]:text-paper';

export const IconSwitch = <T extends string>(p: {
  label: string;
  options: readonly { id: T; Icon: Icon; label: string }[];
  value: T;
  onChange: (value: T) => void;
  cellClassName?: string;
}) => (
  <ToggleGroup
    aria-label={p.label}
    value={[p.value]}
    onValueChange={([next]) => {
      const chosen = p.options.find(o => o.id === next);
      if (chosen !== undefined) p.onChange(chosen.id);
    }}
    className="flex shrink-0 items-center divide-x divide-rule border border-rule"
  >
    {p.options.map(({ id, Icon, label }) => (
      <Toggle
        key={id}
        value={id}
        aria-label={label}
        title={label}
        className={cn(CELL, p.cellClassName ?? 'size-7')}
      >
        <Icon size={13} />
      </Toggle>
    ))}
  </ToggleGroup>
);
