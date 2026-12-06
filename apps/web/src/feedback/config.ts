import type { FeedbackEnvironment } from '@internal/feedback';

/** The app's row on feedback.fishball.app. */
export const FEEDBACK_APP_SLUG = 'yozz';

/** Where every failure line sends a person when the service itself is out of reach. */
export const FEEDBACK_FALLBACK_EMAIL = 'yo@fishball.app';

export const PRIVACY_POLICY_URL = 'https://yozz.app/privacy';

/**
 * The feedback service the build was pointed at, or undefined. No default: a self-hosted build
 * with nothing configured shows no feedback entry point at all rather than posting to Fishball's.
 * `connect-src` in `public/_headers` admits only `https://feedback.fishball.app`.
 */
export const getFeedbackBaseUrl = (): string | undefined => {
  const raw: unknown = import.meta.env.VITE_FEEDBACK_URL;
  if (typeof raw !== 'string') return undefined;
  const configured = raw.trim();
  return configured !== '' && URL.canParse(configured) ? configured : undefined;
};

export const isFeedbackEnabled = (): boolean => getFeedbackBaseUrl() !== undefined;

export const feedbackEnvironment = (): FeedbackEnvironment =>
  import.meta.env.DEV ? 'development' : 'production';

/** `feedback.fishball.app`, as What's sent names the service. */
export const feedbackServiceHost = (baseUrl: string): string => new URL(baseUrl).host;
