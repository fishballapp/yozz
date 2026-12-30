// @vitest-environment jsdom
import { Dialog } from '@base-ui/react/dialog';
import { MAX_MESSAGE_LENGTH, type SubmitFeedbackRequest } from '@internal/feedback';
import type { ComposeDraft } from '@yozz.app/mail/compose/draft';
import { formatMailDiagnostic, type MailDiagnostic } from '@yozz.app/mail/diagnostics';
import { act, type ReactNode, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressRail } from '../addresses/AddressRail';
import { Compose } from '../compose/Compose';
import { AuthColumn } from '../vault/AuthColumn';
import { FeedbackDialogOutlet } from './FeedbackDialog';
import { FeedbackProvider, useFeedback } from './FeedbackProvider';
import { ReportProblemLink } from './ReportProblemLink';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SERVICE = 'https://feedback.test';

const vault = vi.hoisted(() => ({
  session: { userId: 'user-1', email: 'me@yozz.test' } as { userId: string; email: string } | null,
}));
const mail = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('../vault/session', () => ({ useVault: () => ({ session: vault.session }) }));
vi.mock('../vault/api-base-url', () => ({
  isApiConfigured: () => true,
  getApiBaseUrl: () => 'http://api.test',
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    state: { matches: [{ routeId: '__root__' }, { routeId: '/_app/settings/new' }] },
  }),
  useSearch: () => ({ compose: 'new' }),
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
  useLocation: ({ select }: { select?: (location: { pathname: string }) => unknown } = {}) =>
    select?.({ pathname: '/m/unified' }),
  Link: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <a href="https://yozz.test" onClick={onClick}>
      {children}
    </a>
  ),
}));

const DRAFT: ComposeDraft = {
  startedAsReply: false,
  identityId: 'me@x.test',
  to: 'you@x.test',
  cc: '',
  bcc: '',
  subject: 'Plans',
  body: 'Hello',
  attachments: [],
};

vi.mock('../store/MailProvider', () => ({
  useComposer: () => ({
    draft: DRAFT,
    seedDraft: () => DRAFT,
    updateDraft: vi.fn(),
    send: mail.send,
    attach: vi.fn(),
    detach: vi.fn(),
    retryUpload: vi.fn(),
    draftConflict: null,
    draftError: null,
    resolveDraftConflict: vi.fn(),
    openSendState: null,
    sendRefusal: null,
    isOpenDraftFrozen: false,
    isOpenSendOver: false,
    sendAgain: vi.fn(),
    backToEditing: vi.fn(),
    finishWithoutCopy: vi.fn(),
    discardDraft: vi.fn(),
  }),
  useMail: () => ({
    threads: [],
    identities: [
      {
        address: 'me@x.test',
        smtp: { host: 'smtp.x.test', port: 465, username: 'me', password: 'pw' },
        imap: { host: 'imap.x.test', port: 993, username: 'me', password: 'pw' },
      },
    ],
    mailboxes: [{ address: 'me@x.test' }],
    areAddressesLoaded: true,
    junkFolders: {},
    ownedAddresses: [],
    drafts: [],
    sentCopyError: null,
    sync: vi.fn(),
    readStoredFile: async () => null,
    watchSession: () => () => true,
  }),
}));

/** An upload's XMLHttpRequest, answered by the test. */
class FakeXhr {
  readonly upload: {
    onprogress:
      | ((event: { lengthComputable: boolean; loaded: number; total: number }) => void)
      | null;
  } = { onprogress: null };
  status = 0;
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  isAborted = false;
  body: Blob | undefined;
  open() {}
  setRequestHeader() {}
  getResponseHeader() {
    return null;
  }
  send(body: Blob) {
    this.body = body;
    uploads.push(this);
  }
  abort() {
    this.isAborted = true;
    this.onabort?.();
  }
}

const uploads: FakeXhr[] = [];
const posts: {
  body: SubmitFeedbackRequest;
  signal: AbortSignal;
  resolve: (response: Response) => void;
  reject: (reason: unknown) => void;
}[] = [];
const made: string[] = [];
const revoked: string[] = [];
const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vault.session = { userId: 'user-1', email: 'me@yozz.test' };
  uploads.length = 0;
  posts.length = 0;
  made.length = 0;
  revoked.length = 0;
  vi.stubEnv('VITE_FEEDBACK_URL', SERVICE);
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      const signal = init.signal ?? new AbortController().signal;
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      posts.push({ body: JSON.parse(String(init.body)), signal, resolve, reject });
      return promise;
    }),
  );
  // jsdom has no matchMedia: a phone-width window, where the composer is never docked.
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  URL.createObjectURL = () => {
    const url = `blob:test/${made.length}`;
    made.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  URL.createObjectURL = originalCreateObjectUrl;
  URL.revokeObjectURL = originalRevokeObjectUrl;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  mail.send.mockReset();
});

