import type { MailConnectionFailure } from '../connection.ts';
import type { Folder } from './thread.ts';

/** What a sync reads: every folder, or the inbox alone, which is where new mail arrives. */
export type SyncScope = 'all' | 'inbox';
export type MailboxSyncState =
  | { readonly status: 'idle' }
  | { readonly status: 'syncing' }
  | {
      readonly status: 'synced';
      readonly at: number;
      /** Folders whose oldest message is cached. */
      readonly complete: readonly Folder[];
    }
  | {
      readonly status: 'failed';
      readonly failure: MailConnectionFailure;
      readonly at: number;
      /** A `UIDVALIDITY` change dropped the cache first, so the threads in memory name invalid uids. */
      readonly invalidated?: boolean;
    };
