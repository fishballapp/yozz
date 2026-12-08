import { Checkbox } from '@base-ui/react/checkbox';
import { Dialog } from '@base-ui/react/dialog';
import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import {
  ATTACHMENT_ACCEPT_ATTRIBUTE,
  FEEDBACK_KINDS,
  type FeedbackKind,
  MAX_ATTACHMENTS_PER_SUBMISSION,
} from '@internal/feedback';
import { ArrowUpRightIcon, CaretDownIcon, CheckIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { formatMailDiagnostic } from '@yozz.app/mail/diagnostics';
import { cn } from 'cn';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { formatBytes } from '../threads/attachments';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Input, Textarea } from '../ui/Field';
import { Definition } from '../ui/PageSection';
import {
  FEEDBACK_APP_SLUG,
  FEEDBACK_FALLBACK_EMAIL,
  feedbackEnvironment,
  feedbackServiceHost,
  PRIVACY_POLICY_URL,
} from './config';
import {
  AMBIGUOUS_GUIDANCE,
  AMBIGUOUS_REASON,
  ATTACHMENTS_AT_CAP,
  ATTACHMENTS_HINT,
  attachmentStatusLabel,
  confirmationOf,
  conflictAlert,
  DROP_AT_CAP,
  DROP_TO_ATTACH,
  describeMessageLength,
  discardQuestionOf,
  displayFilename,
  EARLIER_ATTEMPT_NOTICE,
  EMAIL_INVALID,
  invalidAlert,
  isRetryableUpload,
  kindTagOf,
  messageEmpty,
  messageMilestone,
  milestoneAnnouncement,
  notFoundAlert,
  quotaSummary,
  REFERENCE_HELP,
  rateLimitedAlert,
  replyEmailHelp,
  STILL_STUCK,
  sendButtonLabel,
  TECHNICAL_DETAILS_HELP,
  TECHNICAL_DETAILS_LABEL,
  technicalDetailsToggleLabel,
  uploadFailureLine,
  uploadStoppedSummary,
  WHATS_SENT_DELETION,
  whatsSentContext,
  whatsSentExclusions,
  whatsSentStorage,
} from './copy';
import { type FeedbackHost, useFeedback, useFeedbackDialog } from './FeedbackProvider';
import {
  type FeedbackAttachment,
  type FeedbackDraft,
  hasIncludedDiagnostic,
  isDraftClean,
  maxUserMessageLength,
  uploadedCountOf,
} from './model';

type DialogValue = NonNullable<ReturnType<typeof useFeedbackDialog>>;

const KIND_LABEL: Record<FeedbackKind, string> = { bug: 'Bug', idea: 'Idea', other: 'Other' };

/** The fallback address as a mail link, plus an optional second machine address set in mono. */
const withFallbackEmail = (text: string, monoAddress?: string): ReactNode =>
  text.split(FEEDBACK_FALLBACK_EMAIL).flatMap((part, index) => {
    const renderedPart =
      monoAddress === undefined ? part : withMono(part, monoAddress, 'text-2xs text-paper-dim');
    return index === 0
      ? [renderedPart]
      : [
          <a
            key={index}
            href={`mailto:${FEEDBACK_FALLBACK_EMAIL}`}
            className="font-mono text-2xs text-paper-dim underline underline-offset-4 transition-colors hover:text-paper"
          >
            {FEEDBACK_FALLBACK_EMAIL}
          </a>,
          renderedPart,
        ];
  });

/** A machine value inside a sentence, set in mono as every machine value is. */
const withMono = (text: string, value: string | undefined, className = 'text-paper'): ReactNode => {
  if (value === undefined || !text.includes(value)) return text;
  const at = text.indexOf(value);
  return (
    <>
      {text.slice(0, at)}
      <span className={cn('font-mono', className)}>{value}</span>
      {text.slice(at + value.length)}
    </>
  );
};

const FieldLabel = ({
  id,
  htmlFor,
  children,
  isOptional = false,
  trailing,
}: {
  id?: string;
  htmlFor?: string;
  children: string;
  isOptional?: boolean;
  trailing?: ReactNode;
}) => (
  <div className="mb-2 flex items-baseline gap-2">
    {htmlFor === undefined ? (
      <span id={id} className="label-rule">
        {children}
      </span>
    ) : (
      <label id={id} htmlFor={htmlFor} className="label-rule">
        {children}
      </label>
    )}
    {isOptional && <span className="text-2xs text-paper-faint">Optional</span>}
    {trailing}
  </div>
);

