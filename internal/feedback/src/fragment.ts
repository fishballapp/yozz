import {
  APP_BUILD_PATTERN,
  APP_VERSION_PATTERN,
  DEFAULT_FEEDBACK_BASE_URL,
  DISTINCT_ID_PATTERN,
  FEEDBACK_ENVIRONMENTS,
  FEEDBACK_KINDS,
  FEEDBACK_PLANS,
  FEEDBACK_PLATFORMS,
  type FeedbackEnvironment,
  type FeedbackKind,
  type FeedbackPlan,
  type FeedbackPlatform,
  LOCALE_PATTERN,
  MAX_EMAIL_LENGTH,
  MAX_MESSAGE_LENGTH,
  MAX_NAME_LENGTH,
  normalizeFeedbackName,
  OS_VERSION_PATTERN,
  OTA_CHANNEL_PATTERN,
  OTA_RUNTIME_VERSION_PATTERN,
  OTA_UPDATE_ID_PATTERN,
  type ReturnUrlPlatform,
  type ReturnUrls,
  SCREEN_PATTERN,
} from './constants';

const FRAGMENT_PREFIX = 'v1.';
const MAX_FRAGMENT_CHARS = 32_768;

export type FeedbackFragmentPayload = {
  readonly kind?: FeedbackKind;
  readonly message?: string;
  readonly name?: string;
  readonly email?: string;
  readonly distinctId?: string;
  readonly appVersion?: string;
  readonly appBuild?: string;
  readonly otaUpdateId?: string;
  readonly otaRuntimeVersion?: string;
  readonly otaChannel?: string;
  readonly otaIsEmbedded?: boolean;
  readonly platform?: FeedbackPlatform;
  readonly osVersion?: string;
  readonly locale?: string;
  readonly screen?: string;
  readonly environment?: FeedbackEnvironment;
  readonly plan?: FeedbackPlan;
  readonly isFromApp?: boolean;
};

type WireFragmentPayload = {
  k?: FeedbackKind;
  m?: string;
  n?: string;
  e?: string;
  ph?: string;
  v?: string;
  b?: string;
  ou?: string;
  orv?: string;
  oc?: string;
  oe?: 0 | 1;
  p?: FeedbackPlatform;
  ov?: string;
  l?: string;
  s?: string;
  env?: FeedbackEnvironment;
  pl?: FeedbackPlan;
  f?: 1;
};

const encodeBase64Url = (input: string): string => {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
};

const decodeBase64Url = (encoded: string): string | null => {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const remainder = encoded.length % 4;
  if (remainder === 1) return null;
  const padded = encoded
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(encoded.length + ((4 - remainder) % 4), '=');
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
};

const isMemberOf = <const Values extends readonly string[]>(
  values: Values,
  candidate: unknown,
): candidate is Values[number] => typeof candidate === 'string' && values.includes(candidate);

const readPatternString = (candidate: unknown, pattern: RegExp): string | undefined =>
  typeof candidate === 'string' && pattern.test(candidate) ? candidate : undefined;

const readOtaUpdateId = (candidate: unknown): string | undefined =>
  readPatternString(candidate, OTA_UPDATE_ID_PATTERN)?.toLowerCase();

const sliceUtf16CodePointSafe = (value: string, maxLength: number): string => {
  if (value.length <= maxLength) return value;
  const sliced = value.slice(0, maxLength);
  const lastCodeUnit = sliced.charCodeAt(sliced.length - 1);
  // Drop a lone trailing high surrogate so truncation never creates invalid UTF-16.
  const withoutLoneSurrogate =
    lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? sliced.slice(0, -1) : sliced;
  return withoutLoneSurrogate.trimEnd();
};

const readName = (candidate: unknown): string | undefined => {
  if (typeof candidate !== 'string') return undefined;
  const normalized = normalizeFeedbackName(candidate);
  if (normalized === undefined) return undefined;
  const capped = sliceUtf16CodePointSafe(normalized, MAX_NAME_LENGTH);
  return capped.length === 0 ? undefined : capped;
};

