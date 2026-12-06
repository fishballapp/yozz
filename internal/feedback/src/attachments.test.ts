import { describe, expect, it } from 'vitest';
import {
  isUploadedAttachment,
  planAttachmentSelection,
  type UploadAttachmentFailure,
  type UploadAttachmentOutcome,
  type UploadXhr,
  uploadAttachment,
} from './attachments';

const MB = 1024 * 1024;

/** A file-like value reporting `size` without allocating it. */
const fileOf = (name: string, type: string, size: number) => ({ name, type, size });

const plan = (files: ReturnType<typeof fileOf>[], attachedCount = 0, attachedBytes = 0) =>
  planAttachmentSelection({ files, attachedCount, attachedBytes });

const NOTHING_REJECTED = {
  unsupported: [],
  empty: [],
  tooLarge: [],
  overCount: 0,
  overTotal: [],
};

describe('planAttachmentSelection', () => {
  it('accepts supported files, including a HEIC or .log the OS gave no type', () => {
    const png = fileOf('shot.png', 'image/png', MB);
    const heic = fileOf('photo.HEIC', '', MB);
    const log = fileOf('crash.log', '', 10);

    expect(plan([png, heic, log], 2, 5 * MB)).toEqual({
      ...NOTHING_REJECTED,
      accepted: [png, heic, log],
      freeSlots: 8,
      remainingBytes: 100 * MB - 5 * MB - 2 * MB - 10,
    });
  });

  it('sorts each rejected file under the first rule it breaks', () => {
    const zip = fileOf('a.zip', 'application/zip', 0);
    const empty = fileOf('empty.txt', 'text/plain', 0);
    const huge = fileOf('huge.mp4', 'video/mp4', 25 * MB + 1);
    const limit = fileOf('limit.mp4', 'video/mp4', 25 * MB);

    expect(plan([zip, empty, huge, limit])).toEqual({
      ...NOTHING_REJECTED,
      accepted: [limit],
      unsupported: [zip],
      empty: [empty],
      tooLarge: [huge],
      freeSlots: 10,
      remainingBytes: 75 * MB,
    });
  });

  it('counts the files past the free slots, keeping the first ones picked', () => {
    const files = ['0', '1', '2'].map(name => fileOf(`${name}.png`, 'image/png', 1));

    expect(plan(files, 8)).toMatchObject({ accepted: files.slice(0, 2), overCount: 1 });
    expect(plan(files, 7)).toMatchObject({ accepted: files, overCount: 0 });
    expect(plan(files, 12)).toMatchObject({ accepted: [], overCount: 3, freeSlots: 0 });
  });

  it('skips files that would cross the 100 MB total and still takes smaller ones after', () => {
    const big = fileOf('a.mp4', 'video/mp4', 8 * MB);
    const tooBig = fileOf('b.mp4', 'video/mp4', 8 * MB);
    const small = fileOf('c.png', 'image/png', MB);

    expect(plan([big, tooBig, small], 4, 90 * MB)).toEqual({
      ...NOTHING_REJECTED,
      accepted: [big, small],
      overTotal: [tooBig],
      freeSlots: 6,
      remainingBytes: MB,
    });
  });
});

const ATTACHMENT = {
  id: 'a'.repeat(32),
  contentType: 'image/png',
  byteSize: 2000,
  originalFilename: 'shot.png',
  expiresAt: 1_781_000_000_000,
};

describe('isUploadedAttachment', () => {
  it('accepts the shape the upload route answers with', () => {
    expect(isUploadedAttachment(ATTACHMENT)).toBe(true);
  });

  it.each([
    ['a non-object', 'nope'],
    ['an id that is not 32 hex chars', { ...ATTACHMENT, id: 'A'.repeat(32) }],
    ['a type the service never stores', { ...ATTACHMENT, contentType: 'text/html' }],
    ['a zero byte size', { ...ATTACHMENT, byteSize: 0 }],
    ['a fractional byte size', { ...ATTACHMENT, byteSize: 1.5 }],
    ['an over-long filename', { ...ATTACHMENT, originalFilename: 'a'.repeat(256) }],
    ['a missing expiry', { ...ATTACHMENT, expiresAt: undefined }],
    ['an unsafe expiry', { ...ATTACHMENT, expiresAt: 2 ** 53 }],
  ])('rejects %s', (_, value) => {
    expect(isUploadedAttachment(value)).toBe(false);
  });
});

/** The XMLHttpRequest `uploadAttachment` drives, scripted by each test. */
class ScriptedXhr implements UploadXhr {
  readonly sent: { method?: string; url?: string; body?: unknown } = {};
  readonly requestHeaders: Record<string, string> = {};
  readonly upload: UploadXhr['upload'] = { onprogress: null };
  status = 0;
  responseText = '';
  responseHeaders: Record<string, string> = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;

  open(method: string, url: string) {
    Object.assign(this.sent, { method, url });
  }
  setRequestHeader(name: string, value: string) {
    this.requestHeaders[name] = value;
  }
  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }
  send(body: Blob) {
    this.sent.body = body;
  }
  abort() {
    this.onabort?.();
  }
  respond(status: number, body: string, headers: Record<string, string> = {}) {
    this.status = status;
    this.responseText = body;
    this.responseHeaders = headers;
    this.onload?.();
  }
}

