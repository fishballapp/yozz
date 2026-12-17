import { Dialog } from '@base-ui/react/dialog';
import {
  ArrowLeftIcon,
  EyeIcon,
  PaperclipIcon,
  PaperPlaneRightIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import * as draftMod from '@yozz.app/mail/compose/draft';
import type { DeleteOutcome } from '@yozz.app/mail/compose/draft-vault';
import { seedFor } from '@yozz.app/mail/compose/seed';
import type { MailConnectionFailure } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import * as diag from '@yozz.app/mail/diagnostics';
import { savedName } from '@yozz.app/mail/threads/attachment-content';
import { cn } from 'cn';
import * as React from 'react';
import { flushSync } from 'react-dom';
import { FeedbackDialogOutlet } from '../feedback/FeedbackDialog';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { webMailDiagnostic } from '../relay/mail-problem';
import { useComposer, useMail } from '../store/MailProvider';
import { ATTACHMENT_LABEL } from '../threads/attachments';
import { useSaveAttachment, useStoredFileDownload } from '../threads/save-attachment';
import { ActionBtn, IconBtn, TipBtn } from '../ui/ActionButtons';
import { Button } from '../ui/Button';
import { isDemo, useWide } from '../ui/chrome';
import { Input } from '../ui/Field';
import { FileFacts } from '../ui/FileFacts';
import { formatBytes } from '../ui/format';
import { Modal } from '../ui/Modal';
import { reportProblem, toast } from '../ui/Toast';
import { useVault } from '../vault/session';
import type { SessionEnded } from '../vault/unlock';
import { DiscardConfirm } from './DiscardConfirm';
import { DraftPreview, MarkdownCheatSheet } from './DraftPreview';
import { readAttachments, type SendReport } from './draft';
import { FromSwitch } from './FromSwitch';
import * as intent from './intent';

type SendError = { message: string; isReportable: boolean; diagnostic?: diag.MailDiagnostic };
type BannerAct = readonly [string, () => void, boolean?];
type FieldKey = keyof Pick<draftMod.ComposeDraft, 'to' | 'cc' | 'bcc' | 'subject'>;

const FIELDS: readonly [FieldKey, string][] = [
  ['to', 'To'],
  ['cc', 'Cc'],
  ['bcc', 'Bcc'],
  ['subject', 'Subject'],
];
const SEND_NOTICE = {
  sending: 'Sending. This draft is frozen until it finishes.',
  unconfirmed: 'This may already have been sent.',
  accepted: 'This was sent, but could not be saved to Sent.',
} as const;
const SEND_TITLE = {
  'sent-with-caveat': 'Sent',
  unsettled: 'Send unfinished',
  refused: 'Not sent',
} as const;
const DISCARD_ERR: Record<Exclude<DeleteOutcome['outcome'], 'deleted' | 'absent'>, string> = {
  conflict: 'Another device changed it, so it is still in Drafts.',
  sending: 'Its send has not settled, so it is still in Drafts.',
  offline: 'YOZZ could not be reached, so it is still in Drafts.',
};
const UPLOAD_WORDS = {
  uploading: 'Uploading…',
  failed: 'Upload failed',
  'storage-full': 'Storage full',
} as const;
const MISSING_MSG = [
  'Choose a From address and add a recipient to send.',
  'Choose a From address to send.',
  'Add a recipient to send.',
] as const;
const REPORTABLE = new Set<MailConnectionFailure['kind']>(['relay', 'tls', 'imap', 'stalled']);
const EMAIL_PROPS = {
  type: 'email' as const,
  multiple: true,
  placeholder: 'name@example.com',
  autoComplete: 'off',
};
const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));

const reportSend = (settled: Promise<SendReport>, reopen: (key: string) => void) => {
  const id = toast.add({ title: 'Sending…', timeout: 0 });
  void settled.then(report => {
    if (report.state === 'ended') return toast.close(id);
    if (report.state === 'sent') return toast.update(id, { title: 'Sent', timeout: 4000 });
    toast.update(id, {
      title: SEND_TITLE[report.state],
      description: report.detail,
      timeout: 0,
      priority: 'high',
      ...(report.state === 'refused' && {
        actionProps: {
          children: 'Reopen',
          onClick: () => {
            toast.close(id);
            reopen(report.draftKey);
          },
        },
      }),
    });
  });
};