const serializeWireFragment = (payload: FeedbackFragmentPayload): WireFragmentPayload => {
  const wire: WireFragmentPayload = {};
  if (payload.kind !== undefined) wire.k = payload.kind;
  if (payload.message !== undefined && payload.message.length > 0) {
    wire.m = payload.message.slice(0, MAX_MESSAGE_LENGTH);
  }
  const name = readName(payload.name);
  if (name !== undefined) wire.n = name;
  if (payload.email !== undefined && payload.email.trim().length > 0) {
    wire.e = payload.email.trim().slice(0, MAX_EMAIL_LENGTH);
  }
  if (payload.distinctId !== undefined && DISTINCT_ID_PATTERN.test(payload.distinctId)) {
    wire.ph = payload.distinctId;
  }
  if (payload.appVersion !== undefined && APP_VERSION_PATTERN.test(payload.appVersion)) {
    wire.v = payload.appVersion;
  }
  if (payload.appBuild !== undefined && APP_BUILD_PATTERN.test(payload.appBuild)) {
    wire.b = payload.appBuild;
  }
  const otaUpdateId = readOtaUpdateId(payload.otaUpdateId);
  if (otaUpdateId !== undefined) wire.ou = otaUpdateId;
  if (
    payload.otaRuntimeVersion !== undefined &&
    OTA_RUNTIME_VERSION_PATTERN.test(payload.otaRuntimeVersion)
  ) {
    wire.orv = payload.otaRuntimeVersion;
  }
  if (payload.otaChannel !== undefined && OTA_CHANNEL_PATTERN.test(payload.otaChannel)) {
    wire.oc = payload.otaChannel;
  }
  if (payload.otaIsEmbedded !== undefined) wire.oe = payload.otaIsEmbedded ? 1 : 0;
  if (payload.platform !== undefined) wire.p = payload.platform;
  if (payload.osVersion !== undefined && OS_VERSION_PATTERN.test(payload.osVersion)) {
    wire.ov = payload.osVersion;
  }
  if (payload.locale !== undefined && LOCALE_PATTERN.test(payload.locale)) {
    wire.l = payload.locale;
  }
  if (payload.screen !== undefined && SCREEN_PATTERN.test(payload.screen)) {
    wire.s = payload.screen;
  }
  if (payload.environment !== undefined) wire.env = payload.environment;
  if (payload.plan !== undefined) wire.pl = payload.plan;
  if (payload.isFromApp === true) wire.f = 1;
  return wire;
};

/**
 * Encodes optional draft and metadata into a versioned base64url URL fragment (`v1.<b64url>`).
 * Returns an empty string when there are no fields to carry over.
 */
export const encodeFeedbackFragment = (payload: FeedbackFragmentPayload): string => {
  const wire = serializeWireFragment(payload);
  if (Object.keys(wire).length === 0) return '';
  return `${FRAGMENT_PREFIX}${encodeBase64Url(JSON.stringify(wire))}`;
};

/**
 * Parses a versioned feedback URL fragment (`#v1.<b64url>` or `v1.<b64url>`). Silently drops
 * invalid fields and returns `null` when missing, malformed, oversized, or using an unknown tag.
 */