/** Read-only fields keep their shape and drop their lit edge, so nothing moves while a send runs. */
const READ_ONLY_WELL =
  'bg-ink read-only:border-rule-soft read-only:text-paper-dim read-only:hover:border-rule-soft';

/**
 * Mounts the one feedback dialog where it is asked for. The composer has its own outlet, so the
 * dialog dims the composer that opened it; when the composer goes, the dialog carries on at the root.
 */
export const FeedbackDialogOutlet = ({ host }: { host: FeedbackHost }) => {
  const dialog = useFeedbackDialog();
  const { rehostToRoot } = useFeedback();
  useEffect(() => {
    if (host !== 'compose') return;
    return () => rehostToRoot();
  }, [host, rehostToRoot]);
  if (dialog === null) return null;
  return <FeedbackDialog dialog={dialog} host={host} />;
};

const FeedbackDialog = ({ dialog, host }: { dialog: DialogValue; host: FeedbackHost }) => {
  const { draft, close, setIsConfirmingClose } = dialog;
  const isOpen = dialog.isOpen && dialog.host === host;
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const isNested = host === 'compose';

  const discardQuestion = discardQuestionOf({
    phase: draft.phase,
    hasMessage: draft.message.trim() !== '',
    fileCount: draft.attachments.length,
    uploadedCount: uploadedCountOf(draft.attachments),
    isClean: isDraftClean(draft),
  });

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(open, { cancel }) => {
        if (open) return;
        // Every way out comes here: Escape, the scrim, ✕. Only a draft with nothing to lose closes.
        cancel();
        if (discardQuestion === undefined) {
          close();
          return;
        }
        setIsConfirmingClose(true);
      }}
      onOpenChangeComplete={open => {
        if (!open) dialog.finishClosing();
      }}
    >
      <Dialog.Portal>
        {/*
          Over the composer, the dialog is a dialog over a dialog: 55 / 58 dims the composer (50)
          and stays under a question (70 / 80). Base UI drops a nested backdrop unless forced.
        */}
        <Dialog.Backdrop
          forceRender={isNested}
          className={cn(
            'fixed inset-0 bg-ink/75 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0',
            isNested ? 'z-[55]' : 'z-40',
          )}
        />
        <Dialog.Viewport
          className={cn(
            'fixed inset-0 flex justify-center sm:items-center sm:p-6',
            isNested ? 'z-[58]' : 'z-50',
          )}
        >
          <Dialog.Popup
            initialFocus={messageRef}
            finalFocus={dialog.returnFocusTo ?? true}
            className={cn(
              'relative flex h-dvh w-full flex-col bg-ink-raised outline-none',
              'sm:h-auto sm:max-h-[min(46rem,calc(100dvh-3rem))] sm:w-[min(100%,34rem)] sm:border sm:border-rule',
              'transition-[opacity,translate] duration-150 data-ending-style:translate-y-1 data-ending-style:opacity-0 data-starting-style:translate-y-1 data-starting-style:opacity-0',
            )}
          >
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-rule-soft pr-1 pl-5 sm:pl-4">
              <Dialog.Title className="label-rule">Send feedback</Dialog.Title>
              <Dialog.Close
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-11 sm:size-7"
                    aria-label="Close"
                  >
                    <XIcon size={15} />
                  </Button>
                }
              />
            </div>
            {draft.phase === 'sent' && draft.sent !== undefined ? (
              <Confirmation
                dialog={dialog}
                onSendAnother={() => {
                  flushSync(() => dialog.sendAnother());
                  messageRef.current?.focus();
                }}
              />
            ) : (
              <FeedbackForm dialog={dialog} messageRef={messageRef} />
            )}
            {discardQuestion !== undefined && (
              <ConfirmDialog
                open={dialog.isConfirmingClose}
                onOpenChange={setIsConfirmingClose}
                {...discardQuestion}
                onConfirm={async () => close()}
              />
            )}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

