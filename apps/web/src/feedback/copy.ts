import {
  MAX_ATTACHMENTS_PER_SUBMISSION,
  MAX_MESSAGE_LENGTH,
  MAX_TOTAL_ATTACHMENT_BYTES,
  planAttachmentSelection,
  type UploadAttachmentFailure,
} from '@internal/feedback';
import { formatBytes } from '../ui/format';
import { FEEDBACK_FALLBACK_EMAIL } from './config';

/**
 * Every sentence the feedback dialog says. No exclamation marks, no em dashes, straight apostrophes,
 * `…` on busy labels, `·` between mono tokens.
 */

const numberFormat = new Intl.NumberFormat('en-GB');
const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const SUPPORTED_TYPES = 'Use PNG, JPEG, WebP, HEIC, GIF, MP4, MOV, WebM, PDF, .txt, or .log.';
const REPLY_EMAIL_PURPOSE = 'Used to confirm we got your note and to reply.';
const ARRIVAL_UNKNOWN = "so we can't tell if your note arrived.";
const NOT_SENT_OR_SAVED = "won't be sent or saved.";

/** Strips bidi overrides and control characters that could disguise a filename. */
export const displayFilename = (name: string) => name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '');

/**
 * How long a `Retry-After` asks for, rounded up for people; undefined under a minute, where the line
 * says "later" or "a moment" instead.
 */
export const formatRetryAfter = (seconds?: number): string | undefined => {
  if (seconds === undefined || seconds < 60) return undefined;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60
    ? countOf(minutes, 'minute')
    : `about ${countOf(Math.ceil(minutes / 60), 'hour')}`;
};

export type KindTag = 'IMG' | 'VID' | 'PDF' | 'TXT';
const TAG_BY_EXTENSION: Partial<Record<string, KindTag>> = {
  heic: 'IMG',
  heif: 'IMG',
  mov: 'VID',
  pdf: 'PDF',
};

/** The mono tag a file's row leads with, from its type or, for what the OS can't name, its extension. */
export const kindTagOf = ({ name, type }: { name: string; type: string }): KindTag => {
  if (type.startsWith('image/')) return 'IMG';
  if (type.startsWith('video/')) return 'VID';
  if (type === 'application/pdf') return 'PDF';
  const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
  return TAG_BY_EXTENSION[extension] ?? 'TXT';
};

export const EMAIL_INVALID = 'Check this email address, or leave it blank.';
export const ATTACHMENTS_HINT =
  'Up to 10 files, 25 MB each (100 MB total). Images, video, PDF, or plain text. Files stay in your browser until you send.';
export const ATTACHMENTS_AT_CAP = '10 of 10 files added. Remove one to add another.';
export const DROP_TO_ATTACH = 'Drop to attach';
export const DROP_AT_CAP = '10 of 10 files added. Remove one first.';
export const AMBIGUOUS_GUIDANCE =
  'Press Retry send to try the same note again without creating a duplicate. Edit note unlocks editing as a new note; the earlier attempt may already have arrived.';
export const STILL_STUCK = `Still stuck? Email ${FEEDBACK_FALLBACK_EMAIL}.`;
export const EARLIER_ATTEMPT_NOTICE =
  'Your earlier attempt may have gone through. Sending now sends a new note.';
export const TECHNICAL_DETAILS_LABEL = 'Include technical details';
export const TECHNICAL_DETAILS_HELP =
  'Adds the failing step, mail server host and port, and a scrubbed server reply. No email addresses or mail content are included.';
export const WHATS_SENT_DELETION = `Deleting your YOZZ account doesn't delete feedback already sent. Email ${FEEDBACK_FALLBACK_EMAIL} to ask for removal.`;
export const REFERENCE_HELP = `Include this if you email ${FEEDBACK_FALLBACK_EMAIL} to follow up or ask for removal.`;

export type AmbiguousReason = 'network' | 'timeout' | 'server';
/** `network` never blames only the person's connection: a refused preflight looks the same. */
export const AMBIGUOUS_REASON: Record<AmbiguousReason, string> = {
  network: `Couldn't reach the feedback service. It may be your connection or the service itself, ${ARRIVAL_UNKNOWN}`,
  timeout: `The feedback service didn't reply in time, ${ARRIVAL_UNKNOWN}`,
  server: `The feedback service hit a problem, ${ARRIVAL_UNKNOWN}`,
};

/** With technical details on offer, ticking them is the other way to send. */
export const messageEmpty = (hasDiagnostic: boolean) =>
  `Write a message${hasDiagnostic ? ', or include technical details,' : ''} before sending.`;

