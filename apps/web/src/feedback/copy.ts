import {
  MAX_ATTACHMENTS_PER_SUBMISSION,
  MAX_MESSAGE_LENGTH,
  MAX_TOTAL_ATTACHMENT_BYTES,
  planAttachmentSelection,
  type UploadAttachmentFailure,
} from '@internal/feedback';
import { formatBytes } from '../threads/attachments';
import { FEEDBACK_FALLBACK_EMAIL } from './config';

/**
 * Every sentence the feedback dialog says. No exclamation marks, no em dashes, straight
 * apostrophes, `…` on busy labels, `·` between mono tokens.
 */

const count = new Intl.NumberFormat('en-GB');

const plural = (amount: number, one: string, many: string): string =>
  `${amount} ${amount === 1 ? one : many}`;

/** Bidi overrides and control characters, which could make a filename read as something else. */
const UNSAFE_FILENAME_CHARACTERS = /[\p{Cc}\p{Bidi_Control}]/gu;

export const displayFilename = (name: string): string =>
  name.replace(UNSAFE_FILENAME_CHARACTERS, '');

/**
 * How long a `Retry-After` asks for, rounded up for people; undefined under a minute, where the
 * line says "later" or "a moment" instead.
 */
export const formatRetryAfter = (seconds: number | undefined): string | undefined => {
  if (seconds === undefined || seconds < 60) return undefined;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return plural(minutes, 'minute', 'minutes');
  const hours = Math.ceil(minutes / 60);
  return `about ${plural(hours, 'hour', 'hours')}`;
};

export type KindTag = 'IMG' | 'VID' | 'PDF' | 'TXT';

const EXTENSION_TAGS: Partial<Record<string, KindTag>> = {
  heic: 'IMG',
  heif: 'IMG',
  mov: 'VID',
  pdf: 'PDF',
};