const reportDiscard = async (discarded: Promise<DeleteOutcome | SessionEnded>) => {
  const { outcome } = await discarded;
  if (outcome !== 'deleted' && outcome !== 'absent' && outcome !== 'ended') {
    reportProblem('Draft not discarded', DISCARD_ERR[outcome]);
  }
};

const banner = (
  message: React.ReactNode,
  actions: readonly BannerAct[] = [],
  role: 'alert' | 'status' = 'alert',
) => (
  <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-rule bg-ink-sunken px-4 py-3">
    <p role={role} className="text-base text-paper-dim">
      {message}
    </p>
    {actions.map(([label, onClick, isDisabled], index) => (
      <Button
        key={label}
        variant={index === 0 ? 'secondary' : 'ghost'}
        size="sm"
        disabled={isDisabled}
        onClick={onClick}
      >
        {label}
      </Button>
    ))}
  </div>
);

type ChipProps = {
  file: draftMod.DraftFile;
  isFrozen: boolean;
  onSave: (file: draftMod.DraftFile & { content: Uint8Array<ArrayBuffer> }) => void;
};
const DraftFileChip = ({ file, isFrozen, onSave }: ChipProps) => {
  const { detach, retryUpload } = useComposer();
  const { readStoredFile } = useMail();
  const name = savedName(file.name);
  const size = formatBytes(file.size);
  const { status, trigger } = useStoredFileDownload(
    async () => file.content ?? readStoredFile(file.id),
    content => onSave({ ...file, content }),
  );
  const facts = <FileFacts tag={ATTACHMENT_LABEL[file.kind]} name={name} size={size} />;
  const isUploading = file.upload === 'uploading';
  return (
    <li className="flex items-center gap-2 bg-ink px-2 py-1 font-mono text-2xs text-paper-dim">
      {file.upload === 'uploaded' ? (
        <button
          type="button"
          disabled={status === 'downloading'}
          onClick={() => void trigger()}
          className="flex items-center gap-2 -outline-offset-2 hover:text-paper"
          aria-label={`Download ${name}, ${size}`}
        >
          {facts}
        </button>
      ) : (
        facts
      )}
      {status !== 'idle' && (
        <span className={status === 'downloading' ? 'text-paper-faint' : 'text-danger'}>
          {status === 'downloading' ? 'Downloading…' : 'Couldn’t download'}
        </span>
      )}
      {file.upload !== 'uploaded' && (
        <span
          role={isUploading ? 'status' : undefined}
          className={isUploading ? 'text-paper-faint' : 'text-danger'}
        >
          {UPLOAD_WORDS[file.upload]}
        </span>
      )}
      {!isUploading && file.upload !== 'uploaded' && file.content !== undefined && (
        <button
          type="button"
          onClick={() => retryUpload(file.id)}
          className="-outline-offset-2 text-paper underline underline-offset-2 hover:text-signal"
          aria-label={`Retry ${name}`}
        >
          Retry
        </button>
      )}
      {!isFrozen && (
        <TipBtn
          tip={`Remove ${name}`}
          icon={XIcon}
          iconSize={11}
          onClick={() => detach(file.id)}
          className="-m-1 flex size-6 items-center justify-center -outline-offset-2 text-paper-faint hover:text-paper"
        />
      )}
    </li>
  );
};

/** Keyed on session + intent so any pending download confirmation drops with the draft. */
const DraftFiles = ({
  files,
  isFrozen,
}: {
  files: readonly draftMod.DraftFile[];
  isFrozen: boolean;
}) => {
  const { save, dialog } = useSaveAttachment();
  // ponytail: no way to free storage on demand yet (docs/attachment-storage.md).
  const uploadProblem =
    (files.some(({ upload }) => upload === 'storage-full') &&
      'Failed to upload. Your file storage is full (1 GB).') ||
    (files.some(({ upload }) => upload === 'failed') &&
      'Failed to upload. Retry or remove the file.') ||
    null;
  return (
    <div className="shrink-0 border-t border-rule-soft px-4 py-2.5">
      {dialog}
      <ul className="flex flex-wrap gap-2">
        {files.map(file => (
          <DraftFileChip key={file.id} file={file} isFrozen={isFrozen} onSave={save} />
        ))}
      </ul>
      {uploadProblem && (
        <p className="mt-2 text-base text-danger" role="alert">
          {uploadProblem}
        </p>
      )}
    </div>
  );
};

