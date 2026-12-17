import type { Attachment } from '../message/attachment.ts';
import { FOLDERS, type Folder } from '../message/folder.ts';
import type { Unsubscribe } from './unsubscribe.ts';

export { ATTACHMENT_KINDS, type Attachment, type AttachmentKind } from '../message/attachment.ts';
export { FOLDERS, type Folder } from '../message/folder.ts';

/** Someone on a `To` or `Cc` line, as the sender wrote them. */
export type Recipient = { readonly name?: string; readonly address: string };
/** A received body is fetched when the message is opened. Absent means loaded. */
export type BodyStatus = 'pending' | 'loading' | 'failed';
/**
 * Whether a DKIM signature vouches for the address the reader shows. `unverified` is not `forged`: a
 * forger can strip a signature, and lists and forwards break real ones. `checking` is never stored,
 * and never given to a surface that reads once (the CLI, the agent tools).
 */
export type SenderCheck =
  | { readonly status: 'verified'; readonly signedBy: string }
  | { readonly status: 'unverified' }
  | { readonly status: 'checking' };
/** One physical copy. `uidValidity` rides along because a uid means nothing without it. */
export type Location = {
  readonly mailbox: string;
  readonly folder: Folder;
  readonly uidValidity: number;
  readonly uid: number;
  /** `RFC822.SIZE` of this copy when the summary supplied it. */
  readonly rawSize?: number;
};
export type Message = {
  id: string;
  fromName: string;
  fromAddress: string;
  /** One of your addresses when the message arrived here, else its first recipient. */
  toAddress: string;
  /** `To` and `Cc` as the sender wrote them, in header order. Absent on a draft. */
  to?: readonly Recipient[];
  cc?: readonly Recipient[];
  /** Present only when it names someone other than From. */
  replyTo?: readonly Recipient[];
  /** Only your own copy of what you sent can carry these. */
  bcc?: readonly Recipient[];
  /** From the summary, so a search reaches them before the body is fetched. */
  attachmentNames?: readonly string[];
  /** Any copy of it is unseen. A search asks this; a row shows the conversation's `isUnread`. */
  isUnread?: boolean;
  /** Any copy of it is flagged. A search asks this; a row shows the conversation's `isStarred`. */
  isStarred?: boolean;
  at: number;
  body: string[];
  /** The sender's HTML, unsanitized; nothing renders it outside `HtmlBody`'s sandboxed frame. */
  html?: string;
  /** `body` is the sender's `text/plain` part verbatim. Absent on HTML, `body` is our reduction. */
  hasTextPart?: boolean;
  /** `body` is the sender's text part and their HTML part has words it lacks. */
  htmlSaysMore?: boolean;
  /** A CID allocation ceiling left one or more inline images unavailable. */
  inlineImagesTruncated?: boolean;
  /** Read with the body: null is no offer, absent is not read yet. */
  unsubscribe?: Unsubscribe | null;
  /** Read with the body. */
  senderCheck?: SenderCheck;
  bodyStatus?: BodyStatus;
  /** RFC822.SIZE from the summary fetch; checked before requesting the raw message. */
  rawSize?: number;
  /** The RFC 5322 Message-ID, angle brackets included. */
  messageId?: string;
  /** The `References` chain this message arrived with, oldest first. */
  references?: readonly string[];
  /**
   * Every physical copy on a server. Every IMAP command addresses one of these, since a copy's uid
   * changes on every move while `id` does not.
   */
  locations?: readonly Location[];
  attachments?: Attachment[];
  /** An unsent draft: `locations` is empty, so moves, flag writes and body fetches skip it. */
  isDraft?: boolean;
  /** The vault record behind a draft message. */
  draftKey?: string;
  draftId?: string;
};
export type Thread = {
  id: string;
  /** Every mailbox holding some of this conversation, in address order. */
  mailboxes: readonly string[];
  subject: string;
  messages: Message[];
  isUnread: boolean;
  isReplied: boolean;
  isStarred: boolean;
};
export type ThreadState = Thread & {
  /** Every folder this conversation occupies, across all mailboxes. */
  readonly folders: readonly Folder[];
  readonly foldersByMailbox: Readonly<Record<string, readonly Folder[]>>;
  /** Only a search has read it: no copy is in a synced window, so no view lists it. */
  readonly isFoundOnly?: true;
};

