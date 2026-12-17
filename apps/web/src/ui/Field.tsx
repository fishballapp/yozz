import { EyeIcon, EyeSlashIcon } from '@phosphor-icons/react';
import { cn } from 'cn';
import { type ComponentPropsWithRef, type ReactNode, useState } from 'react';
import { Tooltip } from './Tooltip';

type Ground = 'page' | 'sunken';
type HintTone = 'quiet' | 'caution';
type El<T extends 'input' | 'textarea'> = ComponentPropsWithRef<T> & { ground?: Ground };

const CTRL =
  'w-full px-2.5 py-2 text-[16px]/6 text-paper outline-none transition-colors placeholder:text-paper-faint border-b border-paper-faint hover:border-paper-dim focus:border-signal focus:shadow-[inset_0_-1px_0_var(--signal)] lg:text-base';
const WELL: Record<Ground, string> = { page: 'bg-ink-sunken', sunken: 'bg-ink-raised' };
const HINT: Record<HintTone, string> = {
  quiet: 'text-2xs text-paper-faint',
  caution: 'text-base text-paper-dim',
};
const EYE =
  'absolute inset-y-0 right-0 flex w-11 items-center justify-center text-paper-faint transition-colors hover:text-paper';

export const Input = ({ className, ground = 'page', ...rest }: El<'input'>) => (
  <input className={cn(CTRL, WELL[ground], className)} {...rest} />
);
export const Textarea = ({ className, ground = 'page', ...rest }: El<'textarea'>) => (
  <textarea
    className={cn(CTRL, WELL[ground], 'resize-none leading-relaxed', className)}
    {...rest}
  />
);
export const PasswordInput = ({ className, ...rest }: Omit<El<'input'>, 'type'>) => {
  const [shown, setShown] = useState(false);
  const label = shown ? 'Hide password' : 'Show password';
  return (
    <div className="relative">
      <Input type={shown ? 'text' : 'password'} className={cn('pr-11', className)} {...rest} />
      <Tooltip label={label}>
        <button
          type="button"
          aria-label={label}
          aria-pressed={shown}
          onClick={() => setShown(v => !v)}
          className={EYE}
        >
          {shown ? <EyeSlashIcon size={15} /> : <EyeIcon size={15} />}
        </button>
      </Tooltip>
    </div>
  );
};
export const FieldHint = ({
  tone = 'quiet',
  className,
  ...rest
}: ComponentPropsWithRef<'p'> & { tone?: HintTone }) => (
  <p className={cn(HINT[tone], className)} {...rest} />
);
export const FieldRow = (p: {
  label: ReactNode;
  htmlFor?: string;
  status?: ReactNode;
  isStatusMet?: boolean;
  hint?: ReactNode;
  hintTone?: HintTone;
  children: ReactNode;
}) => (
  <div className="space-y-1.5">
    <label htmlFor={p.htmlFor} className="label-rule block">
      {p.label}
    </label>
    {p.children}
    {p.status !== undefined && (
      <p
        id={p.htmlFor && `${p.htmlFor}-status`}
        aria-live="polite"
        className={cn('min-h-4 text-2xs', p.isStatusMet ? 'text-paper' : 'text-paper-dim')}
      >
        {p.status}
      </p>
    )}
    {p.hint !== undefined && (
      <FieldHint id={p.htmlFor && `${p.htmlFor}-hint`} tone={p.hintTone}>
        {p.hint}
      </FieldHint>
    )}
  </div>
);
