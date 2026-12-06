// @vitest-environment jsdom

import type { Message, ThreadState } from '@yozz.app/mail/threads/thread';
import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadReader } from './ThreadReader';

const route = vi.hoisted(() => ({ compose: undefined as string | undefined }));

/** A link that shows what it would navigate to: the compose intent its search sets. */
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ view: 'unified' }),
  useSearch: () => ({ compose: route.compose }),
  Link: ({
    search,
    children,
    ...rest
  }: {
    search: (previous: object) => { compose?: string };
    children: ReactNode;
  }) => (
    <a data-compose={search({}).compose} {...rest}>
      {children}
    </a>
  ),
}));

const mail = vi.hoisted(() => ({
  ownedAddresses: ['me@example.com'],
  canDownloadRaw: vi.fn((_message: Message) => true),
  fetchRawMessage: vi.fn(),
}));
const downloadSpy = vi.hoisted(() => vi.fn());
const reportProblemSpy = vi.hoisted(() => vi.fn());

vi.mock('./attachment-preview', () => ({ download: downloadSpy }));
vi.mock('../ui/Toast', () => ({ reportProblem: reportProblemSpy }));
vi.mock('../store/MailProvider', () => ({
  useMail: () => ({
    ownedAddresses: mail.ownedAddresses,
    toggleStar: vi.fn(),
    toggleArchive: vi.fn(),
    trashThread: vi.fn(),
    restoreThread: vi.fn(),
    moveThreadsWithUndo: vi.fn(),
    junkFolders: { 'me@example.com': true },
    markUnread: vi.fn(),
    loadBody: vi.fn(),
    canDownloadRaw: mail.canDownloadRaw,
    fetchRawMessage: mail.fetchRawMessage,
  }),
}));

const message = (id: string, overrides: Partial<Message> = {}): Message => ({
  id,
  fromName: 'Dad',
  fromAddress: 'dad@family.example',
  toAddress: 'me@example.com',
  to: [{ address: 'me@example.com' }],
  at: 0,
  body: ['Hello.'],
  locations: [{ mailbox: 'me@example.com', folder: 'inbox', uidValidity: 1, uid: 1 }],
  ...overrides,
});

const mount = async (
  messages: readonly Message[],
  { subject = 'Sunday', preferredMailbox }: { subject?: string; preferredMailbox?: string } = {},
) => {
  const thread: ThreadState = {
    id: 't',
    mailboxes: ['me@example.com'],
    subject,
    isUnread: false,
    isReplied: false,
    isStarred: false,
    folders: ['inbox'],
    foldersByMailbox: { 'me@example.com': ['inbox'] },
    messages: [...messages],
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ThreadReader
        thread={thread}
        preferredMailbox={preferredMailbox}
        onClose={vi.fn()}
        onTriaged={vi.fn()}
      />,
    ),
  );
  const openMenu = async (button: HTMLElement | undefined) => {
    await act(async () => {
      button?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      button?.click();
    });
  };
  return {
    replyButtons: () =>
      [...document.querySelectorAll<HTMLElement>('a[data-compose]')]
        .filter(link => link.textContent === 'Reply' || link.textContent === 'Forward')
        .map(link => link.dataset.compose),
    moreMenus: () =>
      document.querySelectorAll<HTMLElement>(
        'button[aria-label^="Actions for the message"], button[aria-label^="Reply to or forward"]',
      ),
    openMenu,
    menuItems: () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')],
    toLine: () => document.querySelector('[aria-label^="To "]')?.textContent,
    unmount: () => act(async () => root.unmount()),
  };
};

