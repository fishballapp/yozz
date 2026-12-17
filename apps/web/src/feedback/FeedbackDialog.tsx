import { Checkbox } from '@base-ui/react/checkbox';
import { Dialog } from '@base-ui/react/dialog';
import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import * as fb from '@internal/feedback';
import { ArrowUpRightIcon, CaretDownIcon, CheckIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { formatMailDiagnostic } from '@yozz.app/mail/diagnostics';
import { cn } from 'cn';
import type { ComponentProps, ReactNode, RefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Input, Textarea } from '../ui/Field';
import { formatBytes } from '../ui/format';
import { Definition } from '../ui/PageSection';
import * as cfg from './config';
import * as copy from './copy';
import * as fp from './FeedbackProvider';

const KIND_LABEL: Record<fb.FeedbackKind, string> = { bug: 'Bug', idea: 'Idea', other: 'Other' };
const TONE: Partial<Record<string, string>> = { failed: 'text-danger', uploaded: 'text-paper-dim' };
const READ_ONLY =
  'bg-ink read-only:border-rule-soft read-only:text-paper-dim read-only:hover:border-rule-soft';
const FOOTER_BAR =
  'flex shrink-0 border-t border-rule-soft px-5 pt-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-3.5';
const FOOTER_BTN = 'h-11 max-sm:flex-1 sm:h-8';
const ROW_BTN = 'h-11 sm:h-7';
const BODY = 'max-w-[60ch] text-base text-paper-dim';
const HELP = 'mt-2 max-w-[60ch] text-2xs text-paper-faint';
const ALERT_BOX = 'flex max-w-[60ch] flex-col gap-1.5 text-base';
const DOT = (
  <span aria-hidden className="shrink-0 text-paper-faint">
    ·
  </span>
);

type DProp = { dialog: fp.FeedbackDialogValue };

const withMono = (text: string, value?: string, cls = 'text-paper'): ReactNode => {
  const at = value ? text.indexOf(value) : -1;
  if (!value || at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <span className={`font-mono ${cls}`}>{value}</span>
      {text.slice(at + value.length)}
    </>
  );
};

const withFallbackEmail = (text: string, mono?: string): ReactNode =>
  text.split(cfg.FEEDBACK_FALLBACK_EMAIL).flatMap((part, index) => {
    const seg = mono ? withMono(part, mono, 'text-2xs text-paper-dim') : part;
    if (index === 0) return [seg];
    return [
      <a
        key={index}
        href={`mailto:${cfg.FEEDBACK_FALLBACK_EMAIL}`}
        className="font-mono text-2xs text-paper-dim underline underline-offset-4 transition-colors hover:text-paper"
      >
        {cfg.FEEDBACK_FALLBACK_EMAIL}
      </a>,
      seg,
    ];
  });

type FieldProps = {
  id?: string;
  htmlFor?: string;
  label: string;
  isOptional?: boolean;
  trailing?: ReactNode;
  children: ReactNode;
};
const Field = ({ id, htmlFor, label, isOptional, trailing, children }: FieldProps) => (
  <div>
    <div className="mb-2 flex items-baseline gap-2">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="label-rule">
          {label}
        </label>
      ) : (
        <span id={id} className="label-rule">
          {label}
        </span>
      )}
      {isOptional && <span className="text-2xs text-paper-faint">Optional</span>}
      {trailing}
    </div>
    {children}
  </div>
);

const GhostBtn = (p: { label: string; text: string; className?: string; onClick: () => void }) => (
  <Button
    variant="ghost"
    size="sm"
    className={cn(ROW_BTN, p.className)}
    aria-label={p.label}
    onClick={p.onClick}
  >
    {p.text}
  </Button>
);
const FooterBtn = ({
  label,
  ...p
}: Omit<ComponentProps<typeof Button>, 'children'> & { label: string }) => (
  <Button {...p} className={FOOTER_BTN}>
    {label}
  </Button>
);

const announceMilestone = (
  prev: readonly [number, number],
  next: readonly [number, number],
  speak: (s: string) => void,
) => {
  const after = copy.messageMilestone(next[0], next[1]);
  if (after !== copy.messageMilestone(prev[0], prev[1])) {
    speak(after === 'none' ? '' : copy.milestoneAnnouncement(next[0], next[1]));
  }
};