/** The counter stays hidden until this few UTF-16 code units are left: a healthy note is silent. */
const COUNTER_FROM_REMAINING = 400;

/**
 * What the line under Message shows for a length: nothing, a quiet countdown, or how far over.
 * `maxLength` is less than the service's limit when technical details ride along.
 */
export const describeMessageLength = (length: number, maxLength = MAX_MESSAGE_LENGTH) => {
  if (length > maxLength) {
    const over = length - maxLength;
    return {
      kind: 'over' as const,
      text: `Shorten by ${numberFormat.format(over)} ${over === 1 ? 'character' : 'characters'} to stay within ${numberFormat.format(maxLength)}.`,
    };
  }
  const remaining = maxLength - length;
  return remaining > COUNTER_FROM_REMAINING
    ? { kind: 'quiet' as const }
    : { kind: 'remaining' as const, text: `${countOf(remaining, 'character')} left` };
};

/** The band a length sits in. The live region speaks only when it changes, never per keystroke. */
export const messageMilestone = (length: number, maxLength = MAX_MESSAGE_LENGTH) => {
  const remaining = maxLength - length;
  if (remaining < 0) return 'over' as const;
  if (remaining === 0) return '0' as const;
  if (remaining <= 100) return '100' as const;
  return remaining <= COUNTER_FROM_REMAINING ? ('400' as const) : ('none' as const);
};

export const milestoneAnnouncement = (length: number, maxLength = MAX_MESSAGE_LENGTH) => {
  const described = describeMessageLength(length, maxLength);
  return described.kind === 'over'
    ? described.text
    : `${countOf(maxLength - length, 'character')} left.`;
};

export const replyEmailHelp = ({ email, loginEmail }: { email: string; loginEmail?: string }) => {
  const typedEmail = email.trim();
  if (typedEmail === '') {
    return `${REPLY_EMAIL_PURPOSE} Without an address, we can't follow up.`;
  }
  return typedEmail === loginEmail?.trim()
    ? `Prefilled from your YOZZ login. ${REPLY_EMAIL_PURPOSE} Edit or clear it to send without a reply address.`
    : `${REPLY_EMAIL_PURPOSE} Clear it to send without a reply address.`;
};

export const quotaSummary = ({ fileCount, usedBytes }: { fileCount: number; usedBytes: number }) =>
  `${fileCount} of ${MAX_ATTACHMENTS_PER_SUBMISSION} files · ${formatBytes(usedBytes)} of ${formatBytes(MAX_TOTAL_ATTACHMENT_BYTES)}`;
export const addedAnnouncement = (names: readonly string[]) =>
  names.length === 1 && names[0] !== undefined
    ? `Added ${displayFilename(names[0])}.`
    : `Added ${names.length} files.`;
export const removedAnnouncement = (name: string) => `Removed ${displayFilename(name)}.`;

type FileInfo = { readonly name: string; readonly size: number };

/** One refusal, however many files it covers; undefined for none. */
const refusalOf = (
  files: readonly FileInfo[],
  describeOne: (file: FileInfo) => string,
  describeMany: (count: number) => string,
) => {
  const [firstFile] = files;
  if (firstFile === undefined) return undefined;
  return files.length === 1 ? describeOne(firstFile) : describeMany(files.length);
};

const notAdded = (count: number) =>
  `${countOf(count, 'file')} ${count === 1 ? "wasn't" : "weren't"} added`;

const overTotalRefusal = ({
  overTotal,
  remainingBytes,
  selectedCount,
}: {
  overTotal: readonly FileInfo[];
  remainingBytes: number;
  selectedCount: number;
}) => {
  const [firstFile] = overTotal;
  if (firstFile === undefined) return undefined;
  const isFull = remainingBytes === 0;
  const left = formatBytes(remainingBytes);
  if (selectedCount === 1) {
    const advice = isFull
      ? '(100 MB used). Remove a file first.'
      : `(${left} left). Remove a file or choose a smaller one.`;
    return `${displayFilename(firstFile.name)} goes over the 100 MB total ${advice}`;
  }
  const refused = notAdded(overTotal.length);
  if (isFull) return `${refused}: the 100 MB total is full. Remove a file first.`;
  return overTotal.length === 1
    ? `${refused}: it goes over the 100 MB total (${left} left). Remove a file or choose a smaller one.`
    : `${refused}: they go over the 100 MB total (${left} left). Remove a file or add fewer at once.`;
};

