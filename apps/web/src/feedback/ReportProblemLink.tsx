import type { MailDiagnostic } from '@yozz.app/mail/diagnostics';
import { cn } from 'cn';
import { type FeedbackHost, useFeedback } from './FeedbackProvider';

export const ReportProblemLink = ({
  host = 'root',
  isPrefixed = false,
  diagnostic,
  className,
}: {
  host?: FeedbackHost;
  isPrefixed?: boolean;
  diagnostic?: MailDiagnostic;
  className?: string;
}) => {
  const { isEnabled, openFeedback } = useFeedback();
  if (!isEnabled) return null;
  return (
    <>
      {isPrefixed && (
        <>
          {'\u00A0'}
          <span aria-hidden className="text-paper-faint">
            ·
          </span>{' '}
        </>
      )}
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => openFeedback({ kind: 'bug', host, ...(diagnostic && { diagnostic }) })}
        className={cn(
          'whitespace-nowrap text-paper-dim underline underline-offset-4 transition-colors hover:text-paper',
          className,
        )}
      >
        Report a problem
      </button>
    </>
  );
};
