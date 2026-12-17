import { cn } from 'cn';
import type { ReactNode } from 'react';

export const proseClass = 'text-[15px] leading-6';

export const Alert = ({ children, className }: { children: ReactNode; className?: string }) =>
  children ? (
    <p role="alert" className={cn('text-base text-danger', className)}>
      {children}
    </p>
  ) : null;

export const StatusText = ({ children, className }: { children: ReactNode; className?: string }) =>
  children ? (
    <p role="status" aria-live="polite" className={cn('text-base text-paper-dim', className)}>
      {children}
    </p>
  ) : null;

export const Callout = ({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) => (
  <div className={cn('border-y border-rule bg-ink-raised px-4 py-3.5', className)}>
    <p className="label-rule">{label}</p>
    {children}
  </div>
);

export const PageSection = (p: {
  id?: string;
  label: string;
  note?: ReactNode;
  action?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) => (
  <section className="mb-10">
    <div className="flex items-center justify-between gap-4 border-b border-rule pb-2">
      <h3 id={p.id} className="label-rule">
        {p.label}
      </h3>
      {p.action !== undefined && <div className="-my-1.5 -mr-2.5">{p.action}</div>}
    </div>
    {p.note !== undefined && (
      <p className={cn('mt-3 max-w-xl text-paper-dim', proseClass)}>{p.note}</p>
    )}
    <div className="mt-3">{p.children}</div>
    <Alert className="mt-3 max-w-xl">{p.error}</Alert>
  </section>
);

export const Definition = ({ term, children }: { term: string; children: ReactNode }) => (
  <div className="flex items-baseline gap-4 border-b border-rule-soft py-2.5">
    <dt className="label-rule w-24 shrink-0">{term}</dt>
    <dd className="min-w-0 flex-1 truncate font-mono text-2xs text-paper">{children}</dd>
  </div>
);
