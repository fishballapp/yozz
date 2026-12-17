import type { ImapAddress, ImapMessageSummary } from '@yozz.app/imap';
import { addressList } from '../message/address-list.ts';
import type { FileReference } from '../message/file-reference.ts';
import { parseInternalDate } from './internal-date.ts';
import {
  FOLDERS,
  type Folder,
  type Location,
  messageIdOf,
  physicalIdOf,
  VAULT_UID_VALIDITY,
} from './thread.ts';
import { baseSubject, type ThreadableMessage } from './threading.ts';

/** A folder's summaries with the UIDVALIDITY they were read under; uids mean nothing without it. */
export type FolderRead = {
  readonly uidValidity: number;
  readonly summaries: readonly ImapMessageSummary[];
};
export type FolderSummaries = Partial<Record<Folder, FolderRead>>;
/** Every mailbox's folders, keyed by address: what one grouping pass reads. */
export type MailboxSummaries = Readonly<Record<string, FolderSummaries>>;

/** Sent mail the vault holds because no mailbox does, or this tab's copy until a mailbox's syncs. */
export type VaultSentMessage = Readonly<
  Record<'messageId' | 'date' | 'from' | 'to' | 'cc' | 'subject' | 'body', string>
> & {
  readonly at: number;
  /** Who it was blind-copied to, when a record kept it. */
  readonly bcc?: string;
  readonly inReplyTo?: string;
  readonly references?: readonly string[];
  /** In R2. Only the vault's own copy names any: a mailbox's holds its files itself. */
  readonly attachments?: readonly FileReference[];
};

export const UNREAD_BIT = 1;
export const STARRED_BIT = 2;
export const REPLIED_BIT = 4;

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

/** One message and every copy of it. The lead copy, `locations[0]`, speaks for all of them. */
export type CollectedMessage = Mutable<ThreadableMessage> & {
  /** Oldest first, as `compareCopies` orders them. */
  readonly locations: Location[];
  leadLocation: Location;
  leadSummary: ImapMessageSummary;
  /** When the lead copy was received, in epoch milliseconds. */
  at: number;
  /** The union over the copies: a message read in one mailbox is still unread in the other. */
  flagBits: number;
  readonly precomputedBaseSubject: string;
};

type Collection = {
  readonly messages: CollectedMessage[];
  /** Different messages can carry one Message-ID. */
  readonly messagesByMessageId: Map<string, CollectedMessage[]>;
  readonly baseSubjectBySubject: Map<string, string>;
  /** Of the messages with several copies only, to place the next copy among them. */
  readonly receivedAtByLocation: Map<Location, number>;
};

/** The folders whose messages are mail. A server-side draft threaded in would count as unread mail. */
const MAIL_FOLDERS = FOLDERS.filter(folder => folder !== 'drafts');

/**
 * A Message-ID an id may carry: printable ASCII in angle brackets, of a sane length. An id is shown
 * outside the mail-content framing of every client, so anything else uses the location form.
 */
const PRINTABLE_MESSAGE_ID = /^<[\x21-\x3d\x3f-\x7e]{1,250}>$/;

export const addressOf = (address: ImapAddress | undefined): string | null =>
  address?.mailbox && address.host ? `${address.mailbox}@${address.host}` : null;

export const isJunkMessage = ({ leadLocation }: CollectedMessage) => leadLocation.folder === 'junk';

