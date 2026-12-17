export { loadOlder } from './load-older.ts';
export {
  type FlagTarget,
  type MovedCopy,
  moveMessages,
  recordMoves,
  setFlag,
} from './mailbox-writes.ts';
export {
  type PrefetchBodiesOptions,
  type PrefetchedBody,
  prefetchBodies,
} from './prefetch-bodies.ts';
export { type SyncMailboxOptions, syncMailbox } from './sync-mailbox.ts';
export type { MailboxSyncState, SyncScope } from './sync-state.ts';
