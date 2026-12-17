import type { FeedbackEnvironment } from '@internal/feedback';

export const FEEDBACK_APP_SLUG = 'yozz';
export const FEEDBACK_FALLBACK_EMAIL = 'yo@fishball.app';
export const PRIVACY_POLICY_URL = 'https://yozz.app/privacy';

/** Unset in self-hosted builds so no feedback entry point renders. */
export const getFeedbackBaseUrl = (): string | undefined => {
  const raw: unknown = import.meta.env.VITE_FEEDBACK_URL;
  const url = typeof raw === 'string' ? raw.trim() : '';
  return url !== '' && URL.canParse(url) ? url : undefined;
};
export const isFeedbackEnabled = () => getFeedbackBaseUrl() !== undefined;
export const feedbackEnvironment = (): FeedbackEnvironment =>
  import.meta.env.DEV ? 'development' : 'production';
export const feedbackServiceHost = (baseUrl: string) => new URL(baseUrl).host;
