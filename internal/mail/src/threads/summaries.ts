import type { ListedDraft } from '../message/listed-draft.ts';
import {
  type CollectedMessage,
  collectMessages,
  isJunkMessage,
  type MailboxSummaries,
  type VaultSentMessage,
} from './collect-messages.ts';
import { attachmentsInR2, NO_SUBJECT, projectThread } from './project-thread.ts';
import { draftMessageIdOf, type Message, type ThreadState, toParagraphs } from './thread.ts';
import { groupThreadIndices } from './threading.ts';

export type {
  FolderRead,
  FolderSummaries,
  MailboxSummaries,
  VaultSentMessage,
} from './collect-messages.ts';
export { parseInternalDate } from './internal-date.ts';

/**
 * Junk is each message on its own: a spam "Re: invoice" must not join a real conversation by its
 * subject or its References.
 */
const groupMessages = (
  messages: readonly CollectedMessage[],
): readonly (readonly CollectedMessage[])[] => {
  const { mail = [], junk = [] } = Object.groupBy(messages, message =>
    isJunkMessage(message) ? 'junk' : 'mail',
  );
  const conversations = groupThreadIndices(mail).map(indices => {
    const members: CollectedMessage[] = [];
    for (const index of indices) {
      const message = mail[index];
      if (message) members.push(message);
    }
    return members;
  });
  return [...conversations, ...junk.map(message => [message])];
};

const lastMessageAt = ({ messages }: ThreadState) => messages.at(-1)?.at ?? 0;
const byNewestMessage = (left: ThreadState, right: ThreadState) =>
  lastMessageAt(right) - lastMessageAt(left);

/** One grouping pass over every mailbox and the sent mail only the vault holds, newest first. */
export const threadsFromMailboxes = (
  byMailbox: MailboxSummaries,
  vaultSent: readonly VaultSentMessage[] = [],
): ThreadState[] => {
  const messages = collectMessages(byMailbox, vaultSent);
  const conversations = groupMessages(messages);
  const vaultSentByMessageId = new Map(vaultSent.map(sent => [sent.messageId, sent]));
  return conversations
    .map(members => projectThread(members, vaultSentByMessageId))
    .sort(byNewestMessage);
};

/** The first thread in list order that holds each Message-ID. */
const threadsByMessageId = (threads: readonly ThreadState[]): ReadonlyMap<string, ThreadState> => {
  const threadByMessageId = new Map<string, ThreadState>();
  for (const thread of threads) {
    for (const { messageId } of thread.messages) {
      if (messageId && !threadByMessageId.has(messageId)) threadByMessageId.set(messageId, thread);
    }
  }
  return threadByMessageId;
};

const draftMessageOf = ({ draftKey, draftId, record }: ListedDraft): Message => ({
  id: draftMessageIdOf(draftKey),
  fromName: record.from,
  fromAddress: record.from,
  toAddress: record.to,
  at: record.updatedAt ?? 0,
  body: toParagraphs(record.body),
  locations: [],
  isDraft: true,
  draftKey,
  draftId,
  ...attachmentsInR2(record.attachments),
});

/** Folded in after the grouping pass: a draft has no Message-ID, no server copy and no flags. Its id is `draft/<draftKey>`. */
export const withDrafts = (
  threads: readonly ThreadState[],
  drafts: readonly ListedDraft[],
): readonly ThreadState[] => {
  if (drafts.length === 0) return threads;
  const threadById = new Map(threads.map(thread => [thread.id, thread]));
  // Built once, and only when a draft needs it: most name their thread.
  let threadByMessageId: ReadonlyMap<string, ThreadState> | null = null;
  const carryingById = new Map<string, ThreadState>();
  const standalone: ThreadState[] = [];

  for (const draft of drafts) {
    const { threadId, inReplyTo, subject } = draft.record;
    const message = draftMessageOf(draft);
    // Named by the record, else found by the message its `In-Reply-To` points at.
    let parent = threadId ? threadById.get(threadId) : undefined;
    if (!parent && inReplyTo) {
      // ponytail: a Junk message forging the Message-ID a draft replies to can take that draft into
      // Junk with it; rare, and the draft is still listed in Drafts. Un-park when seen.
      threadByMessageId ??= threadsByMessageId(threads);
      parent = threadByMessageId.get(inReplyTo);
    }
    if (!parent) {
      standalone.push({
        id: message.id,
        mailboxes: [],
        subject: subject || NO_SUBJECT,
        messages: [message],
        isUnread: false,
        isReplied: false,
        isStarred: false,
        folders: ['drafts'],
        foldersByMailbox: {},
      });
      continue;
    }
    // A conversation carrying your draft is listed, even one only a search found.
    const { isFoundOnly: _, ...carrying } = carryingById.get(parent.id) ?? parent;
    carryingById.set(parent.id, {
      ...carrying,
      messages: [...carrying.messages, message],
      // Now in Drafts as well as wherever its mail is.
      folders: carrying.folders.includes('drafts')
        ? carrying.folders
        : [...carrying.folders, 'drafts'],
    });
  }
  return [...threads.map(thread => carryingById.get(thread.id) ?? thread), ...standalone].toSorted(
    byNewestMessage,
  );
};
