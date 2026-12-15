/**
 * The marketing analytics, read by the counted pages (landing, blog and comparisons).
 * public/_headers names the ingest host in `connect-src` for those pages and no other (DECISIONS.md, "The blog at /blog").
 */

// Public key of YOZZ's own PostHog "web" project (docs/marketing-stack.md, Analytics); safe to
// commit. The build stops while this is not a project key (src/layouts/Counted.astro).
export const POSTHOG_API_KEY: string = 'phc_mCUyqjkzAuKvWke9BqMyDJcGd2x4ohShr9txW7YpnDag';

// PostHog's EU ingest host, where the project lives. public/_headers lists it in connect-src.
export const POSTHOG_HOST = 'https://eu.i.posthog.com';

// `yozz.app/?cookie-settings` is the landing page with the cookie banner open, where anyone can
// change their choice. The privacy policy links it.
export const COOKIE_SETTINGS_PARAM = 'cookie-settings';
