import type { AddressRecord, InboundAddress } from '@yozz.app/mail/addresses/record';
import type { MailDiagnostic } from '@yozz.app/mail/diagnostics';
import type { BodyOutcome } from '@yozz.app/mail/threads/body-state';
import type { FolderWindow } from '@yozz.app/mail/threads/paging';
import type { JunkFolders, MoveTarget } from '@yozz.app/mail/threads/reconcile';
import type {
  ServerSearch,
  ServerSearchAnswer,
  ServerSearchFailure,
} from '@yozz.app/mail/threads/server-search';
import type { MailboxSyncState } from '@yozz.app/mail/threads/sync';
import type { Message, ThreadState } from '@yozz.app/mail/threads/thread';
import type { ViewId } from '@yozz.app/mail/threads/views';
import type { ActivityTracker } from '../relay/activity';
import type { MailProblem } from '../relay/mail-problem';
import type { RawMessageOutcome } from './mail-bodies';
import type { OnRefused } from './mail-session';
import type { ComposerShared } from './use-composer';

/**
 * What `useMail` hands every screen. Threads are held in memory only, so a lock drops them. The open
 * draft is `useComposer`'s: it moves on every keystroke, and nothing here does.
 */
export type MailContextValue = ComposerShared & {
  // Addresses.

  /** The addresses with an inbox YOZZ reads; a send-only one is in `identities` alone. */
  readonly mailboxes: readonly InboundAddress[];
  /** Every address you own, inbound or send-only. */
  readonly identities: readonly AddressRecord[];
  /** `identities` by address alone. */
  readonly ownedAddresses: readonly string[];
  /** Whether the vault has been read for them: until then `identities` is empty without meaning none. */
  readonly areAddressesLoaded: boolean;
  /** Why the addresses could not be read from the vault. */
  readonly recordsError: string | null;
  /** Stored before it shows: an inbound address starts syncing the moment it renders. */
  readonly putAddress: (record: AddressRecord) => Promise<void>;
  /** Stores an edit of a stored address, tested by the caller, and makes the running app use it. */
  readonly replaceAddress: (record: AddressRecord) => Promise<void>;
  readonly removeAddress: (address: string) => Promise<void>;
  /** Sets or clears the From display name; an empty string clears it. */
  readonly setSenderName: (address: string, senderName: string) => Promise<void>;

  // What the mailboxes hold, and how far it has been read.

  /** The server's last word, with bodies, unconfirmed writes and drafts laid over it. */
  readonly threads: readonly ThreadState[];
  /** The fixture inbox is on screen: nothing reaches a vault or a mail server. */
  readonly isDemo: boolean;
  /** What last failed (a flag write, a move, a body, an older page) and why; cleared by the next one that works. */
  readonly mailError: MailProblem | null;
  /** By address. No entry means the mailbox has not started a sync in this session. */
  readonly syncStates: Readonly<Record<string, MailboxSyncState>>;
  /** Syncs one address, or all of them; a request during a running sync makes it go round again. */
  readonly sync: (address?: string) => Promise<void>;
  /** What each folder has synced, for a list across folders to say how far it reaches. */
  readonly windows: readonly FolderWindow[];
  /** Pages one window further back, on every mailbox this view shows. Coalesced per mailbox and folder. */
  readonly loadOlder: (view: ViewId) => Promise<void>;
  /** Whether that view's page is in flight. */
  readonly isLoadingOlder: (view: ViewId) => boolean;
  /** Reads further back in the folder that stops soonest: what is synced, or what a search named. */
  readonly loadOlderInList: (query: string) => Promise<void>;
  readonly isLoadingOlderInList: boolean;
  /** Whether each mailbox's server lists a Junk folder, once it is known; YOZZ never creates one. */
  readonly junkFolders: JunkFolders;
  /** Every piece of mail work in flight, for whatever shows it. */
  readonly activity: ActivityTracker;

  // Searching the servers.

  /** What the box has asked the servers, and how far they have got. */
  readonly serverSearch: ServerSearch | null;
  /** The box's own search: `type` on a keystroke, `now` on Enter, `retry` what failed. */
  readonly search: {
    readonly type: (text: string) => void;
    readonly now: (text: string) => void;
    readonly retry: () => void;
  };
  /** Keeps the search in step with the URL: a `?q=` nobody typed here runs at once. */
  readonly followSearch: (query: string | undefined) => void;
  /** Asks the servers once and waits, with the list holding what they found by the time it answers. */
  readonly askServersAndWait: (text: string) => Promise<{
    readonly answers: readonly ServerSearchAnswer[];
    readonly failed: readonly ServerSearchFailure[];
  }>;

  // Reading one message.

  /** Fetches a body, joining a fetch in flight, and resolves with the outcome itself. */
  readonly loadBody: (threadId: string, messageId: string) => Promise<BodyOutcome>;
  /** What a body's failed fetch may offer Report a problem, when the failure is worth one. */
  readonly bodyFailureDiagnostic: (messageId: string) => MailDiagnostic | undefined;
  /** Whether a mail server holds a copy to export, or the vault holds the message as it was sent. */
  readonly canDownloadRaw: (message: Message) => boolean;
  /** Fetches the exact raw RFC 5322 bytes of one message, without caching them. */
  readonly fetchRawMessage: (
    threadId: string,
    messageId: string,
    preferredMailbox?: string,
  ) => Promise<RawMessageOutcome>;

  // Writes. Each shows at once and answers `false`, or leaves the id out, when no mail server holds
  // a copy to change.

  readonly markRead: (threadId: string) => boolean;
  /** Puts the whole thread back to unread; the reader closes with it. */
  readonly markUnread: (threadId: string) => boolean;
  readonly toggleStar: (threadId: string) => boolean;
  /** The next three are a person's own moves: each says what it did in a toast that offers Undo. */
  readonly toggleArchive: (threadId: string, onRefused?: OnRefused) => boolean;
  /** Moves the whole conversation to Trash, own sent copies included. */
  readonly trashThread: (threadId: string, onRefused?: OnRefused) => boolean;
  /** Brings a thread back to the inbox from Trash, Archive or Junk. */
  readonly restoreThread: (threadId: string, onRefused?: OnRefused) => boolean;
  /**
   * The many-thread forms the actions above are the one-id case of: one write per mailbox and folder
   * however many threads, answering the ids they took (a flag already set counts).
   */
  readonly moveThreads: (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused?: OnRefused,
  ) => ReadonlySet<string>;
  /** `moveThreads` as a person's own move, with the toast and its Undo. */
  readonly moveThreadsWithUndo: (
    threadIds: readonly string[],
    to: MoveTarget,
    onRefused?: OnRefused,
  ) => ReadonlySet<string>;
  readonly flagThreads: (
    threadIds: readonly string[],
    key: 'isUnread' | 'isStarred',
    value: boolean,
  ) => ReadonlySet<string>;
};
