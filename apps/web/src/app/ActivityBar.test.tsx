// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createActivityTracker } from '../relay/activity';
import { ActivityBar } from './ActivityBar';

const { activity } = vi.hoisted(() => ({ activity: { tracker: null as unknown } }));
vi.mock('../store/MailProvider', () => ({ useMail: () => ({ activity: activity.tracker }) }));

describe('ActivityBar', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes many tasks settling between two of the browser's tasks without React #185", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Temporal.Instant.from('2026-08-26T12:00:00Z').epochMilliseconds);
    const tracker = createActivityTracker();
    activity.tracker = tracker;
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<ActivityBar />));

    // Each change re-renders synchronously (`useSyncExternalStore`); only microtasks run between
    // them, as when a live connection's queue drains. A state set in each of those commits nests.
    const thrown: unknown[] = [];
    for (let task = 0; task < 120; task += 1) {
      try {
        const end = tracker.begin({ effect: 'write', priority: 'user' });
        await Promise.resolve();
        end();
        await Promise.resolve();
      } catch (error) {
        thrown.push(error);
      }
    }
    expect(thrown).toEqual([]);

    // And the bar still shows work that outlasts its delay.
    let end = () => {};
    await act(async () => {
      end = tracker.begin({ effect: 'write', priority: 'user' });
    });
    const bar = host.firstElementChild;
    await act(async () => vi.advanceTimersByTime(199));
    expect(bar?.className).toContain('opacity-0');
    await act(async () => vi.advanceTimersByTime(1));
    expect(bar?.className).toContain('opacity-100');
    await act(async () => end());
    expect(bar?.className).toContain('opacity-0');
    await act(async () => root.unmount());
  });
});
