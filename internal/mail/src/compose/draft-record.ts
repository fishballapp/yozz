import { z } from 'zod';
import { jsonParser } from '../json-parser.ts';
import { fileReferenceSchema } from '../message/file-reference.ts';

export { type FileReference, fileReferenceSchema } from '../message/file-reference.ts';

/** A draft as one encrypted vault record, keyed by the random, stable `draftKey`. */
export const DRAFT_RECORD_TYPE = 'draft';
/** Replication bookkeeping, kept apart so writing it never bumps the content's version. */
export const DRAFT_MIRROR_RECORD_TYPE = 'draft-mirror';
/**
 * A running send renews this row, named by its claim's `opId`, so a renewal never bumps the version
 * the phases compare-and-swap on nor re-uploads the frozen head.
 */
export const SEND_LEASE_RECORD_TYPE = 'send-lease';
/** Under a minute, so a hidden tab's one-a-minute timers still beat at every wake-up. */
export const SEND_LEASE_RENEW_MS = 45_000;
/** Survives one lost renewal and a minute of a slow write. */
export const SEND_LEASE_MS = 3 * 60_000;
/** Past this a send stuck on some unbounded wait stops holding its draft. The attempt goes on. */
export const SEND_LEASE_CEILING_MS = 2 * 60 * 60_000;
/** How long a send that has ended waits to remove its lease. Past this the sweep has it. */
export const SEND_LEASE_CLEANUP_MS = 3_000;
/** How long a tombstoned draft stays revivable. */
export const DRAFT_TOMBSTONE_MS = 30 * 24 * 60 * 60_000;

const nonNegativeInteger = z.number().int().nonnegative();
const nonEmptyString = z.string().min(1);

/** Where a copy sits on a server. `account` is a mailbox's address, under the name saved drafts use. */
const locatorSchema = z.object({
  account: nonEmptyString,
  folder: nonEmptyString,
  uidValidity: nonNegativeInteger,
  uid: nonNegativeInteger,
});

/**
 * A message frozen by its claim: `head` (base64) is every byte but the attachments' bodies, and each
 * splice says where a file's body goes. `bcc` is no part of those bytes: it is who the Sent copy
 * names, frozen with the claim so a draft edited since cannot change it.
 */
export const frozenMessageSchema = z.object({
  head: z.string(),
  splices: z.array(z.object({ at: nonNegativeInteger, fileId: nonEmptyString })),
  bcc: z.array(nonEmptyString).optional(),
});
export type FrozenMessage = z.infer<typeof frozenMessageSchema>;

/**
 * Present only while sending; every device refuses to edit or discard it. The states are recovery
 * instructions after a crash. Nobody can resolve `submitting` automatically, and `unconfirmed` says
 * SMTP's answer to the end of the message was lost: the person settles it.
 */
const sendSchema = z.object({
  messageId: nonEmptyString,
  /** Fresh per claim; names the claim's lease row. */
  opId: nonEmptyString,
  state: z.enum(['submitting', 'unconfirmed', 'submitted', 'copied']),
  claimedAt: nonNegativeInteger,
  /** So a resend is the same message. */
  message: frozenMessageSchema.optional(),
  /** A mailbox's folder, or the vault for a send-only address. */
  target: z
    .union([z.object({ account: nonEmptyString, folder: nonEmptyString }), z.literal('vault')])
    .optional(),
  /** Filled at the `copied` phase. */
  locator: locatorSchema.optional(),
});

