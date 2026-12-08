import { cn } from 'cn';
import type { ReactNode } from 'react';
import { useFeedback } from '../feedback/FeedbackProvider';
import { proseClass } from '../ui/PageSection';
import { Wordmark } from '../ui/Wordmark';
import { getApiBaseUrl, isApiConfigured } from './api-base-url';

/** A section of an auth screen: sentence case at reading size, so it outranks the field labels under it. */
export const authHeadingClass = 'text-[15px] leading-snug font-medium text-paper';

/** A paragraph on an auth screen. */
export const authProseClass = cn(proseClass, 'text-paper-dim');

/** A screen's main action: on a phone it spans the column at thumb height. */
export const authActionClass = 'max-sm:h-11 max-sm:w-full';

/** The bare frame the vault screens share; owns the "backend not configured" refusal. */
export const AuthColumn = ({
  title,
  description,
  progress,
  children,
  footer,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** Where this screen sits in setting up an account, above the title. */
  progress?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) => {
  const isConfigured = isApiConfigured();
  const { isEnabled: isFeedbackEnabled, openFeedback } = useFeedback();
  // Quiet, at the foot: a way to say something is wrong before there is an account to say it from.
  const feedbackLink = isFeedbackEnabled && (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={() => openFeedback()}
      className="text-base text-paper-faint underline decoration-rule underline-offset-4 transition-colors hover:text-paper hover:decoration-current max-sm:-my-3 max-sm:py-3"
    >
      Send feedback
    </button>
  );

  return (
    <div className="flex min-h-dvh flex-col bg-ink px-5 py-8 sm:px-8">
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col">
        <a href="https://yozz.app" className="inline-flex w-fit text-paper">
          <Wordmark className="h-5 w-auto text-paper" />
        </a>
        {progress !== undefined && <div className="mt-10">{progress}</div>}
        <h1
          className={cn(
            'text-[19px] leading-tight font-medium tracking-[-0.015em] text-paper',
            progress === undefined ? 'mt-10' : 'mt-4',
          )}
        >
          {title}
        </h1>
        {description !== undefined && <p className={cn('mt-2', authProseClass)}>{description}</p>}

        {isConfigured ? (
          <>
            <div className="mt-8">{children}</div>
            {footer !== undefined && (
              <div
                className={cn(
                  'mt-8 border-t border-rule-soft pt-6',
                  isFeedbackEnabled &&
                    'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2',
                )}
              >
                {footer}
                {feedbackLink}
              </div>
            )}
          </>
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
        {(!isConfigured || footer === undefined) && isFeedbackEnabled && (
          <div className="mt-8 border-t border-rule-soft pt-6">{feedbackLink}</div>
        )}
      </div>
    </div>
  );
};