/** The shared selection plan, worded for YOZZ, in the order a person can act on it. */
export const planSelection = <Candidate extends FileInfo & { readonly type: string }>(input: {
  readonly files: readonly Candidate[];
  readonly attachedCount: number;
  readonly attachedBytes: number;
}) => {
  const {
    accepted,
    unsupported,
    empty,
    tooLarge,
    overTotal,
    overCount,
    freeSlots,
    remainingBytes,
  } = planAttachmentSelection(input);
  const overCountAdvice =
    freeSlots === 0 ? 'Remove one to add another.' : `${notAdded(overCount)}.`;
  const errors = [
    refusalOf(
      unsupported,
      file => `${displayFilename(file.name)} isn't a supported file type. ${SUPPORTED_TYPES}`,
      count => `${count} files weren't added: unsupported file type. ${SUPPORTED_TYPES}`,
    ),
    refusalOf(
      empty,
      file => `${displayFilename(file.name)} is empty and wasn't added.`,
      count => `${count} empty files weren't added.`,
    ),
    refusalOf(
      tooLarge,
      file =>
        `${displayFilename(file.name)} is over 25 MB (${formatBytes(file.size)}). Choose a smaller file.`,
      count => `${count} files are over 25 MB and weren't added. Choose smaller files.`,
    ),
    overCount > 0 ? `You can attach up to 10 files. ${overCountAdvice}` : undefined,
    overTotalRefusal({ overTotal, remainingBytes, selectedCount: input.files.length }),
  ].filter(error => error !== undefined);
  return { accepted, errors };
};

/** Retrying the same bytes can't succeed after the other failures; only Remove is offered. */
export const isRetryableUpload = ({ kind }: UploadAttachmentFailure) =>
  kind === 'network' || kind === 'server' || kind === 'rate_limited';

/** The line under a row whose upload failed. */
export const uploadFailureLine = ({
  name,
  size,
  failure,
}: {
  name: string;
  size: number;
  failure: UploadAttachmentFailure;
}) => {
  const filename = displayFilename(name);
  if (failure.kind === 'rate_limited') {
    const retryAfter = formatRetryAfter(failure.retryAfterSeconds);
    return `Upload limit reached. Try again ${retryAfter ? `in ${retryAfter}` : 'later'}, or remove remaining files to send without them.`;
  }
  return {
    network: `Couldn't upload ${filename}. It may be your connection or the feedback service. Try again or remove it.`,
    server: `Couldn't upload ${filename} because the feedback service hit a problem. Try again or remove it.`,
    unsupported: `${filename} isn't a supported file type. Remove it to send. ${SUPPORTED_TYPES}`,
    too_large: `${filename} is over 25 MB (${formatBytes(size)}). Remove it or choose a smaller file.`,
  }[failure.kind];
};

/** The form-level alert at the commit point once a run stopped at a file. */
export const uploadStoppedSummary = ({
  name,
  failure,
  uploadedCount,
}: {
  name: string;
  failure: UploadAttachmentFailure;
  uploadedCount: number;
}) => {
  const filename = displayFilename(name);
  const uploadedLine = `${countOf(uploadedCount, 'uploaded file')} ${uploadedCount === 1 ? 'is' : 'are'} still ready.`;
  if (!isRetryableUpload(failure)) {
    const instruction = `Couldn't upload ${filename}. Remove it, then press Send feedback to continue.`;
    return uploadedCount === 0 ? instruction : `${instruction} ${uploadedLine}`;
  }
  const instruction =
    uploadedCount === 0
      ? 'Press Send feedback to try again, or remove the file.'
      : `${uploadedLine} Press Send feedback to resume, or remove the failed file.`;
  const emailInstead =
    failure.kind === 'rate_limited' ? '' : ` Or email ${FEEDBACK_FALLBACK_EMAIL}.`;
  return `Stopped uploading at ${filename}. ${instruction}${emailInstead}`;
};

type SendProgress =
  | { phase: 'editing' | 'frozen' | 'sent' | 'sending' }
  | { phase: 'uploading'; position: number; total: number };
export const sendButtonLabel = (progress: SendProgress) => {
  if (progress.phase === 'sending') return 'Sending…';
  if (progress.phase === 'frozen') return 'Retry send';
  if (progress.phase !== 'uploading') return 'Send feedback';
  const { position, total } = progress;
  return total === 1 ? 'Uploading file…' : `Uploading ${position} of ${total}…`;
};

/** What the dialog holds, for the lines that say it is still there after a refusal. */
export type KeptContents = {
  readonly fileCount: number;
  /** No words of the person's own, only the technical details they ticked in. */
  readonly isDiagnosticOnly: boolean;
};

