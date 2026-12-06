import type { ImapMessageSummary } from '@yozz.app/imap';
import { describe, expect, it } from 'vitest';
import { type FolderWindow, olderFrontier } from './paging.ts';

const summary = (uid: number, internalDate: string): ImapMessageSummary =>
  ({ uid, seq: uid, internalDate }) as ImapMessageSummary;

const window = (
  folder: FolderWindow['folder'],
  summaries: readonly ImapMessageSummary[],
  isComplete = false,
): FolderWindow => ({ mailbox: 'me@x.co', folder, summaries, isComplete });

describe('olderFrontier', () => {
  it('is the folder itself when triage emptied its window, for it has read none of its mail', () => {
    const frontier = olderFrontier([
      window('inbox', []),
      window('archive', [summary(2, '01-Jan-2026 09:00:00 +0000')]),
    ]);
    expect(frontier).toMatchObject({ folder: 'inbox', reachedAt: Number.POSITIVE_INFINITY });
  });
});