export const SIGNED_BY_DESCRIPTION =
  "the domain whose DKIM signature vouches for From, or null when it couldn't be verified. It says who sent the message, not that it is safe.";
export const HTML_SAYS_MORE_DESCRIPTION =
  'true only when the HTML has words the text lacks, so the text may be incomplete.';
/**
 * RFC 9051's UIDVALIDITY is never zero, so 0 marks a copy no server holds: sent mail kept in the
 * vault because its address has no mailbox, or a message this tab has just sent.
 */
export const VAULT_UID_VALIDITY = 0;

/**
 * A sender as compared. The local part is folded too: no mail server treats it otherwise in
 * practice, and DKIM vouches for the domain. No other normalisation: `a+news@` and `a@` are two.
 */
export const senderKeyOf = (address: string) => address.trim().toLowerCase();
/** Verified only for the address the reader shows: a signature for another From vouches for nothing. */
export const senderCheckOf = (
  dkim: { readonly from: string; readonly domain: string } | null,
  shownFrom: string,
): SenderCheck =>
  dkim && senderKeyOf(dkim.from) === senderKeyOf(shownFrom)
    ? { status: 'verified', signedBy: dkim.domain }
    : { status: 'unverified' };
export const signedByOf = (check: SenderCheck | undefined) =>
  check?.status === 'verified' ? check.signedBy : null;

/** Blank lines part paragraphs; a single line break stays inside one. */
export const toParagraphs = (text: string): string[] => {
  const normalized = text.includes('\r') ? text.replace(/\r\n/g, '\n') : text;
  return normalized
    .split(/\n{2,}/)
    .map(paragraph => paragraph.trim())
    .filter(paragraph => paragraph !== '');
};

/** Only where the Message-ID names one displayed message, else `physicalIdOf`. It survives a move. */
export const messageIdOf = (messageId: string) => `mid/${messageId}`;
/** Keyed by the vault record, never a Message-ID: a draft has none until sent. */
export const draftMessageIdOf = (draftKey: string) => `draft/${draftKey}`;
/** A uid read under one UIDVALIDITY may name other mail under another, so it is not acted on. */
export const renumberedText = (folder: Folder) =>
  `${folder} was renumbered; reopen the conversation`;
/** One physical copy, so the id changes when that copy moves. */
export const physicalIdOf = ({ mailbox, folder, uidValidity, uid }: Location) =>
  `${mailbox}/${folder}/${uidValidity}/${uid}`;

type Identified = { readonly id: string };
type ThreadLike = Identified & { readonly messages: readonly Identified[] };

/** By its own id, or any of its messages': the root can change when paging backfills older mail. */
export const threadByHandle = <T extends ThreadLike>(
  threads: readonly T[],
  handle: string,
): T | null =>
  threads.find(({ id }) => id === handle) ??
  threads.find(({ messages }) => messages.some(({ id }) => id === handle)) ??
  null;

/**
 * Each conversation once, in the order asked: two ids can name one thread, and a write resolved twice
 * would run twice.
 */
export const resolveHandles = <T extends ThreadLike>(
  threads: readonly T[],
  ids: readonly string[],
): readonly { readonly id: string; readonly thread: T | null }[] => {
  const resolved: { id: string; thread: T | null }[] = [];
  const unknownIds = new Set<string>();
  const resolvedThreadIds = new Set<string>();
  for (const id of ids) {
    const thread = threadByHandle(threads, id);
    const seenKeys = thread ? resolvedThreadIds : unknownIds;
    const key = thread ? thread.id : id;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    resolved.push({ id, thread });
  }
  return resolved;
};

type Foldered = { readonly folders: readonly Folder[] };
/** Something of it is in Archive and nothing is left in the inbox. */
export const isArchived = ({ folders }: Foldered) =>
  folders.includes('archive') && !folders.includes('inbox');
/** The whole conversation is in Trash. */
export const isTrashed = ({ folders }: Foldered) =>
  folders.length > 0 && folders.every(folder => folder === 'trash');
/** The whole conversation is in Junk, a reply you are drafting aside. */
export const isJunk = ({ folders }: Foldered) =>
  folders.includes('junk') && folders.every(folder => folder === 'junk' || folder === 'drafts');
