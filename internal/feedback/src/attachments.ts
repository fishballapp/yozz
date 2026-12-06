import {
  ALLOWED_ATTACHMENT_MIMES,
  type AllowedAttachmentMime,
  ATTACHMENT_ID_PATTERN,
  DEFAULT_FEEDBACK_BASE_URL,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_SUBMISSION,
  MAX_FILENAME_LENGTH,
  MAX_TOTAL_ATTACHMENT_BYTES,
  type UploadedAttachment,
} from './constants';

/** Picker filters can't name a type the OS doesn't know (HEIC, a `.log`); the server sniffs those. */
export const SUPPORTED_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'heic',
  'heif',
  'mov',
  'log',
  'txt',
]);

/** The local images a browser can draw as a thumbnail before upload (HEIC is not one). */
export const PREVIEWABLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const isAllowedAttachmentMime = (candidate: unknown): candidate is AllowedAttachmentMime =>
  typeof candidate === 'string' &&
  (ALLOWED_ATTACHMENT_MIMES as readonly string[]).includes(candidate);

export const isSupportedAttachmentFile = ({
  name,
  type,
}: {
  readonly name: string;
  readonly type: string;
}): boolean => {
  if (isAllowedAttachmentMime(type)) return true;
  const extension = name.split('.').at(-1)?.toLowerCase();
  return extension !== undefined && SUPPORTED_ATTACHMENT_EXTENSIONS.has(extension);
};

export const isPreviewableImage = ({ type }: { readonly type: string }): boolean =>
  PREVIEWABLE_IMAGE_TYPES.has(type);

type AttachmentCandidate = { readonly name: string; readonly type: string; readonly size: number };

/** What a new pick or drop adds, and every reason the rest was turned away, for each app to word. */
export type AttachmentSelectionPlan<Candidate extends AttachmentCandidate = File> = {
  readonly accepted: readonly Candidate[];
  readonly unsupported: readonly Candidate[];
  readonly empty: readonly Candidate[];
  readonly tooLarge: readonly Candidate[];
  /** How many supported, sized files did not fit in the free slots. */
  readonly overCount: number;
  readonly freeSlots: number;
  readonly overTotal: readonly Candidate[];
  /** Bytes still free under the total limit once `accepted` is added. */
  readonly remainingBytes: number;
};

/**
 * Checks a pick against the limits in the order a person can act on: wrong type, empty, too big,
 * too many, then over the total. Every limit is enforced in bytes.
 */
export const planAttachmentSelection = <Candidate extends AttachmentCandidate>({
  files,
  attachedCount,
  attachedBytes,
}: {
  readonly files: readonly Candidate[];
  readonly attachedCount: number;
  readonly attachedBytes: number;
}): AttachmentSelectionPlan<Candidate> => {
  const unsupported = files.filter(file => !isSupportedAttachmentFile(file));
  const supported = files.filter(file => isSupportedAttachmentFile(file));
  const empty = supported.filter(file => file.size === 0);
  const tooLarge = supported.filter(file => file.size > MAX_ATTACHMENT_BYTES);
  const sized = supported.filter(file => file.size > 0 && file.size <= MAX_ATTACHMENT_BYTES);

  const freeSlots = Math.max(0, MAX_ATTACHMENTS_PER_SUBMISSION - attachedCount);
  const withinCount = sized.slice(0, freeSlots);

  const { accepted, overTotal, bytes } = withinCount.reduce<{
    readonly accepted: readonly Candidate[];
    readonly overTotal: readonly Candidate[];
    readonly bytes: number;
  }>(
    (plan, file) =>
      plan.bytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES
        ? { ...plan, overTotal: [...plan.overTotal, file] }
        : { ...plan, accepted: [...plan.accepted, file], bytes: plan.bytes + file.size },
    { accepted: [], overTotal: [], bytes: attachedBytes },
  );

  return {
    accepted,
    unsupported,
    empty,
    tooLarge,
    overCount: sized.length - withinCount.length,
    freeSlots,
    overTotal,
    remainingBytes: Math.max(0, MAX_TOTAL_ATTACHMENT_BYTES - bytes),
  };
};

/**
 * Whether a value is an upload response the service would send. Hand-written so this package
 * stays dependency-free; it mirrors `UploadedAttachmentSchema` in `@fishball-feedback/api`.
 */
export const isUploadedAttachment = (value: unknown): value is UploadedAttachment => {
  if (typeof value !== 'object' || value === null) return false;
  const { id, contentType, byteSize, originalFilename, expiresAt } = value as Record<
    string,
    unknown
  >;
  return (
    typeof id === 'string' &&
    ATTACHMENT_ID_PATTERN.test(id) &&
    isAllowedAttachmentMime(contentType) &&
    typeof byteSize === 'number' &&
    Number.isSafeInteger(byteSize) &&
    byteSize >= 1 &&
    typeof originalFilename === 'string' &&
    originalFilename.length <= MAX_FILENAME_LENGTH &&
    Number.isSafeInteger(expiresAt)
  );
};