beforeEach(() => {
  route.compose = undefined;
  mail.ownedAddresses = ['me@example.com'];
  mail.canDownloadRaw.mockReset().mockReturnValue(true);
  mail.fetchRawMessage.mockReset();
  downloadSpy.mockReset();
  reportProblemSpy.mockReset();
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('Reply, Forward and Download .eml in a conversation', () => {
  it('keeps Reply and Forward in full under the last message only', async () => {
    const reader = await mount([message('m-1'), message('m-2')]);
    expect(reader.replyButtons()).toEqual(['reply:m-2', 'forward:m-2']);
    await reader.unmount();
  });

  it('shows the action menu on every exportable message, including the last or single one', async () => {
    const reader = await mount([message('m-1'), message('m-2'), message('m-3')]);
    expect(reader.moreMenus()).toHaveLength(3);
    expect(reader.moreMenus()[0]?.getAttribute('aria-label')).toBe(
      'Actions for the message from Dad',
    );
    await reader.unmount();

    const single = await mount([message('m-1')]);
    expect(single.moreMenus()).toHaveLength(1);
    await single.openMenu(single.moreMenus()[0]);
    expect(single.menuItems().map(item => item.textContent)).toEqual(['Download .eml']);
    await single.unmount();
  });

  it('omits the menu on a single message with no raw source, and keeps reply-only label on earlier ones', async () => {
    mail.canDownloadRaw.mockReturnValue(false);
    const single = await mount([message('m-1')]);
    expect(single.moreMenus()).toHaveLength(0);
    expect(single.replyButtons()).toEqual(['reply:m-1', 'forward:m-1']);
    await single.unmount();

    const pair = await mount([message('m-1'), message('m-2')]);
    expect(pair.moreMenus()).toHaveLength(1);
    expect(pair.moreMenus()[0]?.getAttribute('aria-label')).toBe(
      'Reply to or forward the message from Dad',
    );
    await pair.unmount();
  });

  it('lists replies, a separator, and Download .eml on an earlier message', async () => {
    const reader = await mount([message('m-1'), message('m-2')]);
    await reader.openMenu(reader.moreMenus()[0]);
    expect(reader.menuItems().map(item => item.dataset.compose ?? item.textContent)).toEqual([
      'reply:m-1',
      'forward:m-1',
      'Download .eml',
    ]);
    expect(document.querySelector('[role="separator"]')).not.toBeNull();
    await reader.unmount();
  });

  it('keeps Download .eml available when body parsing failed or while a desktop composer is open', async () => {
    route.compose = 'new';
    const reader = await mount([message('m-1', { bodyStatus: 'failed' })]);
    expect(reader.moreMenus()).toHaveLength(1);
    await reader.openMenu(reader.moreMenus()[0]);
    expect(reader.menuItems().map(item => item.textContent)).toEqual(['Download .eml']);
    await reader.unmount();
  });

  it('downloads exact raw bytes with a sanitized .eml filename and guards concurrent fetches', async () => {
    const deferred = Promise.withResolvers<{
      readonly ok: true;
      readonly bytes: Uint8Array<ArrayBuffer>;
    }>();
    mail.fetchRawMessage.mockReturnValue(deferred.promise);
    const raw = new Uint8Array([0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0x61, 0x0a]);
    const reader = await mount([message('m-1')], {
      subject: 'Q3/Q4: report',
      preferredMailbox: 'me@example.com',
    });

    await reader.openMenu(reader.moreMenus()[0]);
    await act(async () => {
      reader.menuItems()[0]?.click();
    });
    expect(mail.fetchRawMessage).toHaveBeenCalledTimes(1);
    expect(mail.fetchRawMessage).toHaveBeenCalledWith('t', 'm-1', 'me@example.com');

    await reader.openMenu(reader.moreMenus()[0]);
    expect(reader.menuItems()[0]?.textContent).toBe('Downloading…');
    expect(reader.menuItems()[0]?.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      deferred.resolve({ ok: true, bytes: raw });
    });
    expect(downloadSpy).toHaveBeenCalledWith({
      name: 'Q3 Q4_ report.eml',
      size: raw.byteLength,
      kind: 'other',
      content: raw,
    });
    expect(reportProblemSpy).not.toHaveBeenCalled();
    await reader.unmount();
  });

  it('reports failures via toast and silently discards stale outcomes', async () => {
    mail.fetchRawMessage.mockResolvedValueOnce({
      ok: false,
      reason: 'failed',
      message: 'imap.example timed out',
    });
    const reader = await mount([message('m-1')]);
    await reader.openMenu(reader.moreMenus()[0]);
    await act(async () => {
      reader.menuItems()[0]?.click();
    });
    expect(reportProblemSpy).toHaveBeenCalledWith(
      'Message not downloaded',
      'imap.example timed out',
    );
    expect(downloadSpy).not.toHaveBeenCalled();

    reportProblemSpy.mockReset();
    mail.fetchRawMessage.mockResolvedValueOnce({ ok: false, reason: 'stale' });
    await reader.openMenu(reader.moreMenus()[0]);
    await act(async () => {
      reader.menuItems()[0]?.click();
    });
    expect(reportProblemSpy).not.toHaveBeenCalled();
    expect(downloadSpy).not.toHaveBeenCalled();
    await reader.unmount();
  });
});

describe('who a message was written to', () => {
  const twice = [
    message('m-1', { to: [{ address: 'ME@example.com' }, { address: 'ada@example.org' }] }),
  ];

  it('says "me" while there is one address to be', async () => {
    const reader = await mount(twice);
    expect(reader.toLine()).toContain('to me');
    await reader.unmount();
  });

  it('names the address it reached once there are several', async () => {
    mail.ownedAddresses = ['me@example.com', 'work@example.com'];
    const reader = await mount(twice);
    expect(reader.toLine()).toContain('ME@example.com');
    expect(reader.toLine()).not.toContain('to me,');
    await reader.unmount();
  });
});
