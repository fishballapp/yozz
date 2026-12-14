import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { useEffect, useState } from 'react';
import { keepCompose } from '../compose/intent';
import { ReportProblemLink } from '../feedback/ReportProblemLink';
import { Button, linkClass } from '../ui/Button';
import { FieldHint } from '../ui/Field';
import { AuthColumn, authActionClass, authHeadingClass, authProseClass } from './AuthColumn';
import { vaultApi } from './api';
import { isApiConfigured } from './api-base-url';
import { getSession } from './auth-client';
import { PasswordFields } from './PasswordFields';
import { checkPasskeyPrfCapability, type PrfCapability } from './passkey-prf';
import { SetupSteps } from './SetupSteps';
import { PASSKEY_OFFER, type ScreenFailure, vaultFailureOf } from './screen-policy';
import { useVault } from './session';
import {
  AlreadyEnrolledError,
  createPasskeyVault,
  createPasswordVault,
  MIN_PASSWORD_LENGTH,
  resetVaultAccount,
  type VaultAccount,
} from './unlock';

/** The site's guide to the two modes, for someone deciding; it opens beside setup, not over it. */
const MODES_GUIDE_URL = 'https://yozz.app/blog/passkey-or-password';

/** `account` is the sign-in this screen found; what it creates or resets is that account's. */
type EnrolStep =
  | { readonly step: 'checking' }
  | {
      readonly step: 'reset';
      readonly account: VaultAccount;
      readonly mode: 'password' | 'passkey';
    }
  | { readonly step: 'choose'; readonly account: VaultAccount; readonly prf: PrfCapability };