const Opener = ({ kind }: { kind?: 'bug' }) => {
  const { openFeedback } = useFeedback();
  return (
    <button type="button" onClick={() => openFeedback({ kind })}>
      Open feedback
    </button>
  );
};

const App = ({ children }: { children?: ReactNode }) => (
  <FeedbackProvider>
    <Opener />
    {children}
    <FeedbackDialogOutlet host="root" />
  </FeedbackProvider>
);

const render = (node: ReactNode = <App />) => act(async () => root.render(node));

const buttons = () => [...document.querySelectorAll('button')];
const buttonNamed = (name: string) =>
  buttons().find(
    button => button.getAttribute('aria-label') === name || button.textContent === name,
  );
const press = async (name: string) => {
  const button = buttonNamed(name);
  if (button === undefined) throw new Error(`No ${name} button`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    button.click();
  });
};

const messageField = () => document.querySelector<HTMLTextAreaElement>('#feedback-message');
const emailField = () => document.querySelector<HTMLInputElement>('#feedback-email');
const feedbackDialog = () => messageField()?.closest('[role="dialog"]') ?? null;
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent);
const question = () => document.querySelector('[role="alertdialog"]');

const typeInto = (field: HTMLInputElement | HTMLTextAreaElement | null, value: string) =>
  act(async () => {
    if (field === null) throw new Error('No field');
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(prototype.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });

const png = (name: string) => new File(['png-bytes'], name, { type: 'image/png' });
const text = (name: string) => new File(['log line'], name, { type: 'text/plain' });

const pick = (...files: File[]) =>
  act(async () => {
    const input = feedbackDialog()?.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null || input === undefined) throw new Error('No file input');
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });

/** A clipboard or drag event carrying files (or none); returns whether the page's default ran. */
const transfer = async (
  type: 'paste' | 'drop',
  files: File[],
  target: Element | null,
  plainText = '',
) => {
  if (target === null) throw new Error('No target');
  const event = new Event(type, { bubbles: true, cancelable: true });
  const types = [
    ...(plainText !== '' || files.length === 0 ? ['text/plain'] : []),
    ...(files.length > 0 ? ['Files'] : []),
  ];
  const data = {
    files,
    types,
    getData: (format: string) => (format === 'text/plain' ? plainText : ''),
  };
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', {
    value: data,
  });
  await act(async () => target.dispatchEvent(event));
  return !event.defaultPrevented;
};

const uploadedBody = (index: number, file: File, expiresAt = Date.now() + 3_600_000) =>
  JSON.stringify({
    id: index.toString(16).padStart(32, '0'),
    contentType: file.type,
    byteSize: file.size,
    originalFilename: file.name,
    expiresAt,
  });

const answerUpload = (index: number, status: number, body = '') =>
  act(async () => {
    const xhr = uploads[index];
    if (xhr === undefined) throw new Error(`No upload ${index}`);
    xhr.status = status;
    xhr.responseText = body;
    xhr.onload?.();
  });

const answerPost = (index: number, response: Response | Error) =>
  act(async () => {
    const post = posts[index];
    if (post === undefined) throw new Error(`No post ${index}`);
    if (response instanceof Error) {
      post.reject(response);
      return;
    }
    post.resolve(response);
  });

const created = (id: string, isDuplicate = false) =>
  new Response(JSON.stringify({ id, isDuplicate }), { status: 201 });

const FEEDBACK_ID = `fb_${'a'.repeat(24)}`;

const openWithMessage = async (message = 'The inbox froze after sync.') => {
  await render();
  await press('Open feedback');
  await typeInto(messageField(), message);
};