/** Why an upload stopped, as far as the person can act on it. */
export type UploadAttachmentFailure =
  | { readonly kind: 'network' }
  | { readonly kind: 'server' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number | undefined };

export type UploadAttachmentOutcome =
  | { readonly kind: 'uploaded'; readonly attachment: UploadedAttachment }
  | { readonly kind: 'failed'; readonly failure: UploadAttachmentFailure }
  | { readonly kind: 'aborted' };

/**
 * The part of `XMLHttpRequest` an upload drives, declared here so consumers compiled without DOM
 * types (the Worker, the CLI) still type-check this package.
 */
export type UploadXhr = {
  readonly upload: {
    onprogress:
      | ((event: {
          readonly lengthComputable: boolean;
          readonly loaded: number;
          readonly total: number;
        }) => void)
      | null;
  };
  readonly status: number;
  readonly responseText: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  ontimeout: (() => void) | null;
  onabort: (() => void) | null;
  open: (method: string, url: string) => void;
  setRequestHeader: (name: string, value: string) => void;
  getResponseHeader: (name: string) => string | null;
  send: (body: Blob) => void;
  abort: () => void;
};

/** The browser's own XMLHttpRequest, found at call time since the type isn't declared here. */
const createBrowserXhr = (): UploadXhr => {
  const { XMLHttpRequest: BrowserXhr } = globalThis as unknown as {
    readonly XMLHttpRequest: new () => UploadXhr;
  };
  return new BrowserXhr();
};

const STATUS_FAILURES: Partial<Record<number, 'too_large' | 'unsupported' | 'rate_limited'>> = {
  413: 'too_large',
  415: 'unsupported',
  429: 'rate_limited',
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const asRetryAfterSeconds = (candidate: unknown): number | undefined =>
  typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0
    ? Math.ceil(candidate)
    : undefined;

/** The `Retry-After` header, or the error body's `retryAfterSeconds` when the header is unreadable. */
const retryAfterOf = (request: UploadXhr): number | undefined => {
  const header = request.getResponseHeader('Retry-After');
  const fromHeader = header === null ? undefined : asRetryAfterSeconds(Number(header));
  if (fromHeader !== undefined) return fromHeader;
  const body = parseJson(request.responseText);
  if (typeof body !== 'object' || body === null) return undefined;
  return asRetryAfterSeconds((body as Record<string, unknown>).retryAfterSeconds);
};

const outcomeOf = (request: UploadXhr): UploadAttachmentOutcome => {
  if (request.status === 201) {
    const body = parseJson(request.responseText);
    return isUploadedAttachment(body)
      ? { kind: 'uploaded', attachment: body }
      : { kind: 'failed', failure: { kind: 'server' } };
  }
  const kind = STATUS_FAILURES[request.status] ?? 'server';
  if (kind === 'rate_limited') {
    return { kind: 'failed', failure: { kind, retryAfterSeconds: retryAfterOf(request) } };
  }
  return { kind: 'failed', failure: { kind } };
};

/**
 * Streams one file to an app's upload route. XMLHttpRequest, not fetch: only it reports upload
 * progress. The filename travels percent-encoded, since a header can't carry CJK or emoji.
 */
export const uploadAttachment = ({
  baseUrl = DEFAULT_FEEDBACK_BASE_URL,
  app,
  file,
  onProgress,
  createXhr = createBrowserXhr,
}: {
  readonly baseUrl?: string;
  readonly app: string;
  readonly file: File;
  readonly onProgress: (percent: number | undefined) => void;
  readonly createXhr?: () => UploadXhr;
}): { readonly outcome: Promise<UploadAttachmentOutcome>; readonly abort: () => void } => {
  const normalizedBase = baseUrl.replace(/\/+$/u, '');
  const request = createXhr();
  const { promise, resolve } = Promise.withResolvers<UploadAttachmentOutcome>();

  try {
    request.open('POST', `${normalizedBase}/api/v1/apps/${encodeURIComponent(app)}/uploads`);
    request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    request.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    request.upload.onprogress = ({ lengthComputable, loaded, total }) =>
      onProgress(lengthComputable && total > 0 ? Math.round((loaded / total) * 100) : undefined);
    request.onload = () => resolve(outcomeOf(request));
    request.onerror = () => resolve({ kind: 'failed', failure: { kind: 'network' } });
    request.ontimeout = () => resolve({ kind: 'failed', failure: { kind: 'network' } });
    request.onabort = () => resolve({ kind: 'aborted' });
    request.send(file);
  } catch {
    resolve({ kind: 'failed', failure: { kind: 'network' } });
  }

  return { outcome: promise, abort: () => request.abort() };
};