export const Enrol = () => {
  const navigate = useNavigate();
  const { reset } = useSearch({ from: '/enrol' });
  const { setSession, lock } = useVault();

  const [enrolStep, setEnrolStep] = useState<EnrolStep>({ step: 'checking' });
  const [busyKind, setBusyKind] = useState<'passkey' | 'password' | 'reset' | null>(null);
  const [error, setError] = useState<ScreenFailure | null>(null);
  const [errorPanel, setErrorPanel] = useState<'passkey' | 'password' | 'reset' | null>(null);
  const [errorExtra, setErrorExtra] = useState<'login' | 'welcome' | null>(null);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const isBusy = busyKind !== null;

  useEffect(() => {
    // AuthColumn shows the not-configured notice in place of the form, but this probe is not in
    // the form: without the guard it would still call getSession() against the production
    // fallback URL.
    if (!isApiConfigured()) return;
    let isCancelled = false;
    void (async () => {
      try {
        const session = await getSession();
        if (isCancelled) return;
        if (!session?.data?.user) {
          void navigate({ to: '/welcome', search: previous => previous, replace: true });
          return;
        }
        const account = { userId: session.data.user.id, email: session.data.user.email };

        const status = await vaultApi.forAccount(account.userId).getUnlockStatus();
        if (isCancelled) return;
        if (status.mode !== null && reset !== true) {
          void navigate({ to: '/login', search: previous => previous, replace: true });
          return;
        }
        if (status.mode !== null && reset === true) {
          setEnrolStep({ step: 'reset', account, mode: status.mode });
          return;
        }

        const prf = await checkPasskeyPrfCapability();
        if (isCancelled) return;
        setEnrolStep({ step: 'choose', account, prf });
      } catch (err) {
        if (isCancelled) return;
        setError(vaultFailureOf(err));
        setErrorPanel('reset');
      }
    })();
    return () => {
      isCancelled = true;
    };
  }, [navigate, reset]);

  const handleEnrolError = (err: unknown, panel: 'passkey' | 'password') => {
    // Another tab or device finished setting up first, so there is a vault to log in to.
    if (err instanceof AlreadyEnrolledError) {
      void navigate({ to: '/login', search: previous => previous });
      return;
    }
    setError(vaultFailureOf(err));
    setErrorPanel(panel);
    if (err instanceof VaultApiError && err.code === 'CONFLICT') {
      setErrorExtra('login');
      return;
    }
    if (err instanceof VaultApiError && err.code === 'UNAUTHORIZED') {
      setErrorExtra('welcome');
      return;
    }
    setErrorExtra(null);
  };

  const renderError = (panel: 'passkey' | 'password' | 'reset') =>
    error === null || errorPanel !== panel ? null : (
      <div className="mt-3 space-y-2">
        <p role="alert" className="text-base text-danger">
          {error.message}
          {error.isReportable && <ReportProblemLink isPrefixed />}
        </p>
        {errorExtra === 'login' && (
          <Link to="/login" search={previous => previous} className={linkClass}>
            Log in instead
          </Link>
        )}
        {errorExtra === 'welcome' && (
          <Link to="/welcome" search={previous => previous} className={linkClass}>
            Request a new link
          </Link>
        )}
      </div>
    );

  if (enrolStep.step === 'checking') {
    return (
      <AuthColumn title="Setting up your login" description="Checking your link…">
        {error !== null && (
          <p role="alert" className="text-base text-danger">
            {error.message}
            {error.isReportable && <ReportProblemLink isPrefixed />}
          </p>
        )}
      </AuthColumn>
    );
  }

  if (enrolStep.step === 'reset') {
    return (
      <AuthColumn
        title="Start again"
        description="The recovery link got you into your account, but it can't unlock your saved addresses. Starting again deletes everything YOZZ stores for you, so you add each address back. Revoke each old password at its provider and make a new one."
        footer={
          <Link to="/login" search={previous => previous} className={linkClass}>
            Cancel and log in
          </Link>
        }
      >
        <Button
          variant="danger"
          className={authActionClass}
          disabled={isBusy}
          onClick={() => {
            void (async () => {
              setBusyKind('reset');
              setError(null);
              setErrorExtra(null);
              try {
                await resetVaultAccount(enrolStep.account.userId);
                await lock();
                const prf = await checkPasskeyPrfCapability();
                setEnrolStep({ step: 'choose', account: enrolStep.account, prf });
              } catch (err) {
                setError(vaultFailureOf(err));
                setErrorPanel('reset');
              } finally {
                setBusyKind(null);
              }
            })();
          }}
        >
          {busyKind === 'reset' ? 'Starting again…' : 'Start again'}
        </Button>
        {renderError('reset')}
      </AuthColumn>
    );
  }

  const { account, prf } = enrolStep;
  const canOfferPasskey = PASSKEY_OFFER[prf].canOffer;

  const passwordForm = (
    <form
      className="space-y-4"
      onSubmit={async event => {
        event.preventDefault();
        setError(null);
        setErrorExtra(null);
        if (password.length < MIN_PASSWORD_LENGTH) {
          setError({
            message: `Use at least ${MIN_PASSWORD_LENGTH} characters.`,
            isReportable: false,
          });
          setErrorPanel('password');
          return;
        }
        if (password !== confirmPassword) {
          setError({ message: 'The two passwords do not match.', isReportable: false });
          setErrorPanel('password');
          return;
        }
        setBusyKind('password');
        try {
          const session = await createPasswordVault({ account, password });
          setSession(session);
          void navigate({
            to: '/settings/new',
            search: keepCompose,
            replace: true,
          });
        } catch (err) {
          handleEnrolError(err, 'password');
        } finally {
          setBusyKind(null);
        }
      }}
    >
      {canOfferPasskey && <h2 className={authHeadingClass}>Password</h2>}
      <p className={authProseClass}>Works in any browser.</p>
      {/* Not focused on arrival: on a phone the keyboard would cover the passkey choice above. */}
      <PasswordFields
        idPrefix="enrol"
        password={password}
        confirmPassword={confirmPassword}
        onPassword={setPassword}
        onConfirmPassword={setConfirmPassword}
        isDisabled={isBusy}
        autoFocus={false}
      />
      <FieldHint tone="caution">
        We can't reset it. If you forget it, you start again and add your addresses back.
      </FieldHint>
      <Button
        type="submit"
        variant={canOfferPasskey ? 'secondary' : 'primary'}
        className={authActionClass}
        disabled={isBusy}
      >
        {busyKind === 'password' ? 'Creating…' : 'Create password'}
      </Button>
      {busyKind === 'password' && (
        <p className="text-2xs text-paper-faint">This takes a few seconds.</p>
      )}
      {renderError('password')}
    </form>
  );

  const modesGuideLink = (
    <a
      href={MODES_GUIDE_URL}
      target="_blank"
      rel="noreferrer"
      className="text-paper-dim underline underline-offset-2 hover:text-paper"
    >
      How passkeys and passwords compare
    </a>
  );

  return (
    <AuthColumn
      title={canOfferPasskey ? 'Choose how you log in' : 'Set a password'}
      description={
        canOfferPasskey ? (
          <>
            Pick a passkey or a password to unlock your saved addresses. You can switch later in
            Settings. {modesGuideLink}.
          </>
        ) : (
          <>
            You can switch to a passkey later in Settings on a supported browser. {modesGuideLink}.
          </>
        )
      }
      progress={<SetupSteps current={2} />}
      footer={
        <Link to="/login" search={previous => previous} className={linkClass}>
          Log in instead
        </Link>
      }
    >
      {canOfferPasskey ? (
        <>
          <div className="space-y-4">
            <h2 className={authHeadingClass}>Passkey (more secure)</h2>
            <p className={authProseClass}>
              Your browser asks twice: once to create it, once to unlock YOZZ. Needs a browser and
              authenticator with passkey encryption.
            </p>
            {PASSKEY_OFFER[prf].note !== null && (
              <p className="text-2xs text-paper-faint">{PASSKEY_OFFER[prf].note}</p>
            )}
            <Button
              variant="secondary"
              className={authActionClass}
              disabled={isBusy}
              onClick={async () => {
                setBusyKind('passkey');
                setError(null);
                setErrorExtra(null);
                try {
                  const session = await createPasskeyVault({ account });
                  setSession(session);
                  void navigate({
                    to: '/settings/new',
                    search: keepCompose,
                    replace: true,
                  });
                } catch (err) {
                  handleEnrolError(err, 'passkey');
                } finally {
                  setBusyKind(null);
                }
              }}
            >
              {busyKind === 'passkey' ? 'Waiting for your authenticator…' : 'Create passkey'}
            </Button>
            {renderError('passkey')}
          </div>
          <div className="mt-6 border-t border-rule-soft pt-6">{passwordForm}</div>
        </>
      ) : (
        <>
          <p className="mb-5 text-2xs text-paper-faint">{PASSKEY_OFFER.unsupported.note}</p>
          {passwordForm}
        </>
      )}
    </AuthColumn>
  );
};
