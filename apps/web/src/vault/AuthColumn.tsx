import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { type ReactNode, useState } from 'react';
import { useFeedback } from '../feedback/FeedbackProvider';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { linkClass } from '../ui/Button';
import { proseClass } from '../ui/PageSection';
import { Wordmark } from '../ui/Wordmark';
import { getApiBaseUrl, isApiConfigured } from './api-base-url';
import { type ScreenFailure, vaultFailureOf } from './screen-policy';

export const authHeadingClass = 'text-[15px] leading-snug font-medium text-paper';
export const authProseClass = cn(proseClass, 'text-paper-dim');
export const authActionClass = 'max-sm:h-11 max-sm:w-full';
export const keepSearch = <T,>(previous: T) => previous;

const TITLE_CLS = 'text-[19px] leading-tight font-medium tracking-[-0.015em] text-paper';
const FB_CLS =
  'text-base text-paper-faint underline decoration-rule underline-offset-4 transition-colors hover:text-paper hover:decoration-current max-sm:-my-3 max-sm:py-3';

type Slot = ReactNode;
type ErrorProps = { failure: ScreenFailure | null; className?: string };
export const AuthError = ({ failure, className }: ErrorProps) =>
  failure === null ? null : (
    <p role="alert" className={cn('text-base text-danger', className)}>
      {failure.message}
      {failure.isReportable && <ReportProblemLink isPrefixed />}
    </p>
  );

type LinkProps = { to: '/login' | '/welcome' | '/pair'; className?: string; children: Slot };
export const AuthLink = ({ to, className = linkClass, children }: LinkProps) => (
  <Link to={to} search={keepSearch} className={className}>
    {children}
  </Link>
);

export const authPrompt = (lead: string, to: '/login' | '/welcome', label: string) => (
  <p className="text-base text-paper-dim">
    {lead}{' '}
    <Link to={to} search={keepSearch} className="text-paper underline">
      {label}
    </Link>
    .
  </p>
);

type PanelFail<P, E> = { panel: P; error: ScreenFailure; extra?: E };
export const usePanelAction = <P extends string, E = undefined>() => {
  const [busyKind, setBusyKind] = useState<P | null>(null);
  const [failure, setFailure] = useState<PanelFail<P, E> | null>(null);
  const run = async (panel: P, fn: () => Promise<void>, onError?: (err: unknown) => E | false) => {
    setBusyKind(panel);
    setFailure(null);
    try {
      await fn();
    } catch (err) {
      const extra = onError?.(err);
      if (extra !== false) setFailure({ panel, error: vaultFailureOf(err), extra });
    } finally {
      setBusyKind(null);
    }
  };
  return { busyKind, isBusy: busyKind !== null, failure, setFailure, run };
};

type ColProps = { title: Slot; description?: Slot; progress?: Slot; children: Slot; footer?: Slot };
export const AuthColumn = ({ title, description, progress, children, footer }: ColProps) => {
  const isConfigured = isApiConfigured();
  const { isEnabled, openFeedback } = useFeedback();
  const hasFooter = isConfigured && footer !== undefined;
  const footCls = cn(
    'mt-8 border-t border-rule-soft pt-6',
    hasFooter && isEnabled && 'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2',
  );
  const onFeedback = () => openFeedback();
  return (
    <div className="flex min-h-dvh flex-col bg-ink px-5 py-8 sm:px-8">
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col">
        <a href="https://yozz.app" className="inline-flex w-fit text-paper">
          <Wordmark className="h-5 w-auto text-paper" />
        </a>
        {progress !== undefined && <div className="mt-10">{progress}</div>}
        <h1 className={cn(TITLE_CLS, progress === undefined ? 'mt-10' : 'mt-4')}>{title}</h1>
        {description !== undefined && <p className={cn('mt-2', authProseClass)}>{description}</p>}
        {isConfigured ? (
          <div className="mt-8">{children}</div>
        ) : (
          <div className="mt-8 border-y border-rule bg-ink-raised px-4 py-3.5">
            <p className="label-rule">No backend configured</p>
            <p className={cn('mt-2', authProseClass)}>
              Logging in needs the YOZZ API worker, and no address for it was supplied at build
              time. Set <span className="font-mono text-2xs text-paper">VITE_API_URL</span> before
              starting the app. Nothing on this screen will work until then.
            </p>
            <p className="mt-3 font-mono text-2xs text-paper-faint">Would call {getApiBaseUrl()}</p>
          </div>
        )}
        {(hasFooter || isEnabled) && (
          <div className={footCls}>
            {hasFooter && footer}
            {isEnabled && (
              <button type="button" aria-haspopup="dialog" onClick={onFeedback} className={FB_CLS}>
                Send feedback
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