describe('a build without a feedback service', () => {
  it('offers no way in at all', async () => {
    vi.stubEnv('VITE_FEEDBACK_URL', '');
    await render(
      <App>
        <ReportProblemLink />
        <AuthColumn title="Log in">form</AuthColumn>
      </App>,
    );
    expect(buttonNamed('Report a problem')).toBeUndefined();
    expect(buttonNamed('Send feedback')).toBeUndefined();
    await press('Open feedback');
    expect(messageField()).toBeNull();
  });

  it('turns a junk URL into no service rather than a broken one', async () => {
    vi.stubEnv('VITE_FEEDBACK_URL', 'not a url');
    await render(<App>{<ReportProblemLink />}</App>);
    expect(buttonNamed('Report a problem')).toBeUndefined();
  });

  it('puts Send feedback at the foot of an auth screen once one is configured', async () => {
    await render(<App>{<AuthColumn title="Log in">form</AuthColumn>}</App>);
    expect(buttonNamed('Send feedback')).toBeDefined();
  });
});

describe('the form', () => {
  it('prefills the login as the reply address, and sends without one once it is cleared', async () => {
    await openWithMessage();
    expect(emailField()?.value).toBe('me@yozz.test');
    await press('Clear reply email');
    expect(emailField()?.value).toBe('');
    await press('Bug');
    await press('Send feedback');

    expect(posts).toHaveLength(1);
    const [post] = posts;
    expect(post?.body).toEqual({
      message: 'The inbox froze after sync.',
      source: 'in_app',
      platform: 'web',
      environment: 'development',
      kind: 'bug',
      screen: '/settings/new',
      locale: navigator.language,
      idempotencyKey: expect.any(String),
    });
  });

  it('refuses an empty message and a malformed address before anything leaves', async () => {
    await render();
    await press('Open feedback');
    await press('Send feedback');
    expect(alerts()).toEqual([]);
    expect(document.body.textContent).toContain('Write a message before sending.');
    await typeInto(messageField(), 'Hi');
    await typeInto(emailField(), 'not-an-address');
    await press('Send feedback');
    expect(alerts()).toContain('Check this email address, or leave it blank.');
    expect(posts).toHaveLength(0);
    expect(document.activeElement).toBe(emailField());
  });

  // Closing a form with nothing in it must not ask: a prefilled address and a topic are not edits.
  it('closes a clean form, even with a topic chosen, without asking', async () => {
    await render();
    await press('Open feedback');
    await press('Idea');
    await press('Close');
    expect(question()).toBeNull();
    await vi.waitFor(() => expect(messageField()).toBeNull());
  });
});

describe('technical details from a mail failure', () => {
  const DIAGNOSTIC: MailDiagnostic = {
    client: 'web',
    operation: 'imap.append',
    host: 'imap.qq.com',
    port: 993,
    folderRole: 'sent',
    failureKind: 'imap',
    protocolCode: 'NO [TRYCREATE]',
    serverReply: 'Mailbox does not exist',
  };
  const checkbox = () => document.querySelector<HTMLElement>('[role="checkbox"]');
  const tick = () =>
    act(async () => {
      const box = checkbox();
      if (box === null) throw new Error('No checkbox');
      box.click();
    });
  const openFromFailure = async () => {
    await render(
      <App>
        <ReportProblemLink diagnostic={DIAGNOSTIC} />
      </App>,
    );
    await press('Report a problem');
  };

  it('leaves them out until ticked, shows the exact text first, and then sends them without a message', async () => {
    await openFromFailure();
    expect(checkbox()?.getAttribute('aria-checked')).toBe('false');
    await press('Send feedback');
    expect(posts).toHaveLength(0);
    expect(document.body.textContent).toContain(
      'Write a message, or include technical details, before sending.',
    );

    await press('View details');
    const shown = document.querySelector('#feedback-technical-details')?.textContent;
    expect(shown).toBe(formatMailDiagnostic(DIAGNOSTIC));

    await tick();
    expect(checkbox()?.getAttribute('aria-checked')).toBe('true');
    await press('Send feedback');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body.message).toBe(`Technical details:\n${shown}`);
    expect(posts[0]?.body.kind).toBe('bug');
  });

  it('follows a typed message, and fits within the limit with it', async () => {
    await openFromFailure();
    await typeInto(messageField(), 'x'.repeat(MAX_MESSAGE_LENGTH));
    // Ticking takes room from the message, so it goes over without a keystroke, and says so.
    await tick();
    const spoken = [...document.querySelectorAll('[aria-live="polite"]')].map(
      ({ textContent }) => textContent,
    );
    expect(spoken).toContainEqual(
      expect.stringMatching(/^Shorten by \d+ characters to stay within 3,\d{3}\.$/u),
    );
    await press('Send feedback');
    expect(posts).toHaveLength(0);
    await typeInto(messageField(), 'Copies never reach Sent.');
    await press('Send feedback');
    expect(posts[0]?.body.message).toBe(
      `Copies never reach Sent.\n\n---\nTechnical details:\n${formatMailDiagnostic(DIAGNOSTIC)}`,
    );
  });

  it('is not an edit: closing after only ticking asks nothing', async () => {
    await openFromFailure();
    await tick();
    await press('Close');
    expect(question()).toBeNull();
  });
});