/** Only files: a pasted sentence is left to the field it was pasted into. */
const filesOf = (transfer: DataTransfer | null): readonly File[] => {
  if (transfer === null) return [];
  const direct = Array.from(transfer.files ?? []);
  if (direct.length > 0) return direct;
  return Array.from(transfer.items ?? [])
    .filter(item => item.kind === 'file')
    .flatMap(item => {
      const file = item.getAsFile();
      return file === null ? [] : [file];
    });
};

const hasFiles = (transfer: DataTransfer | null): boolean =>
  transfer?.types.includes('Files') ?? false;

const FeedbackForm = ({
  dialog,
  messageRef,
}: {
  dialog: DialogValue;
  messageRef: RefObject<HTMLTextAreaElement | null>;
}) => {
  const { draft } = dialog;
  const isEditable = draft.phase === 'editing';
  const emailRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [milestoneSpoken, setMilestoneSpoken] = useState('');

  // A file dropped beside the plate would navigate the tab away from the draft.
  useEffect(() => {
    const keep = (event: DragEvent) => {
      if (hasFiles(event.dataTransfer)) event.preventDefault();
    };
    window.addEventListener('dragover', keep);
    window.addEventListener('drop', keep);
    return () => {
      window.removeEventListener('dragover', keep);
      window.removeEventListener('drop', keep);
    };
  }, []);

  const submit = () => {
    if (draft.phase === 'frozen') {
      dialog.retrySend();
      return;
    }
    const refused = dialog.send();
    if (refused === 'message') messageRef.current?.focus();
    if (refused === 'email') emailRef.current?.focus();
  };

  return (
    <form
      noValidate
      className="relative flex min-h-0 flex-1 flex-col"
      onSubmit={event => {
        event.preventDefault();
        submit();
      }}
      onPaste={event => {
        if (!isEditable) return;
        // Office apps place both plain text and a raster preview on the clipboard; keep the text.
        if (event.clipboardData?.getData('text/plain') !== '') return;
        const files = filesOf(event.clipboardData);
        if (files.length === 0) return;
        event.preventDefault();
        dialog.addFiles(files);
      }}
      onDragEnter={event => {
        if (isEditable && hasFiles(event.dataTransfer)) setIsDragging(true);
      }}
      onDragOver={event => {
        if (isEditable && hasFiles(event.dataTransfer)) event.preventDefault();
      }}
      onDragLeave={event => {
        const { relatedTarget } = event;
        if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) return;
        setIsDragging(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setIsDragging(false);
        if (isEditable) dialog.addFiles(filesOf(event.dataTransfer));
      }}
    >
      {isDragging && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 grid place-items-center border border-paper-dim bg-ink-raised/90 text-base text-paper"
        >
          {draft.attachments.length >= MAX_ATTACHMENTS_PER_SUBMISSION
            ? DROP_AT_CAP
            : DROP_TO_ATTACH}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-4 sm:px-4">
        <div className="flex flex-col gap-6">
          <TopicField dialog={dialog} />
          <MessageField dialog={dialog} messageRef={messageRef} onMilestone={setMilestoneSpoken} />
          {draft.diagnostic !== undefined && (
            <TechnicalDetailsField dialog={dialog} onMilestone={setMilestoneSpoken} />
          )}
          <AttachmentsField dialog={dialog} />
          <ReplyEmailField dialog={dialog} emailRef={emailRef} />
          {/* Never seen by a person, so only a bot fills it. */}
          <input
            name="website"
            tabIndex={-1}
            autoComplete="off"
            aria-hidden="true"
            className="sr-only"
            value={draft.website}
            onChange={event => dialog.setWebsite(event.target.value)}
          />
          <WhatsSent dialog={dialog} />
        </div>
        <p aria-live="polite" className="sr-only">
          {milestoneSpoken}
        </p>
        <p aria-live="polite" className="sr-only">
          {dialog.announcement}
        </p>
      </div>

      <div className="flex shrink-0 flex-col gap-3 border-t border-rule-soft px-5 pt-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-3.5">
        <FormAlert draft={draft} />
        {draft.phase === 'editing' && draft.hadEarlierAmbiguousAttempt && (
          <p role="status" className="max-w-[60ch] text-base text-paper-dim">
            {EARLIER_ATTEMPT_NOTICE}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {draft.phase === 'frozen' && (
            <Button
              variant="secondary"
              className="h-11 max-sm:flex-1 sm:h-8"
              onClick={() => {
                flushSync(() => dialog.editNote());
                messageRef.current?.focus();
              }}
            >
              Edit note
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            className="h-11 max-sm:flex-1 sm:h-8"
            disabled={draft.phase === 'uploading' || draft.phase === 'sending'}
          >
            {sendButtonLabel(sendProgressOf(draft))}
          </Button>
        </div>
      </div>
    </form>
  );
};

const sendProgressOf = (draft: FeedbackDraft): Parameters<typeof sendButtonLabel>[0] => {
  if (draft.phase !== 'uploading') return { phase: draft.phase };
  const index = draft.attachments.findIndex(
    ({ status }) => status.kind === 'uploading' || status.kind === 'queued',
  );
  return { phase: 'uploading', position: Math.max(0, index) + 1, total: draft.attachments.length };
};

const TopicField = ({ dialog }: { dialog: DialogValue }) => {
  const { kind } = dialog.draft;
  return (
    <div>
      <FieldLabel id="feedback-topic-label" isOptional>
        Topic
      </FieldLabel>
      {/* Single choice; pressing the chosen one again clears it. */}
      <ToggleGroup
        aria-labelledby="feedback-topic-label"
        value={kind === undefined ? [] : [kind]}
        onValueChange={([next]) => dialog.setKind(FEEDBACK_KINDS.find(option => option === next))}
        disabled={dialog.draft.phase !== 'editing'}
        className="flex divide-x divide-rule border border-rule sm:inline-flex"
      >
        {FEEDBACK_KINDS.map(option => (
          <Toggle
            key={option}
            value={option}
            className={cn(
              'flex h-11 flex-1 items-center justify-center gap-1.5 px-3.5 text-base text-paper-dim -outline-offset-2 transition-colors sm:h-7 sm:flex-none',
              'hover:bg-ink-hover/60 hover:text-paper data-[pressed]:bg-ink-hover data-[pressed]:font-medium data-[pressed]:text-paper',
              'data-[disabled]:pointer-events-none data-[disabled]:text-paper-faint data-[disabled]:data-[pressed]:text-paper',
            )}
          >
            {kind === option && <CheckIcon size={11} weight="bold" aria-hidden />}
            {KIND_LABEL[option]}
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
};

const MessageField = ({
  dialog,
  messageRef,
  onMilestone,
}: {
  dialog: DialogValue;
  messageRef: RefObject<HTMLTextAreaElement | null>;
  onMilestone: (spoken: string) => void;
}) => {
  const { draft } = dialog;
  const { message, isMessageMissing, phase } = draft;
  const maxLength = maxUserMessageLength(draft);
  const length = describeMessageLength(message.length, maxLength);
  const status = (() => {
    if (length.kind === 'over') return <p className="text-base text-danger">{length.text}</p>;
    if (isMessageMissing) {
      return (
        <p className="text-base text-danger">{messageEmpty(draft.diagnostic !== undefined)}</p>
      );
    }
    if (length.kind === 'remaining') {
      return <p className="font-mono text-2xs text-paper-faint tabular-nums">{length.text}</p>;
    }
    return null;
  })();

  return (
    <div>
      <FieldLabel htmlFor="feedback-message" isOptional={hasIncludedDiagnostic(draft)}>
        Message
      </FieldLabel>
      <Textarea
        ref={messageRef}
        id="feedback-message"
        value={message}
        readOnly={phase !== 'editing'}
        aria-invalid={isMessageMissing || length.kind === 'over'}
        aria-describedby={status !== null ? 'feedback-message-status' : undefined}
        onChange={event => {
          const next = event.target.value;
          // Spoken only when the band changes, never on every keystroke.
          const nextMilestone = messageMilestone(next.length, maxLength);
          if (nextMilestone !== messageMilestone(message.length, maxLength)) {
            onMilestone(
              nextMilestone === 'none' ? '' : milestoneAnnouncement(next.length, maxLength),
            );
          }
          dialog.setMessage(next);
        }}
        className={cn(
          'block min-h-40 text-[16px] leading-[1.55] sm:min-h-36 sm:text-[15px] sm:leading-[1.6] lg:text-[15px]',
          READ_ONLY_WELL,
        )}
      />
      <div id="feedback-message-status" className="mt-1.5 empty:hidden">
        {status}
      </div>
    </div>
  );
};

/**
 * The opt-in for the mail failure the dialog was opened from: off until ticked, and readable before
 * it is, as the exact text the note would carry.
 */
const TechnicalDetailsField = ({
  dialog,
  onMilestone,
}: {
  dialog: DialogValue;
  onMilestone: (spoken: string) => void;
}) => {
  const { draft } = dialog;
  const { diagnostic, isDiagnosticIncluded, phase, message } = draft;
  const [isExpanded, setIsExpanded] = useState(false);
  if (diagnostic === undefined) return null;
  return (
    <div>
      {/* Phones keep 44px targets; the negative margins keep the group as tight as on desktop. */}
      {/* biome-ignore lint/a11y/noLabelWithoutControl: Checkbox.Root renders the control inside the label. */}
      <label className="flex min-h-11 items-center gap-2.5 text-base text-paper max-sm:-my-2 sm:min-h-0">
        <Checkbox.Root
          checked={isDiagnosticIncluded}
          onCheckedChange={isIncluded => {
            // The details take room from the message, which can cross a band without a keystroke.
            const before = messageMilestone(message.length, maxUserMessageLength(draft));
            const afterMax = maxUserMessageLength({ diagnostic, isDiagnosticIncluded: isIncluded });
            const after = messageMilestone(message.length, afterMax);
            if (after !== before) {
              onMilestone(after === 'none' ? '' : milestoneAnnouncement(message.length, afterMax));
            }
            dialog.setDiagnosticIncluded(isIncluded);
          }}
          disabled={phase !== 'editing'}
          aria-describedby="feedback-technical-details-help"
          className={cn(
            'flex size-3.25 shrink-0 items-center justify-center border border-rule text-signal-ink outline-offset-2',
            'data-[checked]:border-signal data-[checked]:bg-signal data-[disabled]:opacity-60',
          )}
        >
          <Checkbox.Indicator>
            <CheckIcon size={9} weight="bold" aria-hidden />
          </Checkbox.Indicator>
        </Checkbox.Root>
        {TECHNICAL_DETAILS_LABEL}
      </label>
      <p
        id="feedback-technical-details-help"
        className="mt-1.5 max-w-[60ch] text-2xs text-paper-faint"
      >
        {TECHNICAL_DETAILS_HELP}
      </p>
      <button
        type="button"
        aria-expanded={isExpanded}
        aria-controls="feedback-technical-details"
        onClick={() => setIsExpanded(current => !current)}
        className="mt-2 flex items-center gap-1.5 text-2xs text-paper-dim underline underline-offset-4 transition-colors hover:text-paper max-sm:-my-2 max-sm:min-h-11"
      >
        {technicalDetailsToggleLabel(isExpanded)}
      </button>
      {isExpanded && (
        <pre
          id="feedback-technical-details"
          className="mt-2 border border-rule-soft bg-ink p-3 font-mono text-2xs break-words whitespace-pre-wrap text-paper-dim"
        >
          {formatMailDiagnostic(diagnostic)}
        </pre>
      )}
    </div>
  );
};

const AttachmentsField = ({ dialog }: { dialog: DialogValue }) => {
  const { attachments, phase, selectionErrors } = dialog.draft;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isEditable = phase === 'editing';
  const isAtCap = attachments.length >= MAX_ATTACHMENTS_PER_SUBMISSION;

  return (
    <div>
      <FieldLabel
        isOptional
        trailing={
          attachments.length > 0 && (
            <span className="ml-auto font-mono text-2xs text-paper-faint tabular-nums">
              {quotaSummary({
                fileCount: attachments.length,
                usedBytes: attachments.reduce((total, { file }) => total + file.size, 0),
              })}
            </span>
          )
        }
      >
        Attachments
      </FieldLabel>
      {isEditable && isAtCap && <p className="text-base text-paper-dim">{ATTACHMENTS_AT_CAP}</p>}
      {isEditable && !isAtCap && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            className="h-11 sm:h-7"
            aria-describedby={attachments.length === 0 ? 'feedback-attachments-hint' : undefined}
            onClick={() => fileInputRef.current?.click()}
          >
            <PlusIcon size={11} weight="bold" />
            Add files
          </Button>
          <span className="hidden text-2xs text-paper-faint [@media(hover:hover)_and_(pointer:fine)]:inline">
            or drop files here, or paste a screenshot
          </span>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT_ATTRIBUTE}
            tabIndex={-1}
            aria-hidden
            className="sr-only"
            onChange={event => {
              const files = [...(event.target.files ?? [])];
              event.target.value = '';
              dialog.addFiles(files);
            }}
          />
        </div>
      )}
      {attachments.length === 0 && (
        <p id="feedback-attachments-hint" className="mt-2 max-w-[60ch] text-2xs text-paper-faint">
          {ATTACHMENTS_HINT}
        </p>
      )}
      {selectionErrors.length > 0 && (
        <div role="alert" className="mt-2 max-w-[60ch] space-y-1">
          {selectionErrors.map((error, index) => (
            <p key={`${index}-${error}`} className="text-base text-danger">
              {error}
            </p>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <ul aria-label="Attached files" className="mt-3 border-t border-rule-soft">
          {attachments.map(attachment => (
            <AttachmentRow
              key={attachment.key}
              attachment={attachment}
              isEditable={isEditable}
              onRetry={() => dialog.retryAttachment(attachment.key)}
              onRemove={() => dialog.removeAttachment(attachment.key)}
            />
          ))}
        </ul>
      )}
    </div>
  );
};

const AttachmentRow = ({
  attachment: { file, previewUrl, status },
  isEditable,
  onRetry,
  onRemove,
}: {
  attachment: FeedbackAttachment;
  isEditable: boolean;
  onRetry: () => void;
  onRemove: () => void;
}) => {
  const name = displayFilename(file.name);
  const tag = kindTagOf(file);
  const statusLabel = attachmentStatusLabel(status);
  const canRetry = isEditable && status.kind === 'failed' && isRetryableUpload(status.failure);

  return (
    <li className="relative grid min-h-11 grid-cols-[2rem_minmax(0,1fr)_auto_auto] items-center gap-x-3 border-b border-rule-soft py-1.5">
      {previewUrl === undefined ? (
        <span
          aria-hidden
          className="grid size-8 place-items-center border border-rule font-mono text-2xs tracking-[0.04em] text-paper-faint"
        >
          {tag}
        </span>
      ) : (
        <img src={previewUrl} alt="" className="size-8 border border-rule object-cover" />
      )}
      <span className="flex min-w-0 items-baseline gap-1.5 font-mono text-2xs">
        <span className="shrink-0 text-paper-faint">{tag}</span>
        <span aria-hidden className="shrink-0 text-paper-faint">
          ·
        </span>
        <span className="min-w-0 truncate text-paper">{name}</span>
        <span aria-hidden className="shrink-0 text-paper-faint">
          ·
        </span>
        <span className="shrink-0 text-paper-faint">{formatBytes(file.size)}</span>
      </span>
      <span
        className={cn(
          'font-mono text-2xs whitespace-nowrap tabular-nums',
          status.kind === 'failed' && 'text-danger',
          status.kind === 'uploaded' && 'text-paper-dim',
          status.kind !== 'failed' && status.kind !== 'uploaded' && 'text-paper-faint',
        )}
      >
        {statusLabel ?? <span className="sr-only">not uploaded yet</span>}
      </span>
      <span className="-mr-2.5 flex min-w-2 items-center">
        {canRetry && (
          <Button
            variant="ghost"
            size="sm"
            className="h-11 sm:h-7"
            aria-label={`Retry ${name}`}
            onClick={onRetry}
          >
            Retry
          </Button>
        )}
        {isEditable && (
          <Button
            variant="ghost"
            size="sm"
            className="h-11 sm:h-7"
            aria-label={`Remove ${name}`}
            onClick={onRemove}
          >
            Remove
          </Button>
        )}
      </span>
      {status.kind === 'failed' && (
        <p className="col-start-2 col-end-[-1] mt-1 max-w-[60ch] text-base text-danger">
          {uploadFailureLine({ name: file.name, size: file.size, failure: status.failure })}
        </p>
      )}
      {status.kind === 'uploading' && (
        // A neutral hairline under the row: progress is not the surface's primary action.
        <span
          role="progressbar"
          aria-label={`Uploading ${name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={status.percent}
          className="absolute inset-x-0 -bottom-px h-0.5 bg-rule"
        >
          <span className="block h-full bg-paper" style={{ width: `${status.percent ?? 0}%` }} />
        </span>
      )}
    </li>
  );
};

const ReplyEmailField = ({
  dialog,
  emailRef,
}: {
  dialog: DialogValue;
  emailRef: RefObject<HTMLInputElement | null>;
}) => {
  const { email, isEmailInvalid, phase } = dialog.draft;
  const isEditable = phase === 'editing';
  return (
    <div>
      <FieldLabel htmlFor="feedback-email" isOptional>
        Reply email
      </FieldLabel>
      <div className="relative">
        <Input
          ref={emailRef}
          id="feedback-email"
          type="email"
          autoComplete="email"
          spellCheck={false}
          value={email}
          readOnly={!isEditable}
          aria-invalid={isEmailInvalid}
          aria-describedby={isEditable ? 'feedback-email-help' : undefined}
          onChange={event => dialog.setEmail(event.target.value)}
          className={cn(
            'font-mono sm:text-base',
            email !== '' && isEditable && 'pr-16',
            READ_ONLY_WELL,
          )}
        />
        {email !== '' && isEditable && (
          <Button
            variant="ghost"
            size="sm"
            className="absolute inset-y-0 right-0 my-auto h-11 sm:right-1 sm:h-7"
            aria-label="Clear reply email"
            onClick={() => {
              dialog.setEmail('');
              emailRef.current?.focus();
            }}
          >
            Clear
          </Button>
        )}
      </div>
      {isEmailInvalid && (
        <p role="alert" className="mt-1.5 text-base text-danger">
          {EMAIL_INVALID}
        </p>
      )}
      {isEditable && (
        <p id="feedback-email-help" className="mt-2 max-w-[60ch] text-2xs text-paper-faint">
          {replyEmailHelp({ email, loginEmail: dialog.loginEmail })}
        </p>
      )}
    </div>
  );
};

const WhatsSent = ({ dialog }: { dialog: DialogValue }) => {
  const { draft } = dialog;
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const hasDiagnostic = hasIncludedDiagnostic(draft);

  return (
    <div ref={containerRef} className="border-t border-rule-soft pt-4">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls="feedback-whats-sent"
        onClick={() => {
          const isOpening = !isOpen;
          flushSync(() => setIsOpen(isOpening));
          if (isOpening) containerRef.current?.scrollIntoView({ block: 'start' });
        }}
        className="group flex w-full items-center justify-between text-left text-paper-faint transition-colors hover:text-paper max-sm:-my-2.5 max-sm:min-h-11"
      >
        <span className="label-rule text-inherit">What's sent</span>
        <CaretDownIcon
          size={11}
          aria-hidden
          className="shrink-0 transition-transform group-aria-expanded:rotate-180 group-aria-expanded:text-paper"
        />
      </button>
      {isOpen && (
        <section
          id="feedback-whats-sent"
          aria-label="What's sent"
          className="mt-3 flex flex-col gap-3"
        >
          <p className="max-w-[60ch] text-base text-paper-dim">
            {whatsSentContext({
              hasMessage: draft.message.trim() !== '',
              hasDiagnostic,
              hasFiles: draft.attachments.length > 0,
              hasEmail: draft.email.trim() !== '',
            })}
          </p>
          <dl className="border-t border-rule-soft">
            <Definition term="Service">{feedbackServiceHost(dialog.baseUrl)}</Definition>
            <Definition term="App">{`YOZZ (${FEEDBACK_APP_SLUG})`}</Definition>
            <Definition term="Platform">web</Definition>
            <Definition term="Environment">{feedbackEnvironment()}</Definition>
            {draft.screen !== undefined && <Definition term="Screen">{draft.screen}</Definition>}
            {draft.locale !== undefined && <Definition term="Locale">{draft.locale}</Definition>}
          </dl>
          <p className="max-w-[60ch] text-base text-paper-dim">
            {whatsSentExclusions(hasDiagnostic)}
          </p>
          <p className="max-w-[60ch] text-base text-paper-dim">
            {withFallbackEmail(whatsSentStorage(hasDiagnostic), 'noreply@feedback.fishball.app')}
          </p>
          <p className="max-w-[60ch] text-base text-paper-dim">
            {withFallbackEmail(WHATS_SENT_DELETION)}
          </p>
          <p>
            <a
              href={PRIVACY_POLICY_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-base text-paper-dim underline underline-offset-4 transition-colors hover:text-paper"
            >
              Privacy policy
              <ArrowUpRightIcon size={11} aria-hidden />
            </a>
          </p>
        </section>
      )}
    </div>
  );
};

/** One-line copy for the current draft notice, shared by the editing and frozen alert views. */
const noticeLineOf = (draft: FeedbackDraft): string | null => {
  const { notice, attachments } = draft;
  if (notice === undefined) return null;
  const kept = {
    fileCount: attachments.length,
    isDiagnosticOnly: draft.message.trim() === '' && hasIncludedDiagnostic(draft),
  };
  switch (notice.kind) {
    case 'upload_stopped': {
      const stopped = attachments.find(({ key }) => key === notice.key);
      if (stopped?.status.kind !== 'failed') return null;
      return uploadStoppedSummary({
        name: stopped.file.name,
        failure: stopped.status.failure,
        uploadedCount: uploadedCountOf(attachments),
      });
    }
    case 'conflict':
      return conflictAlert(kept);
    case 'rate_limited':
      return rateLimitedAlert({ retryAfterSeconds: notice.retryAfterSeconds, kept });
    case 'invalid':
      return invalidAlert(kept);
    case 'not_found':
      return notFoundAlert(kept);
  }
};

/** The one alert at the commit point: why the last press stopped, and what pressing again does. */
const FormAlert = ({ draft }: { draft: FeedbackDraft }) => {
  const alert = (() => {
    const line = noticeLineOf(draft);
    if (draft.phase === 'frozen' && draft.frozen !== undefined) {
      return (
        <>
          <p className="text-danger">
            {line === null ? AMBIGUOUS_REASON[draft.frozen.reason] : withFallbackEmail(line)}
          </p>
          <p className="text-paper-dim">{AMBIGUOUS_GUIDANCE}</p>
          {line === null && <p className="text-paper-dim">{withFallbackEmail(STILL_STUCK)}</p>}
        </>
      );
    }
    if (draft.phase !== 'editing' || line === null) return null;
    return <p className="text-danger">{withFallbackEmail(line)}</p>;
  })();

  if (alert === null) return null;
  return (
    <div role="alert" className="flex max-w-[60ch] flex-col gap-1.5 text-base">
      {alert}
    </div>
  );
};

const Confirmation = ({
  dialog,
  onSendAnother,
}: {
  dialog: DialogValue;
  onSendAnother: () => void;
}) => {
  const { sent } = dialog.draft;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [isCopied, setIsCopied] = useState(false);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setIsCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [isCopied]);

  if (sent === undefined) return null;
  const { heading, body } = confirmationOf(sent);

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-6 sm:px-4">
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="text-[19px] leading-tight font-medium tracking-[-0.015em] text-paper outline-none"
        >
          {heading}
        </h2>
        <p className="mt-3 max-w-[60ch] text-base text-paper-dim">{withMono(body, sent.email)}</p>
        <div className="mt-5 grid grid-cols-[6rem_minmax(0,1fr)_auto] items-center gap-x-3 border-y border-rule-soft py-1.5">
          <span className="label-rule">Reference</span>
          <code className="font-mono text-base text-paper [overflow-wrap:anywhere]">{sent.id}</code>
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2.5 h-11 sm:h-7"
            aria-label="Copy reference ID"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(sent.id);
                setIsCopied(true);
              } catch {
                // Clipboard unavailable or denied: leave Copy unchanged rather than failing silently.
              }
            }}
          >
            {isCopied ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <p className="mt-2 max-w-[60ch] text-2xs text-paper-faint">
          {withFallbackEmail(REFERENCE_HELP)}
        </p>
      </div>
      <div className="flex shrink-0 justify-end gap-2 border-t border-rule-soft px-5 pt-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-3.5">
        <Button variant="secondary" className="h-11 max-sm:flex-1 sm:h-8" onClick={onSendAnother}>
          Send another note
        </Button>
        <Button variant="primary" className="h-11 max-sm:flex-1 sm:h-8" onClick={dialog.close}>
          Done
        </Button>
      </div>
    </>
  );
};