const filesOf = (dt: DataTransfer | null): readonly File[] => {
  if (!dt) return [];
  const direct = Array.from(dt.files ?? []);
  if (direct.length > 0) return direct;
  return Array.from(dt.items ?? []).flatMap(item => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  });
};
const hasFiles = (dt: DataTransfer | null) => dt?.types.includes('Files') ?? false;

export const FeedbackDialogOutlet = ({ host }: { host: fp.FeedbackHost }) => {
  const dialog = fp.useFeedbackDialog();
  const { rehostToRoot } = fp.useFeedback();
  useEffect(() => (host === 'compose' ? () => rehostToRoot() : undefined), [host, rehostToRoot]);
  return dialog ? <FeedbackDialog dialog={dialog} host={host} /> : null;
};

const CLOSE_BTN = (
  <Button variant="ghost" size="icon" className="size-11 sm:size-7" aria-label="Close">
    <XIcon size={15} />
  </Button>
);

const FeedbackDialog = ({ dialog, host }: DProp & { host: fp.FeedbackHost }) => {
  const { state, close, patch, uploadedCount, isClean } = dialog;
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const isNested = host === 'compose';
  const discard = copy.discardQuestionOf({
    phase: state.phase,
    hasMessage: state.message.trim() !== '',
    fileCount: state.attachments.length,
    uploadedCount,
    isClean,
  });
  return (
    <Dialog.Root
      open={state.isOpen && state.host === host}
      onOpenChange={(open, { cancel }) => {
        if (open) return;
        cancel();
        if (discard === undefined) {
          close();
        } else {
          patch({ isConfirmingClose: true });
        }
      }}
      onOpenChangeComplete={open => {
        if (!open) dialog.finishClosing();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop
          forceRender={isNested}
          className={`fixed inset-0 bg-ink/75 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 ${isNested ? 'z-[55]' : 'z-40'}`}
        />
        <Dialog.Viewport
          className={`fixed inset-0 flex justify-center sm:items-center sm:p-6 ${isNested ? 'z-[58]' : 'z-50'}`}
        >
          <Dialog.Popup
            initialFocus={messageRef}
            finalFocus={state.returnFocusTo ?? true}
            className="relative flex h-dvh w-full flex-col bg-ink-raised outline-none sm:h-auto sm:max-h-[min(46rem,calc(100dvh-3rem))] sm:w-[min(100%,34rem)] sm:border sm:border-rule transition-[opacity,translate] duration-150 data-ending-style:translate-y-1 data-ending-style:opacity-0 data-starting-style:translate-y-1 data-starting-style:opacity-0"
          >
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-rule-soft pr-1 pl-5 sm:pl-4">
              <Dialog.Title className="label-rule">Send feedback</Dialog.Title>
              <Dialog.Close render={CLOSE_BTN} />
            </div>
            {state.phase === 'sent' && state.sent !== undefined ? (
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
            {discard && (
              <ConfirmDialog
                open={state.isConfirmingClose}
                onOpenChange={v => patch({ isConfirmingClose: v })}
                {...discard}
                onConfirm={async () => close()}
              />
            )}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

const FeedbackForm = ({
  dialog,
  messageRef,
}: DProp & { messageRef: RefObject<HTMLTextAreaElement | null> }) => {
  const { state, patch, isEditable, hasDiagnostic, maxLen } = dialog;
  const { kind, message, isMessageMissing, email, isEmailInvalid, phase, attachments } = state;
  const emailRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [spoken, setSpoken] = useState('');

  useEffect(() => {
    const keep = (e: DragEvent) => {
      if (hasFiles(e.dataTransfer)) e.preventDefault();
    };
    const events = ['dragover', 'drop'] as const;
    for (const ev of events) window.addEventListener(ev, keep);
    return () => {
      for (const ev of events) window.removeEventListener(ev, keep);
    };
  }, []);

  const len = copy.describeMessageLength(message.length, maxLen);
  const msgStatus = (() => {
    if (len.kind === 'over') return <p className="text-base text-danger">{len.text}</p>;
    if (isMessageMissing) {
      return (
        <p className="text-base text-danger">{copy.messageEmpty(Boolean(state.diagnostic))}</p>
      );
    }
    return len.kind === 'remaining' ? (
      <p className="font-mono text-2xs text-paper-faint tabular-nums">{len.text}</p>
    ) : null;
  })();
  const pos = attachments.findIndex(
    ({ status }) => status.kind === 'uploading' || status.kind === 'queued',
  );
  const sendProgress =
    phase === 'uploading'
      ? { phase: 'uploading' as const, position: Math.max(0, pos) + 1, total: attachments.length }
      : { phase };

  return (
    <form
      noValidate
      className="relative flex min-h-0 flex-1 flex-col"
      onSubmit={e => {
        e.preventDefault();
        if (phase === 'frozen') return dialog.retrySend();
        const refused = dialog.send();
        if (refused === 'message') messageRef.current?.focus();
        if (refused === 'email') emailRef.current?.focus();
      }}
      onPaste={e => {
        if (!isEditable || e.clipboardData?.getData('text/plain') !== '') return;
        const files = filesOf(e.clipboardData);
        if (files.length === 0) return;
        e.preventDefault();
        dialog.addFiles(files);
      }}
      onDragEnter={e => {
        if (isEditable && hasFiles(e.dataTransfer)) setIsDragging(true);
      }}
      onDragOver={e => {
        if (isEditable && hasFiles(e.dataTransfer)) e.preventDefault();
      }}
      onDragLeave={e => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        setIsDragging(false);
      }}
      onDrop={e => {
        e.preventDefault();
        setIsDragging(false);
        if (isEditable) dialog.addFiles(filesOf(e.dataTransfer));
      }}
    >
      {isDragging && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 grid place-items-center border border-paper-dim bg-ink-raised/90 text-base text-paper"
        >
          {attachments.length >= fb.MAX_ATTACHMENTS_PER_SUBMISSION
            ? copy.DROP_AT_CAP
            : copy.DROP_TO_ATTACH}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-4 sm:px-4">
        <div className="flex flex-col gap-6">
          <Field id="feedback-topic-label" label="Topic" isOptional>
            <ToggleGroup
              aria-labelledby="feedback-topic-label"
              value={kind ? [kind] : []}
              onValueChange={([next]) => patch({ kind: fb.FEEDBACK_KINDS.find(o => o === next) })}
              disabled={!isEditable}
              className="flex divide-x divide-rule border border-rule sm:inline-flex"
            >
              {fb.FEEDBACK_KINDS.map(opt => (
                <Toggle
                  key={opt}
                  value={opt}
                  className="flex h-11 flex-1 items-center justify-center gap-1.5 px-3.5 text-base text-paper-dim -outline-offset-2 transition-colors sm:h-7 sm:flex-none hover:bg-ink-hover/60 hover:text-paper data-[pressed]:bg-ink-hover data-[pressed]:font-medium data-[pressed]:text-paper data-[disabled]:pointer-events-none data-[disabled]:text-paper-faint data-[disabled]:data-[pressed]:text-paper"
                >
                  {kind === opt && <CheckIcon size={11} weight="bold" aria-hidden />}
                  {KIND_LABEL[opt]}
                </Toggle>
              ))}
            </ToggleGroup>
          </Field>
          <Field htmlFor="feedback-message" label="Message" isOptional={hasDiagnostic}>
            <Textarea
              ref={messageRef}
              id="feedback-message"
              value={message}
              readOnly={!isEditable}
              aria-invalid={isMessageMissing || len.kind === 'over'}
              aria-describedby={msgStatus ? 'feedback-message-status' : undefined}
              className={`block min-h-40 text-[16px] leading-[1.55] sm:min-h-36 sm:text-[15px] sm:leading-[1.6] lg:text-[15px] ${READ_ONLY}`}
              onChange={e => {
                announceMilestone(
                  [message.length, maxLen],
                  [e.target.value.length, maxLen],
                  setSpoken,
                );
                patch({ message: e.target.value, isMessageMissing: false });
              }}
            />
            <div id="feedback-message-status" className="mt-1.5 empty:hidden">
              {msgStatus}
            </div>
          </Field>
          {state.diagnostic && <TechnicalDetailsField dialog={dialog} onMilestone={setSpoken} />}
          <AttachmentsSection dialog={dialog} />
          <Field htmlFor="feedback-email" label="Reply email" isOptional>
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
                onChange={e => patch({ email: e.target.value, isEmailInvalid: false })}
                className={cn('font-mono sm:text-base', email && isEditable && 'pr-16', READ_ONLY)}
              />
              {email && isEditable && (
                <GhostBtn
                  label="Clear reply email"
                  text="Clear"
                  className="absolute inset-y-0 right-0 my-auto sm:right-1"
                  onClick={() => {
                    patch({ email: '', isEmailInvalid: false });
                    emailRef.current?.focus();
                  }}
                />
              )}
            </div>
            {isEmailInvalid && (
              <p role="alert" className="mt-1.5 text-base text-danger">
                {copy.EMAIL_INVALID}
              </p>
            )}
            {isEditable && (
              <p id="feedback-email-help" className={HELP}>
                {copy.replyEmailHelp({ email, loginEmail: dialog.loginEmail })}
              </p>
            )}
          </Field>
          <input
            name="website"
            tabIndex={-1}
            autoComplete="off"
            aria-hidden
            className="sr-only"
            value={state.website}
            onChange={e => patch({ website: e.target.value })}
          />
          <WhatsSent dialog={dialog} />
        </div>
        {[spoken, state.announcement].map((text, index) => (
          <p key={index} aria-live="polite" className="sr-only">
            {text}
          </p>
        ))}
      </div>
      <div className={`${FOOTER_BAR} flex-col gap-3`}>
        <FormAlert dialog={dialog} />
        {isEditable && state.hadEarlierAmbiguousAttempt && (
          <p role="status" className={BODY}>
            {copy.EARLIER_ATTEMPT_NOTICE}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {phase === 'frozen' && (
            <FooterBtn
              variant="secondary"
              label="Edit note"
              onClick={() => {
                flushSync(() => dialog.editNote());
                messageRef.current?.focus();
              }}
            />
          )}
          <FooterBtn
            type="submit"
            variant="primary"
            disabled={phase === 'uploading' || phase === 'sending'}
            label={copy.sendButtonLabel(sendProgress)}
          />
        </div>
      </div>
    </form>
  );
};

const TechnicalDetailsField = ({
  dialog,
  onMilestone,
}: DProp & { onMilestone: (s: string) => void }) => {
  const { state, patch, isEditable, maxLen } = dialog;
  const { diagnostic, isDiagnosticIncluded, message } = state;
  const [isExpanded, setIsExpanded] = useState(false);
  if (!diagnostic) return null;
  return (
    <div>
      {/* biome-ignore lint/a11y/noLabelWithoutControl: Checkbox.Root renders the control inside the label. */}
      <label className="flex min-h-11 items-center gap-2.5 text-base text-paper max-sm:-my-2 sm:min-h-0">
        <Checkbox.Root
          checked={isDiagnosticIncluded}
          disabled={!isEditable}
          aria-describedby="feedback-technical-details-help"
          className="flex size-3.25 shrink-0 items-center justify-center border border-rule text-signal-ink outline-offset-2 data-[checked]:border-signal data-[checked]:bg-signal data-[disabled]:opacity-60"
          onCheckedChange={isIncluded => {
            const nextMax = fp.maxUserMessageLength(diagnostic, isIncluded);
            announceMilestone([message.length, maxLen], [message.length, nextMax], onMilestone);
            patch({ isDiagnosticIncluded: isIncluded, isMessageMissing: false });
          }}
        >
          <Checkbox.Indicator>
            <CheckIcon size={9} weight="bold" aria-hidden />
          </Checkbox.Indicator>
        </Checkbox.Root>
        {copy.TECHNICAL_DETAILS_LABEL}
      </label>
      <p
        id="feedback-technical-details-help"
        className="mt-1.5 max-w-[60ch] text-2xs text-paper-faint"
      >
        {copy.TECHNICAL_DETAILS_HELP}
      </p>
      <button
        type="button"
        aria-expanded={isExpanded}
        aria-controls="feedback-technical-details"
        onClick={() => setIsExpanded(v => !v)}
        className="mt-2 flex items-center gap-1.5 text-2xs text-paper-dim underline underline-offset-4 transition-colors hover:text-paper max-sm:-my-2 max-sm:min-h-11"
      >
        {copy.technicalDetailsToggleLabel(isExpanded)}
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

const AttachmentsSection = ({ dialog }: DProp) => {
  const {
    isEditable,
    usedBytes,
    state: { attachments, selectionErrors },
  } = dialog;
  const inputRef = useRef<HTMLInputElement>(null);
  const isAtCap = attachments.length >= fb.MAX_ATTACHMENTS_PER_SUBMISSION;
  const quota = attachments.length > 0 && (
    <span className="ml-auto font-mono text-2xs text-paper-faint tabular-nums">
      {copy.quotaSummary({ fileCount: attachments.length, usedBytes })}
    </span>
  );
  return (
    <Field label="Attachments" isOptional trailing={quota}>
      {isEditable && isAtCap && (
        <p className="text-base text-paper-dim">{copy.ATTACHMENTS_AT_CAP}</p>
      )}
      {isEditable && !isAtCap && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            className={ROW_BTN}
            aria-describedby={attachments.length === 0 ? 'feedback-attachments-hint' : undefined}
            onClick={() => inputRef.current?.click()}
          >
            <PlusIcon size={11} weight="bold" />
            Add files
          </Button>
          <span className="hidden text-2xs text-paper-faint [@media(hover:hover)_and_(pointer:fine)]:inline">
            or drop files here, or paste a screenshot
          </span>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={fb.ATTACHMENT_ACCEPT_ATTRIBUTE}
            tabIndex={-1}
            aria-hidden
            className="sr-only"
            onChange={e => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              dialog.addFiles(files);
            }}
          />
        </div>
      )}
      {attachments.length === 0 && (
        <p id="feedback-attachments-hint" className={HELP}>
          {copy.ATTACHMENTS_HINT}
        </p>
      )}
      {selectionErrors.length > 0 && (
        <div role="alert" className="mt-2 max-w-[60ch] space-y-1">
          {selectionErrors.map((err, i) => (
            <p key={`${i}-${err}`} className="text-base text-danger">
              {err}
            </p>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <ul aria-label="Attached files" className="mt-3 border-t border-rule-soft">
          {attachments.map(attachment => (
            <AttachmentRow key={attachment.key} attachment={attachment} dialog={dialog} />
          ))}
        </ul>
      )}
    </Field>
  );
};

const AttachmentRow = ({
  attachment: { key, file, previewUrl, status },
  dialog,
}: DProp & { attachment: fp.FeedbackAttachment }) => {
  const name = copy.displayFilename(file.name);
  const tag = copy.kindTagOf(file);
  const canRetry =
    dialog.isEditable && status.kind === 'failed' && copy.isRetryableUpload(status.failure);
  return (
    <li className="relative grid min-h-11 grid-cols-[2rem_minmax(0,1fr)_auto_auto] items-center gap-x-3 border-b border-rule-soft py-1.5">
      {previewUrl ? (
        <img src={previewUrl} alt="" className="size-8 border border-rule object-cover" />
      ) : (
        <span
          aria-hidden
          className="grid size-8 place-items-center border border-rule font-mono text-2xs tracking-[0.04em] text-paper-faint"
        >
          {tag}
        </span>
      )}
      <span className="flex min-w-0 items-baseline gap-1.5 font-mono text-2xs">
        <span className="shrink-0 text-paper-faint">{tag}</span>
        {DOT}
        <span className="min-w-0 truncate text-paper">{name}</span>
        {DOT}
        <span className="shrink-0 text-paper-faint">{formatBytes(file.size)}</span>
      </span>
      <span
        className={`font-mono text-2xs whitespace-nowrap tabular-nums ${TONE[status.kind] ?? 'text-paper-faint'}`}
      >
        {copy.attachmentStatusLabel(status) ?? <span className="sr-only">not uploaded yet</span>}
      </span>
      <span className="-mr-2.5 flex min-w-2 items-center">
        {canRetry && (
          <GhostBtn
            label={`Retry ${name}`}
            text="Retry"
            onClick={() => dialog.retryAttachment(key)}
          />
        )}
        {dialog.isEditable && (
          <GhostBtn
            label={`Remove ${name}`}
            text="Remove"
            onClick={() => dialog.removeAttachment(key)}
          />
        )}
      </span>
      {status.kind === 'failed' && (
        <p className="col-start-2 col-end-[-1] mt-1 max-w-[60ch] text-base text-danger">
          {copy.uploadFailureLine({ name: file.name, size: file.size, failure: status.failure })}
        </p>
      )}
      {status.kind === 'uploading' && (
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

const WhatsSent = ({ dialog }: DProp) => {
  const { state, hasDiagnostic } = dialog;
  const [isOpen, setIsOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} className="border-t border-rule-soft pt-4">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls="feedback-whats-sent"
        className="group flex w-full items-center justify-between text-left text-paper-faint transition-colors hover:text-paper max-sm:-my-2.5 max-sm:min-h-11"
        onClick={() => {
          const opening = !isOpen;
          flushSync(() => setIsOpen(opening));
          if (opening) ref.current?.scrollIntoView({ block: 'start' });
        }}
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
          <p className={BODY}>
            {copy.whatsSentContext({
              hasMessage: state.message.trim() !== '',
              hasDiagnostic,
              hasFiles: state.attachments.length > 0,
              hasEmail: state.email.trim() !== '',
            })}
          </p>
          <dl className="border-t border-rule-soft">
            <Definition term="Service">{cfg.feedbackServiceHost(dialog.baseUrl)}</Definition>
            <Definition term="App">{`YOZZ (${cfg.FEEDBACK_APP_SLUG})`}</Definition>
            <Definition term="Platform">web</Definition>
            <Definition term="Environment">{cfg.feedbackEnvironment()}</Definition>
            {state.screen !== undefined && <Definition term="Screen">{state.screen}</Definition>}
            {state.locale !== undefined && <Definition term="Locale">{state.locale}</Definition>}
          </dl>
          <p className={BODY}>{copy.whatsSentExclusions(hasDiagnostic)}</p>
          <p className={BODY}>
            {withFallbackEmail(
              copy.whatsSentStorage(hasDiagnostic),
              'noreply@feedback.fishball.app',
            )}
          </p>
          <p className={BODY}>{withFallbackEmail(copy.WHATS_SENT_DELETION)}</p>
          <p>
            <a
              href={cfg.PRIVACY_POLICY_URL}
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

const ALERT_FOR = {
  conflict: copy.conflictAlert,
  invalid: copy.invalidAlert,
  not_found: copy.notFoundAlert,
} as const;

const FormAlert = ({ dialog }: DProp) => {
  const { state, hasDiagnostic, uploadedCount } = dialog;
  const { notice, attachments, phase, frozen } = state;
  const line = (() => {
    if (!notice) return null;
    const kept = {
      fileCount: attachments.length,
      isDiagnosticOnly: state.message.trim() === '' && hasDiagnostic,
    };
    if (notice.kind === 'upload_stopped') {
      const stopped = attachments.find(({ key }) => key === notice.key);
      return stopped?.status.kind === 'failed'
        ? copy.uploadStoppedSummary({
            name: stopped.file.name,
            failure: stopped.status.failure,
            uploadedCount,
          })
        : null;
    }
    if (notice.kind === 'rate_limited') {
      return copy.rateLimitedAlert({ retryAfterSeconds: notice.retryAfterSeconds, kept });
    }
    return ALERT_FOR[notice.kind](kept);
  })();
  const isFrozen = phase === 'frozen' && frozen !== undefined;
  if (!isFrozen && (phase !== 'editing' || line === null)) return null;
  return (
    <div role="alert" className={ALERT_BOX}>
      <p className="text-danger">
        {line === null && frozen
          ? copy.AMBIGUOUS_REASON[frozen.reason]
          : withFallbackEmail(line ?? '')}
      </p>
      {isFrozen && <p className="text-paper-dim">{copy.AMBIGUOUS_GUIDANCE}</p>}
      {isFrozen && line === null && (
        <p className="text-paper-dim">{withFallbackEmail(copy.STILL_STUCK)}</p>
      )}
    </div>
  );
};

const Confirmation = ({ dialog, onSendAnother }: DProp & { onSendAnother: () => void }) => {
  const { sent } = dialog.state;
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

  if (!sent) return null;
  const { heading, body } = copy.confirmationOf(sent);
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
        <p className={`mt-3 ${BODY}`}>{withMono(body, sent.email)}</p>
        <div className="mt-5 grid grid-cols-[6rem_minmax(0,1fr)_auto] items-center gap-x-3 border-y border-rule-soft py-1.5">
          <span className="label-rule">Reference</span>
          <code className="font-mono text-base text-paper [overflow-wrap:anywhere]">{sent.id}</code>
          <GhostBtn
            label="Copy reference ID"
            text={isCopied ? 'Copied' : 'Copy'}
            className="-mr-2.5"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(sent.id);
                setIsCopied(true);
              } catch {}
            }}
          />
        </div>
        <p className={HELP}>{withFallbackEmail(copy.REFERENCE_HELP)}</p>
      </div>
      <div className={`${FOOTER_BAR} justify-end gap-2`}>
        <FooterBtn variant="secondary" onClick={onSendAnother} label="Send another note" />
        <FooterBtn variant="primary" onClick={dialog.close} label="Done" />
      </div>
    </>
  );
};
