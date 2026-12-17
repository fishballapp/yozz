import * as fb from '@internal/feedback';
import { useRouter } from '@tanstack/react-router';
import { formatMailDiagnostic, type MailDiagnostic } from '@yozz.app/mail/diagnostics';
import type { ReactNode, RefObject } from 'react';
import { createContext, use, useEffect, useMemo, useRef, useState } from 'react';
import { useVault } from '../vault/session';
import { FEEDBACK_APP_SLUG, feedbackEnvironment, getFeedbackBaseUrl } from './config';
import * as copy from './copy';
import { toFeedbackScreen } from './screen';

export type FeedbackHost = 'root' | 'compose';
export type AttachmentStatus =
  | { readonly kind: 'ready' | 'queued' | 'paused' | 'needs_reupload' }
  | { readonly kind: 'uploading'; readonly percent: number | undefined }
  | { readonly kind: 'uploaded'; readonly uploaded: fb.UploadedAttachment }
  | { readonly kind: 'failed'; readonly failure: fb.UploadAttachmentFailure };
export type FeedbackAttachment = Readonly<{
  key: string;
  file: File;
  previewUrl?: string;
  status: AttachmentStatus;
}>;
type FormNotice =
  | { readonly kind: 'upload_stopped'; readonly key: string }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds?: number }
  | { readonly kind: 'conflict' | 'invalid' | 'not_found' };
type OpenOpts = Readonly<{
  kind?: fb.FeedbackKind;
  host?: FeedbackHost;
  returnFocusTo?: RefObject<HTMLElement | null>;
  diagnostic?: MailDiagnostic;
}>;
type FeedbackCtx = Readonly<{
  isEnabled: boolean;
  openFeedback: (o?: OpenOpts) => void;
  rehostToRoot: () => void;
}>;
type WorkState = {
  gen: number;
  running: boolean;
  abortUpload?: () => void;
  submitAbort?: AbortController;
  previews: Set<string>;
  prevUserId: string | null;
};

const DETAILS_PREFIX = 'Technical details:\n';
const DETAILS_SEP = '\n\n---\n';

type Frozen = Readonly<{ payload: fb.SubmitFeedbackRequest; reason: copy.AmbiguousReason }>;
type Sent = Readonly<{ id: string; isDuplicate: boolean; attachmentCount: number; email?: string }>;
type Init = OpenOpts & {
  initialEmail?: string;
  screen?: string;
  locale?: string;
  isOpen?: boolean;
};

const createState = (init: Init = {}) => ({
  phase: 'editing' as 'editing' | 'uploading' | 'sending' | 'frozen' | 'sent',
  kind: init.kind,
  message: '',
  email: init.initialEmail ?? '',
  initialEmail: init.initialEmail ?? '',
  website: '',
  attachments: [] as readonly FeedbackAttachment[],
  screen: init.screen,
  locale: init.locale,
  diagnostic: init.diagnostic,
  isDiagnosticIncluded: false,
  hadEarlierAmbiguousAttempt: false,
  isMessageMissing: false,
  isEmailInvalid: false,
  selectionErrors: [] as readonly string[],
  notice: undefined as FormNotice | undefined,
  frozen: undefined as Frozen | undefined,
  sent: undefined as Sent | undefined,
  idempotencyKey: fb.createIdempotencyKey(),
  isOpen: init.isOpen ?? false,
  host: init.host ?? ('root' as FeedbackHost),
  returnFocusTo: init.returnFocusTo,
  announcement: '',
  isConfirmingClose: false,
});

export type FeedbackState = ReturnType<typeof createState>;
export const maxUserMessageLength = (
  diagnostic: MailDiagnostic | undefined,
  isIncluded: boolean,
) =>
  isIncluded && diagnostic
    ? fb.MAX_MESSAGE_LENGTH -
      DETAILS_SEP.length -
      DETAILS_PREFIX.length -
      formatMailDiagnostic(diagnostic).length
    : fb.MAX_MESSAGE_LENGTH;

const buildPayload = (
  state: FeedbackState,
  attachmentIds: readonly string[],
): fb.SubmitFeedbackRequest => {
  const email = state.email.trim();
  const details =
    state.isDiagnosticIncluded && state.diagnostic
      ? `${DETAILS_PREFIX}${formatMailDiagnostic(state.diagnostic)}`
      : undefined;
  const message = (() => {
    if (!details) return state.message;
    return state.message.trim() === '' ? details : `${state.message}${DETAILS_SEP}${details}`;
  })();
  return {
    message,
    source: 'in_app',
    platform: 'web',
    environment: feedbackEnvironment(),
    idempotencyKey: state.idempotencyKey,
    ...(state.kind && { kind: state.kind }),
    ...(email && { email }),
    ...(state.screen && { screen: state.screen }),
    ...(state.locale && { locale: state.locale }),
    ...(attachmentIds.length > 0 && { attachmentIds }),
    ...(state.website && { website: state.website }),
  };
};