describe('files', () => {
  it('stay in the browser until Send, however they arrive, and a pasted sentence is left alone', async () => {
    await openWithMessage();
    await pick(png('picked.png'));
    expect(await transfer('paste', [png('pasted.png')], messageField())).toBe(false);
    await transfer('drop', [text('dropped.log')], messageField());
    expect(await transfer('paste', [], messageField())).toBe(true);

    expect(feedbackDialog()?.textContent).toContain('3 of 10 files');
    expect(uploads).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(made).toEqual(['blob:test/0', 'blob:test/1']);
  });

  it('keeps the plain text when an Office-style clipboard carries both text and a raster image', async () => {
    await openWithMessage();
    expect(await transfer('paste', [png('preview.png')], messageField(), 'Copied cell')).toBe(true);
    expect(feedbackDialog()?.textContent).not.toContain('preview.png');
    expect(made).toEqual([]);
  });

  it('uploads one at a time on Send, then posts the note with every file', async () => {
    await openWithMessage();
    const files = [png('a.png'), png('b.png')];
    await pick(...files);
    await press('Send feedback');

    expect(uploads).toHaveLength(1);
    expect(buttonNamed('Uploading 1 of 2…')?.disabled).toBe(true);
    await answerUpload(0, 201, uploadedBody(1, files[0] as File));
    expect(uploads).toHaveLength(2);
    expect(buttonNamed('Uploading 2 of 2…')).toBeDefined();
    await answerUpload(1, 201, uploadedBody(2, files[1] as File));

    expect(posts[0]?.body.attachmentIds).toEqual([
      (1).toString(16).padStart(32, '0'),
      (2).toString(16).padStart(32, '0'),
    ]);
    await answerPost(0, created(FEEDBACK_ID));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Feedback sent'));
    expect(document.body.textContent).toContain('Your note and 2 attachments are in.');
    expect(revoked.toSorted()).toEqual(['blob:test/0', 'blob:test/1']);
  });

  it('keeps what uploaded when a later file is refused, and resumes from the refused one', async () => {
    await openWithMessage();
    const files = [png('a.png'), png('b.png'), png('c.png')];
    await pick(...files);
    await press('Send feedback');
    await answerUpload(0, 201, uploadedBody(1, files[0] as File));
    await answerUpload(1, 429);

    const rows = [...document.querySelectorAll('li')].map(row => row.textContent ?? '');
    expect(rows[0]).toContain('Uploaded');
    expect(rows[1]).toContain('Upload failed');
    expect(rows[2]).toContain('Not uploaded');
    expect(alerts().join(' ')).toContain('1 uploaded file is still ready.');
    expect(buttonNamed('Retry b.png')).toBeDefined();

    await press('Send feedback');
    expect(uploads).toHaveLength(3);
    await answerUpload(2, 201, uploadedBody(2, files[1] as File));
    await answerUpload(3, 201, uploadedBody(3, files[2] as File));
    expect(uploads).toHaveLength(4);
    expect(posts[0]?.body.attachmentIds).toHaveLength(3);
  });

  it('offers no Retry on a file the service refused by type or size', async () => {
    await openWithMessage();
    await pick(text('weird.txt'));
    await press('Send feedback');
    await answerUpload(0, 415);
    expect(buttonNamed('Retry weird.txt')).toBeUndefined();
    expect(buttonNamed('Remove weird.txt')).toBeDefined();
  });

  it('uploads again a file whose upload has lapsed before the note goes', async () => {
    await openWithMessage();
    const files = [png('a.png'), png('b.png')];
    await pick(...files);
    await press('Send feedback');
    // Already past its expiry by the time the next Send runs.
    await answerUpload(0, 201, uploadedBody(1, files[0] as File, Date.now() - 1));
    await act(async () => uploads[1]?.onerror?.());

    await press('Send feedback');
    expect(uploads).toHaveLength(3);
    expect(uploads[2]?.body).toBe(files[0]);
  });
});

