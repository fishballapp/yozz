import {
  type FeedbackKind,
  isValidFeedbackEmail,
  MAX_MESSAGE_LENGTH,
  type SubmitFeedbackRequest,
  type UploadAttachmentFailure,
  type UploadedAttachment,
} from '@internal/feedback';
import { formatMailDiagnostic, type MailDiagnostic } from '@yozz.app/mail/diagnostics';
import type { AmbiguousReason } from './copy';

/**
 * The feedback dialog as a pure state machine. Files stay in the browser until Send: each press
 * uploads what is not uploaded yet, one file at a time, then posts the note. An answer nobody can
 * read (no reply, a timeout, a 5xx) freezes the exact request, so Retry send replays it with its
 * idempotency key and can never post a second note.
 */

export type AttachmentStatus =
  /** Picked, nothing sent. */
  | { readonly kind: 'ready' }
  /** Waiting its turn in the run under way. */
  | { readonly kind: 'queued' }
  /** Its run stopped at an earlier file. */
  | { readonly kind: 'paused' }
  /** Its upload was refused at send (expired, used, over the total); the next Send uploads it again. */
  | { readonly kind: 'needs_reupload' }
  | { readonly kind: 'uploading'; readonly percent: number | undefined }
  | { readonly kind: 'uploaded'; readonly uploaded: UploadedAttachment }
  | { readonly kind: 'failed'; readonly failure: UploadAttachmentFailure };

export type FeedbackAttachment = {
  /** This dialog's own key: two picks of one file are two rows. */
  readonly key: string;
  readonly file: File;
  /** A `blob:` URL for an image the browser can draw; the provider revokes every one it makes. */
  readonly previewUrl: string | undefined;
  readonly status: AttachmentStatus;
};

export type FeedbackPhase = 'editing' | 'uploading' | 'sending' | 'frozen' | 'sent';

/** The alert at the commit point, worded at render from what is attached then. */
export type FormNotice =
  | { readonly kind: 'upload_stopped'; readonly key: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number | undefined }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'not_found' };

export type SentResult = {
  readonly id: string;
  readonly isDuplicate: boolean;
  readonly attachmentCount: number;
  readonly email: string | undefined;
};

export type FeedbackDraft = {
  readonly phase: FeedbackPhase;
  readonly kind: FeedbackKind | undefined;
  readonly message: string;
  readonly email: string;
  /** The reply address the dialog opened with, so prefilling it is not an edit. */
  readonly initialEmail: string;
  /** The honeypot: a person never sees it, so only a bot fills it. */
  readonly website: string;
  readonly attachments: readonly FeedbackAttachment[];
  readonly idempotencyKey: string;
  /** Where the dialog was opened from, captured then so a navigation behind it changes nothing. */
  readonly screen: string | undefined;
  readonly locale: string | undefined;
  /** The mail failure the dialog was opened from; sent only when the person ticks it in. */
  readonly diagnostic: MailDiagnostic | undefined;
  readonly isDiagnosticIncluded: boolean;
  /** Edit note after an ambiguous send: the earlier note may have arrived. */
  readonly hadEarlierAmbiguousAttempt: boolean;
  /** Set by a Send that found the field wanting; cleared by editing it. */
  readonly isMessageMissing: boolean;
  readonly isEmailInvalid: boolean;
  readonly selectionErrors: readonly string[];
  readonly notice: FormNotice | undefined;
  readonly frozen:
    | { readonly payload: SubmitFeedbackRequest; readonly reason: AmbiguousReason }
    | undefined;
  readonly sent: SentResult | undefined;
};

export const createDraft = ({
  kind,
  initialEmail,
  idempotencyKey,
  screen,
  locale,
  diagnostic,
}: {
  readonly kind: FeedbackKind | undefined;
  readonly initialEmail: string;
  readonly idempotencyKey: string;
  readonly screen: string | undefined;
  readonly locale: string | undefined;
  readonly diagnostic?: MailDiagnostic | undefined;
}): FeedbackDraft => ({
  phase: 'editing',
  kind,
  message: '',
  email: initialEmail,
  initialEmail,
  website: '',
  attachments: [],
  idempotencyKey,
  screen,
  locale,
  diagnostic,
  isDiagnosticIncluded: false,
  hadEarlierAmbiguousAttempt: false,
  isMessageMissing: false,
  isEmailInvalid: false,
  selectionErrors: [],
  notice: undefined,
  frozen: undefined,
  sent: undefined,
});

/** An upload the service has let lapse is no upload at all: the next Send makes it again. */
export const needsUpload = ({ status }: FeedbackAttachment, now: number): boolean =>
  status.kind !== 'uploaded' || status.uploaded.expiresAt <= now;

export const uploadedCountOf = (attachments: readonly FeedbackAttachment[]): number =>
  attachments.filter(({ status }) => status.kind === 'uploaded').length;

/**
 * Nothing would be lost by closing: a topic or the technical details tick alone is not an edit, and
 * neither is the reply address the dialog prefilled.
 */
