import type { Attachment } from '../message/attachment.ts';
import type { FileReference } from '../message/file-reference.ts';
import type { ThreadState } from '../threads/thread.ts';
import type { DraftRecord } from './draft-record.ts';

export { addressList } from '../message/address-list.ts';

/** Gmail's ceiling; base64 adds a third on top. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Only an `uploaded` file is written to the record, so nothing names a file R2 does not hold. */
export type DraftFile = Attachment & {
  readonly id: string;
  readonly upload: 'uploading' | 'uploaded' | 'failed' | 'storage-full';
};
export type ComposeDraft = {
  /** Recorded at open, not derived from the body, which changes as you type. */
  startedAsReply: boolean;
  /** The address to send as; the address is the identity id. */
  identityId: string;
  to: string;
  cc: string;
  /** SMTP gets it as an envelope recipient only; the Sent copy names it in a `Bcc` header. */
  bcc: string;
  subject: string;
  /** Markdown source. */
  body: string;
  /** The parent's `References` then the parent itself, oldest first. */
  references?: readonly string[];
  /** `draftKey` is stable and is what the URL names; `draftId` is the version the next save states. */
  draftKey?: string;
  draftId?: string;
  /** The Message-ID a reply answers; absent on a new message or a forward. */
  inReplyTo?: string;
  /** Whose Drafts and Sent hold a reply, since the sending address may have no mailbox of its own. */
  ownerAccount?: string;
  attachments: DraftFile[];
};
/** What an intent starts a draft from. A forwarded message's files have no id until they upload. */
export type ComposeSeed = Omit<Partial<ComposeDraft>, 'attachments'> & {
  attachments?: readonly Attachment[];
};
export type DraftContent = Omit<
  DraftRecord,
  'contentVersion' | 'updatedAt' | 'send' | 'unconfirmedSend' | 'sentMessageId' | 'deletedAt'
>;

export const fileReferenceOf = ({ id, name, size, mimeType, kind }: DraftFile): FileReference => ({
  id,
  name,
  size,
  kind,
  ...(mimeType !== undefined && { mimeType }),
});
export const draftFileOf = ({ id, name, size, mimeType, kind }: FileReference): DraftFile => ({
  id,
  name,
  size,
  kind,
  upload: 'uploaded',
  ...(mimeType !== undefined && { mimeType }),
});

export const contentOf = (draft: ComposeDraft, ownerAccount: string | undefined): DraftContent => ({
  from: draft.identityId,
  to: draft.to,
  cc: draft.cc,
  bcc: draft.bcc,
  subject: draft.subject,
  body: draft.body,
  ...(draft.inReplyTo !== undefined && { inReplyTo: draft.inReplyTo }),
  ...(draft.references !== undefined && { references: [...draft.references] }),
  ...(ownerAccount !== undefined && { ownerAccount }),
  // Stated even when empty: an absent list keeps what the record has, and this may be the removal.
  attachments: draft.attachments.filter(({ upload }) => upload === 'uploaded').map(fileReferenceOf),
});

const fileIdsIn = (files: readonly FileReference[] = []) => files.map(({ id }) => id).join(' ');

/**
 * Opening a draft changes nothing, and must not mint a version and a mirror refresh. Every field the
 * composer can change must be compared here.
 */
export const sameDraftContent = (
  left: DraftRecord,
  right: Omit<DraftRecord, 'contentVersion'>,
): boolean =>
  left.from === right.from &&
  left.ownerAccount === right.ownerAccount &&
  left.to === right.to &&
  left.cc === right.cc &&
  left.bcc === right.bcc &&
  left.subject === right.subject &&
  left.body === right.body &&
  left.inReplyTo === right.inReplyTo &&
  (left.references ?? []).join(' ') === (right.references ?? []).join(' ') &&
  fileIdsIn(left.attachments) === fileIdsIn(right.attachments);

/** The sending address when its mailbox holds the conversation, else the first mailbox that does. */
export const ownerMailboxFor = (
  threads: readonly ThreadState[],
  inReplyTo: string | undefined,
  from: string,
): string | undefined => {
  const thread = inReplyTo
    ? threads.find(({ messages }) => messages.some(({ messageId }) => messageId === inReplyTo))
    : undefined;
  if (!thread) return undefined;
  return thread.mailboxes.includes(from) ? from : thread.mailboxes[0];
};
