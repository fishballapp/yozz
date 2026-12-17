import type { ImapMessageSummary } from '@yozz.app/imap';
import type { FetchedBody } from '@yozz.app/mail/threads/bodies';
import type { FolderPreview, FolderSync } from '@yozz.app/mail/threads/cache';
import {
  ATTACHMENT_KINDS,
  type Attachment,
  FOLDERS,
  type Folder,
} from '@yozz.app/mail/threads/thread';
import type { Unsubscribe } from '@yozz.app/mail/threads/unsubscribe';

// The JSON each sealed record holds, and what is checked of it on the way back in: null for one
// that no longer has the shape, which reads as absent and is fetched again.
//
// Checked by hand, and in place, rather than with a Schema: every command decodes every folder's
// summaries before it can answer, and that decode is most of a cached `list`.

/** A folder: its sync mark, its summaries, and the text of its bodies for the list's excerpts. */
export type FolderRecord = Readonly<{
  sync: FolderSync | null;
  summaries: readonly ImapMessageSummary[];
  previews: readonly FolderPreview[];
}>;

/** Where a search found a message the cached window does not hold. */
export type FoundCopy = Readonly<{
  messageId: string;
  folder: Folder;
  uidValidity: number;
  uid: number;
}>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isOptionalString = (value: unknown) => value === undefined || isString(value);
const isBoolean = (value: unknown) => typeof value === 'boolean';
const isOptionalBoolean = (value: unknown) => value === undefined || isBoolean(value);
const isInteger = (value: unknown): value is number => Number.isInteger(value);
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);

type Check = (value: unknown) => boolean;
/**
 * Whether a value has the shape, from one check per field of it: a field added to `Shape` does not
 * compile until its check here says what a file written before it reads as.
 */
const hasShape = <Shape>(checks: Readonly<Record<keyof Shape, Check>>): Check => {
  const fieldChecks = Object.entries<Check>(checks);
  return value => isRecord(value) && fieldChecks.every(([field, check]) => check(value[field]));
};

const isFolderSync = hasShape<FolderSync>({
  name: isString,
  uidValidity: isInteger,
  lastUid: isInteger,
  complete: isBoolean,
  hasAttachmentNames: isOptionalBoolean,
});

const isFolderPreview = hasShape<FolderPreview>({ uid: isInteger, paragraphs: isStrings });
export const decodePreview = (value: unknown): FolderPreview | null =>
  isFolderPreview(value) ? (value as FolderPreview) : null;

/**
 * What `decodeSummaries` does with each field of a summary. It looks only at what the cache itself
 * relies on, as there are thousands; the rest is trusted to be as this CLI sealed it. A field added
 * to the type does not compile until it has a place here: `defaulted` when older files lack it.
 */
export const SUMMARY_FIELDS = {
  uid: 'checked',
  seq: 'checked',
  flags: 'trusted',
  internalDate: 'trusted',
  size: 'trusted',
  envelope: 'trusted',
  references: 'trusted',
  gmailThreadId: 'trusted',
  attachmentNames: 'defaulted',
} as const satisfies Record<keyof ImapMessageSummary, 'checked' | 'defaulted' | 'trusted'>;

export const decodeSummaries = (value: unknown): readonly ImapMessageSummary[] | null => {
  if (!Array.isArray(value)) return null;
  for (const summary of value) {
    if (!isRecord(summary) || !isInteger(summary.uid) || !isInteger(summary.seq)) return null;
    // A summary from before they carried names has none, until the next sync upgrades it.
    if (summary.attachmentNames === undefined) summary.attachmentNames = [];
  }
  return value as ImapMessageSummary[];
};

export const decodeFolder = (value: unknown): FolderRecord | null => {
  const isFolder =
    isRecord(value) &&
    (value.sync === null || isFolderSync(value.sync)) &&
    decodeSummaries(value.summaries) !== null &&
    Array.isArray(value.previews) &&
    value.previews.every(isFolderPreview);
  return isFolder ? (value as FolderRecord) : null;
};

/** A body as JSON, its attachments' bytes in base64. */
export const encodeBody = (body: FetchedBody): string =>
  JSON.stringify({
    ...body,
    attachments: body.attachments.map(({ content, ...attachment }) => ({
      ...attachment,
      ...(content && { content: content.toBase64() }),
    })),
  });

const KNOWN_ATTACHMENT_KINDS: ReadonlySet<unknown> = new Set(ATTACHMENT_KINDS);

const isStoredAttachment = hasShape<Attachment>({
  name: isString,
  size: isInteger,
  kind: kind => KNOWN_ATTACHMENT_KINDS.has(kind),
  mimeType: isOptionalString,
  content: isOptionalString,
  fileId: isOptionalString,
});

/** Whether it is an attachment, its base64 `content` turned into bytes where it stands. */
const decodeAttachmentInPlace = (value: unknown): boolean => {
  if (!isRecord(value) || !isStoredAttachment(value)) return false;
  if (!isString(value.content)) return true;
  try {
    value.content = Uint8Array.fromBase64(value.content);
    return true;
  } catch {
    return false;
  }
};

const isUnsubscribe = hasShape<Unsubscribe>({ https: isOptionalString, mailto: isOptionalString });
const isDkim = hasShape<NonNullable<FetchedBody['dkim']>>({ from: isString, domain: isString });

/**
 * A body cached before `htmlSaysMore`, `unsubscribe` or `dkim` was kept has no such key, so it does
 * not decode: read as it is, it would say there was no offer or no signature, which nobody checked.
 */
const decodeBodyInPlace = hasShape<FetchedBody>({
  paragraphs: isStrings,
  hasTextPart: isBoolean,
  htmlSaysMore: isBoolean,
  html: isOptionalString,
  inlineImagesTruncated: isBoolean,
  unsubscribe: unsubscribe => unsubscribe === null || isUnsubscribe(unsubscribe),
  dkim: dkim => dkim === null || isDkim(dkim),
  attachments: attachments =>
    Array.isArray(attachments) && attachments.every(decodeAttachmentInPlace),
});
export const decodeBody = (value: unknown): FetchedBody | null =>
  decodeBodyInPlace(value) ? (value as FetchedBody) : null;

const isFoundCopy = hasShape<FoundCopy>({
  messageId: isString,
  folder: folder => FOLDERS.some(known => known === folder),
  uidValidity: isInteger,
  uid: isInteger,
});

export const encodeFoundCopies = (found: readonly FoundCopy[]) => JSON.stringify({ found });
export const decodeFoundCopies = (value: unknown): readonly FoundCopy[] | null =>
  isRecord(value) && Array.isArray(value.found) && value.found.every(isFoundCopy)
    ? (value.found as FoundCopy[])
    : null;

/** When the mailbox's last sync that landed started, in epoch milliseconds. */
export const encodeSyncedAt = (syncedAt: number) => JSON.stringify({ syncedAt });
export const decodeSyncedAt = (value: unknown): number | null =>
  isRecord(value) && isInteger(value.syncedAt) ? value.syncedAt : null;

/** The vault snapshot this cache last took in or wrote, by its digest. */
export const encodeSnapshotDigest = (digest: string) => JSON.stringify({ digest });
export const decodeSnapshotDigest = (value: unknown): string | null =>
  isRecord(value) && isString(value.digest) ? value.digest : null;