export const isDraftClean = (draft: FeedbackDraft): boolean =>
  draft.phase === 'sent' ||
  (draft.phase === 'editing' &&
    draft.message.trim() === '' &&
    draft.attachments.length === 0 &&
    draft.email.trim() === draft.initialEmail.trim() &&
    !draft.hadEarlierAmbiguousAttempt);

type DiagnosticChoice = Pick<FeedbackDraft, 'diagnostic' | 'isDiagnosticIncluded'>;

/** The technical details the note carries, or undefined when the person left them out. */
const includedDiagnostic = ({
  diagnostic,
  isDiagnosticIncluded,
}: DiagnosticChoice): MailDiagnostic | undefined => (isDiagnosticIncluded ? diagnostic : undefined);

export const hasIncludedDiagnostic = (draft: DiagnosticChoice): boolean =>
  includedDiagnostic(draft) !== undefined;

const TECHNICAL_DETAILS_HEADING = 'Technical details:\n';
const TECHNICAL_DETAILS_SEPARATOR = '\n\n---\n';

/**
 * How long the person's own words may be: the service's limit, less what the technical details
 * take once they are ticked, so the posted message never goes over it.
 */
export const maxUserMessageLength = (draft: DiagnosticChoice): number => {
  const diagnostic = includedDiagnostic(draft);
  if (diagnostic === undefined) return MAX_MESSAGE_LENGTH;
  return (
    MAX_MESSAGE_LENGTH -
    TECHNICAL_DETAILS_SEPARATOR.length -
    TECHNICAL_DETAILS_HEADING.length -
    formatMailDiagnostic(diagnostic).length
  );
};

/** The posted message: the person's words, then the technical details they ticked in. */
const composedMessage = (draft: FeedbackDraft): string => {
  const diagnostic = includedDiagnostic(draft);
  if (diagnostic === undefined) return draft.message;
  const details = `${TECHNICAL_DETAILS_HEADING}${formatMailDiagnostic(diagnostic)}`;
  if (draft.message.trim() === '') return details;
  return `${draft.message}${TECHNICAL_DETAILS_SEPARATOR}${details}`;
};

/** What a Send would refuse before anything leaves the device. */
export const validationOf = (
  draft: Pick<FeedbackDraft, 'message' | 'email' | 'diagnostic' | 'isDiagnosticIncluded'>,
): {
  readonly isMessageMissing: boolean;
  readonly isMessageTooLong: boolean;
  readonly isEmailInvalid: boolean;
} => {
  const { message, email } = draft;
  return {
    isMessageMissing: message.trim() === '' && !hasIncludedDiagnostic(draft),
    isMessageTooLong: message.length > maxUserMessageLength(draft),
    isEmailInvalid: email.trim() !== '' && !isValidFeedbackEmail(email.trim()),
  };
};

/** The exact request a Send posts, and a frozen Retry send replays unchanged. */
export const buildPayload = ({
  draft,
  attachmentIds,
  environment,
}: {
  readonly draft: FeedbackDraft;
  readonly attachmentIds: readonly string[];
  readonly environment: SubmitFeedbackRequest['environment'];
}): SubmitFeedbackRequest => {
  const email = draft.email.trim();
  return {
    message: composedMessage(draft),
    source: 'in_app',
    platform: 'web',
    environment,
    idempotencyKey: draft.idempotencyKey,
    ...(draft.kind !== undefined && { kind: draft.kind }),
    ...(email !== '' && { email }),
    ...(draft.screen !== undefined && { screen: draft.screen }),
    ...(draft.locale !== undefined && { locale: draft.locale }),
    ...(attachmentIds.length > 0 && { attachmentIds }),
    ...(draft.website !== '' && { website: draft.website }),
  };
};

export type FeedbackAction =
  | { readonly type: 'reset'; readonly draft: FeedbackDraft }
  | { readonly type: 'kindChanged'; readonly kind: FeedbackKind | undefined }
  | { readonly type: 'messageChanged'; readonly message: string }
  | { readonly type: 'emailChanged'; readonly email: string }
  | { readonly type: 'websiteChanged'; readonly website: string }
  | { readonly type: 'diagnosticIncludedChanged'; readonly isIncluded: boolean }
  | {
      readonly type: 'filesAdded';
      readonly attachments: readonly FeedbackAttachment[];
      readonly errors: readonly string[];
    }
  | { readonly type: 'attachmentRemoved'; readonly key: string }
  | {
      readonly type: 'validationFailed';
      readonly isMessageMissing: boolean;
      readonly isEmailInvalid: boolean;
    }
  /** Send pressed: everything not uploaded, or uploaded but lapsed, waits its turn. */
  | { readonly type: 'uploadsBegan'; readonly keys: readonly string[] }
  | {
      readonly type: 'uploadProgressed';
      readonly key: string;
      readonly percent: number | undefined;
    }
  | {
      readonly type: 'uploadSucceeded';
      readonly key: string;
      readonly uploaded: UploadedAttachment;
    }
  | {
      readonly type: 'uploadFailed';
      readonly key: string;
      readonly failure: UploadAttachmentFailure;
    }
  /** A row's own Retry finished without a send behind it. */
  | { readonly type: 'uploadsSettled' }
  | { readonly type: 'sendStarted' }
  | { readonly type: 'sendSucceeded'; readonly sent: SentResult }
  | {
      readonly type: 'sendAmbiguous';
      readonly payload: SubmitFeedbackRequest;
      readonly reason: AmbiguousReason;
    }
  | { readonly type: 'sendConflicted'; readonly idempotencyKey: string }
  | {
      readonly type: 'sendRefused';
      readonly notice: Extract<FormNotice, { kind: 'rate_limited' | 'invalid' | 'not_found' }>;
    }
  | { readonly type: 'noteEdited'; readonly idempotencyKey: string };