/** Said after a refusal, so nobody wonders whether to type it again. */
export const keptClause = ({ fileCount, isDiagnosticOnly }: KeptContents) => {
  const subject = isDiagnosticOnly ? 'Your technical details' : 'Your message';
  if (fileCount === 0) return `${subject} ${isDiagnosticOnly ? 'are' : 'is'} still here.`;
  return `${subject} and ${fileCount === 1 ? 'file' : 'files'} are still here.`;
};

export const conflictAlert = (kept: KeptContents) => {
  if (kept.fileCount === 0) {
    return `Couldn't send your note right now. ${keptClause(kept)} Try again, or email ${FEEDBACK_FALLBACK_EMAIL}.`;
  }
  if (kept.fileCount === 1) {
    return `Your uploaded file couldn't be attached (it may have expired or already been used). ${keptClause(kept)} Press Send feedback to upload it again, or remove it.`;
  }
  return `Your uploaded files couldn't be attached (they may have expired, already been used, or gone over 100 MB total). ${keptClause(kept)} Press Send feedback to upload them again, or remove a file first.`;
};

export const rateLimitedAlert = ({
  retryAfterSeconds,
  kept,
}: {
  retryAfterSeconds?: number;
  kept: KeptContents;
}) => {
  const retryAfter = formatRetryAfter(retryAfterSeconds);
  return `You've sent a few notes recently. ${retryAfter ? `Try again in ${retryAfter}` : 'Wait a moment and try again'}, or email ${FEEDBACK_FALLBACK_EMAIL}. ${keptClause(kept)}`;
};

export const invalidAlert = (kept: KeptContents) =>
  `Your note wasn't accepted. Check your ${kept.fileCount === 0 ? 'message and reply email' : 'message, files, and reply email'} and try again, or email ${FEEDBACK_FALLBACK_EMAIL}. ${keptClause(kept)}`;

/** Never the service's own words: they name the app's slug. */
export const notFoundAlert = ({ isDiagnosticOnly }: KeptContents) => {
  // The words alone: files can't be copied into an email.
  const kept = keptClause({ fileCount: 0, isDiagnosticOnly }).replace(/\.$/, '');
  return `In-app feedback isn't available right now. ${kept} so you can copy ${isDiagnosticOnly ? 'them' : 'it'} and email ${FEEDBACK_FALLBACK_EMAIL} instead.`;
};

export const technicalDetailsToggleLabel = (isExpanded: boolean) =>
  isExpanded ? 'Hide details' : 'View details';

/** `a`, `a and b`, `a, b, and c`. */
const listOf = (items: readonly string[]) =>
  items.length <= 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;

export const whatsSentContext = ({
  hasMessage,
  hasDiagnostic,
  hasFiles,
  hasEmail,
}: {
  hasMessage: boolean;
  hasDiagnostic: boolean;
  hasFiles: boolean;
  hasEmail: boolean;
}) => {
  const parts = [
    (hasMessage || !hasDiagnostic) && 'your message',
    hasDiagnostic && 'the technical details above',
    hasFiles && 'attached files',
    hasEmail && 'reply email',
  ].filter(part => part !== false);
  return `Sent with ${listOf(parts)}:`;
};

export const whatsSentExclusions = (hasDiagnostic: boolean) =>
  `No account ID, analytics ID, device or OS version, ${hasDiagnostic ? '' : 'mail server host, '}thread ID, or mailbox contents are included.`;
export const whatsSentStorage = (hasDiagnostic: boolean) =>
  `Stored outside your encrypted vault, in plaintext, by Fishball Ltd (the company behind YOZZ) on Cloudflare (database and private file bucket) for up to 365 days. A keyed hash of your IP address is kept for 48 hours for rate limiting. A plain-text email copy (your message, ${hasDiagnostic ? 'the technical details above, ' : ''}reply email if given, the fields above, and attachment filenames) is sent via Forward Email to ${FEEDBACK_FALLBACK_EMAIL} and is not removed by the 365-day sweep. When you leave a reply email, a short plain-text confirmation (without repeating your message or attachments) is also sent from noreply@feedback.fishball.app.`;