const useReaderPaneLeft = (isWanted: boolean): number | null => {
  const [left, setLeft] = React.useState<number | null>(null);
  const pathname = useLocation({ select: location => location.pathname });
  // biome-ignore lint/correctness/useExhaustiveDependencies: `pathname` re-finds the pane.
  React.useLayoutEffect(() => {
    if (!isWanted) return setLeft(null);
    const pane = document.querySelector('[data-reader-pane]');
    const measure = () => setLeft(pane?.getBoundingClientRect().left ?? null);
    measure();
    if (pane === null) return;
    const observer = new ResizeObserver(measure);
    observer.observe(document.body);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [isWanted, pathname]);
  return left;
};

export const Compose = () => {
  const { compose } = useSearch({ from: '__root__' });
  const navigate = useNavigate();
  const composer = useComposer();
  const { draft, seedDraft, openSendState, isOpenDraftFrozen, isOpenSendOver } = composer;
  const { threads, identities, ownedAddresses, drafts, sentCopyError, watchSession } = useMail();
  const { session } = useVault();
  const [isSending, setIsSending] = React.useState(false);
  const [sendError, setSendError] = React.useState<SendError | null>(null);
  const [pendingReads, setPendingReads] = React.useState(0);
  const [showCopies, setShowCopies] = React.useState(false);
  const [step, setStep] = React.useState<'write' | 'preview'>('write');

  const close = () => void navigate({ to: '.', search: intent.withoutCompose, replace: true });
  const reopen = (key: string) =>
    void navigate({ to: '.', search: intent.withCompose(`draft:${key}`), replace: true });
  React.useEffect(() => {
    if (isOpenSendOver) void navigate({ to: '.', search: intent.withoutCompose, replace: true });
  }, [isOpenSendOver, navigate]);

  const canSeed = isDemo() || session !== null;
  const seedKey = `${compose ?? ''}\0${session?.userId ?? ''}`;
  const seededRef = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (seededRef.current === seedKey || !canSeed) return;
    const req = compose === undefined ? null : intent.seedRequestOf(compose);
    const seed = req === null ? {} : seedFor(req, threads, identities, ownedAddresses);
    if (req !== null && Object.keys(seed).length === 0) return;
    const draftKey = compose === undefined ? null : intent.draftKeyOfIntent(compose);
    if (draftKey !== null && !drafts.some(item => item.draftKey === draftKey)) return;
    seededRef.current = seedKey;
    setSendError(null);
    setStep('write');
    const opened = seedDraft(compose, seed);
    setShowCopies(opened !== null && (opened.cc !== '' || opened.bcc !== ''));
  }, [compose, seedKey, canSeed, seedDraft, threads, identities, ownedAddresses, drafts]);

  const fileInput = React.useRef<HTMLInputElement>(null);
  const bodyInput = React.useRef<HTMLTextAreaElement>(null);
  const toInput = React.useRef<HTMLInputElement>(null);
  const fromTrigger = React.useRef<HTMLButtonElement>(null);
  const previewBtn = React.useRef<HTMLButtonElement>(null);
  const previewBox = React.useRef<HTMLDivElement>(null);

  const selectedIdentity = identities.find(identity => identity.address === draft?.identityId);
  const hasFrom = selectedIdentity !== undefined;
  const isOpen = draft !== null;
  const startedAsReply = (draft?.startedAsReply ?? false) && (draft?.to ?? '') !== '';
  const focusedForRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!isOpen) {
      focusedForRef.current = null;
      return;
    }
    if (focusedForRef.current === seedKey || (!hasFrom && identities.length === 0)) return;
    const frame = requestAnimationFrame(() => {
      focusedForRef.current = seedKey;
      const el = document.activeElement;
      if (el?.closest('[role="dialog"]') && el.matches('input,textarea,[role="combobox"]')) return;
      if (!hasFrom) return fromTrigger.current?.focus();
      (startedAsReply ? bodyInput : toInput).current?.focus();
      if (startedAsReply) bodyInput.current?.setSelectionRange(0, 0);
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, seedKey, startedAsReply, hasFrom, identities.length]);

  const showStep = (next: 'write' | 'preview') => {
    setSendError(null);
    flushSync(() => setStep(next));
    (next === 'preview' ? previewBox : previewBtn).current?.focus();
  };

  const pressSend = async (
    press: () => Promise<Awaited<ReturnType<typeof composer.send>> | null>,
  ) => {
    const isCurrent = watchSession();
    const identityId = draft?.identityId ?? '';
    setIsSending(true);
    setSendError(null);
    try {
      const claimed = await press();
      if (claimed === null || !isCurrent()) return;
      if (!claimed.ok) {
        const { error } = claimed;
        const identity = identities.find(item => item.address === identityId);
        const isReportable =
          error.kind === 'smtp' ? error.reason.kind !== 'too-large' : REPORTABLE.has(error.kind);
        const isAppend = error.kind === 'imap';
        const diagnostic =
          identity && isReportable
            ? webMailDiagnostic({
                failure: error,
                record: identity,
                server: isAppend ? 'imap' : 'smtp',
                operation: isAppend ? 'imap.append' : 'smtp.submit',
                ...(isAppend && { folderRole: 'sent' }),
                ...(draft !== null && { redact: diag.recipientStringsOf(draft) }),
              })
            : undefined;
        return setSendError({
          message: describeMailFailure(error, identity?.smtp.host ?? identityId),
          isReportable,
          ...(diagnostic !== undefined && { diagnostic }),
        });
      }
      close();
      reportSend(claimed.value.settled, reopen);
    } catch (error) {
      if (isCurrent()) setSendError({ message: errMsg(error), isReportable: true });
    } finally {
      setIsSending(false);
    }
  };

  const pickFiles = async (event: React.ChangeEvent<HTMLInputElement>) => {
    if (draft === null) return;
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    const kept = draft.attachments.filter(file => !files.some(next => next.name === file.name));
    if (
      [...kept, ...files].reduce((sum, file) => sum + file.size, 0) > draftMod.MAX_ATTACHMENT_BYTES
    ) {
      return setSendError({
        message: `Attachments must total under ${formatBytes(draftMod.MAX_ATTACHMENT_BYTES)}.`,
        isReportable: false,
      });
    }
    setSendError(null);
    setPendingReads(count => count + files.length);
    const isCurrent = watchSession();
    try {
      const read = await readAttachments(files);
      if (isCurrent()) composer.attach(read);
    } catch (error) {
      if (isCurrent()) setSendError({ message: errMsg(error), isReportable: false });
    } finally {
      setPendingReads(count => count - files.length);
    }
  };

  const isMissingTo =
    draft !== null && [draft.to, draft.cc, draft.bcc].every(field => field.trim() === '');
  const isFrozen = isSending || isOpenDraftFrozen;
  const canSend = !isFrozen && pendingReads === 0 && hasFrom && !isMissingTo;
  const missingForSend = isFrozen
    ? null
    : (MISSING_MSG[(hasFrom ? 2 : 0) + (isMissingTo ? 0 : 1)] ?? null);
  const isUploading = draft?.attachments.some(({ upload }) => upload === 'uploading') ?? false;
  const sendLabel = (!isSending && 'Send') || (isUploading ? 'Uploading…' : 'Sending…');

  const isShown = compose !== undefined && draft !== null;
  const isWide = useWide();
  const readerLeft = useReaderPaneLeft(isShown && isWide && intent.answersMessage(compose));
  const frameRef = React.useRef({
    title: '',
    isWriteStep: true,
    readerLeft: null as number | null,
  });
  if (isShown) {
    frameRef.current = {
      title: step === 'write' ? intent.composeTitleOf(compose, threads, ownedAddresses) : 'Preview',
      isWriteStep: step === 'write',
      readerLeft,
    };
  }
  const frame = frameRef.current;
  const isDocked = frame.readerLeft !== null;

  const { sendRefusal, draftError, draftConflict } = composer;
  const shownSendError: SendError | null =
    sendError ??
    (sendRefusal !== null && sendRefusal.draftKey === draft?.draftKey && !isSending
      ? {
          message: sendRefusal.message,
          isReportable: sendRefusal.diagnostic !== undefined,
          diagnostic: sendRefusal.diagnostic,
        }
      : null);
  const acceptedDiag = (() => {
    if (sentCopyError !== null && sentCopyError.draftKey === draft?.draftKey) {
      return sentCopyError.diagnostic;
    }
    if (selectedIdentity === undefined) return undefined;
    return diag.buildMailDiagnostic(
      selectedIdentity.imap === undefined
        ? { client: 'web', operation: 'vault.sent-copy' }
        : {
            client: 'web',
            operation: 'imap.append',
            endpoint: selectedIdentity.imap,
            folderRole: 'sent',
          },
    );
  })();

  const sendStateActions: Record<NonNullable<typeof openSendState>, readonly BannerAct[]> = {
    sending: [],
    unconfirmed: [
      ['Send again', () => void pressSend(composer.sendAgain), isSending],
      [
        'Back to editing',
        () => {
          void composer.backToEditing();
          if (step === 'preview') showStep('write');
        },
      ],
    ],
    accepted: [
      ['Save to Sent', () => void pressSend(composer.sendAgain), isSending],
      ['Finish without copy', () => void composer.finishWithoutCopy()],
    ],
  };

  return (
    <Modal
      open={isShown}
      modal={isDocked ? 'trap-focus' : true}
      disablePointerDismissal={isDocked}
      showBackdrop={!isDocked}
      viewportClass={
        isDocked
          ? 'fixed inset-y-0 left-0 z-50'
          : 'fixed inset-0 z-50 flex items-start justify-center overflow-y-auto sm:p-6 lg:p-10'
      }
      viewportStyle={frame.readerLeft === null ? undefined : { width: frame.readerLeft }}
      popupClass={
        isDocked
          ? 'h-dvh border-r border-rule'
          : 'min-h-dvh sm:h-[min(46rem,calc(100dvh-3rem))] sm:min-h-0 sm:max-w-3xl sm:border sm:border-rule'
      }
      popupProps={{ 'data-docked': isDocked ? '' : undefined }}
      onOpenChange={(open, { reason, cancel }) => {
        if (open) return;
        if (step === 'preview' && reason === 'escape-key') {
          cancel();
          if (!isSending) showStep('write');
          return;
        }
        close();
      }}
    >
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-rule-soft pr-1 pl-4">
        <Dialog.Title className="label-rule mr-auto truncate text-paper-dim">
          {frame.title}
        </Dialog.Title>
        {frame.isWriteStep && <MarkdownCheatSheet />}
        <Dialog.Close render={<IconBtn icon={XIcon} label="Close draft" />} />
      </div>
      {draftError !== null && draftConflict === null && banner(draftError, [], 'status')}
      {draftConflict !== null &&
        banner('Edited on another device.', [
          ['Load theirs', () => composer.resolveDraftConflict('theirs'), isSending],
          ['Keep mine', () => composer.resolveDraftConflict('mine'), isSending],
        ])}
      {openSendState !== null &&
        banner(
          <>
            {SEND_NOTICE[openSendState]}
            {openSendState === 'unconfirmed' && <ReportProblemLink host="compose" isPrefixed />}
            {openSendState === 'accepted' && acceptedDiag !== undefined && (
              <ReportProblemLink host="compose" isPrefixed diagnostic={acceptedDiag} />
            )}
          </>,
          sendStateActions[openSendState],
        )}
      {draft !== null && (
        <>
          {step === 'preview' ? (
            <DraftPreview ref={previewBox} draft={draft} from={selectedIdentity} />
          ) : (
            <>
              <div className="shrink-0">
                <FromSwitch
                  value={draft.identityId}
                  onChange={identityId => composer.updateDraft({ identityId })}
                  triggerRef={fromTrigger}
                />
                {FIELDS.filter(([k]) => showCopies || k === 'to' || k === 'subject').map(
                  ([key, label]) => (
                    <div key={key} className={cn('flex items-stretch', key === 'to' && 'group/to')}>
                      <label
                        htmlFor={`compose-${key}`}
                        className="label-rule flex w-20 shrink-0 items-center pl-4"
                      >
                        {label}
                      </label>
                      <Input
                        ref={key === 'to' ? toInput : undefined}
                        id={`compose-${key}`}
                        value={draft[key]}
                        onChange={e => composer.updateDraft({ [key]: e.target.value })}
                        {...(key !== 'subject' && EMAIL_PROPS)}
                      />
                      {key === 'to' && !showCopies && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-auto shrink-0 border-b border-paper-faint bg-ink-sunken transition-colors group-has-[input:hover]/to:border-paper-dim group-has-[input:focus]/to:border-signal group-has-[input:focus]/to:shadow-[inset_0_-1px_0_var(--signal)]"
                          onClick={() => setShowCopies(true)}
                          aria-label="Show Cc and Bcc"
                        >
                          Cc/Bcc
                        </Button>
                      )}
                    </div>
                  ),
                )}
              </div>
              <textarea
                ref={bodyInput}
                value={draft.body}
                onChange={e => composer.updateDraft({ body: e.target.value })}
                aria-label="Message body, markdown"
                className={cn(
                  'min-h-0 w-full flex-1 resize-none bg-ink-raised px-4 py-4 text-[16px]/[1.55] text-paper outline-none lg:text-[15px]/[1.6]',
                  isDocked && 'max-w-[80ch]',
                )}
              />
            </>
          )}
          {draft.attachments.length > 0 && (
            <DraftFiles
              key={seedKey}
              files={draft.attachments}
              isFrozen={step === 'preview' || isFrozen}
            />
          )}
          <div
            className={cn(
              'grid shrink-0 grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2 border-t border-rule-soft px-4 py-3',
              step === 'preview' && 'sm:grid-cols-[1fr_auto_auto]',
            )}
          >
            {step === 'write' ? (
              <>
                <div className="flex items-center gap-3">
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    className="sr-only"
                    onChange={e => void pickFiles(e)}
                  />
                  <ActionBtn
                    icon={PaperclipIcon}
                    disabled={isFrozen}
                    onClick={() => fileInput.current?.click()}
                  >
                    Attach
                  </ActionBtn>
                  <DiscardConfirm
                    title="Discard this draft?"
                    trigger={
                      <ActionBtn
                        icon={TrashIcon}
                        className="hover:text-danger focus-visible:text-danger"
                        disabled={isFrozen}
                      >
                        Discard
                      </ActionBtn>
                    }
                    onConfirm={async () => {
                      const discarded = composer.discardDraft();
                      close();
                      void reportDiscard(discarded);
                    }}
                  />
                </div>
                <Button
                  ref={previewBtn}
                  variant="primary"
                  className="h-11 lg:h-8"
                  onClick={() => showStep('preview')}
                >
                  <EyeIcon size={13} />
                  Preview
                </Button>
              </>
            ) : (
              <>
                <ActionBtn
                  icon={ArrowLeftIcon}
                  className="justify-self-start"
                  disabled={isSending}
                  onClick={() => showStep('write')}
                >
                  Back to writing
                </ActionBtn>
                <p className="order-first col-span-2 min-h-4 text-2xs text-paper-faint sm:order-none sm:col-span-1 sm:min-h-0 sm:text-right">
                  {missingForSend}
                </p>
                <Button
                  variant="primary"
                  className="h-11 lg:h-8"
                  onClick={() => void pressSend(composer.send)}
                  disabled={!canSend}
                >
                  <PaperPlaneRightIcon size={13} weight="fill" />
                  {sendLabel}
                </Button>
              </>
            )}
            {shownSendError && (
              <p className="col-span-full text-base text-danger" role="alert">
                {shownSendError.message}
                {shownSendError.isReportable && (
                  <ReportProblemLink
                    host="compose"
                    isPrefixed
                    diagnostic={shownSendError.diagnostic}
                  />
                )}
              </p>
            )}
          </div>
        </>
      )}
      <FeedbackDialogOutlet host="compose" />
    </Modal>
  );
};
