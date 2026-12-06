import type { Unsubscribe } from './unsubscribe.ts';

/** The shape of mail as the UI sees it. Dev fixtures are `data/mail.ts`; real mail arrives with IMAP. */
export type Attachment = {
  name: string;
  /** Bytes; formatted by `formatBytes`. */
  size: number;
  kind: 'pdf' | 'image' | 'archive' | 'sheet' | 'other';
  /** Absent on fixture data, in which case it is sent as octet-stream. */
  mimeType?: string;
  /** Read from the picker for a draft, from the fetched message for a received one. */
  content?: Uint8Array<ArrayBuffer>;
  /** Kept in R2 under this id (`FileStore`), so it is read when it is opened. */
  fileId?: string;
};

/** Someone on a `To` or `Cc` line, as the sender wrote them. */
export type Recipient = { readonly name?: string; readonly address: string };

/** A received body is fetched when the message is opened. Absent means loaded. */
export type BodyStatus = 'pending' | 'loading' | 'failed';

/**
 * Whether a DKIM signature the reader checked itself (`verifySender`) vouches for a message's From,
 * and for the address the reader shows. `unverified` is not `forged`: a forger can strip a
 * signature, and lists and forwards break real ones, so it only means YOZZ cannot say. `checking`
 * is neither: the body is on screen and the answer is not in yet. It is never stored, and never
 * given to a surface that reads once (the CLI, the agent tools), which wait for the answer.
 */
export type SenderCheck =
  | { readonly status: 'verified'; readonly signedBy: string }
  | { readonly status: 'unverified' }
  | { readonly status: 'checking' };

/**
 * A sender as compared: the whole address, lowercased. The domain is case-insensitive by RFC 5321;
 * the local part is folded too, because no mail server treats it otherwise in practice, and DKIM
 * vouches for the domain, so case in the local part could protect nothing. No other
 * normalisation: `a+news@` and `a@` are two senders.
 */
export const senderKeyOf = (address: string): string => address.trim().toLowerCase();

/** Verified only for the address the reader shows: a signature for another From vouches for nothing here. */
export const senderCheckOf = (
  dkim: { readonly from: string; readonly domain: string } | null,
  shownFrom: string,
): SenderCheck =>
  dkim !== null && senderKeyOf(dkim.from) === senderKeyOf(shownFrom)
    ? { status: 'verified', signedBy: dkim.domain }
    : { status: 'unverified' };

/**
 * The domain that signed the message, or null: what every surface (panel, CLI, agent tools) reports
 * of a `SenderCheck`. Null for `checking` too, so only a surface that waited for the answer may
 * word a null as "couldn't be verified".
 */
export const signedByOf = (check: SenderCheck | undefined): string | null =>
  check?.status === 'verified' ? check.signedBy : null;

/** The one description of `signedBy`, so the CLI and the agent tools cannot word it differently. */
export const SIGNED_BY_DESCRIPTION =
  "the domain whose DKIM signature vouches for From, or null when it couldn't be verified. It says who sent the message, not that it is safe.";

/** The one description of `htmlSaysMore`, so the CLI and the agent tools cannot word it differently. */
export const HTML_SAYS_MORE_DESCRIPTION =
  'true only when the HTML has words the text lacks, so the text may be incomplete.';

export type Message = {
  id: string;
  fromName: string;
  fromAddress: string;
  /** The first recipient: one of your addresses when the message arrived here. `newestInbound` tells the two apart. */
  toAddress: string;
  /** `To` and `Cc` as the sender wrote them, in header order. Absent on a draft. */
  to?: readonly Recipient[];
  cc?: readonly Recipient[];
  /** Where the sender wants replies to go, present only when it names someone other than From. */
  replyTo?: readonly Recipient[];
  /** Only your own copy of what you sent can carry these. */
  bcc?: readonly Recipient[];
  /** What its parts are named, from the summary, so a search reaches it before its body is fetched. */
  attachmentNames?: readonly string[];
  /** Any copy of it is unseen. A search asks this; a row shows the conversation's `isUnread`. */
  isUnread?: boolean;
  /** Any copy of it is flagged. A search asks this; a row shows the conversation's `isStarred`. */
  isStarred?: boolean;
  at: number;
  body: string[];
  /** The sender's HTML body, unsanitized; nothing renders it outside `HtmlBody`'s sandboxed frame. */
  html?: string;
  /** `body` is the sender's `text/plain` part verbatim. Absent on an HTML message means `body` is our reduction. */
  hasTextPart?: boolean;
  /** `body` is the sender's text part and their HTML part has words it lacks (`htmlHasWordsTextLacks`). */
  htmlSaysMore?: boolean;
  /** A CID allocation ceiling left one or more inline images unavailable. */
  inlineImagesTruncated?: boolean;
  /** What its `List-Unsubscribe` offers. Read with the body: null is no offer, absent is not read yet. */
  unsubscribe?: Unsubscribe | null;
  /** Whether DKIM vouches for From. Read with the body. */
  senderCheck?: SenderCheck;
  bodyStatus?: BodyStatus;
  /** RFC822.SIZE from the summary fetch; checked before requesting the raw message. */
  rawSize?: number;
  /** The RFC 5322 Message-ID, angle brackets included. */
  messageId?: string;
  /** The `References` chain this message arrived with, oldest first; a reply sends its parent's chain plus the parent. */
  references?: readonly string[];
  /**
   * Every physical copy on a server; every IMAP command addresses one of these, since a copy's uid
   * changes on every move while `id` does not. A list because one message can sit in two mailboxes
   * once threads span them.
   */
  locations?: readonly Location[];
  attachments?: Attachment[];
  /** An unsent draft: `locations` is empty, so moves, flag writes and body fetches skip it. */
  isDraft?: boolean;
  /** The vault record behind a draft message. */
  draftKey?: string;
  draftId?: string;
};