const DISABLED: FeedbackCtx = { isEnabled: false, openFeedback: () => {}, rehostToRoot: () => {} };
const FeedbackContext = createContext<FeedbackCtx>(DISABLED);
export const useFeedback = () => use(FeedbackContext);

const stopWork = (work: WorkState) => {
  work.gen += 1;
  work.running = false;
  work.abortUpload?.();
  work.abortUpload = undefined;
  work.submitAbort?.abort();
  work.submitAbort = undefined;
};
const revokePreviews = (work: WorkState) => {
  for (const url of work.previews) URL.revokeObjectURL(url);
  work.previews.clear();
};
const resetWork = (work: WorkState) => {
  stopWork(work);
  revokePreviews(work);
};

const buildDialog = (
  baseUrl: string,
  state: FeedbackState,
  loginEmail: string | undefined,
  work: WorkState,
  liveRef: RefObject<{ state: FeedbackState; userId: string | null }>,
  setState: (next: FeedbackState | ((prev: FeedbackState) => FeedbackState)) => void,
) => {
  const patch = (next: Partial<FeedbackState>) => setState(prev => ({ ...prev, ...next }));
  const mapAtts = (
    fn: (attachment: FeedbackAttachment) => AttachmentStatus,
    extra: Partial<FeedbackState> = {},
  ) =>
    setState(prev => ({
      ...prev,
      ...extra,
      attachments: prev.attachments.map(item => ({ ...item, status: fn(item) })),
    }));
  const setAtt = (key: string, status: AttachmentStatus) =>
    mapAtts(item => (item.key === key ? status : item.status));
  const isCurrent = (gen: number, uid: string | null) =>
    gen === work.gen && (uid === null || liveRef.current.userId === uid);
  const runWork = (body: (gen: number, uid: string | null) => Promise<void>) => {
    const gen = work.gen;
    const uid = liveRef.current.userId;
    work.running = true;
    void body(gen, uid).finally(() => {
      if (gen === work.gen) work.running = false;
    });
  };
  const uploadInOrder = async (
    pending: readonly FeedbackAttachment[],
    gen: number,
    uid: string | null,
  ) => {
    const uploaded = new Map<string, fb.UploadedAttachment>();
    if (pending.length === 0) return uploaded;
    const pendingKeys = new Set(pending.map(item => item.key));
    mapAtts(item => (pendingKeys.has(item.key) ? { kind: 'queued' } : item.status), {
      phase: 'uploading',
      notice: undefined,
      selectionErrors: [],
    });
    for (const { key, file } of pending) {
      if (!isCurrent(gen, uid)) return undefined;
      setAtt(key, { kind: 'uploading', percent: undefined });
      const { outcome, abort } = fb.uploadAttachment({
        baseUrl,
        app: FEEDBACK_APP_SLUG,
        file,
        onProgress: percent => {
          if (gen === work.gen) setAtt(key, { kind: 'uploading', percent });
        },
      });
      work.abortUpload = abort;
      const result = await outcome;
      if (work.abortUpload === abort) work.abortUpload = undefined;
      if (!isCurrent(gen, uid) || result.kind === 'aborted') return undefined;
      if (result.kind === 'failed') {
        mapAtts(
          item => {
            if (item.key === key) return { kind: 'failed', failure: result.failure };
            return item.status.kind === 'queued' ? { kind: 'paused' } : item.status;
          },
          { phase: 'editing', notice: { kind: 'upload_stopped', key } },
        );
        return undefined;
      }
      setAtt(key, { kind: 'uploaded', uploaded: result.attachment });
      uploaded.set(key, result.attachment);
    }
    return uploaded;
  };
  const submit = async (payload: fb.SubmitFeedbackRequest, gen: number, uid: string | null) => {
    if (!isCurrent(gen, uid)) return;
    patch({ phase: 'sending', notice: undefined });
    const controller = new AbortController();
    work.submitAbort = controller;
    const result = await fb.submitFeedback({
      baseUrl,
      app: FEEDBACK_APP_SLUG,
      payload,
      signal: controller.signal,
    });
    if (!isCurrent(gen, uid)) return;
    work.submitAbort = undefined;
    if (result.ok) {
      revokePreviews(work);
      return patch({
        phase: 'sent',
        frozen: undefined,
        sent: {
          id: result.id,
          isDuplicate: result.isDuplicate,
          attachmentCount: payload.attachmentIds?.length ?? 0,
          email: payload.email,
        },
      });
    }
    if (result.reason === 'network' || result.reason === 'timeout' || result.reason === 'server') {
      return patch({ phase: 'frozen', frozen: { payload, reason: result.reason } });
    }
    if (result.reason === 'conflict') {
      return mapAtts(
        item => (item.status.kind === 'uploaded' ? { kind: 'needs_reupload' } : item.status),
        {
          phase: 'editing',
          frozen: undefined,
          idempotencyKey: fb.createIdempotencyKey(),
          notice: { kind: 'conflict' },
        },
      );
    }
    const notice: FormNotice =
      result.reason === 'rate_limited'
        ? { kind: 'rate_limited', retryAfterSeconds: result.retryAfterSeconds }
        : { kind: result.reason };
    setState(prev => ({ ...prev, phase: prev.frozen ? 'frozen' : 'editing', notice }));
  };

  const hasDiagnostic = state.isDiagnosticIncluded && state.diagnostic !== undefined;
  const uploadedCount = state.attachments.filter(({ status }) => status.kind === 'uploaded').length;
  const usedBytes = state.attachments.reduce((sum, { file }) => sum + file.size, 0);
  const isClean =
    state.phase === 'sent' ||
    (state.phase === 'editing' &&
      state.message.trim() === '' &&
      state.attachments.length === 0 &&
      state.email.trim() === state.initialEmail.trim() &&
      !state.hadEarlierAmbiguousAttempt);

  return {
    baseUrl,
    loginEmail,
    state,
    isEditable: state.phase === 'editing',
    hasDiagnostic,
    maxLen: maxUserMessageLength(state.diagnostic, state.isDiagnosticIncluded),
    uploadedCount,
    usedBytes,
    isClean,
    patch,
    addFiles: (files: readonly File[]) => {
      const { phase, attachments } = liveRef.current.state;
      if (phase !== 'editing' || files.length === 0) return;
      const { accepted, errors } = copy.planSelection({
        files,
        attachedCount: attachments.length,
        attachedBytes: attachments.reduce((sum, { file }) => sum + file.size, 0),
      });
      const added = accepted.map(file => {
        const previewUrl = fb.isPreviewableImage(file) ? URL.createObjectURL(file) : undefined;
        if (previewUrl) work.previews.add(previewUrl);
        return { key: crypto.randomUUID(), file, previewUrl, status: { kind: 'ready' } } as const;
      });
      setState(prev => ({
        ...prev,
        attachments: [...prev.attachments, ...added],
        selectionErrors: errors,
        ...(added.length > 0 && {
          announcement: copy.addedAnnouncement(added.map(a => a.file.name)),
        }),
      }));
    },
    removeAttachment: (key: string) => {
      const { phase, attachments } = liveRef.current.state;
      const removed = attachments.find(a => a.key === key);
      if (phase !== 'editing' || work.running || !removed) return;
      if (removed.previewUrl) {
        URL.revokeObjectURL(removed.previewUrl);
        work.previews.delete(removed.previewUrl);
      }
      setState(prev => ({
        ...prev,
        attachments: prev.attachments.filter(a => a.key !== key),
        selectionErrors: [],
        notice:
          prev.notice?.kind === 'upload_stopped' && prev.notice.key === key
            ? undefined
            : prev.notice,
        announcement: copy.removedAnnouncement(removed.file.name),
      }));
    },
    retryAttachment: (key: string) => {
      const { phase, attachments } = liveRef.current.state;
      const failed = attachments.find(a => a.key === key);
      if (work.running || phase !== 'editing' || failed?.status.kind !== 'failed') return;
      if (!copy.isRetryableUpload(failed.status.failure)) return;
      runWork(async (gen, uid) => {
        if ((await uploadInOrder([failed], gen, uid)) !== undefined) patch({ phase: 'editing' });
      });
    },
    send: (): 'message' | 'email' | undefined => {
      const snap = liveRef.current.state;
      if (work.running || snap.phase !== 'editing') return undefined;
      const isMessageMissing =
        snap.message.trim() === '' && !(snap.isDiagnosticIncluded && snap.diagnostic);
      const isMessageTooLong =
        snap.message.length > maxUserMessageLength(snap.diagnostic, snap.isDiagnosticIncluded);
      const isEmailInvalid =
        snap.email.trim() !== '' && !fb.isValidFeedbackEmail(snap.email.trim());
      if (isMessageMissing || isMessageTooLong || isEmailInvalid) {
        patch({ isMessageMissing, isEmailInvalid });
        return isMessageMissing || isMessageTooLong ? 'message' : 'email';
      }
      const now = Date.now();
      const pending = snap.attachments.filter(
        a => a.status.kind !== 'uploaded' || a.status.uploaded.expiresAt <= now,
      );
      runWork(async (gen, uid) => {
        const uploaded = await uploadInOrder(pending, gen, uid);
        if (uploaded === undefined || !isCurrent(gen, uid)) return;
        const ids = snap.attachments.flatMap(({ key, status }) => {
          const id =
            uploaded.get(key)?.id ?? (status.kind === 'uploaded' ? status.uploaded.id : undefined);
          return id ? [id] : [];
        });
        await submit(buildPayload(snap, ids), gen, uid);
      });
      return undefined;
    },
    retrySend: () => {
      const { phase, frozen } = liveRef.current.state;
      if (work.running || phase !== 'frozen' || !frozen) return;
      runWork((gen, uid) => submit(frozen.payload, gen, uid));
    },
    editNote: () =>
      patch({
        phase: 'editing',
        frozen: undefined,
        notice: undefined,
        hadEarlierAmbiguousAttempt: true,
        idempotencyKey: fb.createIdempotencyKey(),
      }),
    sendAnother: () => {
      const { screen, locale, diagnostic, host, returnFocusTo } = liveRef.current.state;
      revokePreviews(work);
      setState(
        createState({
          isOpen: true,
          host,
          returnFocusTo,
          initialEmail: loginEmail ?? '',
          screen,
          locale,
          diagnostic,
        }),
      );
    },
    close: () => {
      stopWork(work);
      patch({ isOpen: false, isConfirmingClose: false });
    },
    finishClosing: () => {
      if (liveRef.current.state.isOpen) return;
      revokePreviews(work);
      setState(createState());
    },
  };
};

