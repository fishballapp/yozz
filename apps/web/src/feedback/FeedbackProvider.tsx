import {
  createIdempotencyKey,
  type FeedbackKind,
  isPreviewableImage,
  LOCALE_PATTERN,
  type SubmitFeedbackRequest,
  submitFeedback,
  type UploadAttachmentOutcome,
  type UploadedAttachment,
  uploadAttachment,
} from '@internal/feedback';
import { useRouter } from '@tanstack/react-router';
import type { MailDiagnostic } from '@yozz.app/mail/diagnostics';
import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useVault } from '../vault/session';
import { FEEDBACK_APP_SLUG, feedbackEnvironment, getFeedbackBaseUrl } from './config';
import { addedAnnouncement, isRetryableUpload, planSelection, removedAnnouncement } from './copy';
import {
  buildPayload,
  createDraft,
  type FeedbackAttachment,
  type FeedbackDraft,
  feedbackReducer,
  needsUpload,
  validationOf,
} from './model';
import { toFeedbackScreen } from './screen';

/** Where the dialog is mounted: at the root, or inside the composer so it dims the composer too. */
export type FeedbackHost = 'root' | 'compose';

type OpenFeedbackOptions = {
  readonly kind?: FeedbackKind;
  readonly host?: FeedbackHost;
  /** Where focus lands on close when the control that opened it is gone (the mobile rail). */
  readonly returnFocusTo?: RefObject<HTMLElement | null>;
  /** The mail failure a Report a problem link stood beside; offered, never sent unasked. */
  readonly diagnostic?: MailDiagnostic;
};

type FeedbackContextValue = {
  /** False when the build names no feedback service: no entry point renders. */
  readonly isEnabled: boolean;
  readonly openFeedback: (options?: OpenFeedbackOptions) => void;
  /** The composer is going away under an open dialog: carry on at the root, losing nothing. */
  readonly rehostToRoot: () => void;
};

const DISABLED: FeedbackContextValue = {
  isEnabled: false,
  openFeedback: () => {},
  rehostToRoot: () => {},
};

/** Outside a provider, or in a build without a feedback service, feedback is simply off. */
const FeedbackContext = createContext<FeedbackContextValue>(DISABLED);

export const useFeedback = (): FeedbackContextValue => use(FeedbackContext);

type FeedbackDialogValue = {
  readonly baseUrl: string;
  readonly isOpen: boolean;
  readonly host: FeedbackHost;
  readonly returnFocusTo: RefObject<HTMLElement | null> | undefined;
  readonly loginEmail: string | undefined;
  readonly draft: FeedbackDraft;
  /** The polite line a screen reader hears when files come and go. */
  readonly announcement: string;
  readonly isConfirmingClose: boolean;
  readonly setIsConfirmingClose: (isConfirming: boolean) => void;
  readonly setKind: (kind: FeedbackKind | undefined) => void;
  readonly setMessage: (message: string) => void;
  readonly setEmail: (email: string) => void;
  readonly setWebsite: (website: string) => void;
  readonly setDiagnosticIncluded: (isIncluded: boolean) => void;
  readonly addFiles: (files: readonly File[]) => void;
  readonly removeAttachment: (key: string) => void;
  readonly retryAttachment: (key: string) => void;
  /** Starts the send; returns the field to focus when it was refused before anything left. */
  readonly send: () => 'message' | 'email' | undefined;
  readonly retrySend: () => void;
  readonly editNote: () => void;
  readonly sendAnother: () => void;
  /** Stops whatever is in flight and closes; the draft goes once the exit has played. */
  readonly close: () => void;
  readonly finishClosing: () => void;
};

const FeedbackDialogContext = createContext<FeedbackDialogValue | null>(null);

/** Null outside a provider or when feedback is off; the outlets then render nothing. */
export const useFeedbackDialog = (): FeedbackDialogValue | null => use(FeedbackDialogContext);

const localeOf = (): string | undefined => {
  const { language } = navigator;
  return LOCALE_PATTERN.test(language) ? language : undefined;
};

const emptyDraft = (): FeedbackDraft =>
  createDraft({
    kind: undefined,
    initialEmail: '',
    idempotencyKey: createIdempotencyKey(),
    screen: undefined,
    locale: undefined,
  });

/**
 * Owns the whole draft: its files, their `blob:` previews, the upload under way and the send. The
 * dialog itself is only a view, so moving it between the composer and the root loses nothing.
 */
