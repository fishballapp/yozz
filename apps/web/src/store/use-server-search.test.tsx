// @vitest-environment jsdom

import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import type { FolderMatches } from '@yozz.app/mail/threads/found';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActivityTracker } from '../relay/activity';
import type { LiveManager } from '../relay/live';
import { createMailSessionRuntime } from './mail-session';
import { useServerSearch } from './use-server-search';

// @ts-expect-error React reads it off the global
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ALICE: InboundAddress = {
  address: 'alice@example.com',
  imap: { host: 'imap.example.com', port: 993, username: 'alice', password: 'pw' },
  smtp: { host: 'smtp.example.com', port: 465, username: 'alice', password: 'pw' },
};

const MATCHES: FolderMatches = {
  folder: 'inbox',
  folderName: 'INBOX',
  uidValidity: 1,
  hits: [7],
  summaries: [],
  rest: [],
  reachedAt: null,
};

const LOGGED_OUT = {
  answers: [],
  failed: [{ address: ALICE.address, failure: { kind: 'error', detail: "You're logged out" } }],
};

const mocks = vi.hoisted(() => ({
  searchMailbox: vi.fn<typeof import('@yozz.app/mail/threads/search').searchMailbox>(),
}));

vi.mock('@yozz.app/mail/threads/search', () => ({ searchMailbox: mocks.searchMailbox }));
// No folder has a mark yet, so every search waits for the first sync.
vi.mock('../threads/cache', () => ({
  createMailCache: () => ({ folder: () => ({ getSync: async () => null }) }),
}));

const unmounts: (() => Promise<void>)[] = [];

const mount = async () => {
  const runtime = createMailSessionRuntime();
  const firstSync = Promise.withResolvers<void>();
  const waitForSync = vi.fn(() => firstSync.promise);
  const unlock = () => {
    const run = vi.fn(async () => ({ ok: true, value: undefined }));
    runtime.attachLiveManager({ run } as unknown as LiveManager);
    runtime.setMailboxes([ALICE]);
    return run;
  };
  const firstRun = unlock();
  const activity = createActivityTracker();
  let hook: ReturnType<typeof useServerSearch> | null = null;
  const Probe = () => {
    hook = useServerSearch({
      getMailboxes: runtime.mailboxes,
      getUserId: () => 'user-1',
      waitForSync,
      captureGuard: runtime.captureGuard,
      bindRunOn: runtime.bindRunOn,
      activity,
    });
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Probe />));
  unmounts.push(() => act(async () => root.unmount()));
  return {
    hook: () => {
      if (hook === null) throw new Error('useServerSearch did not render');
      return hook;
    },
    firstSync,
    waitForSync,
    firstRun,
    /** The same person locks and unlocks: everything but the session itself is as it was. */
    lockAndUnlock: () => {
      runtime.advanceGeneration();
      runtime.detachLiveManager();
      return unlock();
    },
  };
};

beforeEach(() => {
  mocks.searchMailbox.mockImplementation(async ({ run, onMatches }) => {
    const answer = await run<readonly FolderMatches[]>({
      priority: 'user',
      effect: 'read',
      retry: true,
      run: async () => ({ ok: true, value: [MATCHES] }),
    });
    if (answer.ok) onMatches?.(MATCHES);
    return answer;
  });
});

afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  vi.resetAllMocks();
});

describe('a server search', () => {
  it('runs over its own session and shows what it found', async () => {
    const { hook, firstSync, firstRun } = await mount();
    firstSync.resolve();
    const answer = await act(() => hook().askAndWait('invoice'));
    expect(answer.failed).toEqual([]);
    expect(answer.answers).not.toEqual([]);
    expect(firstRun).toHaveBeenCalledTimes(1);
    expect(hook().found[ALICE.address]).toBeDefined();
  });

  it('answers logged out when a lock and unlock pass while its modules load', async () => {
    const { hook, waitForSync, lockAndUnlock } = await mount();
    const asked = hook().askAndWait('invoice');
    const nextRun = lockAndUnlock();
    expect(await act(() => asked)).toEqual(LOGGED_OUT);
    expect(waitForSync).not.toHaveBeenCalled();
    expect(nextRun).not.toHaveBeenCalled();
  });

  it('answers logged out when a lock and unlock pass while it waits for the first sync', async () => {
    const { hook, firstSync, waitForSync, lockAndUnlock } = await mount();
    const asked = hook().askAndWait('invoice');
    await vi.waitFor(() => expect(waitForSync).toHaveBeenCalledTimes(1));
    const nextRun = lockAndUnlock();
    firstSync.resolve();
    expect(await act(() => asked)).toEqual(LOGGED_OUT);
    expect(mocks.searchMailbox).not.toHaveBeenCalled();
    expect(nextRun).not.toHaveBeenCalled();
  });

  it('shows the next session nothing a server answered after the lock', async () => {
    const { hook, firstSync, lockAndUnlock } = await mount();
    firstSync.resolve();
    const serverAnswer = Promise.withResolvers<void>();
    mocks.searchMailbox.mockImplementation(async ({ onMatches }) => {
      await serverAnswer.promise;
      onMatches?.(MATCHES);
      return { ok: true, value: [MATCHES] };
    });
    const asked = hook().askAndWait('invoice');
    await vi.waitFor(() => expect(mocks.searchMailbox).toHaveBeenCalledTimes(1));
    lockAndUnlock();
    serverAnswer.resolve();
    expect(await act(() => asked)).toEqual(LOGGED_OUT);
    expect(hook().found).toEqual({});
  });
});