/** The outcome's heading and its sentence. */
export const confirmationOf = ({
  isDuplicate,
  attachmentCount,
  email,
}: {
  isDuplicate: boolean;
  attachmentCount: number;
  email?: string;
}) => {
  const noReply = "Without a reply email, we can't follow up.";
  if (isDuplicate) {
    const nextStep = email ? `We'll reply to ${email} if we need to follow up.` : noReply;
    return {
      heading: 'Feedback already sent',
      body: `Your earlier note went through, so no duplicate was created. ${nextStep}`,
    };
  }
  const received =
    attachmentCount === 0
      ? 'Your note is in.'
      : `Your note and ${countOf(attachmentCount, 'attachment')} are in.`;
  const nextStep = email
    ? `We'll email a confirmation to ${email} and reply there if we need to follow up.`
    : noReply;
  return { heading: 'Feedback sent', body: `${received} ${nextStep}` };
};

export type DiscardQuestion = Readonly<{
  title: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  busyLabel: string;
}>;

const CLOSE_WHILE_FROZEN: DiscardQuestion = {
  title: 'Close without confirming?',
  description:
    "We couldn't confirm whether your earlier attempt arrived. Closing clears the note from this dialog so you can't safely retry it.",
  cancelLabel: 'Stay here',
  confirmLabel: 'Close and clear',
  busyLabel: 'Closing…',
};
const CLOSE_WHILE_SENDING: DiscardQuestion = {
  title: 'Close while sending?',
  description:
    'Your note is already on its way. Closing stops waiting for a reply, so it may still arrive without confirmation.',
  cancelLabel: 'Keep waiting',
  confirmLabel: 'Close anyway',
  busyLabel: 'Closing…',
};

type DialogContents = {
  phase: 'editing' | 'uploading' | 'sending' | 'frozen' | 'sent';
  hasMessage: boolean;
  fileCount: number;
  uploadedCount: number;
  isClean: boolean;
};

/** Uploaded files are out of the browser already, so what becomes of them is said too. */
const orphanedUploads = (uploadedCount: number) =>
  uploadedCount === 1
    ? "The file already uploaded isn't attached to a note and expires after 2 hours."
    : "Files already uploaded aren't attached to a note and expire after 2 hours.";

const lostWhileEditing = ({ hasMessage, fileCount, uploadedCount }: DialogContents) => {
  if (uploadedCount > 0) return `Your note won't be sent. ${orphanedUploads(uploadedCount)}`;
  if (hasMessage && fileCount > 0) return `Your message and attachments ${NOT_SENT_OR_SAVED}`;
  if (hasMessage) return `Your message ${NOT_SENT_OR_SAVED}`;
  if (fileCount === 1) return `Your attached file ${NOT_SENT_OR_SAVED}`;
  if (fileCount > 1) return `Your attached files ${NOT_SENT_OR_SAVED}`;
  return "Your changes won't be saved.";
};

/**
 * What closing would lose, said honestly for the state the dialog is in; undefined when nothing would
 * be lost and the dialog closes without asking.
 */
export const discardQuestionOf = (contents: DialogContents): DiscardQuestion | undefined => {
  const { phase, uploadedCount, isClean } = contents;
  if (phase === 'sent' || isClean) return undefined;
  if (phase === 'frozen') return CLOSE_WHILE_FROZEN;
  if (phase === 'sending') return CLOSE_WHILE_SENDING;
  if (phase === 'uploading') {
    return {
      title: 'Stop uploading?',
      description:
        uploadedCount === 0
          ? `Closing stops the upload. Your message ${NOT_SENT_OR_SAVED}`
          : `Closing stops the remaining uploads and sends no note. ${orphanedUploads(uploadedCount)}`,
      cancelLabel: 'Keep uploading',
      confirmLabel: 'Stop and discard',
      busyLabel: 'Stopping…',
    };
  }
  return {
    title: 'Discard feedback?',
    description: lostWhileEditing(contents),
    cancelLabel: 'Keep editing',
    confirmLabel: 'Discard feedback',
    busyLabel: 'Discarding…',
  };
};

const STATUS_LABELS: Record<string, string | undefined> = {
  queued: 'Waiting',
  paused: 'Not uploaded',
  needs_reupload: 'Needs re-upload',
  uploaded: 'Uploaded',
  failed: 'Upload failed',
};
type RowStatus =
  | { kind: 'ready' | 'queued' | 'paused' | 'needs_reupload' | 'uploaded' | 'failed' }
  | { kind: 'uploading'; percent: number | undefined };
/** A file nobody has tried to upload yet stays silent: the hint already says files wait in the browser. */
export const attachmentStatusLabel = (status: RowStatus) => {
  if (status.kind !== 'uploading') return STATUS_LABELS[status.kind];
  return status.percent === undefined ? 'Uploading…' : `Uploading ${status.percent}%`;
};
