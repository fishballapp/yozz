import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';
import type { ComponentProps } from 'react';
import { Tooltip } from './Tooltip';

const BARE = 'disabled:bg-transparent disabled:text-paper-faint disabled:ring-0';
const SLAB = 'disabled:bg-ink-hover disabled:text-paper-faint/60';

export const buttonClass = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap font-medium outline-offset-0 transition-colors disabled:pointer-events-none',
  {
    variants: {
      variant: {
        primary: cn('bg-signal text-signal-ink hover:bg-signal/85', SLAB),
        secondary: cn(
          'bg-ink-hover text-paper ring-1 ring-inset ring-paper-faint/70 hover:bg-rule',
          BARE,
        ),
        ghost: cn('text-paper-dim hover:bg-ink-hover hover:text-paper', BARE),
        danger: cn(
          'text-danger ring-1 ring-inset ring-danger/70 hover:bg-danger hover:text-ink hover:ring-0',
          BARE,
        ),
        dangerFilled: cn('bg-danger text-ink hover:bg-danger/85', SLAB),
      },
      size: { sm: 'h-7 px-2.5 text-2xs', md: 'h-8 px-3 text-base', icon: 'size-7' },
    },
    defaultVariants: { variant: 'secondary', size: 'md' },
  },
);

export type ButtonProps = ComponentProps<'button'> & VariantProps<typeof buttonClass>;

export const Button = ({ className, variant, size, type = 'button', ...rest }: ButtonProps) => {
  const el = (
    <button type={type} className={cn(buttonClass({ variant, size }), className)} {...rest} />
  );
  return size === 'icon' && rest['aria-label'] !== undefined ? (
    <Tooltip label={rest['aria-label']}>{el}</Tooltip>
  ) : (
    el
  );
};

export const linkClass =
  'text-left text-base text-paper-dim underline underline-offset-4 transition-colors hover:text-paper disabled:pointer-events-none disabled:text-paper-faint disabled:no-underline';

export const LinkButton = ({ className, type = 'button', ...rest }: ComponentProps<'button'>) => (
  <button type={type} className={cn(linkClass, className)} {...rest} />
);
