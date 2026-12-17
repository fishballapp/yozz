import type { Icon } from '@phosphor-icons/react';
import { cn } from 'cn';
import type * as React from 'react';
import { Button } from './Button';
import { Tooltip } from './Tooltip';

type ButtonProps = React.ComponentProps<typeof Button>;

type IconBtnProps = { icon: Icon; label: string; weight?: 'regular' | 'fill' } & Omit<
  ButtonProps,
  'variant' | 'size' | 'aria-label' | 'children'
>;

export const IconBtn = ({ icon: Mark, label, weight, className, ...props }: IconBtnProps) => (
  <Button
    variant="ghost"
    size="icon"
    className={cn('size-11 lg:size-7', className)}
    aria-label={label}
    {...props}
  >
    <Mark size={15} weight={weight} />
  </Button>
);

type TipBtnProps = React.ComponentProps<'button'> & {
  tip: string;
  icon: Icon;
  iconSize?: number;
};

export const TipBtn = ({ tip, icon: Mark, iconSize = 13, ...props }: TipBtnProps) => (
  <Tooltip label={tip}>
    <button type="button" aria-label={props['aria-label'] ?? tip} {...props}>
      <Mark size={iconSize} />
    </button>
  </Tooltip>
);

export const ActionBtn = ({
  variant = 'ghost',
  icon: Mark,
  className,
  children,
  ...props
}: Omit<ButtonProps, 'size'> & { icon?: Icon }) => (
  <Button variant={variant} size="sm" className={cn('h-11 lg:h-7', className)} {...props}>
    {Mark && <Mark size={13} />}
    {children}
  </Button>
);