const startUpload = ({
  baseUrl,
  name = 'shot.png',
  type = 'image/png',
}: {
  readonly baseUrl?: string;
  readonly name?: string;
  readonly type?: string;
} = {}) => {
  const xhr = new ScriptedXhr();
  const progress: (number | undefined)[] = [];
  const file = new File(['bytes'], name, { type });
  const { outcome, abort } = uploadAttachment({
    ...(baseUrl !== undefined && { baseUrl }),
    app: 'task shuffle',
    file,
    onProgress: percent => progress.push(percent),
    createXhr: () => xhr,
  });
  return { xhr, file, progress, outcome, abort };
};

const failedWith = (failure: UploadAttachmentFailure): UploadAttachmentOutcome => ({
  kind: 'failed',
  failure,
});

describe('uploadAttachment', () => {
  it('posts the file to the hosted service with its type and an encoded filename', () => {
    const { xhr, file } = startUpload({ name: '截圖 🐟.png' });

    expect(xhr.sent).toEqual({
      method: 'POST',
      url: 'https://feedback.fishball.app/api/v1/apps/task%20shuffle/uploads',
      body: file,
    });
    expect(xhr.requestHeaders).toEqual({
      'Content-Type': 'image/png',
      'X-Filename': '%E6%88%AA%E5%9C%96%20%F0%9F%90%9F.png',
    });
  });

  it('drops trailing slashes from the base URL and sends octet-stream for an untyped file', () => {
    const { xhr } = startUpload({ baseUrl: 'http://localhost:5185//', name: 'a.heic', type: '' });

    expect(xhr.sent.url).toBe('http://localhost:5185/api/v1/apps/task%20shuffle/uploads');
    expect(xhr.requestHeaders['Content-Type']).toBe('application/octet-stream');
  });

  it('reports progress as a whole percent, or undefined when the length is unknown', () => {
    const { xhr, progress } = startUpload();
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 3 });
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 5, total: 0 });

    expect(progress).toEqual([33, undefined]);
  });

  it('resolves the uploaded attachment on 201', async () => {
    const { xhr, outcome } = startUpload();
    xhr.respond(201, JSON.stringify(ATTACHMENT));

    expect(await outcome).toEqual({ kind: 'uploaded', attachment: ATTACHMENT });
  });

  it('treats a 201 whose body is not an attachment as a server failure', async () => {
    const { xhr, outcome } = startUpload();
    xhr.respond(201, '<html>proxy page</html>');

    expect(await outcome).toEqual(failedWith({ kind: 'server' }));
  });

  it.each([
    [413, { kind: 'too_large' }],
    [415, { kind: 'unsupported' }],
    [403, { kind: 'server' }],
    [404, { kind: 'server' }],
    [500, { kind: 'server' }],
  ] as const)('maps HTTP %i to its failure', async (status, failure) => {
    const { xhr, outcome } = startUpload();
    xhr.respond(status, '{"code":"x","message":"y"}');

    expect(await outcome).toEqual(failedWith(failure));
  });

  it('reads a 429 retry delay from Retry-After first', async () => {
    const { xhr, outcome } = startUpload();
    xhr.respond(429, '{"retryAfterSeconds":3600}', { 'retry-after': '60' });

    expect(await outcome).toEqual(failedWith({ kind: 'rate_limited', retryAfterSeconds: 60 }));
  });

  it('falls back to the body retry delay when Retry-After is unreadable', async () => {
    const { xhr, outcome } = startUpload();
    xhr.respond(429, '{"code":"RateLimitedError","retryAfterSeconds":3600}');

    expect(await outcome).toEqual(failedWith({ kind: 'rate_limited', retryAfterSeconds: 3600 }));
  });

  it('leaves the retry delay unknown when a 429 has neither header nor JSON body', async () => {
    const { xhr, outcome } = startUpload();
    xhr.respond(429, 'Too Many Requests');

    expect(await outcome).toEqual(
      failedWith({ kind: 'rate_limited', retryAfterSeconds: undefined }),
    );
  });

  it('reports a network failure on error and on timeout', async () => {
    const errored = startUpload();
    errored.xhr.onerror?.();
    const timedOut = startUpload();
    timedOut.xhr.ontimeout?.();

    expect(await errored.outcome).toEqual(failedWith({ kind: 'network' }));
    expect(await timedOut.outcome).toEqual(failedWith({ kind: 'network' }));
  });

  it('resolves aborted when the caller aborts', async () => {
    const { outcome, abort } = startUpload();
    abort();

    expect(await outcome).toEqual({ kind: 'aborted' });
  });

  it('turns a synchronous send() throw into a network failure', async () => {
    const throwingXhr = new ScriptedXhr();
    throwingXhr.send = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    const { outcome } = uploadAttachment({
      app: 'taskshuffle',
      file: new File(['bytes'], 'shot.png', { type: 'image/png' }),
      onProgress: () => {},
      createXhr: () => throwingXhr,
    });

    expect(await outcome).toEqual(failedWith({ kind: 'network' }));
  });
});