describe('a send nobody saw the answer to', () => {
  const freeze = async () => {
    await openWithMessage();
    await press('Send feedback');
    await answerPost(0, new TypeError('Failed to fetch'));
  };

  it('freezes the note, and Retry send replays exactly the same request', async () => {
    await freeze();
    expect(messageField()?.readOnly).toBe(true);
    expect(alerts().join(' ')).toContain('It may be your connection or the service itself');

    await press('Retry send');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.body).toEqual(posts[0]?.body);
    await answerPost(1, created(FEEDBACK_ID, true));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Feedback already sent'));
  });

  it('stays frozen when Retry send is rate-limited, keeping the idempotency key until Edit note', async () => {
    await freeze();
    await press('Retry send');
    await answerPost(1, new Response(JSON.stringify({ retryAfterSeconds: 120 }), { status: 429 }));

    expect(messageField()?.readOnly).toBe(true);
    expect(alerts().join(' ')).toContain('Try again in 2 minutes');

    await press('Retry send');
    expect(posts[2]?.body.idempotencyKey).toBe(posts[0]?.body.idempotencyKey);
    await answerPost(2, new Response('{}', { status: 429 }));

    await press('Edit note');
    expect(messageField()?.readOnly).toBe(false);
    await press('Send feedback');
    expect(posts[3]?.body.idempotencyKey).not.toBe(posts[0]?.body.idempotencyKey);
  });

  it('makes an edited note a new one, and says the earlier one may have arrived', async () => {
    await freeze();
    await press('Edit note');
    expect(messageField()?.readOnly).toBe(false);
    expect(document.body.textContent).toContain('Your earlier attempt may have gone through.');
    await press('Send feedback');
    expect(posts[1]?.body.idempotencyKey).not.toBe(posts[0]?.body.idempotencyKey);
  });
});

describe('an upload the service would not attach', () => {
  it('marks every file for re-upload and keeps the note, uploading nothing on its own', async () => {
    await openWithMessage();
    const file = png('a.png');
    await pick(file);
    await press('Send feedback');
    await answerUpload(0, 201, uploadedBody(1, file));
    await answerPost(0, new Response('{}', { status: 409 }));

    expect(document.querySelector('li')?.textContent).toContain('Needs re-upload');
    expect(messageField()?.value).toBe('The inbox froze after sync.');
    expect(alerts().join(' ')).toContain("Your uploaded file couldn't be attached");
    expect(uploads).toHaveLength(1);
    await press('Send feedback');
    expect(uploads).toHaveLength(2);
  });
});

describe('closing with something to lose', () => {
  it('asks to discard a typed note, and keeps it on Keep editing', async () => {
    await openWithMessage();
    await press('Close');
    expect(question()?.textContent).toContain('Discard feedback?');
    await press('Keep editing');
    await vi.waitFor(() => expect(question()).toBeNull());
    expect(messageField()?.value).toBe('The inbox froze after sync.');
  });

  it('says what already uploaded is left behind when a stopped send is discarded', async () => {
    await openWithMessage();
    const files = [png('a.png'), png('b.png')];
    await pick(...files);
    await press('Send feedback');
    await answerUpload(0, 201, uploadedBody(1, files[0] as File));
    await answerUpload(1, 500);
    await press('Close');
    expect(question()?.textContent).toContain(
      "The file already uploaded isn't attached to a note and expires after 2 hours.",
    );
  });

  it('stops an upload under way, and frees its preview', async () => {
    await openWithMessage();
    await pick(png('a.png'));
    await press('Send feedback');
    await press('Close');
    expect(question()?.textContent).toContain('Stop uploading?');
    await press('Stop and discard');
    expect(uploads[0]?.isAborted).toBe(true);
    await vi.waitFor(() => expect(messageField()).toBeNull());
    expect(revoked).toEqual(['blob:test/0']);
  });

  it('stops waiting on a note in flight only when asked', async () => {
    await openWithMessage();
    await press('Send feedback');
    await press('Close');
    expect(question()?.textContent).toContain('Close while sending?');
    await press('Close anyway');
    expect(posts[0]?.signal.aborted).toBe(true);
  });

  it('warns that a frozen note cannot be retried once closed', async () => {
    await openWithMessage();
    await press('Send feedback');
    await answerPost(0, new Response('{}', { status: 503 }));
    await press('Close');
    expect(question()?.textContent).toContain('Close without confirming?');
    await press('Close and clear');
    await vi.waitFor(() => expect(messageField()).toBeNull());
  });
});