const withStatus = (
  attachments: readonly FeedbackAttachment[],
  statusOf: (attachment: FeedbackAttachment) => AttachmentStatus,
): readonly FeedbackAttachment[] =>
  attachments.map(attachment => ({ ...attachment, status: statusOf(attachment) }));

export const feedbackReducer = (draft: FeedbackDraft, action: FeedbackAction): FeedbackDraft => {
  switch (action.type) {
    case 'reset':
      return action.draft;
    case 'kindChanged':
      return { ...draft, kind: action.kind };
    case 'messageChanged':
      return { ...draft, message: action.message, isMessageMissing: false };
    case 'emailChanged':
      return { ...draft, email: action.email, isEmailInvalid: false };
    case 'websiteChanged':
      return { ...draft, website: action.website };
    case 'diagnosticIncludedChanged':
      // Ticking the details in answers a missing message too, so its error goes with it.
      return { ...draft, isDiagnosticIncluded: action.isIncluded, isMessageMissing: false };
    case 'filesAdded':
      return {
        ...draft,
        attachments: [...draft.attachments, ...action.attachments],
        selectionErrors: action.errors,
      };
    case 'attachmentRemoved':
      return {
        ...draft,
        attachments: draft.attachments.filter(({ key }) => key !== action.key),
        selectionErrors: [],
        notice:
          draft.notice?.kind === 'upload_stopped' && draft.notice.key === action.key
            ? undefined
            : draft.notice,
      };
    case 'validationFailed':
      return {
        ...draft,
        isMessageMissing: action.isMessageMissing,
        isEmailInvalid: action.isEmailInvalid,
      };
    case 'uploadsBegan': {
      const pending = new Set(action.keys);
      return {
        ...draft,
        phase: 'uploading',
        notice: undefined,
        selectionErrors: [],
        attachments: withStatus(draft.attachments, ({ key, status }) =>
          pending.has(key) ? { kind: 'queued' } : status,
        ),
      };
    }
    case 'uploadProgressed':
      return {
        ...draft,
        attachments: withStatus(draft.attachments, ({ key, status }) =>
          key === action.key ? { kind: 'uploading', percent: action.percent } : status,
        ),
      };
    case 'uploadSucceeded':
      return {
        ...draft,
        attachments: withStatus(draft.attachments, ({ key, status }) =>
          key === action.key ? { kind: 'uploaded', uploaded: action.uploaded } : status,
        ),
      };
    case 'uploadFailed':
      // Files uploaded before the failure stay uploaded; the next Send resumes at this one.
      return {
        ...draft,
        phase: 'editing',
        notice: { kind: 'upload_stopped', key: action.key },
        attachments: withStatus(draft.attachments, ({ key, status }) => {
          if (key === action.key) return { kind: 'failed', failure: action.failure };
          return status.kind === 'queued' ? { kind: 'paused' } : status;
        }),
      };
    case 'uploadsSettled':
      return { ...draft, phase: 'editing' };
    case 'sendStarted':
      return { ...draft, phase: 'sending', notice: undefined };
    case 'sendSucceeded':
      return { ...draft, phase: 'sent', frozen: undefined, sent: action.sent };
    case 'sendAmbiguous':
      return {
        ...draft,
        phase: 'frozen',
        frozen: { payload: action.payload, reason: action.reason },
      };
    case 'sendConflicted':
      // Never re-uploaded behind the person's back: they press Send again, or remove a file.
      return {
        ...draft,
        phase: 'editing',
        frozen: undefined,
        idempotencyKey: action.idempotencyKey,
        notice: { kind: 'conflict' },
        attachments: withStatus(draft.attachments, ({ status }) =>
          status.kind === 'uploaded' ? { kind: 'needs_reupload' } : status,
        ),
      };
    case 'sendRefused':
      // A refusal (such as 429) while replaying a frozen ambiguous send must stay frozen so the
      // user cannot edit under the same idempotency key and drop their changes as a duplicate.
      if (draft.frozen !== undefined) {
        return { ...draft, phase: 'frozen', notice: action.notice };
      }
      return { ...draft, phase: 'editing', frozen: undefined, notice: action.notice };
    case 'noteEdited':
      return {
        ...draft,
        phase: 'editing',
        frozen: undefined,
        notice: undefined,
        hadEarlierAmbiguousAttempt: true,
        idempotencyKey: action.idempotencyKey,
      };
  }
};
