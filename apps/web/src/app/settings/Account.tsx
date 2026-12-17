import { Link, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { FEEDBACK_FALLBACK_EMAIL } from '../../feedback/config';
import { useFeedback } from '../../feedback/FeedbackProvider';
import { Button, buttonClass } from '../../ui/Button';
import { FieldRow, Input } from '../../ui/Field';
import { Callout, PageSection, proseClass, StatusText } from '../../ui/PageSection';
import { getApiBaseUrl, isApiConfigured } from '../../vault/api-base-url';
import { signOut } from '../../vault/auth-client';
import { useVault } from '../../vault/session';
import { deleteAccount } from '../../vault/unlock';
import { CLI_KEY_FRESH_SIGN_IN, CliKeysSection } from './CliKeys';
import { LINK_DEVICE_FRESH_SIGN_IN, LinkDeviceSection } from './LinkDeviceSection';
import { PasskeysSection } from './Passkeys';
import { SettingsPane } from './SettingsPane';
import * as S from './SignInChange';

type Area = 'passkeys' | 'pairing' | 'cliKeys' | 'session' | 'delete';
export type SignInNotice = 'changed';
const DELETE_WORD = 'DELETE';
const NOTICE_TEXT: Record<SignInNotice, string> = { changed: 'Password changed.' };
const SEC_BTN = buttonClass({ variant: 'secondary' });
const EMAIL_LINK =
  'font-mono text-2xs text-paper underline underline-offset-4 transition-colors hover:text-paper-dim';

export const Account = ({ notice }: { notice?: SignInNotice }) => {
  const navigate = useNavigate();
  const { session, lock } = useVault();
  const offer = S.usePasskeyOffer();
  const { isEnabled: isFeedbackEnabled } = useFeedback();
  const { busy, failures, run, confirmDialog } = S.useSignInChange<Area>({
    pairing: LINK_DEVICE_FRESH_SIGN_IN,
    cliKeys: CLI_KEY_FRESH_SIGN_IN,
    delete: S.freshReason('Deleting your account', 'It is deleted'),
  });
  const [typed, setTyped] = S.useStoreState<string | null>(session?.store, null);

  if (!isApiConfigured()) {
    return (
      <SettingsPane title="Account">
        <Callout label="No backend configured">
          <p className={cn('mt-2 max-w-xl text-paper-dim', proseClass)}>
            The YOZZ API worker is needed to log in, and no address for it was supplied at build
            time. Set <span className="font-mono text-2xs text-paper">VITE_API_URL</span> before
            starting the app. Nothing on this screen will work until then.
          </p>
          <p className="mt-3 font-mono text-2xs text-paper-faint">Would call {getApiBaseUrl()}</p>
        </Callout>
      </SettingsPane>
    );
  }
  if (!session) {
    return (
      <SettingsPane title="Account">
        <PageSection
          label="Not logged in"
          note="Your addresses and passwords are encrypted, and only you can open them. Your existing mail provider stays as it is. This device stays logged in while you use it, up to 7 days of inactivity."
        >
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/login" search={p => p} className={SEC_BTN}>
              Log in
            </Link>
            <Link to="/welcome" search={p => p} className={buttonClass({ variant: 'ghost' })}>
              Create an account
            </Link>
          </div>
        </PageSection>
      </SettingsPane>
    );
  }

  const canOfferPasskey = offer?.canOffer === true;
  const shared = { session, isBusy: busy !== null, run };
  const deleteNote = (
    <>
      Deletes your YOZZ account, your saved addresses and their passwords, your drafts, and
      everything else stored here. It cannot reach your mail: what is at your providers, including
      the Sent copies and draft copies YOZZ put in your mailboxes, stays there.
      {isFeedbackEnabled && (
        <>
          {' '}
          Feedback you already sent is kept separately; email{' '}
          <a href={`mailto:${FEEDBACK_FALLBACK_EMAIL}`} className={EMAIL_LINK}>
            {FEEDBACK_FALLBACK_EMAIL}
          </a>{' '}
          to have it removed.
        </>
      )}
    </>
  );

  return (
    <SettingsPane title="Account" subline={session.email}>
      <PageSection label="Log in with">
        <p className="text-base text-paper">
          You log in with a {session.mode === 'passkey' ? 'passkey' : 'password'}.
        </p>
        <StatusText className="mt-1.5">{notice && NOTICE_TEXT[notice]}</StatusText>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {session.mode === 'passkey' ? (
            <Link to="/settings/account/switch-to-password" search={p => p} className={SEC_BTN}>
              Switch to a password
            </Link>
          ) : (
            <>
              <Link to="/settings/account/password" search={p => p} className={SEC_BTN}>
                Change password
              </Link>
              {canOfferPasskey && (
                <Link to="/settings/account/passkey" search={p => p} className={SEC_BTN}>
                  Switch to a passkey
                </Link>
              )}
            </>
          )}
        </div>
        {session.mode === 'password' && offer && !canOfferPasskey && offer.note && (
          <p className="mt-3 text-2xs text-paper-faint">{offer.note}</p>
        )}
      </PageSection>

      {session.mode === 'passkey' && canOfferPasskey && (
        <PasskeysSection {...shared} error={failures.passkeys?.message} />
      )}
      <LinkDeviceSection {...shared} error={failures.pairing?.message} />
      <CliKeysSection {...shared} error={failures.cliKeys?.message} />

      <PageSection
        label="This device"
        note="Logging out keeps your data as it is. Log in again to open it."
        error={failures.session?.message}
      >
        <Button
          variant="secondary"
          disabled={busy !== null}
          onClick={() =>
            void run('session', async isCurrent => {
              try {
                const res = await signOut(session.userId);
                if (!isCurrent()) return;
                if (res.error) throw new Error(res.error.message || 'Logging out failed.');
                void navigate({ to: '/login', search: p => p });
              } finally {
                if (isCurrent()) await lock();
              }
            })
          }
        >
          {busy === 'session' ? 'Logging out…' : 'Log out'}
        </Button>
      </PageSection>

      <PageSection
        label="Delete account"
        note={deleteNote}
        error={typed !== null ? null : failures.delete?.message}
      >
        <Button variant="danger" disabled={busy !== null} onClick={() => setTyped('')}>
          Delete account
        </Button>
        {typed !== null && (
          <S.Modal
            onClose={() => setTyped(null)}
            title="Delete your account?"
            description={`This cannot be undone. ${session.email} and everything stored for it are deleted, and you are signed out.`}
            confirmLabel="Delete account"
            busyLabel="Deleting…"
            isConfirmEnabled={typed.trim() === DELETE_WORD}
            error={failures.delete?.message}
            onConfirm={() =>
              S.runInDialog(run, 'delete', async isCurrent => {
                if (!isCurrent()) return;
                await deleteAccount(session.userId);
                if (!isCurrent()) return;
                await lock();
                void navigate({ to: '/login', search: { deleted: true } });
              })
            }
          >
            <div className="mt-4">
              <FieldRow label={`Type ${DELETE_WORD} to confirm`} htmlFor="delete-account-confirm">
                <Input
                  id="delete-account-confirm"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  autoFocus
                  value={typed}
                  onChange={e => setTyped(e.target.value)}
                  disabled={busy !== null}
                />
              </FieldRow>
            </div>
          </S.Modal>
        )}
      </PageSection>
      {confirmDialog}
    </SettingsPane>
  );
};