/** `Message.body` from text: blank lines part paragraphs, a single line break stays inside one. */
export const toParagraphs = (text: string): string[] =>
  text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.trim())
    .filter(paragraph => paragraph !== '');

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

/** One physical copy. `uidValidity` rides along because a uid means nothing without it. */
export type Location = {
  readonly mailbox: string;
  readonly folder: Folder;
  readonly uidValidity: number;
  readonly uid: number;
  /** `RFC822.SIZE` of this physical copy when the summary supplied it. */
  readonly rawSize?: number;
};

/** The IMAP folders a sync reads. A closed set, so an id can carry one. */
export type Folder = 'inbox' | 'sent' | 'archive' | 'trash' | 'junk' | 'drafts';

export const FOLDERS: readonly Folder[] = ['inbox', 'sent', 'archive', 'trash', 'junk', 'drafts'];

/**
 * `mid/<Message-ID>` when that Message-ID names exactly one displayed message across every mailbox,
 * else the physical form below. No mailbox prefix, and the form survives a move; see DECISIONS.md.
 * The URL carries it as a splat, so `/t/mid/<abc@example.com>` reads as typed.
 */
export const messageIdOf = (messageId: string) => `mid/${messageId}`;

/** Keyed by the vault record, never a Message-ID: a draft has none until sent. */
export const draftIdOf = (draftKey: string) => `draft/${draftKey}`;

/** Its own id, or the id of any message in it: the root can change when paging backfills an older message. */
export const threadByHandle = <T extends { id: string; messages: readonly { id: string }[] }>(
  threads: readonly T[],
  handle: string,
): T | null =>
  threads.find(thread => thread.id === handle) ??
  threads.find(thread => thread.messages.some(message => message.id === handle)) ??
  null;

/**
 * Each conversation once, in the order asked: two ids from different calls can name one thread, and
 * a write resolved twice ran twice. A handle that names nothing comes back with `thread: null`.
 */
export const resolveHandles = <T extends { id: string; messages: readonly { id: string }[] }>(
  threads: readonly T[],
  ids: readonly string[],
): readonly { readonly id: string; readonly thread: T | null }[] => {
  const entries: { id: string; thread: T | null }[] = [];
  for (const id of ids) {
    const thread = threadByHandle(threads, id);
    const seen = entries.some(entry =>
      thread === null ? entry.id === id : entry.thread?.id === thread.id,
    );
    if (!seen) entries.push({ id, thread });
  }
  return entries;
};

/** Why a uid read under one UIDVALIDITY is not written or fetched under another: it may name other mail. */
export const renumberedText = (folder: Folder) =>
  `${folder} was renumbered; reopen the conversation`;

/** The fallback for mail with no unique Message-ID: one physical copy, which changes when that copy moves. */
export const physicalIdOf = ({ mailbox, folder, uidValidity, uid }: Location) =>
  `${mailbox}/${folder}/${uidValidity}/${uid}`;

/** Where a thread's messages sit; a conversation is spread across folders. */
type Foldered = { readonly folders: readonly Folder[] };

/** Something of it is in Archive and nothing is left in the inbox. */
export const isArchived = ({ folders }: Foldered) =>
  folders.includes('archive') && !folders.includes('inbox');

/**
 * What `in:<folder>` asks of a conversation holding `folders`: Archive means filed away, not merely a
 * copy there, and Junk means all of it, so nothing done from there reaches a copy kept elsewhere.
 */
export const holdsFolder = (folders: readonly Folder[], folder: Folder) => {
  if (folder === 'archive') return isArchived({ folders });
  if (folder === 'junk') return isJunk({ folders });
  return folders.includes(folder);
};

/** The whole conversation is in Trash. */
export const isTrashed = ({ folders }: Foldered) =>
  folders.length > 0 && folders.every(folder => folder === 'trash');

/**
 * The whole conversation is in Junk, a reply you are drafting aside. A sync makes every Junk message a
 * conversation of its own, but a move to Junk leaves your Sent copies where they were until it lands.
 */
export const isJunk = ({ folders }: Foldered) =>
  folders.includes('junk') && folders.every(folder => folder === 'junk' || folder === 'drafts');

/**
 * What a message's `List-Unsubscribe` offers a person or an agent to act on, or null. Nothing in
 * Junk: unsubscribing from spam confirms a live address. Every surface asks this, so none offers
 * what another withholds.
 */
