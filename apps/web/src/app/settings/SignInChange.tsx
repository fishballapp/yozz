import { Link } from '@tanstack/react-router';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { cn } from 'cn';
import {
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useMail } from '../../store/MailProvider';
import { Button, buttonClass } from '../../ui/Button';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { FieldRow, Input, PasswordInput } from '../../ui/Field';
import { Alert, proseClass } from '../../ui/PageSection';
import { PasswordFields } from '../../vault/PasswordFields';
import {
  PASSKEY_OFFER,
  type ScreenFailure,
  vaultErrorMessage,
  vaultFailureOf,
} from '../../vault/screen-policy';
import { useVault } from '../../vault/session';
import {
  confirmIdentity,
  MIN_PASSWORD_LENGTH,
  needsFreshSession,
  type UnlockedVaultSession,
  WrongPasswordError,
} from '../../vault/unlock';
import { usePrfCapability } from '../pairing-ui';
import { ACCOUNT_BACK, SettingsPane } from './SettingsPane';

/** Handed whether the session it started in is still open, checked after each of its awaits. */
export type Action = (isCurrent: () => boolean) => Promise<void>;
export type RunAction<Area extends string> = (area: Area, action: Action) => Promise<string | null>;
export type SectionProps<Area extends string> = {
  session: UnlockedVaultSession;
  isBusy: boolean;
  error: string | undefined;
  run: RunAction<Area>;
};

/** A change refused for want of a fresh session, with the guard of the session it was refused in. */
type PendingChange<Area extends string> = {
  area: Area;
  action: Action;
  isCurrent: () => boolean;
};

type ModalProps = Omit<
  Extract<ComponentProps<typeof ConfirmDialog>, { open: boolean }>,
  'open' | 'onOpenChange'
> & {
  onClose: () => void;
  error?: ReactNode;
};

export const freshReason = (change: string, outcome: string) =>
  `You logged in more than a day ago. ${change} needs a fresh login, so a session someone else got hold of cannot do it. ${outcome} right after.`;

const SIGN_IN_REASON = freshReason('Changing how you log in', 'Your change goes through');

/** State of one session, told apart by its store: the next session starts from `initialValue` again. */
export const useStoreState = <Value,>(store: RecordStore | undefined, initialValue: Value) => {
  const [held, setHeld] = useState(() => ({ store, value: initialValue }));
  const value = held.store === store ? held.value : initialValue;
  return [value, (next: Value) => setHeld({ store, value: next })] as const;
};

export const AccountLink = ({
  variant = 'secondary',
  children,
}: {
  variant?: 'secondary' | 'ghost';
  children: string;
}) => (
  <Link to="/settings/account" search={previous => previous} className={buttonClass({ variant })}>
    {children}
  </Link>
);

export const Modal = ({ onClose, error, children, ...dialogProps }: ModalProps) => (
  <ConfirmDialog
    open
    onOpenChange={isOpen => {
      if (!isOpen) onClose();
    }}
    {...dialogProps}
  >
    {children}
    <Alert className="mt-3">{error}</Alert>
  </ConfirmDialog>
);

/**
 * Every change to how a person logs in runs through here: a refused one asks **Confirm it's you** in
 * place, then runs again. Each area keeps its own failure, so it shows where the person acted.
 * `reasons` names what asked, for an area whose change is not to how the person logs in.
 */
