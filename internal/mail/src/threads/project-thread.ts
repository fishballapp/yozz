import type { ImapAddress } from '@yozz.app/imap';
import { withoutDirectionOverrides } from '../message/direction-controls.ts';
import type { FileReference } from '../message/file-reference.ts';
import {
  addressOf,
  type CollectedMessage,
  REPLIED_BIT,
  STARRED_BIT,
  UNREAD_BIT,
  type VaultSentMessage,
} from './collect-messages.ts';
import {
  type Attachment,
  FOLDERS,
  type Folder,
  type Message,
  type Recipient,
  type ThreadState,
  toParagraphs,
} from './thread.ts';

export const NO_SUBJECT = '(no subject)';

/** One bit per folder, at its place in `FOLDERS`, so a set of folders is a number. */
const FOLDER_BIT: Readonly<Record<Folder, number>> = {
  inbox: 1 << 0,
  sent: 1 << 1,
  archive: 1 << 2,
  trash: 1 << 3,
  junk: 1 << 4,
  drafts: 1 << 5,
};
/** Every possible set of folders, listed once in `FOLDERS` order and shared by all threads. */
const FOLDERS_BY_BITS: readonly (readonly Folder[])[] = Array.from(
  { length: 1 << FOLDERS.length },
  (_, bits) => FOLDERS.filter(folder => (bits & FOLDER_BIT[folder]) !== 0),
);

const NO_RECIPIENTS: readonly Recipient[] = [];

/** A record's files on a message: opened from R2, since their bytes are not here. */
export const attachmentsInR2 = (
  files: readonly FileReference[] | undefined,
): { attachments?: Attachment[] } =>
  files?.length ? { attachments: files.map(({ id, ...file }) => ({ ...file, fileId: id })) } : {};

/** A name or subject as the sender wrote it, minus what could reorder the text around it. */
const shown = (text: string | null | undefined): string =>
  text ? withoutDirectionOverrides(text).trim() : '';

/**
 * A group-syntax marker has no mailbox or host, so it is not a recipient. A name that only repeats
 * the address (Outlook's `"bob@x.com" <bob@x.com>`) is no name.
 */
const recipientsIn = (addresses: readonly ImapAddress[] | undefined): readonly Recipient[] => {
  if (!addresses?.length) return NO_RECIPIENTS;
  const recipients: Recipient[] = [];
  for (const imapAddress of addresses) {
    const address = addressOf(imapAddress);
    if (address === null) continue;
    const name = shown(imapAddress.name);
    const isName = name !== '' && name.toLowerCase() !== address.toLowerCase();
    recipients.push(isName ? { address, name } : { address });
  }
  return recipients;
};

/** The server fills an absent Reply-To with From (RFC 9051 §7.5.2), so only another address is news. */
const replyToElsewhere = (
  replyTo: readonly ImapAddress[] | undefined,
  from: ImapAddress | undefined,
): readonly Recipient[] => {
  const first = replyTo?.[0];
  const isFilledFromFrom =
    replyTo?.length === 1 && first?.mailbox === from?.mailbox && first?.host === from?.host;
  if (isFilledFromFrom) return NO_RECIPIENTS;
  const recipients = recipientsIn(replyTo);
  const fromAddress = addressOf(from)?.toLowerCase();
  return recipients.some(({ address }) => address.toLowerCase() !== fromAddress)
    ? recipients
    : NO_RECIPIENTS;
};

/**
 * `toAddress` is read from a copy that arrived (any folder but Sent); a message with only Sent
 * copies is one you wrote. With copies in two mailboxes the earliest arriving one wins.
 */