/** The mono tag a file's row leads with, from its type or, for what the OS can't name, its extension. */
export const kindTagOf = ({
  name,
  type,
}: {
  readonly name: string;
  readonly type: string;
}): KindTag => {
  if (type.startsWith('image/')) return 'IMG';
  if (type.startsWith('video/')) return 'VID';
  if (type === 'application/pdf') return 'PDF';
  return EXTENSION_TAGS[name.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'TXT';
};

// --- Fields -------------------------------------------------------------------------------------

export const MESSAGE_EMPTY = 'Write a message before sending.';
export const EMAIL_INVALID = 'Check this email address, or leave it blank.';

/** The counter stays hidden below this many UTF-16 code units: a healthy note is silent. */
const COUNTER_FROM_LENGTH = 3600;

const charactersLeft = (remaining: number) =>
  `${plural(remaining, 'character', 'characters')} left`;

/** What the line under Message shows for a length: nothing, a quiet countdown, or how far over. */
export const describeMessageLength = (
  length: number,
):
  | { readonly kind: 'quiet' }
  | { readonly kind: 'remaining'; readonly text: string }
  | { readonly kind: 'over'; readonly text: string } => {
  if (length > MAX_MESSAGE_LENGTH) {
    const over = length - MAX_MESSAGE_LENGTH;
    return {
      kind: 'over',
      text: `Shorten by ${count.format(over)} ${over === 1 ? 'character' : 'characters'} to stay within 4,000.`,
    };
  }
  if (length < COUNTER_FROM_LENGTH) return { kind: 'quiet' };
  return { kind: 'remaining', text: charactersLeft(MAX_MESSAGE_LENGTH - length) };
};

/** The band a length sits in. The live region speaks only when it changes, never per keystroke. */
export const messageMilestone = (length: number): 'none' | '400' | '100' | '0' | 'over' => {
  const remaining = MAX_MESSAGE_LENGTH - length;
  if (remaining < 0) return 'over';
  if (remaining === 0) return '0';
  if (remaining <= 100) return '100';
  if (remaining <= 400) return '400';
  return 'none';
};

export const milestoneAnnouncement = (length: number): string => {
  const described = describeMessageLength(length);
  if (described.kind === 'over') return described.text;
  return `${charactersLeft(Math.max(0, MAX_MESSAGE_LENGTH - length))}.`;
};

/** The line under Reply email, which says what the field is for in the state it is in. */
export const replyEmailHelp = ({
  email,
  loginEmail,
}: {
  readonly email: string;
  readonly loginEmail: string | undefined;
}): string => {
  const typed = email.trim();
  if (typed === '') {
    return "Used to confirm we got your note and to reply. Without an address, we can't follow up.";
  }
  if (loginEmail !== undefined && typed === loginEmail.trim()) {
    return 'Prefilled from your YOZZ login. Used to confirm we got your note and to reply. Edit or clear it to send without a reply address.';
  }
  return 'Used to confirm we got your note and to reply. Clear it to send without a reply address.';
};

// --- Attachments --------------------------------------------------------------------------------

export const ATTACHMENTS_HINT =
  'Up to 10 files, 25 MB each (100 MB total). Images, video, PDF, or plain text. Files stay in your browser until you send.';
export const ATTACHMENTS_AT_CAP = '10 of 10 files added. Remove one to add another.';
export const DROP_TO_ATTACH = 'Drop to attach';
export const DROP_AT_CAP = '10 of 10 files added. Remove one first.';

export const quotaSummary = ({
  fileCount,
  usedBytes,
}: {
  readonly fileCount: number;
  readonly usedBytes: number;
}): string =>
  `${fileCount} of ${MAX_ATTACHMENTS_PER_SUBMISSION} files · ${formatBytes(usedBytes)} of ${formatBytes(MAX_TOTAL_ATTACHMENT_BYTES)}`;

export const addedAnnouncement = (names: readonly string[]): string => {
  const [only] = names;
  if (names.length === 1 && only !== undefined) return `Added ${displayFilename(only)}.`;
  return `Added ${names.length} files.`;
};

export const removedAnnouncement = (name: string): string => `Removed ${displayFilename(name)}.`;

const SUPPORTED_TYPES = 'Use PNG, JPEG, WebP, HEIC, GIF, MP4, MOV, WebM, PDF, .txt, or .log.';

type Candidate = { readonly name: string; readonly size: number };

const unsupportedError = (unsupported: readonly Candidate[]): string | undefined => {
  const [first] = unsupported;
  if (first === undefined) return undefined;
  if (unsupported.length === 1) {
    return `${displayFilename(first.name)} isn't a supported file type. ${SUPPORTED_TYPES}`;
  }
  return `${unsupported.length} files weren't added: unsupported file type. ${SUPPORTED_TYPES}`;
};

const emptyError = (empty: readonly Candidate[]): string | undefined => {
  const [first] = empty;
  if (first === undefined) return undefined;
  if (empty.length === 1) return `${displayFilename(first.name)} is empty and wasn't added.`;
  return `${empty.length} empty files weren't added.`;
};

const tooLargeError = (tooLarge: readonly Candidate[]): string | undefined => {
  const [first] = tooLarge;
  if (first === undefined) return undefined;
  if (tooLarge.length === 1) {
    return `${displayFilename(first.name)} is over 25 MB (${formatBytes(first.size)}). Choose a smaller file.`;
  }
  return `${tooLarge.length} files are over 25 MB and weren't added. Choose smaller files.`;
};

const overCountError = ({
  overCount,
  freeSlots,
}: {
  readonly overCount: number;
  readonly freeSlots: number;
}): string | undefined => {
  if (overCount === 0) return undefined;
  if (freeSlots === 0) return 'You can attach up to 10 files. Remove one to add another.';
  return overCount === 1
    ? "You can attach up to 10 files. 1 file wasn't added."
    : `You can attach up to 10 files. ${overCount} files weren't added.`;
};

const overTotalError = ({
  overTotal,
  isSingleFilePick,
  remainingBytes,
}: {
  readonly overTotal: readonly Candidate[];
  readonly isSingleFilePick: boolean;
  readonly remainingBytes: number;
}): string | undefined => {
  const [first] = overTotal;
  if (first === undefined) return undefined;
  const isFull = remainingBytes === 0;
  if (isSingleFilePick) {
    return isFull
      ? `${displayFilename(first.name)} goes over the 100 MB total (100 MB used). Remove a file first.`
      : `${displayFilename(first.name)} goes over the 100 MB total (${formatBytes(remainingBytes)} left). Remove a file or choose a smaller one.`;
  }
  if (isFull) {
    return overTotal.length === 1
      ? "1 file wasn't added: the 100 MB total is full. Remove a file first."
      : `${overTotal.length} files weren't added: the 100 MB total is full. Remove a file first.`;
  }
  const left = formatBytes(remainingBytes);
  return overTotal.length === 1
    ? `1 file wasn't added: it goes over the 100 MB total (${left} left). Remove a file or choose a smaller one.`
    : `${overTotal.length} files weren't added: they go over the 100 MB total (${left} left). Remove a file or add fewer at once.`;
};

/** The shared selection plan, worded for YOZZ, in the order a person can act on it. */
export const planSelection = <
  Candidate extends { readonly name: string; readonly type: string; readonly size: number },
>({
  files,
  attachedCount,
  attachedBytes,
}: {
  readonly files: readonly Candidate[];
  readonly attachedCount: number;
  readonly attachedBytes: number;
}): { readonly accepted: readonly Candidate[]; readonly errors: readonly string[] } => {
  const {
    accepted,
    unsupported,
    empty,
    tooLarge,
    overCount,
    freeSlots,
    overTotal,
    remainingBytes,
  } = planAttachmentSelection({ files, attachedCount, attachedBytes });
  const errors = [
    unsupportedError(unsupported),
    emptyError(empty),
    tooLargeError(tooLarge),
    overCountError({ overCount, freeSlots }),
    overTotalError({ overTotal, isSingleFilePick: files.length === 1, remainingBytes }),
  ].filter(error => error !== undefined);
  return { accepted, errors };
};

/** Retrying the same bytes can't succeed after these; only Remove is offered. */
export const isRetryableUpload = ({ kind }: UploadAttachmentFailure): boolean =>
  kind === 'network' || kind === 'server' || kind === 'rate_limited';

/** The line under a row whose upload failed. */
export const uploadFailureLine = ({
  name,
  size,
  failure,
}: {
  readonly name: string;
  readonly size: number;
  readonly failure: UploadAttachmentFailure;
}): string => {
  const filename = displayFilename(name);
  switch (failure.kind) {
    case 'network':
      return `Couldn't upload ${filename}. It may be your connection or the feedback service. Try again or remove it.`;
    case 'server':
      return `Couldn't upload ${filename} because the feedback service hit a problem. Try again or remove it.`;
    case 'unsupported':
      return `${filename} isn't a supported file type. Remove it to send. ${SUPPORTED_TYPES}`;
    case 'too_large':
      return `${filename} is over 25 MB (${formatBytes(size)}). Remove it or choose a smaller file.`;
    case 'rate_limited': {
      const duration = formatRetryAfter(failure.retryAfterSeconds);
      return duration === undefined
        ? 'Upload limit reached. Try again later, or remove remaining files to send without them.'
        : `Upload limit reached. Try again in ${duration}, or remove remaining files to send without them.`;
    }
  }
};

const stillReady = (uploadedCount: number) =>
  uploadedCount === 1
    ? '1 uploaded file is still ready.'
    : `${uploadedCount} uploaded files are still ready.`;

/** The form-level alert at the commit point once a run stopped at a file. */
export const uploadStoppedSummary = ({
  name,
  failure,
  uploadedCount,
}: {
  readonly name: string;
  readonly failure: UploadAttachmentFailure;
  readonly uploadedCount: number;
}): string => {
  const filename = displayFilename(name);
  if (!isRetryableUpload(failure)) {
    const base = `Couldn't upload ${filename}. Remove it, then press Send feedback to continue.`;
    return uploadedCount === 0 ? base : `${base} ${stillReady(uploadedCount)}`;
  }
  const summary =
    uploadedCount === 0
      ? `Stopped uploading at ${filename}. Press Send feedback to try again, or remove the file.`
      : `Stopped uploading at ${filename}. ${stillReady(uploadedCount)} Press Send feedback to resume, or remove the failed file.`;
  return failure.kind === 'rate_limited'
    ? summary
    : `${summary} Or email ${FEEDBACK_FALLBACK_EMAIL}.`;
};

// --- Sending ------------------------------------------------------------------------------------

export const sendButtonLabel = (
  progress:
    | { readonly phase: 'editing' | 'frozen' | 'sent' }
    | { readonly phase: 'sending' }
    | { readonly phase: 'uploading'; readonly position: number; readonly total: number },
): string => {
  if (progress.phase === 'sending') return 'Sending…';
  if (progress.phase === 'frozen') return 'Retry send';
  if (progress.phase !== 'uploading') return 'Send feedback';
  return progress.total === 1
    ? 'Uploading file…'
    : `Uploading ${progress.position} of ${progress.total}…`;
};

/** What stays in the dialog after a refusal, so nobody wonders whether to type it again. */
export const keptClause = (fileCount: number): string => {
  if (fileCount === 0) return 'Your message is still here.';
  return fileCount === 1
    ? 'Your message and file are still here.'
    : 'Your message and files are still here.';
};

export type AmbiguousReason = 'network' | 'timeout' | 'server';

/** `network` never blames only the person's connection: a refused preflight looks the same. */
export const AMBIGUOUS_REASON: Record<AmbiguousReason, string> = {
  network:
    "Couldn't reach the feedback service. It may be your connection or the service itself, so we can't tell if your note arrived.",
  timeout: "The feedback service didn't reply in time, so we can't tell if your note arrived.",
  server: "The feedback service hit a problem, so we can't tell if your note arrived.",
};

export const AMBIGUOUS_GUIDANCE =
  'Press Retry send to try the same note again without creating a duplicate. Edit note unlocks editing as a new note; the earlier attempt may already have arrived.';

export const STILL_STUCK = `Still stuck? Email ${FEEDBACK_FALLBACK_EMAIL}.`;

export const EARLIER_ATTEMPT_NOTICE =
  'Your earlier attempt may have gone through. Sending now sends a new note.';

export const conflictAlert = (fileCount: number): string => {
  if (fileCount === 0) {
    return `Couldn't send your note right now. Your message is still here. Try again, or email ${FEEDBACK_FALLBACK_EMAIL}.`;
  }
  if (fileCount === 1) {
    return "Your uploaded file couldn't be attached (it may have expired or already been used). Your message and file are still here. Press Send feedback to upload it again, or remove it.";
  }
  return "Your uploaded files couldn't be attached (they may have expired, already been used, or gone over 100 MB total). Your message and files are still here. Press Send feedback to upload them again, or remove a file first.";
};

export const rateLimitedAlert = ({
  retryAfterSeconds,
  fileCount,
}: {
  readonly retryAfterSeconds: number | undefined;
  readonly fileCount: number;
}): string => {
  const duration = formatRetryAfter(retryAfterSeconds);
  const wait = duration === undefined ? 'Wait a moment and try again' : `Try again in ${duration}`;
  return `You've sent a few notes recently. ${wait}, or email ${FEEDBACK_FALLBACK_EMAIL}. ${keptClause(fileCount)}`;
};

export const invalidAlert = (fileCount: number): string =>
  fileCount === 0
    ? `Your note wasn't accepted. Check your message and reply email and try again, or email ${FEEDBACK_FALLBACK_EMAIL}. Your message is still here.`
    : `Your note wasn't accepted. Check your message, files, and reply email and try again, or email ${FEEDBACK_FALLBACK_EMAIL}. ${keptClause(fileCount)}`;

/** Never the service's own words: they name the app's slug. */
export const NOT_FOUND_ALERT = `In-app feedback isn't available right now. Your message is still here so you can copy it and email ${FEEDBACK_FALLBACK_EMAIL} instead.`;

// --- What's sent --------------------------------------------------------------------------------

export const BOUNDARY_LEAD = 'Stored outside your encrypted vault and readable by Fishball Ltd.';
export const BOUNDARY_TAIL = "Your mail isn't included.";

export const whatsSentContext = ({
  hasFiles,
  hasEmail,
}: {
  readonly hasFiles: boolean;
  readonly hasEmail: boolean;
}): string => {
  if (hasFiles && hasEmail) return 'Sent with your message, attached files, and reply email:';
  if (hasFiles) return 'Sent with your message and attached files:';
  if (hasEmail) return 'Sent with your message and reply email:';
  return 'Sent with your message:';
};

export const WHATS_SENT_EXCLUSIONS =
  'No account ID, analytics ID, device or OS version, mail server host, thread ID, or mailbox contents are included.';

export const WHATS_SENT_STORAGE = `Stored in plaintext on Cloudflare (database and private file bucket) for up to 365 days. A keyed hash of your IP address is kept for 48 hours for rate limiting. A plain-text email copy (your message, reply email if given, the fields above, and attachment filenames) is sent via Forward Email to ${FEEDBACK_FALLBACK_EMAIL} and is not removed by the 365-day sweep. When you leave a reply email, a short plain-text confirmation (without repeating your message or attachments) is also sent from noreply@feedback.fishball.app.`;

export const WHATS_SENT_DELETION = `Deleting your YOZZ account doesn't delete feedback already sent. Email ${FEEDBACK_FALLBACK_EMAIL} to ask for removal.`;

// --- Confirmation -------------------------------------------------------------------------------

/** The outcome heading and its sentence; the reply address, when there is one, is set in mono. */
export const confirmationOf = ({
  isDuplicate,
  attachmentCount,
  email,
}: {
  readonly isDuplicate: boolean;
  readonly attachmentCount: number;
  readonly email: string | undefined;
}): { readonly heading: string; readonly body: string } => {
  if (isDuplicate) {
    const duplicateFollowUp =
      email === undefined
        ? "Without a reply email, we can't follow up."
        : `We'll reply to ${email} if we need to follow up.`;
    return {
      heading: 'Feedback already sent',
      body: `Your earlier note went through, so no duplicate was created. ${duplicateFollowUp}`,
    };
  }
  const followUp =
    email === undefined
      ? "Without a reply email, we can't follow up."
      : `We'll email a confirmation to ${email} and reply there if we need to follow up.`;
  const lead =
    attachmentCount === 0
      ? 'Your note is in.'
      : `Your note and ${plural(attachmentCount, 'attachment', 'attachments')} are in.`;
  return { heading: 'Feedback sent', body: `${lead} ${followUp}` };
};

export const REFERENCE_HELP = `Include this if you email ${FEEDBACK_FALLBACK_EMAIL} to follow up or ask for removal.`;

// --- Discarding ---------------------------------------------------------------------------------

export type DiscardQuestion = {
  readonly title: string;
  readonly description: string;
  readonly cancelLabel: string;
  readonly confirmLabel: string;
  readonly busyLabel: string;
};

const DISCARD_FEEDBACK = {
  title: 'Discard feedback?',
  cancelLabel: 'Keep editing',
  confirmLabel: 'Discard feedback',
  busyLabel: 'Discarding…',
} as const;

const uploadedButUnattached = (uploadedCount: number) =>
  uploadedCount === 1
    ? "The file already uploaded isn't attached to a note and expires after 2 hours."
    : "Files already uploaded aren't attached to a note and expire after 2 hours.";

/**
 * What closing would lose, said honestly for the state the dialog is in; undefined when nothing
 * would be lost and the dialog closes without asking.
 */
export const discardQuestionOf = ({
  phase,
  hasMessage,
  fileCount,
  uploadedCount,
  isClean,
}: {
  readonly phase: 'editing' | 'uploading' | 'sending' | 'frozen' | 'sent';
  readonly hasMessage: boolean;
  readonly fileCount: number;
  readonly uploadedCount: number;
  readonly isClean: boolean;
}): DiscardQuestion | undefined => {
  if (phase === 'sent' || isClean) return undefined;
  if (phase === 'frozen') {
    return {
      title: 'Close without confirming?',
      description:
        "We couldn't confirm whether your earlier attempt arrived. Closing clears the note from this dialog so you can't safely retry it.",
      cancelLabel: 'Stay here',
      confirmLabel: 'Close and clear',
      busyLabel: 'Closing…',
    };
  }
  if (phase === 'sending') {
    return {
      title: 'Close while sending?',
      description:
        'Your note is already on its way. Closing stops waiting for a reply, so it may still arrive without confirmation.',
      cancelLabel: 'Keep waiting',
      confirmLabel: 'Close anyway',
      busyLabel: 'Closing…',
    };
  }
  if (phase === 'uploading') {
    return {
      title: 'Stop uploading?',
      description:
        uploadedCount === 0
          ? "Closing stops the upload. Your message won't be sent or saved."
          : `Closing stops the remaining uploads and sends no note. ${uploadedButUnattached(uploadedCount)}`,
      cancelLabel: 'Keep uploading',
      confirmLabel: 'Stop and discard',
      busyLabel: 'Stopping…',
    };
  }
  if (uploadedCount > 0) {
    return {
      ...DISCARD_FEEDBACK,
      description: `Your note won't be sent. ${uploadedButUnattached(uploadedCount)}`,
    };
  }
  const description = (() => {
    if (hasMessage && fileCount > 0) return "Your message and attachments won't be sent or saved.";
    if (hasMessage) return "Your message won't be sent or saved.";
    if (fileCount === 1) return "Your attached file won't be sent or saved.";
    if (fileCount > 1) return "Your attached files won't be sent or saved.";
    return "Your changes won't be saved.";
  })();
  return { ...DISCARD_FEEDBACK, description };
};

// --- Rows ---------------------------------------------------------------------------------------

/**
 * A row's visible status token. A file nobody has tried to upload yet stays silent: the hint
 * already says files wait in the browser until Send.
 */
export const attachmentStatusLabel = (
  status:
    | { readonly kind: 'ready' | 'queued' | 'paused' | 'needs_reupload' | 'uploaded' | 'failed' }
    | { readonly kind: 'uploading'; readonly percent: number | undefined },
): string | undefined => {
  switch (status.kind) {
    case 'ready':
      return undefined;
    case 'queued':
      return 'Waiting';
    case 'paused':
      return 'Not uploaded';
    case 'needs_reupload':
      return 'Needs re-upload';
    case 'uploading':
      return status.percent === undefined ? 'Uploading…' : `Uploading ${status.percent}%`;
    case 'uploaded':
      return 'Uploaded';
    case 'failed':
      return 'Upload failed';
  }
};
