import type { ImapMessageSummary } from '@yozz.app/imap';
import type { FetchedBody } from './bodies.ts';
import type { Folder } from './thread.ts';

/**
 * The mail cache: derived from IMAP, rebuilt whenever lost (docs/architecture/state-placement.md).
 * Per mailbox and folder; each client stores it its own way.
 */

export type FolderSync = {
  /** The folder name `SELECT` takes. */
  readonly name: string;
  readonly uidValidity: number;
  readonly lastUid: number;
  /** The folder's oldest message is cached. */
  readonly complete: boolean;
  /** Its summaries carry their attachment names; a cache from before they did is upgraded once. */
  readonly hasAttachmentNames?: boolean;
};

export type FolderPreview = { readonly uid: number; readonly paragraphs: readonly string[] };

export type MailboxSnapshot = {
  readonly syncs: Partial<Record<Folder, FolderSync>>;
  readonly summaries: Partial<Record<Folder, readonly ImapMessageSummary[]>>;
  readonly previews: Partial<Record<Folder, readonly FolderPreview[]>>;
};

export type FolderCache = {
  readonly getSync: () => Promise<FolderSync | null>;
  readonly putSync: (sync: FolderSync) => Promise<void>;
  readonly listSummaries: () => Promise<readonly ImapMessageSummary[]>;
  readonly putSummaries: (summaries: readonly ImapMessageSummary[]) => Promise<void>;
  readonly deleteSummaries: (uids: readonly number[]) => Promise<void>;
  /** Rewrites the summaries cached at `uids` together; a uid not cached stays absent. */
  readonly updateSummaries: (
    uids: readonly number[],
    update: (summary: ImapMessageSummary) => ImapMessageSummary,
  ) => Promise<void>;
  readonly getBody: (uid: number) => Promise<FetchedBody | null>;
  /** The uids of every cached body in the folder. */
  readonly listBodyUids: () => Promise<ReadonlySet<number>>;
  /** The text of every cached body in the folder, without the bodies themselves. */
  readonly listPreviews: () => Promise<readonly FolderPreview[]>;
  /** The body and its preview together, so neither exists without the other. */
  readonly putBody: (uid: number, body: FetchedBody) => Promise<void>;
};

export type MailCache = {
  readonly folder: (folder: Folder) => FolderCache;
  /**
   * The digest of the vault snapshot (`cache-snapshot.ts`) this cache last took in or wrote, so an
   * unchanged one is not downloaded again. Cleared with the rest.
   */
  readonly getSnapshotDigest: () => Promise<string | null>;
  readonly putSnapshotDigest: (digest: string) => Promise<void>;
  /** Every folder at once, or a reused uid could resolve to a stale body. */
  readonly clear: () => Promise<void>;
  /** Every folder in one read, from a client whose store can; the folders are read one by one otherwise. */
  readonly readMailbox?: () => Promise<MailboxSnapshot>;
};