const messageOf = ({
  id,
  leadSummary: { envelope, attachmentNames, size, references },
  leadLocation,
  locations,
  at,
  flagBits,
}: CollectedMessage): Message => {
  const from = envelope?.from?.[0];
  const fromAddress = addressOf(from);
  const arrived = locations.find(({ folder }) => folder !== 'sent');
  const owner = (arrived ?? leadLocation).mailbox;
  const isOutbound = !arrived || fromAddress?.toLowerCase() === owner.toLowerCase();
  const to = recipientsIn(envelope?.to);
  const message: Message = {
    id,
    locations,
    fromName: shown(from?.name) || fromAddress || owner,
    fromAddress: fromAddress ?? '',
    // Your own copy went to whoever the envelope names; everything else arrived here whatever its To says.
    toAddress: isOutbound ? (to[0]?.address ?? '') : owner,
    to,
    cc: recipientsIn(envelope?.cc),
    at,
    body: [],
    bodyStatus: 'pending',
  };
  // Assigned rather than spread: this runs for every synced message on every grouping.
  const replyTo = replyToElsewhere(envelope?.replyTo, from);
  if (replyTo.length > 0) message.replyTo = replyTo;
  const bcc = recipientsIn(envelope?.bcc);
  if (bcc.length > 0) message.bcc = bcc;
  if (attachmentNames.length > 0) message.attachmentNames = attachmentNames;
  if (size !== null) message.rawSize = size;
  if (envelope?.messageId) message.messageId = envelope.messageId;
  if (references.length > 0) message.references = references;
  if ((flagBits & UNREAD_BIT) !== 0) message.isUnread = true;
  if ((flagBits & STARRED_BIT) !== 0) message.isStarred = true;
  return message;
};

/** A vault-held message carries its own text; `pending` would spin for ever. */
const withVaultBody = (message: Message, { body, attachments }: VaultSentMessage): Message => ({
  ...message,
  body: toParagraphs(body),
  hasTextPart: true,
  bodyStatus: undefined,
  ...attachmentsInR2(attachments),
});

/** Where a thread's copies sit. Most threads sit in one mailbox, and those build no map. */
const placesOf = (
  members: readonly CollectedMessage[],
  rootMailbox: string,
): Pick<ThreadState, 'mailboxes' | 'folders' | 'foldersByMailbox'> => {
  let folderBits = 0;
  let folderBitsByMailbox: Map<string, number> | null = null;
  for (const { locations } of members) {
    for (const { mailbox, folder } of locations) {
      // Until a second mailbox turns up, every bit seen so far is the root's.
      if (folderBitsByMailbox === null && mailbox !== rootMailbox) {
        folderBitsByMailbox = new Map([[rootMailbox, folderBits]]);
      }
      const folderBit = FOLDER_BIT[folder];
      folderBits |= folderBit;
      folderBitsByMailbox?.set(mailbox, (folderBitsByMailbox.get(mailbox) ?? 0) | folderBit);
    }
  }
  const folders = FOLDERS_BY_BITS[folderBits] ?? [];
  if (folderBitsByMailbox === null) {
    return { mailboxes: [rootMailbox], folders, foldersByMailbox: { [rootMailbox]: folders } };
  }
  const mailboxes = [...folderBitsByMailbox.keys()].sort();
  const foldersByMailbox: Record<string, readonly Folder[]> = {};
  for (const mailbox of mailboxes) {
    foldersByMailbox[mailbox] = FOLDERS_BY_BITS[folderBitsByMailbox.get(mailbox) ?? 0] ?? [];
  }
  return { mailboxes, folders, foldersByMailbox };
};

/** One conversation as the UI shows it, from its messages oldest first. */
export const projectThread = (
  members: readonly CollectedMessage[],
  vaultSentByMessageId: ReadonlyMap<string, VaultSentMessage>,
): ThreadState => {
  const root = members[0];
  if (root === undefined) throw new Error('A thread has at least one message');
  let flagBits = 0;
  const messages: Message[] = [];
  for (const member of members) {
    flagBits |= member.flagBits;
    const message = messageOf(member);
    const held = member.messageId ? vaultSentByMessageId.get(member.messageId) : undefined;
    messages.push(held ? withVaultBody(message, held) : message);
  }
  return {
    id: root.id,
    subject: shown(root.leadSummary.envelope?.subject) || NO_SUBJECT,
    messages,
    isUnread: (flagBits & UNREAD_BIT) !== 0,
    isReplied: (flagBits & REPLIED_BIT) !== 0,
    isStarred: (flagBits & STARRED_BIT) !== 0,
    ...placesOf(members, root.leadLocation.mailbox),
  };
};