describe('the session', () => {
  it('takes the draft and its files with it on sign-out', async () => {
    await openWithMessage();
    await pick(png('a.png'));
    await press('Send feedback');

    vault.session = null;
    await render();
    expect(uploads[0]?.isAborted).toBe(true);
    expect(revoked).toEqual(['blob:test/0']);
    await vi.waitFor(() => expect(messageField()).toBeNull());

    await press('Open feedback');
    expect(messageField()?.value).toBe('');
  });

  it('stops an upload chain when the account switches mid-upload', async () => {
    await openWithMessage();
    const files = [png('a.png'), png('b.png')];
    await pick(...files);
    await press('Send feedback');
    expect(uploads).toHaveLength(1);

    vault.session = { userId: 'user-2', email: 'other@yozz.test' };
    await render();
    expect(uploads[0]?.isAborted).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(posts).toHaveLength(0);
    await vi.waitFor(() => expect(messageField()).toBeNull());
  });

  it('keeps a draft typed signed out when a sign-in lands under it', async () => {
    vault.session = null;
    await openWithMessage();
    expect(emailField()?.value).toBe('');
    vault.session = { userId: 'user-1', email: 'me@yozz.test' };
    await render();
    expect(messageField()?.value).toBe('The inbox froze after sync.');
  });
});

describe('inside the composer', () => {
  const ComposeHarness = ({ isComposeShown }: { isComposeShown: boolean }) => (
    <App>{isComposeShown && <Compose />}</App>
  );

  /** Opens Report a problem from a send the relay refused. */
  const reportFromCompose = async () => {
    mail.send.mockResolvedValue({ ok: false, error: { kind: 'relay', reason: 'unreachable' } });
    await render(<ComposeHarness isComposeShown />);
    await press('Preview');
    await press('Send');
    await vi.waitFor(() => expect(buttonNamed('Report a problem')).toBeDefined());
    await press('Report a problem');
    await typeInto(messageField(), 'Send failed through the relay.');
  };

  it('opens over the composer with Bug chosen, and the composer and its draft outlive it', async () => {
    await reportFromCompose();
    expect(buttonNamed('Bug')?.getAttribute('aria-pressed')).toBe('true');
    await pick(png('relay.png'));
    await press('Close');
    await press('Discard feedback');
    await vi.waitFor(() => expect(messageField()).toBeNull());
    expect(buttonNamed('Close draft')).toBeDefined();
  });

  it('moves to the root when the composer goes, losing neither the files nor the upload', async () => {
    await reportFromCompose();
    await pick(png('relay.png'));
    await press('Send feedback');
    expect(uploads).toHaveLength(1);

    await render(<ComposeHarness isComposeShown={false} />);
    await vi.waitFor(() => expect(messageField()?.value).toBe('Send failed through the relay.'));
    expect(buttonNamed('Close draft')).toBeUndefined();
    expect(revoked).toEqual([]);
    expect(uploads[0]?.isAborted).toBe(false);
    await answerUpload(0, 201, uploadedBody(1, png('relay.png')));
    expect(posts).toHaveLength(1);
  });
});

describe('the mobile rail', () => {
  const RailHarness = () => {
    const openRailRef = useRef<HTMLButtonElement>(null);
    const [isRailOpen, setIsRailOpen] = useState(false);
    return (
      <App>
        <button ref={openRailRef} type="button" onClick={() => setIsRailOpen(true)}>
          Open navigation
        </button>
        <Dialog.Root open={isRailOpen} onOpenChange={setIsRailOpen}>
          <Dialog.Portal>
            <Dialog.Popup aria-label="Navigation">
              <AddressRail
                onNavigate={() => setIsRailOpen(false)}
                feedbackReturnFocus={openRailRef}
              />
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      </App>
    );
  };

  // The sheet that held Feedback is gone by the time the dialog closes.
  it('closes the sheet on Feedback, and gives focus back to the button that opens it', async () => {
    await render(<RailHarness />);
    await press('Open navigation');
    await press('Send feedback');
    await vi.waitFor(() => expect(messageField()).not.toBeNull());
    expect(document.querySelector('[aria-label="Navigation"]')).toBeNull();

    await press('Close');
    await vi.waitFor(() => expect(messageField()).toBeNull());
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('Open navigation'));
  });
});
