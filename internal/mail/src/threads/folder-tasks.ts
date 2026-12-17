import {
  type MailClient,
  type MailConnectionFailure,
  type RunTask,
  runSafe,
} from '../connection.ts';

/**
 * A window in message sequence numbers, which are dense; uids are not. See DECISIONS.md, "A sync
 * window is 200 sequence numbers".
 */
export const SUMMARY_WINDOW = 200;

/** Across a renumbering the same uid names different mail, so nothing is read or written by it. */
export const RENUMBERED: MailConnectionFailure = {
  kind: 'error',
  detail: 'that mailbox was renumbered; it will sync again before this can be written',
};

/** A read repeated after a lost connection only fetches again what the cache keys by uid. */
export const runRead = <T>(
  run: RunTask,
  read: (client: MailClient) => Promise<T>,
  priority: 'user' | 'background' = 'user',
) => runSafe(run, { priority, effect: 'read', retry: true }, read);