export const draftRecordSchema = z.object({
  /** Empty until the person picks an address: a new message starts with no From. */
  from: z.string(),
  /** Chosen once at creation, then persisted. */
  ownerAccount: nonEmptyString.optional(),
  to: z.string(),
  cc: z.string(),
  bcc: z.string(),
  subject: z.string(),
  /** The markdown source, which is also the wire format's `text/plain` part. */
  body: z.string(),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()).optional(),
  threadId: z.string().optional(),
  /** Absent reads as none. A save that does not state it keeps what the record has. */
  attachments: z.array(fileReferenceSchema).optional(),
  /** Bumped on every content write; half of a `draftId`. */
  contentVersion: nonNegativeInteger,
  updatedAt: nonNegativeInteger.optional(),
  /** Set by a soft delete: hidden, revivable for `DRAFT_TOMBSTONE_MS`, then purged. */
  deletedAt: nonNegativeInteger.optional(),
  send: sendSchema.optional(),
  /** A send whose SMTP answer was never seen, put aside so the draft can be edited, not discarded. */
  unconfirmedSend: sendSchema.optional(),
  /** What the draft became, so its old id still resolves. */
  sentMessageId: z.string().optional(),
  /** It went out with no copy kept in Sent, which is what a repeated `yozz send` reports. */
  isSentWithoutCopy: z.literal(true).optional(),
});
export type DraftRecord = z.infer<typeof draftRecordSchema>;
/** What a save may state: the rest is the store's and the send's to write. */
export type EditableDraft = Omit<
  DraftRecord,
  'contentVersion' | 'send' | 'sentMessageId' | 'deletedAt'
>;

export const draftMirrorRecordSchema = z.object({
  /** The content version this mirror copy holds. */
  mirroredVersion: nonNegativeInteger,
  locator: locatorSchema.optional(),
});
export type DraftMirrorRecord = z.infer<typeof draftMirrorRecordSchema>;

/** `<draftKey>@<contentVersion>`: the key is the stable handle, the pair is the precondition. */
export const draftIdOf = (draftKey: string, contentVersion: number) =>
  `${draftKey}@${contentVersion}`;
export const newDraftKey = () => crypto.randomUUID();
export const parseDraftId = (
  draftId: string,
): { readonly key: string; readonly version: number } | null => {
  const separatorIndex = draftId.lastIndexOf('@');
  if (separatorIndex <= 0) return null;
  const version = Number(draftId.slice(separatorIndex + 1));
  return Number.isInteger(version) && version >= 0
    ? { key: draftId.slice(0, separatorIndex), version }
    : null;
};

export const parseDraftRecord = jsonParser(draftRecordSchema);
export const parseDraftMirrorRecord = jsonParser(draftMirrorRecordSchema);
export const parseSendLease = jsonParser(z.object({ renewedAt: nonNegativeInteger }));

/** Every file a draft record names, a tombstone's too: what it holds, and what its sends froze. */
export const fileIdsOfDraft = ({
  attachments = [],
  send,
  unconfirmedSend,
}: DraftRecord): readonly string[] => [
  ...attachments.map(({ id }) => id),
  ...[send, unconfirmedSend].flatMap(
    frozenSend => frozenSend?.message?.splices.map(({ fileId }) => fileId) ?? [],
  ),
];

/**
 * A send still running: its claim or its lease (`renewedAt`) is recent, so nobody may take it over.
 * An `unconfirmed` one is not running.
 */
export const heldSend = ({ send }: DraftRecord, renewedAt: number | undefined, now: number) => {
  if (!send || send.state === 'unconfirmed') return undefined;
  return now - Math.max(send.claimedAt, renewedAt ?? 0) < SEND_LEASE_MS ? send : undefined;
};

/** A lapsed lease unfreezes nothing, so no plain Send can deliver it again under a new Message-ID. */
export const isFrozenBySend = ({ send }: DraftRecord) => send !== undefined;

/**
 * A send whose SMTP answer nobody saw: recorded as such, put aside for editing, or a `submitting`
 * claim nobody is running any more.
 */
export const unconfirmedSendOf = (
  record: DraftRecord,
  renewedAt: number | undefined,
  now: number,
) => {
  const { send } = record;
  if (!send) return record.unconfirmedSend;
  if (send.state === 'unconfirmed') return send;
  return send.state === 'submitting' && !heldSend(record, renewedAt, now) ? send : undefined;
};

/** What the person is told. `accepted`: SMTP took it and only the Sent copy is left, so it must never go out again. */
export const openSendStateOf = (
  record: DraftRecord,
  renewedAt: number | undefined,
  now: number,
): 'sending' | 'unconfirmed' | 'accepted' | null => {
  if (heldSend(record, renewedAt, now)) return 'sending';
  if (unconfirmedSendOf(record, renewedAt, now)) return 'unconfirmed';
  return record.send ? 'accepted' : null;
};