/**
 * What `in:<folder>` asks. Archive means filed away, not merely a copy there, and Junk means all of
 * it, so nothing done from there reaches a copy kept elsewhere.
 */
export const holdsFolder = (folders: readonly Folder[], folder: Folder) => {
  if (folder === 'archive') return isArchived({ folders });
  return folder === 'junk' ? isJunk({ folders }) : folders.includes(folder);
};
/** Nothing in Junk: unsubscribing from spam confirms a live address. */
export const offeredUnsubscribe = (
  { unsubscribe, isDraft }: Pick<Message, 'unsubscribe' | 'isDraft'>,
  thread: Foldered,
): Unsubscribe | null => (isDraft || isJunk(thread) ? null : (unsubscribe ?? null));
export const attachmentsOf = ({ messages }: Thread) =>
  messages.flatMap(({ attachments = [] }) => attachments);
export const isServerCopy = ({ uidValidity }: Location) => uidValidity !== VAULT_UID_VALIDITY;
/** Whether a flag write or a move has anything on a server to change. */
export const isOnServer = ({ messages }: Pick<Thread, 'messages'>) =>
  messages.some(({ locations = [] }) => locations.some(isServerCopy));

/** The copies in the preferred mailbox, its exact spelling first, or all of them when it has none. */
const copiesPreferring = (copies: readonly Location[], preferredMailbox: string) => {
  const exactCopies = copies.filter(({ mailbox }) => mailbox === preferredMailbox);
  if (exactCopies.length > 0) return exactCopies;
  const preferredKey = preferredMailbox.toLowerCase();
  const foldedCopies = copies.filter(({ mailbox }) => mailbox.toLowerCase() === preferredKey);
  return foldedCopies.length > 0 ? foldedCopies : copies;
};

/** Any other folder before Sent, then `FOLDERS` order, then physical id, so the choice never varies. */
const compareRawCopies = (left: Location, right: Location): number => {
  const bySent = Number(left.folder === 'sent') - Number(right.folder === 'sent');
  if (bySent !== 0) return bySent;
  const byFolder = FOLDERS.indexOf(left.folder) - FOLDERS.indexOf(right.folder);
  if (byFolder !== 0) return byFolder;
  const leftId = physicalIdOf(left);
  const rightId = physicalIdOf(right);
  return leftId < rightId ? -1 : Number(leftId > rightId);
};

/** The server copy to read raw bytes from. */
export const selectRawCopy = (
  locations: readonly Location[],
  preferredMailbox?: string,
): Location | undefined => {
  const serverCopies = locations.filter(isServerCopy);
  const candidates =
    preferredMailbox === undefined
      ? serverCopies
      : copiesPreferring(serverCopies, preferredMailbox);
  return candidates.toSorted(compareRawCopies)[0];
};

/**
 * The mailboxes a message arrived at. The mailbox that sent it is never one, which keeps a deleted
 * Sent copy, now in Trash, from reading as received.
 */
export const inboxesOf = ({ fromAddress, locations = [] }: Message): readonly string[] => {
  const sender = fromAddress.toLowerCase();
  const arrivals = locations.filter(
    ({ folder, mailbox }) => folder !== 'sent' && mailbox.toLowerCase() !== sender,
  );
  return [...new Set(arrivals.map(({ mailbox }) => mailbox))];
};

/** To then Cc as one list, once per address, with every address you own read as a single "me". */
export const addresseesOf = (
  { to = [], cc = [] }: Message,
  ownedAddresses: readonly string[],
): readonly (Recipient | 'me')[] => {
  const ownedKeys = new Set(ownedAddresses.map(address => address.toLowerCase()));
  const addresseeByKey = new Map<string, Recipient | 'me'>();
  for (const recipient of [...to, ...cc]) {
    const addressKey = recipient.address.toLowerCase();
    const isOwned = ownedKeys.has(addressKey);
    const key = isOwned ? 'me' : addressKey;
    if (!addresseeByKey.has(key)) addresseeByKey.set(key, isOwned ? 'me' : recipient);
  }
  return [...addresseeByKey.values()];
};

/** The newest message that arrived at one of your addresses, since the newest of all may be yours. */
export const newestInbound = ({ messages }: Thread, ownedAddresses: readonly string[]) =>
  messages.findLast(({ toAddress }) => ownedAddresses.includes(toAddress)) ?? messages.at(-1);
