export const DEFAULT_FEEDBACK_BASE_URL = 'https://feedback.fishball.app';

export const FEEDBACK_KINDS = ['bug', 'idea', 'other'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_PLATFORMS = [
  'ios',
  'android',
  'web',
  'extension',
  'macos',
  'cli',
  'other',
] as const;
export type FeedbackPlatform = (typeof FEEDBACK_PLATFORMS)[number];

export const FEEDBACK_ENVIRONMENTS = ['production', 'preview', 'development'] as const;
export type FeedbackEnvironment = (typeof FEEDBACK_ENVIRONMENTS)[number];

export const FEEDBACK_SOURCES = ['in_app', 'web'] as const;
export type FeedbackSource = (typeof FEEDBACK_SOURCES)[number];

export const FEEDBACK_PLANS = ['free', 'trial', 'pro'] as const;
export type FeedbackPlan = (typeof FEEDBACK_PLANS)[number];

export const FEEDBACK_STATUSES = ['new', 'reviewed', 'done', 'spam'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export const RETURN_URL_PLATFORMS = ['ios', 'android', 'macos', 'web'] as const;
export type ReturnUrlPlatform = (typeof RETURN_URL_PLATFORMS)[number];

// Defined in UTF-16 code units to match React Native TextInput `maxLength` and JS string `.length`.
export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_NAME_LENGTH = 80;
export const MAX_DISPLAY_NAME_LENGTH = 80;
export const MAX_FILENAME_LENGTH = 255;
export const MAX_RETURN_URL_LENGTH = 512;
export const MAX_HONEYPOT_LENGTH = 256;
export const MAX_ATTACHMENTS_PER_SUBMISSION = 10;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const PENDING_ATTACHMENT_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_VIEW_LINK_TTL_SECONDS = 90 * 24 * 60 * 60;
export const MAX_VIEW_LINK_TTL_SECONDS = 365 * 24 * 60 * 60;
export const DEFAULT_RETENTION_DAYS = 365;
export const IP_HASH_RETENTION_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_PREVIEW_LENGTH = 120;
export const MAX_ALLOWED_ORIGINS = 16;
export const MAX_ORIGIN_LENGTH = 256;

export const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const ATTACHMENT_ID_PATTERN = /^[a-f0-9]{32}$/;
export const FEEDBACK_ID_PATTERN = /^fb_[a-f0-9]{24}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
export const APP_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,40}$/;
export const APP_BUILD_PATTERN = /^[A-Za-z0-9._+-]{1,40}$/;
export const OS_VERSION_PATTERN = /^[A-Za-z0-9._ +()-]{1,40}$/;
export const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,4}$/;
export const SCREEN_PATTERN = /^\/[A-Za-z0-9/_[\].-]{0,119}$/;
/** An OTA update's UUID. iOS reports it in uppercase, so it is lowercased where sent and stored. */
export const OTA_UPDATE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** A version, `nativeVersion` (`2.1.0(42)`), `exposdk:` tag, or 40-char fingerprint (excludes `@` and `/`). */
export const OTA_RUNTIME_VERSION_PATTERN = /^[A-Za-z0-9._:()+-]{1,128}$/u;
export const OTA_CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export const DISTINCT_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,128}$/;
export const EMAIL_PATTERN =
  /^[^\s@<>(),;:"\\[\]?&#/%]+@[^\s@<>(),;:"\\[\]?&#/%]+\.[^\s@<>(),;:"\\[\]?&#/%]{2,}$/;
export const POSTHOG_PROJECT_ID_PATTERN = /^[0-9]{1,12}$/;
export const POSTHOG_API_KEY_PATTERN = /^phc_[A-Za-z0-9_-]{8,128}$/;

export const ALLOWED_ATTACHMENT_MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
} as const;

export type AllowedAttachmentMime = keyof typeof ALLOWED_ATTACHMENT_MIME_TO_EXT;

export const ALLOWED_ATTACHMENT_MIMES = Object.keys(
  ALLOWED_ATTACHMENT_MIME_TO_EXT,
) as readonly AllowedAttachmentMime[];

