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
}: {
  /** `compose` inside the composer, so the dialog dims the composer that asked. */
  host?: FeedbackHost;
  /** After a sentence or another link on the same line: a middle dot sits between them. */
  isPrefixed?: boolean;
}) => {
  const { isEnabled, openFeedback } = useFeedback();
  if (!isEnabled) return null;
  return (
    <>
      {isPrefixed && (
        <>
          {' '}
          <span aria-hidden className="text-paper-faint">
            ·
          </span>{' '}
        </>
      )}
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => openFeedback({ kind: 'bug', host })}
        className="text-paper-dim underline underline-offset-4 transition-colors hover:text-paper"
      >
        Report a problem
      </button>
    </>
  );
};