export const parseFeedbackFragment = (rawHash: string): FeedbackFragmentPayload | null => {
  const trimmed = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (trimmed.length === 0 || trimmed.length > MAX_FRAGMENT_CHARS) return null;
  if (!trimmed.startsWith(FRAGMENT_PREFIX)) return null;
  const decoded = decodeBase64Url(trimmed.slice(FRAGMENT_PREFIX.length));
  if (decoded === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;

  const kind = isMemberOf(FEEDBACK_KINDS, record.k) ? record.k : undefined;
  const message =
    typeof record.m === 'string' && record.m.length > 0
      ? record.m.slice(0, MAX_MESSAGE_LENGTH)
      : undefined;
  const name = readName(record.n);
  const email =
    typeof record.e === 'string' && record.e.trim().length > 0
      ? record.e.trim().slice(0, MAX_EMAIL_LENGTH)
      : undefined;
  const distinctId = readPatternString(record.ph, DISTINCT_ID_PATTERN);
  const appVersion = readPatternString(record.v, APP_VERSION_PATTERN);
  const appBuild = readPatternString(record.b, APP_BUILD_PATTERN);
  const otaUpdateId = readOtaUpdateId(record.ou);
  const otaRuntimeVersion = readPatternString(record.orv, OTA_RUNTIME_VERSION_PATTERN);
  const otaChannel = readPatternString(record.oc, OTA_CHANNEL_PATTERN);
  const hasOtaIsEmbedded = record.oe === 0 || record.oe === 1;
  const platform = isMemberOf(FEEDBACK_PLATFORMS, record.p) ? record.p : undefined;
  const osVersion = readPatternString(record.ov, OS_VERSION_PATTERN);
  const locale = readPatternString(record.l, LOCALE_PATTERN);
  const screen = readPatternString(record.s, SCREEN_PATTERN);
  const environment = isMemberOf(FEEDBACK_ENVIRONMENTS, record.env) ? record.env : undefined;
  const plan = isMemberOf(FEEDBACK_PLANS, record.pl) ? record.pl : undefined;
  const isFromApp = record.f === 1 ? true : undefined;

  const result: FeedbackFragmentPayload = {
    ...(kind !== undefined && { kind }),
    ...(message !== undefined && { message }),
    ...(name !== undefined && { name }),
    ...(email !== undefined && { email }),
    ...(distinctId !== undefined && { distinctId }),
    ...(appVersion !== undefined && { appVersion }),
    ...(appBuild !== undefined && { appBuild }),
    ...(otaUpdateId !== undefined && { otaUpdateId }),
    ...(otaRuntimeVersion !== undefined && { otaRuntimeVersion }),
    ...(otaChannel !== undefined && { otaChannel }),
    ...(hasOtaIsEmbedded && { otaIsEmbedded: record.oe === 1 }),
    ...(platform !== undefined && { platform }),
    ...(osVersion !== undefined && { osVersion }),
    ...(locale !== undefined && { locale }),
    ...(screen !== undefined && { screen }),
    ...(environment !== undefined && { environment }),
    ...(plan !== undefined && { plan }),
    ...(isFromApp !== undefined && { isFromApp }),
  };

  return Object.keys(result).length === 0 ? null : result;
};

/**
 * Builds the hosted web form URL for an app, keeping draft text, optional name and email, and
 * diagnostic metadata inside the `#fragment` so they stay out of HTTP GET logs and Referer headers.
 */
export const buildFeedbackWebUrl = ({
  baseUrl = DEFAULT_FEEDBACK_BASE_URL,
  app,
  fragment,
}: {
  readonly baseUrl?: string;
  readonly app: string;
  readonly fragment?: FeedbackFragmentPayload;
}): string => {
  const normalizedBase = baseUrl.replace(/\/+$/u, '');
  const pathUrl = `${normalizedBase}/${encodeURIComponent(app)}`;
  if (fragment === undefined) return pathUrl;
  const encoded = encodeFeedbackFragment(fragment);
  return encoded.length === 0 ? pathUrl : `${pathUrl}#${encoded}`;
};

export const detectReturnPlatform = (userAgent: string): ReturnUrlPlatform => {
  if (/android/i.test(userAgent)) return 'android';
  if (/iphone|ipad|ipod/i.test(userAgent)) return 'ios';
  if (/macintosh|mac os x/i.test(userAgent)) return 'macos';
  return 'web';
};

const PLATFORM_HINT_TO_RETURN: Partial<Record<FeedbackPlatform, ReturnUrlPlatform>> = {
  ios: 'ios',
  android: 'android',
  macos: 'macos',
  web: 'web',
};

export const pickReturnUrl = ({
  returnUrls,
  platformHint,
  userAgent,
}: {
  readonly returnUrls: ReturnUrls;
  readonly platformHint?: FeedbackPlatform;
  readonly userAgent: string;
}): { readonly url: string; readonly platform: ReturnUrlPlatform } | null => {
  const hintedPlatform =
    platformHint === undefined ? undefined : PLATFORM_HINT_TO_RETURN[platformHint];
  const detectedPlatform = hintedPlatform ?? detectReturnPlatform(userAgent);
  const direct = returnUrls[detectedPlatform];
  if (direct !== undefined && direct.length > 0) {
    return { url: direct, platform: detectedPlatform };
  }
  if (returnUrls.web !== undefined && returnUrls.web.length > 0) {
    return { url: returnUrls.web, platform: 'web' };
  }
  return null;
};