export const ATTACHMENT_ACCEPT_ATTRIBUTE = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'application/pdf',
  'text/plain',
  '.heic',
  '.heif',
  '.mov',
  '.log',
  '.txt',
].join(',');

const CUSTOM_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//;

const hasControlOrWhitespace = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x20 || codeUnit === 0x7f) return true;
  }
  return false;
};

const DISALLOWED_RETURN_SCHEMES = new Set([
  'http',
  'javascript',
  'data',
  'file',
  'vbscript',
  'blob',
  'about',
  'ftp',
  'ws',
  'wss',
  'tel',
  'sms',
  'mailto',
  'intent',
]);

/**
 * Validates an app's configured return URL using an allowlist: `https://` with a hostname, or a
 * non-dangerous custom app scheme (`<scheme>://...`). Rejects `http:`, `javascript:`, `intent:`,
 * `data:`, `file:`, and control/whitespace characters.
 */
export const isSafeReturnUrl = (rawUrl: string): boolean => {
  if (rawUrl.length === 0 || rawUrl.length > MAX_RETURN_URL_LENGTH) return false;
  if (hasControlOrWhitespace(rawUrl)) return false;
  const schemeMatch = CUSTOM_SCHEME_PATTERN.exec(rawUrl);
  if (schemeMatch === null) return false;
  const scheme = schemeMatch[1];
  if (scheme === undefined) return false;
  if (scheme === 'https') {
    if (!URL.canParse(rawUrl)) return false;
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  }
  return !DISALLOWED_RETURN_SCHEMES.has(scheme);
};

/** Plain-http origins a developer's own machine serves, matching the CLI's host pinning. */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1']);

/** A DNS hostname or IPv4 address as a browser serializes it; never a wildcard such as `*.app`. */
const ORIGIN_HOSTNAME_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u;

/**
 * Validates a browser origin an app allows to call its public routes cross-origin: exactly the
 * serialized origin a browser sends in `Origin` (scheme, lowercase host, non-default port; no path,
 * query, credentials, trailing slash or wildcard). `https:`, or `http:` on loopback only.
 */
export const isSafeAllowedOrigin = (rawOrigin: string): boolean => {
  if (rawOrigin.length === 0 || rawOrigin.length > MAX_ORIGIN_LENGTH) return false;
  if (hasControlOrWhitespace(rawOrigin) || !URL.canParse(rawOrigin)) return false;
  const { origin, protocol, hostname } = new URL(rawOrigin);
  if (origin !== rawOrigin || !ORIGIN_HOSTNAME_PATTERN.test(hostname)) return false;
  if (protocol === 'https:') return true;
  return protocol === 'http:' && LOOPBACK_HOSTNAMES.has(hostname);
};

export const isValidFeedbackEmail = (rawEmail: string): boolean => {
  if (rawEmail.length === 0 || rawEmail.length > MAX_EMAIL_LENGTH) return false;
  if (hasControlOrWhitespace(rawEmail) || !EMAIL_PATTERN.test(rawEmail)) return false;
  const atIndex = rawEmail.indexOf('@');
  const local = rawEmail.slice(0, atIndex);
  const domain = rawEmail.slice(atIndex + 1);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  if (tld === undefined || tld.length < 2) return false;
  return labels.every(
    label =>
      label.length > 0 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'),
  );
};

const NAME_BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;
const NAME_SEPARATOR_RUN = /[\s\p{Cc}]+/gu;

/**
 * A submitter's optional name as it is stored: BiDi formatting controls are stripped and
 * whitespace / control-character runs collapse to one space, so a name stays one predictable line
 * in the owner's plain-text email. `undefined` when blank.
 */
export const normalizeFeedbackName = (rawName: string): string | undefined => {
  const normalizedName = rawName
    .replace(NAME_BIDI_CONTROLS, '')
    .replace(NAME_SEPARATOR_RUN, ' ')
    .trim();
  return normalizedName.length === 0 ? undefined : normalizedName;
};

export type ReturnUrls = {
  readonly ios?: string;
  readonly android?: string;
  readonly macos?: string;
  readonly web?: string;
};