export const FeedbackProvider = ({ children }: { children: ReactNode }) => {
  const baseUrl = getFeedbackBaseUrl();
  const { session } = useVault();
  const router = useRouter();

  const [draft, dispatch] = useReducer(feedbackReducer, undefined, emptyDraft);
  const [isOpen, setIsOpen] = useState(false);
  const [host, setHost] = useState<FeedbackHost>('root');
  const [returnFocusTo, setReturnFocusTo] = useState<RefObject<HTMLElement | null>>();
  const [announcement, setAnnouncement] = useState('');
  const [isConfirmingClose, setIsConfirmingClose] = useState(false);

  // Read by work that outlives a render, so it sees the draft, dialog and session as they are now.
  const userId = session?.userId ?? null;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  /** Moves on whenever the draft is thrown away, so work started for it lands nowhere. */
  const generationRef = useRef(0);
  const abortUploadRef = useRef<(() => void) | undefined>(undefined);
  const submitAbortRef = useRef<AbortController | undefined>(undefined);
  const isRunningRef = useRef(false);
  const previewUrlsRef = useRef(new Set<string>());

  const stopWork = useCallback(() => {
    generationRef.current += 1;
    isRunningRef.current = false;
    abortUploadRef.current?.();
    abortUploadRef.current = undefined;
    submitAbortRef.current?.abort();
    submitAbortRef.current = undefined;
  }, []);

  const revokePreviews = useCallback(() => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current.clear();
  }, []);

  const discardEverything = useCallback(() => {
    stopWork();
    revokePreviews();
    dispatch({ type: 'reset', draft: emptyDraft() });
    setIsConfirmingClose(false);
    setAnnouncement('');
    setIsOpen(false);
  }, [stopWork, revokePreviews]);

  useEffect(
    () => () => {
      stopWork();
      revokePreviews();
    },
    [stopWork, revokePreviews],
  );

  // Signing out, or into another account, takes the draft and its files with it. Signing in under
  // an open dialog (from a login screen) keeps what was typed.
  const previousUserIdRef = useRef(userId);
  useEffect(() => {
    const previousUserId = previousUserIdRef.current;
    previousUserIdRef.current = userId;
    if (previousUserId !== null && previousUserId !== userId) discardEverything();
  }, [userId, discardEverything]);

  const isRunCurrent = useCallback(
    (generation: number, startedUserId: string | null): boolean =>
      generation === generationRef.current &&
      (startedUserId === null || userIdRef.current === startedUserId),
    [],
  );

  const sessionEmail = session?.email;

  const openFeedback = useCallback(
    ({
      kind,
      host: nextHost = 'root',
      returnFocusTo: nextReturnFocusTo,
      diagnostic,
    }: OpenFeedbackOptions = {}) => {
      if (isOpenRef.current) return;
      revokePreviews();
      dispatch({
        type: 'reset',
        draft: createDraft({
          kind,
          initialEmail: sessionEmail ?? '',
          idempotencyKey: createIdempotencyKey(),
          screen: toFeedbackScreen(router.state.matches.at(-1)?.routeId),
          locale: localeOf(),
          diagnostic,
        }),
      });
      setHost(nextHost);
      setReturnFocusTo(nextReturnFocusTo);
      setAnnouncement('');
      setIsConfirmingClose(false);
      setIsOpen(true);
    },
    [revokePreviews, router, sessionEmail],
  );

  const rehostToRoot = useCallback(() => {
    setHost(current => (current === 'compose' ? 'root' : current));
  }, []);

  const contextValue = useMemo<FeedbackContextValue>(
    () => (baseUrl === undefined ? DISABLED : { isEnabled: true, openFeedback, rehostToRoot }),
    [baseUrl, openFeedback, rehostToRoot],
  );

  const uploadOne = useCallback(
    async (
      { key, file }: FeedbackAttachment,
      generation: number,
      serviceUrl: string,
    ): Promise<UploadAttachmentOutcome> => {
      dispatch({ type: 'uploadProgressed', key, percent: undefined });
      const { outcome, abort } = uploadAttachment({
        baseUrl: serviceUrl,
        app: FEEDBACK_APP_SLUG,
        file,
        onProgress: percent => {
          if (generation === generationRef.current) {
            dispatch({ type: 'uploadProgressed', key, percent });
          }
        },
      });
      abortUploadRef.current = abort;
      const result = await outcome;
      if (abortUploadRef.current === abort) abortUploadRef.current = undefined;
      return result;
    },
    [],
  );

  /** One file at a time, in order; stops at the first failure. Undefined when it did not finish. */
  const uploadInOrder = useCallback(
    async (
      pending: readonly FeedbackAttachment[],
      generation: number,
      startedUserId: string | null,
      serviceUrl: string,
    ): Promise<ReadonlyMap<string, UploadedAttachment> | undefined> => {
      const uploaded = new Map<string, UploadedAttachment>();
      for (const attachment of pending) {
        if (!isRunCurrent(generation, startedUserId)) return undefined;
        const result = await uploadOne(attachment, generation, serviceUrl);
        if (!isRunCurrent(generation, startedUserId) || result.kind === 'aborted') return undefined;
        if (result.kind === 'failed') {
          dispatch({ type: 'uploadFailed', key: attachment.key, failure: result.failure });
          return undefined;
        }
        dispatch({ type: 'uploadSucceeded', key: attachment.key, uploaded: result.attachment });
        uploaded.set(attachment.key, result.attachment);
      }
      return uploaded;
    },
    [isRunCurrent, uploadOne],
  );

  const submit = useCallback(
    async (
      payload: SubmitFeedbackRequest,
      generation: number,
      startedUserId: string | null,
      serviceUrl: string,
    ) => {
      if (!isRunCurrent(generation, startedUserId)) return;
      dispatch({ type: 'sendStarted' });
      const controller = new AbortController();
      submitAbortRef.current = controller;
      const result = await submitFeedback({
        baseUrl: serviceUrl,
        app: FEEDBACK_APP_SLUG,
        payload,
        signal: controller.signal,
      });
      if (!isRunCurrent(generation, startedUserId)) return;
      submitAbortRef.current = undefined;
      if (result.ok) {
        revokePreviews();
        dispatch({
          type: 'sendSucceeded',
          sent: {
            id: result.id,
            isDuplicate: result.isDuplicate,
            attachmentCount: payload.attachmentIds?.length ?? 0,
            email: payload.email,
          },
        });
        return;
      }
      switch (result.reason) {
        case 'network':
        case 'timeout':
        case 'server':
          dispatch({ type: 'sendAmbiguous', payload, reason: result.reason });
          return;
        case 'conflict':
          dispatch({ type: 'sendConflicted', idempotencyKey: createIdempotencyKey() });
          return;
        case 'rate_limited':
          dispatch({
            type: 'sendRefused',
            notice: { kind: 'rate_limited', retryAfterSeconds: result.retryAfterSeconds },
          });
          return;
        case 'invalid':
        case 'not_found':
          dispatch({ type: 'sendRefused', notice: { kind: result.reason } });
          return;
      }
    },
    [isRunCurrent, revokePreviews],
  );

  const dialogValue = useMemo<FeedbackDialogValue | null>(() => {
    if (baseUrl === undefined) return null;
    return {
      baseUrl,
      isOpen,
      host,
      returnFocusTo,
      loginEmail: sessionEmail,
      draft,
      announcement,
      isConfirmingClose,
      setIsConfirmingClose,
      setKind: kind => dispatch({ type: 'kindChanged', kind }),
      setMessage: message => dispatch({ type: 'messageChanged', message }),
      setEmail: email => dispatch({ type: 'emailChanged', email }),
      setWebsite: website => dispatch({ type: 'websiteChanged', website }),
      setDiagnosticIncluded: isIncluded =>
        dispatch({ type: 'diagnosticIncludedChanged', isIncluded }),
      addFiles: files => {
        const { phase, attachments } = draftRef.current;
        if (phase !== 'editing' || files.length === 0) return;
        const { accepted, errors } = planSelection({
          files,
          attachedCount: attachments.length,
          attachedBytes: attachments.reduce((total, { file }) => total + file.size, 0),
        });
        const added = accepted.map(file => {
          const previewUrl = isPreviewableImage(file) ? URL.createObjectURL(file) : undefined;
          if (previewUrl !== undefined) previewUrlsRef.current.add(previewUrl);
          return { key: crypto.randomUUID(), file, previewUrl, status: { kind: 'ready' } } as const;
        });
        dispatch({ type: 'filesAdded', attachments: added, errors });
        if (added.length > 0) {
          setAnnouncement(addedAnnouncement(added.map(({ file }) => file.name)));
        }
      },
      removeAttachment: key => {
        if (draftRef.current.phase !== 'editing' || isRunningRef.current) return;
        const removed = draftRef.current.attachments.find(attachment => attachment.key === key);
        if (removed === undefined) return;
        if (removed.previewUrl !== undefined) {
          URL.revokeObjectURL(removed.previewUrl);
          previewUrlsRef.current.delete(removed.previewUrl);
        }
        dispatch({ type: 'attachmentRemoved', key });
        setAnnouncement(removedAnnouncement(removed.file.name));
      },
      retryAttachment: key => {
        const { phase, attachments } = draftRef.current;
        const failed = attachments.find(attachment => attachment.key === key);
        if (isRunningRef.current || phase !== 'editing' || failed?.status.kind !== 'failed') return;
        if (!isRetryableUpload(failed.status.failure)) return;
        const generation = generationRef.current;
        const startedUserId = userIdRef.current;
        isRunningRef.current = true;
        dispatch({ type: 'uploadsBegan', keys: [key] });
        void (async () => {
          try {
            const uploaded = await uploadInOrder([failed], generation, startedUserId, baseUrl);
            if (uploaded !== undefined) dispatch({ type: 'uploadsSettled' });
          } finally {
            if (generation === generationRef.current) isRunningRef.current = false;
          }
        })();
      },
      send: () => {
        const snapshot = draftRef.current;
        if (isRunningRef.current || snapshot.phase !== 'editing') return undefined;
        const { isMessageMissing, isMessageTooLong, isEmailInvalid } = validationOf(snapshot);
        if (isMessageMissing || isMessageTooLong || isEmailInvalid) {
          dispatch({ type: 'validationFailed', isMessageMissing, isEmailInvalid });
          return isMessageMissing || isMessageTooLong ? 'message' : 'email';
        }
        const generation = generationRef.current;
        const startedUserId = userIdRef.current;
        const now = Date.now();
        const pending = snapshot.attachments.filter(attachment => needsUpload(attachment, now));
        isRunningRef.current = true;
        void (async () => {
          try {
            const uploaded =
              pending.length === 0
                ? new Map<string, UploadedAttachment>()
                : await (async () => {
                    dispatch({ type: 'uploadsBegan', keys: pending.map(({ key }) => key) });
                    return uploadInOrder(pending, generation, startedUserId, baseUrl);
                  })();
            if (uploaded === undefined || !isRunCurrent(generation, startedUserId)) return;
            const attachmentIds = snapshot.attachments.flatMap(({ key, status }) => {
              const id =
                uploaded.get(key)?.id ??
                (status.kind === 'uploaded' ? status.uploaded.id : undefined);
              return id === undefined ? [] : [id];
            });
            await submit(
              buildPayload({ draft: snapshot, attachmentIds, environment: feedbackEnvironment() }),
              generation,
              startedUserId,
              baseUrl,
            );
          } finally {
            if (generation === generationRef.current) isRunningRef.current = false;
          }
        })();
        return undefined;
      },
      retrySend: () => {
        const { phase, frozen } = draftRef.current;
        if (isRunningRef.current || phase !== 'frozen' || frozen === undefined) return;
        const generation = generationRef.current;
        const startedUserId = userIdRef.current;
        isRunningRef.current = true;
        void submit(frozen.payload, generation, startedUserId, baseUrl).finally(() => {
          if (generation === generationRef.current) isRunningRef.current = false;
        });
      },
      editNote: () => dispatch({ type: 'noteEdited', idempotencyKey: createIdempotencyKey() }),
      sendAnother: () => {
        const { screen, locale, diagnostic } = draftRef.current;
        revokePreviews();
        dispatch({
          type: 'reset',
          draft: createDraft({
            kind: undefined,
            initialEmail: sessionEmail ?? '',
            idempotencyKey: createIdempotencyKey(),
            screen,
            locale,
            diagnostic,
          }),
        });
        setAnnouncement('');
      },
      close: () => {
        stopWork();
        setIsConfirmingClose(false);
        setIsOpen(false);
      },
      finishClosing: () => {
        if (isOpenRef.current) return;
        revokePreviews();
        dispatch({ type: 'reset', draft: emptyDraft() });
        setAnnouncement('');
      },
    };
  }, [
    baseUrl,
    isOpen,
    host,
    returnFocusTo,
    sessionEmail,
    draft,
    announcement,
    isConfirmingClose,
    isRunCurrent,
    revokePreviews,
    stopWork,
    submit,
    uploadInOrder,
  ]);

  return (
    <FeedbackContext value={contextValue}>
      <FeedbackDialogContext value={dialogValue}>{children}</FeedbackDialogContext>
    </FeedbackContext>
  );
};