export type FeedbackDialogValue = ReturnType<typeof buildDialog>;
const FeedbackDialogContext = createContext<FeedbackDialogValue | null>(null);
export const useFeedbackDialog = () => use(FeedbackDialogContext);

export const FeedbackProvider = ({ children }: { children: ReactNode }) => {
  const baseUrl = getFeedbackBaseUrl();
  const { session } = useVault();
  const router = useRouter();
  const userId = session?.userId ?? null;
  const [state, setState] = useState<FeedbackState>(() => createState());
  const liveRef = useRef({ state, userId, email: session?.email, router });
  liveRef.current = { state, userId, email: session?.email, router };
  const workRef = useRef<WorkState>({
    gen: 0,
    running: false,
    previews: new Set(),
    prevUserId: userId,
  });

  useEffect(() => () => resetWork(workRef.current), []);
  useEffect(() => {
    const prev = workRef.current.prevUserId;
    workRef.current.prevUserId = userId;
    if (prev !== null && prev !== userId) {
      resetWork(workRef.current);
      setState(createState());
    }
  }, [userId]);

  const contextValue = useMemo<FeedbackCtx>(
    () =>
      baseUrl === undefined
        ? DISABLED
        : {
            isEnabled: true,
            openFeedback: ({ kind, host = 'root', returnFocusTo, diagnostic } = {}) => {
              if (liveRef.current.state.isOpen) return;
              revokePreviews(workRef.current);
              const { language } = navigator;
              setState(
                createState({
                  kind,
                  host,
                  returnFocusTo,
                  diagnostic,
                  isOpen: true,
                  initialEmail: liveRef.current.email ?? '',
                  screen: toFeedbackScreen(liveRef.current.router.state.matches.at(-1)?.routeId),
                  locale: fb.LOCALE_PATTERN.test(language) ? language : undefined,
                }),
              );
            },
            rehostToRoot: () =>
              setState(prev => (prev.host === 'compose' ? { ...prev, host: 'root' } : prev)),
          },
    [baseUrl],
  );

  const loginEmail = session?.email;
  const dialog = useMemo(
    () =>
      baseUrl === undefined
        ? null
        : buildDialog(baseUrl, state, loginEmail, workRef.current, liveRef, setState),
    [baseUrl, state, loginEmail],
  );
  return (
    <FeedbackContext value={contextValue}>
      <FeedbackDialogContext value={dialog}>{children}</FeedbackDialogContext>
    </FeedbackContext>
  );
};