export const offeredUnsubscribe = (
  { unsubscribe, isDraft }: Pick<Message, 'unsubscribe' | 'isDraft'>,
  thread: Foldered,
): Unsubscribe | null => (isDraft === true || isJunk(thread) ? null : (unsubscribe ?? null));

/** A thread has an attachment when any of its messages does. */
export const attachmentsOf = (thread: Thread) =>
  thread.messages.flatMap(message => message.attachments ?? []);

/**
 * RFC 9051's UIDVALIDITY is a non-zero number, so 0 marks a copy no server holds: sent mail kept in
 * the vault because its address has no mailbox to keep it in, or a message this tab has just sent.
 */
export const VAULT_UID_VALIDITY = 0;

/** A copy a server holds, so a flag write or a move has something there to change. */
export const isServerCopy = ({ uidValidity }: Location) => uidValidity !== VAULT_UID_VALIDITY;

/**
 * Picks the deterministic physical server copy to read or export raw bytes from. When
 * `preferredMailbox` holds a copy (an address view), only its copies compete; otherwise every
 * mailbox does. Non-`sent` copies win over `sent`, then `FOLDERS` order, then physical id.
 */
export const selectRawCopy = (
  locations: readonly Location[],
  preferredMailbox?: string,
): Location | undefined => {
  const serverCopies = locations.filter(isServerCopy);
  if (serverCopies.length === 0) return undefined;
  const exactCopies =
    preferredMailbox === undefined
      ? []
      : serverCopies.filter(({ mailbox }) => mailbox === preferredMailbox);
  const preferredCopies =
    exactCopies.length > 0 || preferredMailbox === undefined
      ? exactCopies
      : serverCopies.filter(
          ({ mailbox }) => mailbox.toLowerCase() === preferredMailbox.toLowerCase(),
        );
  const candidates = preferredCopies.length > 0 ? preferredCopies : serverCopies;
  return candidates.toSorted((left, right) => {
    const bySent = Number(left.folder === 'sent') - Number(right.folder === 'sent');
    if (bySent !== 0) return bySent;
    const byFolder = FOLDERS.indexOf(left.folder) - FOLDERS.indexOf(right.folder);
    if (byFolder !== 0) return byFolder;
    const leftId = physicalIdOf(left);
    const rightId = physicalIdOf(right);
    if (leftId < rightId) return -1;
    return leftId > rightId ? 1 : 0;
  })[0];
};

/**
 * Some copy of it is on a server. A conversation of drafts, vault-held sent mail or a message whose
 * Sent copy has not synced (or failed) has nothing a star, an unread mark or a move could change.
 */
export const isOnServer = ({ messages }: Pick<Thread, 'messages'>) =>
  messages.some(message => (message.locations ?? []).some(isServerCopy));

/**
 * The mailboxes a message arrived at, once each. Empty for mail you sent, unless another of your
 * addresses received it too. The mailbox that sent it is never an arrival, which keeps a deleted
 * Sent copy, now in Trash, from reading as received.
 */
export const inboxesOf = (message: Message): readonly string[] => [
  ...new Set(
    (message.locations ?? [])
      .filter(
        ({ mailbox, folder }) =>
          folder !== 'sent' && mailbox.toLowerCase() !== message.fromAddress.toLowerCase(),
      )
      .map(({ mailbox }) => mailbox),
  ),
];

/**
 * Gmail's "to me, Alice": To then Cc as one list, once per address, with every address you own read
 * as a single "me". Empty when nobody is named, which is the Bcc's `undisclosed-recipients:;`.
 */
export const addresseesOf = (
  message: Message,
  ownedAddresses: readonly string[],
): readonly (Recipient | 'me')[] => {
  const owned = new Set(ownedAddresses.map(address => address.toLowerCase()));
  const byKey = new Map<string, Recipient | 'me'>();
  for (const recipient of [...(message.to ?? []), ...(message.cc ?? [])]) {
    const address = recipient.address.toLowerCase();
    const key = owned.has(address) ? 'me' : address;
    if (!byKey.has(key)) byKey.set(key, key === 'me' ? 'me' : recipient);
  }
  return [...byKey.values()];
};

/** The newest message that arrived at one of your addresses; `messages.at(-1)` may be yours. Falls back to the newest. */
export const newestInbound = (thread: Thread, ownedAddresses: readonly string[]) =>
  thread.messages.findLast(message => ownedAddresses.includes(message.toAddress)) ??
  thread.messages[thread.messages.length - 1];

/** A thread as a view shows it: which folders it occupies, and the questions the views ask of that. */
export type ThreadState = Thread & {
  /** Every folder this conversation occupies, across all mailboxes. */
  readonly folders: readonly Folder[];
  /** Per mailbox: an address's view is a predicate over one mailbox's copies. */
  readonly foldersByMailbox: Readonly<Record<string, readonly Folder[]>>;
  /** Only a search has read it: no copy is in a synced window, so no view lists it. */
  readonly isFoundOnly?: true;
};
