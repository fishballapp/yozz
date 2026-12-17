import { Select } from '@base-ui/react/select';
import { CaretUpDownIcon, CheckIcon } from '@phosphor-icons/react';
import { isInbound } from '@yozz.app/mail/addresses/record';
import { cn } from 'cn';
import { type RefObject, useId } from 'react';
import { useMail } from '../store/MailProvider';
import { IdentitySummary } from './DraftPreview';

const TRIGGER_CLS =
  'group relative flex min-w-0 flex-1 items-center gap-2 border-b bg-ink-sunken py-2 pr-2.5 pl-3 text-left outline-none transition-colors focus:border-signal focus:shadow-[inset_0_-1px_0_var(--signal)] data-[popup-open]:border-signal data-[popup-open]:shadow-[inset_0_-1px_0_var(--signal)]';
const POPUP_CLS =
  'max-h-[min(28rem,var(--available-height))] w-[var(--anchor-width)] min-w-72 overflow-y-auto border border-rule bg-ink-raised pt-1 pb-1.5 outline-none';
const PADDING = { top: 8, bottom: 8, left: 0, right: 0 } as const;

type Props = {
  value: string;
  onChange: (id: string) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};
export const FromSwitch = ({ value, onChange, triggerRef }: Props) => {
  const { identities } = useMail();
  const labelId = useId();
  const valueId = useId();
  const selected = identities.find(identity => identity.address === value);
  const groups = (
    [
      ['Addresses', identities.filter(isInbound)],
      ['Send-only', identities.filter(id => !isInbound(id))],
    ] as const
  ).filter(([, items]) => items.length > 0);

  return (
    <div className="flex items-stretch">
      <span id={labelId} className="label-rule flex w-20 shrink-0 items-center pl-4">
        From
      </span>
      {identities.length === 0 ? (
        <button
          type="button"
          disabled
          className="flex min-w-0 flex-1 items-center border-b border-rule bg-ink-sunken py-2 pr-2.5 pl-3 text-left text-base text-paper-faint"
        >
          No address to send from
        </button>
      ) : (
        <Select.Root
          value={selected?.address ?? null}
          onValueChange={next => next !== null && onChange(next)}
        >
          <Select.Trigger
            ref={triggerRef}
            aria-labelledby={`${labelId} ${valueId}`}
            className={cn(
              TRIGGER_CLS,
              selected
                ? 'border-rule hover:border-paper-faint'
                : 'border-paper-faint hover:border-paper-dim',
            )}
          >
            {selected && <span className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
            <span
              id={valueId}
              className={cn('min-w-0 flex-1', !selected && 'truncate text-base text-paper-faint')}
            >
              {selected ? <IdentitySummary identity={selected} /> : 'Choose an address'}
            </span>
            <Select.Icon className="shrink-0 text-paper-faint group-hover:text-paper">
              <CaretUpDownIcon size={13} />
            </Select.Icon>
          </Select.Trigger>
          <Select.Portal>
            <Select.Positioner
              sideOffset={2}
              align="start"
              collisionPadding={PADDING}
              alignItemWithTrigger={false}
              className="z-50"
            >
              <Select.Popup className={POPUP_CLS}>
                {groups.map(([label, items], groupIndex) => (
                  <Select.Group key={label}>
                    <Select.GroupLabel
                      className={cn(
                        'label-rule block px-2.5 pb-1',
                        groupIndex > 0 ? 'mt-1 border-t border-rule-soft pt-2.5' : 'pt-2',
                      )}
                    >
                      {label}
                    </Select.GroupLabel>
                    {items.map(identity => (
                      <Select.Item
                        key={identity.address}
                        value={identity.address}
                        className="flex cursor-default items-start gap-1 px-2.5 py-1.5 outline-none data-[highlighted]:bg-ink-hover"
                      >
                        <span className="flex w-4 shrink-0 justify-center text-signal">
                          <Select.ItemIndicator>
                            <CheckIcon size={12} weight="bold" />
                          </Select.ItemIndicator>
                        </span>
                        <span className="min-w-0 flex-1">
                          <IdentitySummary
                            identity={identity}
                            addressNode={
                              <Select.ItemText className="truncate text-base text-paper">
                                {identity.address}
                              </Select.ItemText>
                            }
                          />
                        </span>
                      </Select.Item>
                    ))}
                  </Select.Group>
                ))}
              </Select.Popup>
            </Select.Positioner>
          </Select.Portal>
        </Select.Root>
      )}
    </div>
  );
};
