import {
  DEFAULT_FEEDBACK_BASE_URL,
  type SubmitFeedbackFailureReason,
  type SubmitFeedbackRequest,
  type SubmitFeedbackResult,
} from './constants';

const DEFAULT_TIMEOUT_MS = 15_000;

const STATUS_TO_REASON: Record<number, SubmitFeedbackFailureReason> = {
  400: 'invalid',
  404: 'not_found',
  409: 'conflict',
  413: 'invalid',
  422: 'invalid',
  429: 'rate_limited',
};

const readErrorBody = async (
  response: Response,
): Promise<{ readonly message: string; readonly retryAfterSeconds?: number }> => {
  const fallback = `Request failed with status ${response.status}.`;
  try {
    const raw: unknown = await response.json();
    if (typeof raw !== 'object' || raw === null) return { message: fallback };
    const record = raw as Record<string, unknown>;
    const message =
      typeof record.message === 'string' && record.message.trim().length > 0
        ? record.message
        : fallback;
    const retryAfterSeconds =
      typeof record.retryAfterSeconds === 'number' && Number.isFinite(record.retryAfterSeconds)
        ? Math.max(1, Math.ceil(record.retryAfterSeconds))
        : undefined;
    return { message, ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) };
  } catch {
    return { message: fallback };
  }
};

export const createIdempotencyKey = (): string => {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
};

export const submitFeedback = async ({
  baseUrl = DEFAULT_FEEDBACK_BASE_URL,
  app,
  payload,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  fetchImpl = globalThis.fetch,
}: {
  readonly baseUrl?: string;
  readonly app: string;
  readonly payload: SubmitFeedbackRequest;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof globalThis.fetch;
}): Promise<SubmitFeedbackResult> => {
  const normalizedBase = baseUrl.replace(/\/+$/u, '');
  const endpoint = `${normalizedBase}/api/v1/apps/${encodeURIComponent(app)}/feedback`;
  const controller = new AbortController();
  let hasTimedOut = false;

  const onCallerAbort = () => controller.abort();
  if (signal !== undefined) {
    if (signal.aborted) {
      return { ok: false, reason: 'network', message: 'Submission was cancelled.' };
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    hasTimedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (response.ok) {
      const body: unknown = await response.json();
      if (
        typeof body === 'object' &&
        body !== null &&
        typeof (body as Record<string, unknown>).id === 'string'
      ) {
        const record = body as Record<string, unknown>;
        return {
          ok: true,
          id: record.id as string,
          isDuplicate: record.isDuplicate === true,
        };
      }
      return {
        ok: false,
        reason: 'server',
        message: 'Unexpected response from feedback service.',
      };
    }

    const reason = STATUS_TO_REASON[response.status] ?? 'server';
    const parsed = await readErrorBody(response);
    return {
      ok: false,
      reason,
      message: parsed.message,
      ...(parsed.retryAfterSeconds !== undefined && {
        retryAfterSeconds: parsed.retryAfterSeconds,
      }),
    };
  } catch {
    if (hasTimedOut) {
      return {
        ok: false,
        reason: 'timeout',
        message: 'Sending took too long. Check your connection and try again.',
      };
    }
    return {
      ok: false,
      reason: 'network',
      message: 'Could not reach the feedback service. Check your connection and try again.',
    };
  } finally {
    clearTimeout(timer);
    if (signal !== undefined) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
};