export const useSignInChange = <Area extends string>(
  reasons: Partial<Record<Area, string>> = {},
) => {
  const { session } = useVault();
  const { watchSession } = useMail();
  const [busy, setBusy] = useState<Area | 'confirm' | null>(null);
  const [failures, setFailures] = useState<Partial<Record<Area, ScreenFailure>>>({});
  // A login that replaced this session brings another store: the confirmation is not its to answer.
  const [pending, setPending] = useStoreState<PendingChange<Area> | null>(session?.store, null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const closeConfirm = () => {
    setPending(null);
    setCurrentPassword('');
    setConfirmError(null);
  };

  /**
   * Resolves to the failure it showed, so a dialog that asked for the action can stay open with it. A
   * refusal for want of a fresh login is no failure here: it is the question that opens.
   */
  const run = async (
    area: Area,
    action: Action,
    isCurrent = watchSession(),
  ): Promise<string | null> => {
    if (!session) return null;
    setBusy(area);
    setFailures(current => ({ ...current, [area]: undefined }));
    try {
      await action(isCurrent);
      return null;
    } catch (error) {
      if (!isCurrent()) return null;
      if (needsFreshSession(error)) {
        setCurrentPassword('');
        setConfirmError(null);
        setPending({ area, action, isCurrent });
        return null;
      }
      const failure = vaultFailureOf(error);
      setFailures(current => ({ ...current, [area]: failure }));
      return failure.message;
    } finally {
      setBusy(null);
    }
  };

  /**
   * Rethrows a wrong password, which keeps the dialog open with the reason in it. The change itself is
   * not awaited: the dialog closes when this resolves, and a retry refused again reopens it.
   */
  const confirmAndRetry = async () => {
    if (!pending || !session) return;
    const { area, action, isCurrent } = pending;
    if (!isCurrent()) return closeConfirm();
    setBusy('confirm');
    setConfirmError(null);
    try {
      await confirmIdentity({ currentSession: session, password: currentPassword });
    } catch (error) {
      if (isCurrent()) setConfirmError(vaultErrorMessage(error));
      throw error;
    } finally {
      setBusy(null);
    }
    if (!isCurrent()) return;
    closeConfirm();
    void run(area, action, isCurrent);
  };

  const hasWebAuthn = typeof PublicKeyCredential !== 'undefined';
  const canConfirm = session?.mode !== 'passkey' || hasWebAuthn;
  const isPasskey = session?.mode === 'passkey';
  const confirmDialog =
    !pending || !session ? null : (
      <Modal
        onClose={closeConfirm}
        title="Confirm it’s you"
        description={reasons[pending.area] ?? SIGN_IN_REASON}
        cancelLabel={canConfirm ? 'Cancel' : 'Close'}
        confirmVariant="primary"
        error={confirmError}
        {...(canConfirm && {
          confirmLabel: isPasskey ? 'Confirm with your passkey' : 'Confirm',
          busyLabel: isPasskey ? 'Waiting for your authenticator…' : 'Confirming…',
          onConfirm: confirmAndRetry,
        })}
      >
        {!isPasskey ? (
          <div className="mt-4">
            <FieldRow label="Current password" htmlFor="sign-in-confirm-password">
              <Input
                id="sign-in-confirm-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={currentPassword}
                onChange={event => setCurrentPassword(event.target.value)}
                disabled={busy !== null}
              />
            </FieldRow>
          </div>
        ) : (
          <p className="mt-3 text-2xs leading-relaxed text-paper-faint">
            {hasWebAuthn
              ? 'No passkey on this device? Do this on a device that has one, or link this browser again from there.'
              : "This browser cannot use a passkey to confirm it's you. Do this on a device that has one, or link this browser again from there."}
          </p>
        )}
      </Modal>
    );

  return { busy, failures, run, confirmDialog };
};

/** What to say about a passkey on this browser; `null` until its probe answers. */
export const usePasskeyOffer = () => {
  const { session } = useVault();
  const prfCapability = usePrfCapability(session !== null);
  return prfCapability === null ? null : PASSKEY_OFFER[prfCapability];
};

/** A list the server keeps for this account; an answer that outlives its session is dropped. */
export const useSessionList = <Item,>(
  store: RecordStore,
  userId: string,
  fetchItems: (userId: string) => Promise<readonly Item[]>,
) => {
  const [items, setItems] = useStoreState<readonly Item[] | null>(store, null);
  const [listError, setListError] = useState<string | null>(null);
  const latestRef = useRef({ store, fetchItems, setItems });
  latestRef.current = { store, fetchItems, setItems };
  const reload = useCallback(async () => {
    try {
      const fetched = await latestRef.current.fetchItems(userId);
      if (latestRef.current.store !== store) return;
      latestRef.current.setItems(fetched);
      setListError(null);
    } catch (cause) {
      if (latestRef.current.store === store) setListError(vaultErrorMessage(cause));
    }
  }, [userId, store]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { items, listError, reload };
};

/** `run` for a dialog, which stays open only on a throw. */
export const runInDialog = async <Area extends string>(
  run: RunAction<Area>,
  area: Area,
  action: Action,
) => {
  const failure = await run(area, action);
  if (failure !== null) throw new Error(failure);
};

type PasswordField = 'current' | 'password' | 'confirm';

export const PasswordChangePane = ({
  title,
  idPrefix,
  passwordLabel,
  note,
  needsCurrentPassword = false,
  onSave,
}: {
  title: string;
  idPrefix: string;
  passwordLabel?: string;
  note: string;
  needsCurrentPassword?: boolean;
  onSave: (args: {
    session: UnlockedVaultSession;
    isCurrent: () => boolean;
    currentPassword: string;
    password: string;
  }) => Promise<void>;
}) => {
  const { session } = useVault();
  const { busy, failures, run, confirmDialog } = useSignInChange<'save'>();
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldError, setFieldError] = useState<{ field: PasswordField; message: string } | null>(
    null,
  );
  if (!session) return null;

  const fail = (field: PasswordField, message: string) => setFieldError({ field, message });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (needsCurrentPassword && !currentPassword) {
      return fail('current', 'Enter your current password.');
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return fail('password', `Use at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (password !== confirmPassword) return fail('confirm', 'The two passwords do not match.');
    setFieldError(null);
    void run('save', async isCurrent => {
      try {
        await onSave({ session, isCurrent, currentPassword, password });
      } catch (error) {
        if (!needsCurrentPassword || !(error instanceof WrongPasswordError)) throw error;
        if (isCurrent()) fail('current', error.message);
      }
    });
  };
  const errorUnder = (field: PasswordField) =>
    fieldError?.field === field && (
      <p role="alert" className="text-2xs text-danger">
        {fieldError.message}
      </p>
    );

  return (
    <SettingsPane title={title} subline={session.email} back={ACCOUNT_BACK}>
      <form className="space-y-5 sm:max-w-xs" onSubmit={submit}>
        {needsCurrentPassword && (
          <FieldRow label="Current password" htmlFor={`${idPrefix}-current`}>
            <PasswordInput
              id={`${idPrefix}-current`}
              ground="sunken"
              autoComplete="current-password"
              autoFocus
              value={currentPassword}
              onChange={event => setCurrentPassword(event.target.value)}
              disabled={busy !== null}
            />
            {errorUnder('current')}
          </FieldRow>
        )}
        <PasswordFields
          idPrefix={idPrefix}
          label={passwordLabel}
          ground="sunken"
          autoFocus={!needsCurrentPassword}
          password={password}
          confirmPassword={confirmPassword}
          onPassword={setPassword}
          onConfirmPassword={setConfirmPassword}
          isDisabled={busy !== null}
          errors={{ password: errorUnder('password'), confirm: errorUnder('confirm') }}
        />
        <p className={cn('text-paper-dim', proseClass)}>{note}</p>
        <Alert>{failures.save?.message}</Alert>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={busy !== null}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </Button>
          <AccountLink variant="ghost">Cancel</AccountLink>
        </div>
        {busy === 'save' && <p className="text-2xs text-paper-faint">This takes a few seconds.</p>}
      </form>
      {confirmDialog}
    </SettingsPane>
  );
};