export type SubmitFeedbackRequest = {
  readonly message: string;
  readonly source: FeedbackSource;
  readonly environment: FeedbackEnvironment;
  readonly platform: FeedbackPlatform;
  readonly kind?: FeedbackKind;
  readonly name?: string;
  readonly email?: string;
  readonly appVersion?: string;
  readonly appBuild?: string;
  readonly otaUpdateId?: string;
  readonly otaRuntimeVersion?: string;
  readonly otaChannel?: string;
  /** Whether the running JS is the bundle built into the binary rather than a downloaded update. */
  readonly otaIsEmbedded?: boolean;
  readonly osVersion?: string;
  readonly locale?: string;
  readonly screen?: string;
  readonly plan?: FeedbackPlan;
  readonly distinctId?: string;
  readonly attachmentIds?: readonly string[];
  readonly idempotencyKey?: string;
  readonly website?: string;
};

export type SubmitFeedbackResponse = {
  readonly id: string;
  readonly isDuplicate: boolean;
};

export type PublicAppConfig = {
  readonly slug: string;
  readonly displayName: string;
  readonly returnUrls: ReturnUrls;
  readonly limits: {
    readonly maxMessageLength: number;
    readonly maxNameLength: number;
    readonly maxEmailLength: number;
    readonly maxAttachments: number;
    readonly maxAttachmentBytes: number;
    readonly maxTotalAttachmentBytes: number;
    readonly allowedMimeTypes: readonly AllowedAttachmentMime[];
  };
};

export type UploadedAttachment = {
  readonly id: string;
  readonly contentType: AllowedAttachmentMime;
  readonly byteSize: number;
  readonly originalFilename: string;
  readonly expiresAt: number;
};

export type SubmitFeedbackFailureReason =
  | 'invalid'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'server'
  | 'network'
  | 'timeout';

export type SubmitFeedbackResult =
  | { readonly ok: true; readonly id: string; readonly isDuplicate: boolean }
  | {
      readonly ok: false;
      readonly reason: SubmitFeedbackFailureReason;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    };

/**
 * Client-side analytics events for feedback UI flows. Note: `feedback_submitted` is emitted
 * server-side by the Worker in production so in-app and web submissions share one source of truth
 * with zero double-counting. Never send message text, names or email addresses in event properties.
 */
export type FeedbackEvents = {
  feedback_opened: { entry: string };
  feedback_web_handoff: {
    has_message: boolean;
    has_name: boolean;
    has_email: boolean;
    kind: FeedbackKind | 'none';
  };
  // `surface` tells the paywall's sheet from the general one; absent means the general sheet.
  feedback_submit_failed: { reason: SubmitFeedbackFailureReason; surface?: 'sheet' | 'paywall' };
};

// What opened the paywall feedback sheet: a checkout the store reported cancelled, or leaving the
// paywall without buying.
export type PaywallFeedbackTrigger = 'purchase_cancelled' | 'paywall_closed';

export type DefaultPaywallReasonId =
  | 'just_looking'
  | 'free_is_enough'
  | 'price_too_high'
  | 'prefer_one_time'
  | 'missing_feature';

/**
 * Client-side analytics for the paywall feedback sheet, generic over the app's own paywall entry,
 * plan and reason ids. Reason ids, counts and booleans only: never the other reason, note, name or
 * email text.
 */
export type PaywallFeedbackEvents<
  TEntry extends string = string,
  TPlan extends string = string,
  TReasonId extends string = DefaultPaywallReasonId,
> = {
  paywall_feedback_viewed: {
    trigger: PaywallFeedbackTrigger;
    entry: TEntry;
    plan: TPlan | 'none';
    has_trial: boolean;
    prompt_count_this_version: number;
  };
  paywall_feedback_submitted: {
    trigger: PaywallFeedbackTrigger;
    entry: TEntry;
    plan: TPlan | 'none';
    has_trial: boolean;
    reasons: readonly (TReasonId | 'other')[];
    reason_count: number;
    has_other_text: boolean;
    has_note: boolean;
    has_name: boolean;
    has_email: boolean;
  };
  paywall_feedback_dismissed: {
    trigger: PaywallFeedbackTrigger;
    entry: TEntry;
    plan: TPlan | 'none';
    dismiss_method: 'not_now' | 'close';
    had_selection: boolean;
    had_text: boolean;
  };
};
