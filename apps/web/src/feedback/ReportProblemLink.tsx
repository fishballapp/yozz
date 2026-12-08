import type { MailDiagnostic } from '@yozz.app/mail/diagnostics';
import { cn } from 'cn';
import type { FeedbackHost } from './FeedbackProvider';
import { useFeedback } from './FeedbackProvider';

/**
 * The inline way to say something broke, after a failure the person could not have caused or fixed
 * (never after a validation message or a wrong password). Opens feedback with Bug chosen. Neutral,
 * so inside a `--danger` line the failure stays the red thing.
 */
export const ReportProblemLink = ({
  host = 'root',
  isPrefixed = false,
  diagnostic,
  className,
}: {
  /** `compose` inside the composer, so the dialog dims the composer that asked. */
  host?: FeedbackHost;
  /** After a sentence or another link on the same line: a middle dot sits between them. */
  isPrefixed?: boolean;
  /** The failure beside the link, which the dialog offers to attach. */
  diagnostic?: MailDiagnostic | undefined;
  /** For a link that stands as an action of its own, sized beside the ones it sits with. */
  className?: string;
}) => {
  const { isEnabled, openFeedback } = useFeedback();
  if (!isEnabled) return null;
  return (
    <>
      {/* The dot holds on to the words before it, so a wrapped line starts with the link, never a dot. */}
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
        onClick={() =>
          openFeedback({ kind: 'bug', host, ...(diagnostic !== undefined && { diagnostic }) })
        }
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