const receivedAtOf = ({ internalDate, envelope }: ImapMessageSummary): number => {
  const internal = parseInternalDate(internalDate);
  if (internal !== null) return internal;
  if (envelope?.date) {
    // RFC 5322 dates arrive in every obsolete form (named zones, comments, two-digit years), which
    // only `Date.parse` reads; Temporal parses ISO 8601 alone.
    // biome-ignore lint/plugin/no-date: Parses a mail Date header, which RFC 5322 writes in forms Temporal cannot read.
    const parsed = Date.parse(envelope.date);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
};

/** Servers nearly always send a system flag in its canonical case; `toUpperCase` is for the rest. */
const isFlag = (flag: string, canonical: string, upperCase: string) =>
  flag === canonical || (flag.length === canonical.length && flag.toUpperCase() === upperCase);

const flagBitsOf = (flags: readonly string[]): number => {
  let bits = UNREAD_BIT;
  for (const flag of flags) {
    if (isFlag(flag, '\\Seen', '\\SEEN')) {
      bits &= ~UNREAD_BIT;
    } else if (isFlag(flag, '\\Flagged', '\\FLAGGED')) {
      bits |= STARRED_BIT;
    } else if (isFlag(flag, '\\Answered', '\\ANSWERED')) {
      bits |= REPLIED_BIT;
    }
  }
  return bits;
};

const compareStrings = (left: string, right: string) => (left < right ? -1 : Number(left > right));

/**
 * Oldest first, ties by FOLDERS order then physical id, so the lead copy never depends on sync
 * order and is the liveliest one.
 */
const compareCopies = (
  leftAt: number,
  left: Location,
  rightAt: number,
  right: Location,
): number => {
  if (leftAt !== rightAt) return leftAt - rightAt;
  if (left.folder !== right.folder) {
    return FOLDERS.indexOf(left.folder) - FOLDERS.indexOf(right.folder);
  }
  // A physical id opens with its mailbox, so most ties settle here without building either id.
  if (!left.mailbox.startsWith(right.mailbox) && !right.mailbox.startsWith(left.mailbox)) {
    return compareStrings(left.mailbox, right.mailbox);
  }
  return compareStrings(physicalIdOf(left), physicalIdOf(right));
};

/**
 * Copies are one message on equal Message-ID, From, envelope Date and base subject (not
 * INTERNALDATE, which differs between the Inbox and Sent copies). A copy in Junk joins only other
 * Junk copies: spam that shares a real message's Message-ID must not take its place.
 * See DECISIONS.md, "Threads span accounts, and an id stops naming one".
 */
const isSameMessage = (message: CollectedMessage, copy: CollectedMessage): boolean => {
  const messageEnvelope = message.leadSummary.envelope;
  const copyEnvelope = copy.leadSummary.envelope;
  return (
    isJunkMessage(message) === isJunkMessage(copy) &&
    message.precomputedBaseSubject === copy.precomputedBaseSubject &&
    (messageEnvelope?.date ?? '') === (copyEnvelope?.date ?? '') &&
    addressOf(messageEnvelope?.from?.[0]) === addressOf(copyEnvelope?.from?.[0])
  );
};

const baseSubjectOf = (
  { baseSubjectBySubject }: Collection,
  { envelope }: ImapMessageSummary,
): string => {
  const subject = envelope?.subject;
  if (!subject) return '';
  const known = baseSubjectBySubject.get(subject);
  if (known !== undefined) return known;
  const computed = baseSubject(subject);
  baseSubjectBySubject.set(subject, computed);
  return computed;
};

/** A message as its only copy tells it. */
const messageFromCopy = (
  location: Location,
  summary: ImapMessageSummary,
  at: number,
  copyBaseSubject: string,
): CollectedMessage => {
  const { envelope, flags, references, gmailThreadId } = summary;
  return {
    id: '',
    locations: [location],
    leadLocation: location,
    leadSummary: summary,
    at,
    flagBits: flagBitsOf(flags),
    messageId: envelope?.messageId ?? null,
    inReplyTo: envelope?.inReplyTo ?? null,
    references,
    subject: envelope?.subject ?? null,
    precomputedBaseSubject: copyBaseSubject,
    gmailThreadId,
    gmailMailbox: location.mailbox,
  };
};

const addCopyTo = (
  message: CollectedMessage,
  copy: CollectedMessage,
  { receivedAtByLocation }: Collection,
) => {
  message.flagBits |= copy.flagBits;
  const { locations, flagBits } = message;
  if (locations.length === 1) receivedAtByLocation.set(message.leadLocation, message.at);
  receivedAtByLocation.set(copy.leadLocation, copy.at);
  const laterIndex = locations.findIndex(
    location =>
      compareCopies(receivedAtByLocation.get(location) ?? 0, location, copy.at, copy.leadLocation) >
      0,
  );
  locations.splice(laterIndex === -1 ? locations.length : laterIndex, 0, copy.leadLocation);
  // The copy leads now: everything but what the copies share is read from it.
  if (laterIndex === 0) Object.assign(message, copy, { locations, flagBits });
};

const collectCopy = (collection: Collection, location: Location, summary: ImapMessageSummary) => {
  const copy = messageFromCopy(
    location,
    summary,
    receivedAtOf(summary),
    baseSubjectOf(collection, summary),
  );
  const { messages, messagesByMessageId } = collection;
  // A copy with no Message-ID is its own message.
  if (!copy.messageId) {
    messages.push(copy);
    return;
  }
  const sharingMessageId = messagesByMessageId.get(copy.messageId);
  if (!sharingMessageId) {
    messages.push(copy);
    messagesByMessageId.set(copy.messageId, [copy]);
    return;
  }
  const existing = sharingMessageId.find(message => isSameMessage(message, copy));
  if (existing) {
    addCopyTo(existing, copy, collection);
    return;
  }
  messages.push(copy);
  sharingMessageId.push(copy);
};

/**
 * `mid/` is only a name when it names one message. Mail is counted apart from Junk, so whether spam
 * carrying a real Message-ID is loaded never renames that message; a Junk message takes `mid/` only
 * where no mail does, so one moved wholly into or out of Junk keeps its id.
 */
const idOf = (message: CollectedMessage, { messagesByMessageId }: Collection): string => {
  const { messageId, leadLocation } = message;
  if (!messageId || !PRINTABLE_MESSAGE_ID.test(messageId)) return physicalIdOf(leadLocation);
  const sharingMessageId = messagesByMessageId.get(messageId) ?? [];
  const isOnlyOne =
    sharingMessageId.length === 1 ||
    (!isJunkMessage(message) &&
      sharingMessageId.filter(other => !isJunkMessage(other)).length === 1);
  return isOnlyOne ? messageIdOf(messageId) : physicalIdOf(leadLocation);
};

/** By the composer's own rule, which is the one the send used: commas, semicolons and spaces. */
const asImapAddresses = (list: string): readonly ImapAddress[] =>
  addressList(list).flatMap(address => {
    const at = address.lastIndexOf('@');
    return at > 0
      ? [{ name: null, mailbox: address.slice(0, at).trim(), host: address.slice(at + 1).trim() }]
      : [];
  });

/**
 * `VAULT_UID_VALIDITY` marks a location no server issued. When the same message later turns up in a
 * real Sent folder the two are copies of one message.
 */
const vaultLocationOf = ({ from }: VaultSentMessage): Location => ({
  mailbox: from,
  folder: 'sent',
  uidValidity: VAULT_UID_VALIDITY,
  uid: 0,
});

const vaultSummaryOf = (sent: VaultSentMessage): ImapMessageSummary => {
  const from = asImapAddresses(sent.from);
  return {
    seq: 0,
    uid: 0,
    flags: ['\\Seen'],
    internalDate: null,
    size: null,
    envelope: {
      date: sent.date,
      subject: sent.subject,
      subjectRaw: sent.subject,
      from,
      sender: from,
      replyTo: from,
      to: asImapAddresses(sent.to),
      cc: asImapAddresses(sent.cc),
      bcc: asImapAddresses(sent.bcc ?? ''),
      inReplyTo: sent.inReplyTo ?? null,
      messageId: sent.messageId,
    },
    references: sent.references ?? [],
    gmailThreadId: null,
    attachmentNames: [],
  };
};

const collectFolder = (
  collection: Collection,
  mailbox: string,
  folder: Folder,
  { uidValidity, summaries }: FolderRead,
) => {
  for (const summary of summaries) {
    const { uid, size } = summary;
    const location: Location =
      size === null
        ? { mailbox, folder, uidValidity, uid }
        : { mailbox, folder, uidValidity, uid, rawSize: size };
    collectCopy(collection, location, summary);
  }
};

/** Every message the mailboxes and the vault hold, its copies collapsed into one, oldest first. */
export const collectMessages = (
  byMailbox: MailboxSummaries,
  vaultSent: readonly VaultSentMessage[],
): readonly CollectedMessage[] => {
  const collection: Collection = {
    messages: [],
    messagesByMessageId: new Map(),
    baseSubjectBySubject: new Map(),
    receivedAtByLocation: new Map(),
  };
  for (const sent of vaultSent) {
    collectCopy(collection, vaultLocationOf(sent), vaultSummaryOf(sent));
  }
  for (const [mailbox, byFolder] of Object.entries(byMailbox)) {
    for (const folder of MAIL_FOLDERS) {
      const read = byFolder[folder];
      if (read) collectFolder(collection, mailbox, folder, read);
    }
  }
  // Only now: a later copy can still become a message's lead, or share its Message-ID.
  for (const message of collection.messages) message.id = idOf(message, collection);
  return collection.messages.sort((left, right) =>
    compareCopies(left.at, left.leadLocation, right.at, right.leadLocation),
  );
};
